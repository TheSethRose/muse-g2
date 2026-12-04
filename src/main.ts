import {
  AudioInputSource,
  CreateStartUpPageContainer,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import {
  askStream,
  BridgeFailure,
  Cancelled,
  isConfigured,
  newChat,
  normalizeUrl,
  status,
  transcribe,
} from './api'
import type { BridgeConfig } from './api'
import { addExchange, parseHistory } from './history'
import type { Exchange } from './history'
import { buildMenu, DEFAULT_QUICK_ASKS, parseQuickAsks } from './menu'
import type { MenuEntry } from './menu'
import { mountPhone } from './phone'
import type { Preferences } from './phone'
import { canRecord, clip, MAX_REBUILD_CHARS, METER_SLOTS, screen, tapAction } from './screen'
import type { View } from './screen'
import { encodeWav, loudness, pcmSeconds, toPcm } from './wav'

const HEAD = { id: 1, name: 'head' }
const BODY = { id: 2, name: 'body' }
const HEAD_HEIGHT = 40
const MAX_RECORD_MS = 30_000
const MIN_RECORD_S = 0.4
// If the glasses send no audio for this long, the capture is dead (a locked
// phone suspends the WebView), so stop instead of showing a timer forever.
const SILENT_MIC_MS = 4_000
// Streamed text is written to the lens at most this often; the link is slow.
const STREAM_DRAW_MS = 500
const SEND_DELAYS = [0, 2, 4]
const DEFAULT_SEND_DELAY = 2

const KEYS = {
  url: 'bridge-url',
  token: 'bridge-token',
  quickAsks: 'quick-asks',
  sendDelay: 'send-delay',
  history: 'history',
}

const bridge = await waitForEvenAppBridge()

async function stored(key: string): Promise<string> {
  try {
    return (await bridge.getLocalStorage(key)) ?? ''
  } catch {
    return ''
  }
}

const config: BridgeConfig = { url: normalizeUrl(await stored(KEYS.url)), token: await stored(KEYS.token) }

const savedDelay = Number(await stored(KEYS.sendDelay))
const preferences: Preferences = {
  quickAsks: (await stored(KEYS.quickAsks)) || DEFAULT_QUICK_ASKS,
  sendDelay: SEND_DELAYS.includes(savedDelay) && (await stored(KEYS.sendDelay)) !== '' ? savedDelay : DEFAULT_SEND_DELAY,
}

let history: Exchange[] = parseHistory(await stored(KEYS.history))
const last = history[history.length - 1]

let view: View = !isConfigured(config)
  ? { phase: 'setup' }
  : last
    ? { phase: 'answer', reply: last.reply, partial: false }
    : { phase: 'idle' }
// Raised whenever the current job is abandoned, so a late result cannot overwrite the screen.
let job = 0
let closed = false
let menu: MenuEntry[] = buildMenu(parseQuickAsks(preferences.quickAsks), Boolean(last))
let menuHasAnswer = Boolean(last)
// The last screen with nothing in progress; a dropped recording returns to it.
let resting: View = view

const phone = mountPhone(config, preferences, {
  onSave: (next) => void saveConfig(next),
  onSend: (text) => void runQuestion(text),
  onNewChat: () => void startNewChat(),
  onPreferences: (next) => void savePreferences(next),
})
phone.setHistory(history)

// ---------- drawing ----------

function containers(head: string, body: string) {
  return [
    new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: HEAD_HEIGHT,
      borderWidth: 0,
      borderColor: 5,
      paddingLength: 4,
      containerID: HEAD.id,
      containerName: HEAD.name,
      content: head,
      isEventCapture: 0,
    }),
    new TextContainerProperty({
      xPosition: 0,
      yPosition: HEAD_HEIGHT,
      width: 576,
      height: 288 - HEAD_HEIGHT,
      borderWidth: 0,
      borderColor: 5,
      paddingLength: 4,
      containerID: BODY.id,
      containerName: BODY.name,
      content: body,
      // The body takes every gesture and scrolls by itself when its text is long.
      isEventCapture: 1,
    }),
  ]
}

function menuObject() {
  return new MenuContainerProperty({
    menuItems: menu.map((entry) => new MenuItemProperty({ itemName: entry.label, itemID: entry.id })),
  })
}

const first = screen(view)
let shownHead = first.head
let shownBody = clip(first.body, MAX_REBUILD_CHARS)

