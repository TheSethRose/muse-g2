import {
  AudioInputSource,
  CreateStartUpPageContainer,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import { ask, BridgeFailure, isConfigured, newChat, normalizeUrl, status, transcribe } from './api'
import type { BridgeConfig } from './api'
import { mountPhone } from './phone'
import { screenText, tapAction } from './screen'
import type { View } from './screen'
import { encodeWav, pcmSeconds, toPcm } from './wav'

const CONTAINER_ID = 1
const CONTAINER_NAME = 'main'
const MENU_NEW_CHAT = 1
const MAX_RECORD_MS = 30_000
const MIN_RECORD_S = 0.4
// If the glasses send no audio for this long, the capture is dead (a locked
// phone suspends the WebView), so stop instead of showing "Listening" forever.
const SILENT_MIC_MS = 4_000
const URL_KEY = 'bridge-url'
const TOKEN_KEY = 'bridge-token'

const bridge = await waitForEvenAppBridge()

const config: BridgeConfig = {
  url: normalizeUrl(await bridge.getLocalStorage(URL_KEY)),
  token: (await bridge.getLocalStorage(TOKEN_KEY)) ?? '',
}

let view: View = isConfigured(config) ? { phase: 'idle' } : { phase: 'setup' }
// Raised whenever the current job is abandoned, so a late answer cannot overwrite the screen.
let job = 0
let closed = false

const phone = mountPhone(config, {
  onSave: (next) => void saveConfig(next),
  onSend: (text) => void runQuestion(text),
  onNewChat: () => void startNewChat(),
})

const created = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [
      new TextContainerProperty({
        xPosition: 0,
        yPosition: 0,
        width: 576,
        height: 288,
        borderWidth: 0,
        borderColor: 5,
        paddingLength: 8,
        containerID: CONTAINER_ID,
        containerName: CONTAINER_NAME,
        content: screenText(view),
        isEventCapture: 1,
      }),
    ],
    menuObject: new MenuContainerProperty({
      menuItems: [new MenuItemProperty({ itemName: 'New chat', itemID: MENU_NEW_CHAT })],
    }),
  }),
)
if (created !== 0) console.error('createStartUpPageContainer failed:', created)

// ---------- drawing ----------

let shown = screenText(view)
let drawing: Promise<unknown> = Promise.resolve()

/** Writes the current view to the glasses. Writes are queued: the BLE link takes one at a time. */
function draw(force = false) {
  drawing = drawing.then(async () => {
    const content = screenText(view)
    if (!force && content === shown) return
    shown = content
    try {
      await bridge.textContainerUpgrade(
        new TextContainerUpgrade({ containerID: CONTAINER_ID, containerName: CONTAINER_NAME, content }),
      )
    } catch (err) {
      console.error('textContainerUpgrade failed:', err)
    }
  })
}

function show(next: View) {
  view = next
  draw()
  const busy = next.phase === 'listening' || next.phase === 'transcribing' || next.phase === 'thinking'
  phone.setBusy(busy || next.phase === 'setup')
  switch (next.phase) {
    case 'setup':
      phone.setStatus('idle', 'Not set up')
      break
    case 'idle':
      phone.setStatus('ok', 'Ready')
      break
    case 'listening':
      phone.setStatus('busy', 'Listening')
      break
    case 'transcribing':
      phone.setStatus('busy', 'Sending')
      break
    case 'thinking':
      phone.setStatus('busy', 'Thinking')
      phone.setLog(`You: ${next.question}`)
      break
    case 'answer':
      phone.setStatus('ok', 'Ready')
      break
    case 'error':
      phone.setStatus('error', 'Error')
      phone.setLog(next.message)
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
let capTimer: number | undefined
let micWatch: number | undefined

function stopTimers() {
  clearTimeout(capTimer)
  clearInterval(micWatch)
  capTimer = undefined
  micWatch = undefined
}

async function stopMic() {
  stopTimers()
  try {
    await bridge.audioControl(false)
  } catch (err) {
    console.error('audioControl(false) failed:', err)
  }
}

async function startRecording() {
  const mine = ++job
  chunks = []
  recordedBytes = 0
  let ok = false
  try {
    ok = await bridge.audioControl(true, AudioInputSource.Glasses)
  } catch (err) {
    console.error('audioControl(true) failed:', err)
  }
  if (mine !== job || closed) return
  if (!ok) {
    show({ phase: 'error', message: 'The microphone did not start.' })
    return
  }
  lastAudioAt = Date.now()
  show({ phase: 'listening' })
  capTimer = window.setTimeout(() => void finishRecording(), MAX_RECORD_MS)
  micWatch = window.setInterval(() => {
    if (Date.now() - lastAudioAt < SILENT_MIC_MS) return
    job++
    void stopMic()
    show({ phase: 'error', message: 'No sound came from the glasses.' })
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
    show({ phase: 'error', message: 'That was too short to hear.' })
    return
  }
  try {
    const text = await transcribe(config, encodeWav(recorded))
    if (mine !== job || closed) return
    if (!text) {
      show({ phase: 'error', message: 'No words were heard.' })
      return
    }
    await runQuestion(text)
  } catch (err) {
    if (mine === job && !closed) fail(err)
  }
}

// ---------- asking ----------

async function runQuestion(text: string) {
  if (!isConfigured(config)) {
    show({ phase: 'setup' })
    return
  }
  if (view.phase === 'listening') await stopMic()
  const mine = ++job
  show({ phase: 'thinking', question: text })
  try {
    const answer = await ask(config, text)
    if (mine !== job || closed) return
    show({ phase: 'answer', reply: answer.reply })
    phone.setLog(`You: ${text}\n\nMuse: ${answer.reply}`)
  } catch (err) {
    if (mine === job && !closed) fail(err)
  }
}

async function startNewChat() {
  if (!isConfigured(config)) return
  if (view.phase === 'listening') await stopMic()
  const mine = ++job
  try {
    await newChat(config)
    if (mine !== job || closed) return
    phone.setLog('')
    show({ phase: 'idle' })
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
  await bridge.setLocalStorage(URL_KEY, url)
  await bridge.setLocalStorage(TOKEN_KEY, next.token)
  phone.setStatus('busy', 'Testing')
  try {
    const result = await status(config)
    job++
    show({ phase: 'idle' })
    phone.setStatus('ok', result.voice ? 'Connected' : 'Connected, text only')
  } catch (err) {
    phone.setStatus('error', err instanceof BridgeFailure ? err.message : 'Test failed')
  }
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
  if (action === 'record') void startRecording()
  else if (action === 'send') void finishRecording()
}

function close() {
  if (closed) return
  closed = true
  job++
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
    }
    return
  }

  if (event.menuItemClickEvent) {
    if (event.menuItemClickEvent.itemID === MENU_NEW_CHAT) void startNewChat()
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
  // The menu and the exit dialog are overlays; the page stays mounted under
  // them. Redraw when one closes in case the display dropped our last write.
  if (sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT || sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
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