const created = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 2,
    textObject: containers(shownHead, shownBody),
    menuObject: menuObject(),
  }),
)
if (created !== 0) console.error('createStartUpPageContainer failed:', created)

// Display writes are queued: the BLE link takes one at a time.
let drawing: Promise<unknown> = Promise.resolve()

function draw(force = false) {
  drawing = drawing.then(async () => {
    const next = screen(view)
    try {
      if (force || next.head !== shownHead) {
        shownHead = next.head
        await bridge.textContainerUpgrade(
          new TextContainerUpgrade({ containerID: HEAD.id, containerName: HEAD.name, content: next.head }),
        )
      }
      if (force || next.body !== shownBody) {
        shownBody = next.body
        await bridge.textContainerUpgrade(
          new TextContainerUpgrade({ containerID: BODY.id, containerName: BODY.name, content: next.body }),
        )
      }
    } catch (err) {
      console.error('textContainerUpgrade failed:', err)
    }
  })
}

let streamDraw: number | undefined

/** Draws soon, but not on every streamed word. */
function drawSoon() {
  if (streamDraw !== undefined) return
  streamDraw = window.setTimeout(() => {
    streamDraw = undefined
    draw()
  }, STREAM_DRAW_MS)
}

/** Replaces the menu. The page is rebuilt, because a menu cannot be changed on its own. */
function rebuildMenu() {
  menu = buildMenu(parseQuickAsks(preferences.quickAsks), menuHasAnswer)
  drawing = drawing.then(async () => {
    const next = screen(view)
    shownHead = next.head
    shownBody = clip(next.body, MAX_REBUILD_CHARS)
    try {
      await bridge.rebuildPageContainer(
        new RebuildPageContainer({
          containerTotalNum: 2,
          textObject: containers(shownHead, shownBody),
          menuObject: menuObject(),
        }),
      )
    } catch (err) {
      console.error('rebuildPageContainer failed:', err)
    }
  })
  draw() // a rebuild takes 1,000 characters; this writes the rest of a long answer
}

function show(next: View) {
  view = next
  if (canRecord(next.phase)) resting = next
  if (next.phase === 'thinking' && next.text) drawSoon()
  else draw()
  const busy =
    next.phase === 'listening' || next.phase === 'transcribing' || next.phase === 'heard' || next.phase === 'thinking'
  phone.setBusy(busy || next.phase === 'setup')
  switch (next.phase) {
    case 'setup':
      phone.setStatus('idle', 'Not set up')
      break
    case 'idle':
      phone.setStatus('ok', 'Ready')
      phone.setLive(next.note ?? '')
      break
    case 'listening':
      phone.setStatus('busy', 'Listening')
      break
    case 'transcribing':
      phone.setStatus('busy', 'Sending')
      break
    case 'heard':
      phone.setStatus('busy', 'Heard')
      phone.setLive(next.text)
      break
    case 'thinking':
      phone.setStatus('busy', 'Thinking')
      phone.setLive(next.text ? `${next.question}\n\n${next.text}` : next.question)
      break
    case 'answer':
      phone.setStatus('ok', 'Ready')
      phone.setLive('')
      break
    case 'error':
      phone.setStatus('error', 'Error')
      phone.setLive(next.message)
      break
  }
}

function fail(err: unknown) {
  // Bridge errors are written for the reader; anything else is a bug worth a plain line.
  const message = err instanceof BridgeFailure ? err.message : 'Something went wrong.'
  if (!(err instanceof BridgeFailure)) console.error(err)
  show({ phase: 'error', message })
}

// ---------- recording ----------

let chunks: Uint8Array[] = []
let recordedBytes = 0
let lastAudioAt = 0
let recordStartedAt = 0
let loudest = 0 // the loudest chunk since the last tick, 0 to 1
let starting = false // the microphone is being switched on
let releasedEarly = false // the hold ended before the microphone was on
let capTimer: number | undefined
let tick: number | undefined

function stopTimers() {
  clearTimeout(capTimer)
  clearInterval(tick)
  capTimer = undefined
  tick = undefined
}

async function stopMic() {
  stopTimers()
  try {
    await bridge.audioControl(false)
  } catch (err) {
    console.error('audioControl(false) failed:', err)
  }
}

async function startRecording(mode: 'hold' | 'tap') {
  if (starting || !canRecord(view.phase)) return
  const mine = ++job
  starting = true
  releasedEarly = false
  chunks = []
  recordedBytes = 0
  loudest = 0
  let ok = false
  try {
    ok = await bridge.audioControl(true, AudioInputSource.Glasses)
  } catch (err) {
    console.error('audioControl(true) failed:', err)
  }
  starting = false
  if (mine !== job || closed) {
    if (ok) void stopMic()
    return
  }
  if (!ok) {
    show({ phase: 'error', message: 'The microphone did not start.' })
    return
  }
  if (releasedEarly) {
    await stopMic()
    show({ phase: 'idle', note: 'Keep holding while you speak.' })
    return
  }
  lastAudioAt = recordStartedAt = Date.now()
  show({ phase: 'listening', mode, seconds: 0, levels: [] })
  capTimer = window.setTimeout(() => void finishRecording(), MAX_RECORD_MS)
  tick = window.setInterval(() => {
    if (view.phase !== 'listening') return
    if (Date.now() - lastAudioAt >= SILENT_MIC_MS) {
      job++
      void stopMic()
      show({ phase: 'error', message: 'No sound came from the glasses.' })
      return
    }
    const levels = [...view.levels, loudest].slice(-METER_SLOTS)
    loudest = 0
    show({ ...view, seconds: (Date.now() - recordStartedAt) / 1000, levels })
  }, 1_000)
}

async function finishRecording() {
  if (view.phase !== 'listening') return
  const mine = ++job
  show({ phase: 'transcribing' })
  await stopMic()
  const recorded = chunks
  const seconds = pcmSeconds(recordedBytes)
  chunks = []
  recordedBytes = 0
  if (seconds < MIN_RECORD_S) {
    show({ phase: 'idle', note: 'That was too short to hear.' })
    return
  }
  try {
    const text = await transcribe(config, encodeWav(recorded))
    if (mine !== job || closed) return
    if (!text) {
      show({ phase: 'idle', note: 'No words were heard.' })
      return
    }
    confirmThenAsk(text)
  } catch (err) {
    if (mine === job && !closed) fail(err)
  }
}

// ---------- asking ----------

let countdown: number | undefined
let asking: AbortController | undefined

/** Shows what was heard for a moment, so a wrong transcript can be stopped with a tap. */
function confirmThenAsk(text: string) {
  if (preferences.sendDelay <= 0) {
    void runQuestion(text)
    return
  }
  const mine = ++job
  let left = preferences.sendDelay
  show({ phase: 'heard', text, left })
  countdown = window.setInterval(() => {
    if (mine !== job || closed) {
      clearInterval(countdown)
      return
    }
    left -= 1
    if (left > 0) {
      show({ phase: 'heard', text, left })
      return
    }
    clearInterval(countdown)
    void runQuestion(text)
  }, 1_000)
}

function cancel() {
  job++
  clearInterval(countdown)
  asking?.abort()
  asking = undefined
  show({ phase: 'idle', note: 'Cancelled.' })
}

async function runQuestion(text: string) {
  if (!isConfigured(config)) {
    show({ phase: 'setup' })
    return
  }
  clearInterval(countdown)
  asking?.abort()
  if (view.phase === 'listening') await stopMic()
  const mine = ++job
  const controller = new AbortController()
  asking = controller
  let live: View & { phase: 'thinking' } = { phase: 'thinking', question: text, status: '', text: '' }
  show(live)
  try {
    const answer = await askStream(
      config,
      text,
      (event) => {
        if (mine !== job || closed) return
        live =
          event.type === 'status' ? { ...live, status: event.text } : { ...live, text: live.text + event.text }
        show(live)
      },
      controller.signal,
    )
    if (mine !== job || closed) return
    clearTimeout(streamDraw)
    streamDraw = undefined
    view = { phase: 'answer', reply: answer.reply, partial: answer.partial }
    history = addExchange(history, { question: text, reply: answer.reply, at: Date.now() })
    void bridge.setLocalStorage(KEYS.history, JSON.stringify(history))
    phone.setHistory(history)
    if (!menuHasAnswer) {
      menuHasAnswer = true
      rebuildMenu() // the first answer adds the follow-up items
    }
    show(view)
  } catch (err) {
    if (err instanceof Cancelled) return
    if (mine === job && !closed) fail(err)
  } finally {
    if (asking === controller) asking = undefined
  }
}

async function startNewChat() {
  if (!isConfigured(config)) return
  clearInterval(countdown)
  asking?.abort()
  if (view.phase === 'listening') await stopMic()
  const mine = ++job
  try {
    await newChat(config)
    if (mine !== job || closed) return
    if (menuHasAnswer) {
      menuHasAnswer = false
      view = { phase: 'idle', note: 'New chat.' }
      rebuildMenu()
    }
    show({ phase: 'idle', note: 'New chat.' })
  } catch (err) {
    if (mine === job && !closed) fail(err)
  }
}

async function saveConfig(next: BridgeConfig) {
  const url = normalizeUrl(next.url)
  if (!url) {
    phone.setStatus('error', 'Address must start with https://')
    return
  }
  if (!next.token) {
    phone.setStatus('error', 'Token is empty')
    return
  }
  config.url = url
  config.token = next.token
  phone.setUrl(url)
  await bridge.setLocalStorage(KEYS.url, url)
  await bridge.setLocalStorage(KEYS.token, next.token)
  phone.setStatus('busy', 'Testing')
  try {
    const result = await status(config)
    if (view.phase === 'setup' || view.phase === 'error') {
      job++
      show({ phase: 'idle' })
    }
    phone.setStatus('ok', result.voice ? 'Connected' : 'Connected, text only')
  } catch (err) {
    phone.setStatus('error', err instanceof BridgeFailure ? err.message : 'Test failed')
  }
}

async function savePreferences(next: Preferences) {
  preferences.quickAsks = next.quickAsks.trim() ? next.quickAsks : DEFAULT_QUICK_ASKS
  preferences.sendDelay = SEND_DELAYS.includes(next.sendDelay) ? next.sendDelay : DEFAULT_SEND_DELAY
  await bridge.setLocalStorage(KEYS.quickAsks, preferences.quickAsks)
  await bridge.setLocalStorage(KEYS.sendDelay, String(preferences.sendDelay))
  rebuildMenu()
  phone.setStatus('ok', 'Saved')
}

// ---------- input ----------

// CLICK_EVENT is 0 and protobuf drops zero values, so a tap arrives with
// `eventType` undefined. Resolve that inside the envelope check: defaulting
// outside it would turn every audio frame into a tap.
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

function onTap() {
  const action = tapAction(view.phase)
  if (action === 'record') void startRecording('tap')
  else if (action === 'send') void finishRecording()
  else if (action === 'cancel') cancel()
}

function onMenu(id: number | undefined) {
  const entry = menu.find((item) => item.id === id)
  if (!entry) return
  if (entry.kind === 'new-chat') void startNewChat()
  else void runQuestion(entry.prompt)
}

function close() {
  if (closed) return
  closed = true
  job++
  clearInterval(countdown)
  asking?.abort()
  void stopMic()
  unsubscribe()
}

const unsubscribe = bridge.onEvenHubEvent((event) => {
  if (event.audioEvent) {
    const pcm = toPcm(event.audioEvent.audioPcm)
    if (pcm && view.phase === 'listening') {
      chunks.push(pcm)
      recordedBytes += pcm.length
      lastAudioAt = Date.now()
      loudest = Math.max(loudest, loudness(pcm))
    }
    return
  }

  if (event.menuItemClickEvent) {
    onMenu(event.menuItemClickEvent.itemID)
    return
  }

  const sysType = eventTypeOf(event.sysEvent)
  const textType = eventTypeOf(event.textEvent)

  // Checked first and for both envelopes, so the way out always works.
  if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    void bridge.shutDownPageContainer(1)
    return
  }
  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    close()
    return
  }
  // Hold to talk: the press starts the recording and the release sends it.
  if (sysType === OsEventTypeList.LONG_PRESS_EVENT || textType === OsEventTypeList.LONG_PRESS_EVENT) {
    void startRecording('hold')
    return
  }
  if (
    sysType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT ||
    textType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT
  ) {
    if (starting) releasedEarly = true
    else if (view.phase === 'listening' && view.mode === 'hold') void finishRecording()
    return
  }
  // The menu and the exit dialog are overlays; the page stays mounted under
  // them. Redraw when one closes in case the display dropped our last write.
  if (sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT || sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
    // Opening the menu starts with a tap, and that tap began a recording. Drop it.
    if (sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT && (starting || view.phase === 'listening')) {
      job++
      if (view.phase === 'listening') void stopMic()
      show(resting)
    }
    draw(true)
    return
  }
  if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) onTap()
})

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !closed) draw(true)
})
window.addEventListener('beforeunload', close)

show(view)
