import { describe, expect, test } from 'bun:test'
import { isConfigured, normalizeUrl, sseRecords } from './api'
import { addExchange, MAX_HISTORY, parseHistory } from './history'
import type { Exchange } from './history'
import { buildMenu, clipBytes, DEFAULT_QUICK_ASKS, MAX_LABEL_BYTES, MAX_QUICK_ASKS, parseQuickAsks } from './menu'
import { canRecord, clip, MAX_UPGRADE_CHARS, plain, screen, statusLine, tapAction } from './screen'
import { encodeWav, loudness, pcmSeconds, toPcm } from './wav'

describe('encodeWav', () => {
  test('writes a 16 kHz mono 16-bit header and joins the chunks in order', () => {
    const wav = encodeWav([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5, 6])])
    const view = new DataView(wav.buffer)
    const tag = (offset: number) => String.fromCharCode(...wav.slice(offset, offset + 4))
    expect(wav.length).toBe(50)
    expect(tag(0)).toBe('RIFF')
    expect(view.getUint32(4, true)).toBe(42)
    expect(tag(8)).toBe('WAVE')
    expect(view.getUint16(20, true)).toBe(1)
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16000)
    expect(view.getUint32(28, true)).toBe(32000)
    expect(view.getUint16(34, true)).toBe(16)
    expect(tag(36)).toBe('data')
    expect(view.getUint32(40, true)).toBe(6)
    expect(Array.from(wav.slice(44))).toEqual([1, 2, 3, 4, 5, 6])
  })

  test('an empty recording is a bare header', () => {
    expect(encodeWav([]).length).toBe(44)
  })
})

test('pcmSeconds counts 32,000 bytes as one second', () => {
  expect(pcmSeconds(32000)).toBe(1)
  expect(pcmSeconds(0)).toBe(0)
})

describe('toPcm', () => {
  test('accepts the three shapes the host sends', () => {
    expect(Array.from(toPcm(new Uint8Array([7, 8]))!)).toEqual([7, 8])
    expect(Array.from(toPcm([7, 8])!)).toEqual([7, 8])
    expect(Array.from(toPcm(btoa('\x07\x08'))!)).toEqual([7, 8])
  })

  test('rejects anything else', () => {
    expect(toPcm(undefined)).toBeNull()
    expect(toPcm('')).toBeNull()
    expect(toPcm('not base64!')).toBeNull()
    expect(toPcm({})).toBeNull()
  })
})

describe('screen', () => {
  test('idle and answer tell the wearer to hold to talk', () => {
    expect(screen({ phase: 'idle' }).head).toBe('Muse · hold to talk')
    expect(screen({ phase: 'answer', reply: 'Noon.', partial: false })).toEqual({
      head: 'Muse · hold to talk',
      body: 'Noon.',
    })
  })

  test('listening shows the clock, the meter and how to send', () => {
    expect(screen({ phase: 'listening', mode: 'hold', seconds: 65, levels: [0, 1] }).head).toBe(
      '● 1:05 ▁█ · release to send',
    )
    expect(screen({ phase: 'listening', mode: 'tap', seconds: 0, levels: [] }).head).toContain('tap to send')
  })

  test('thinking shows the question until text arrives, then the text', () => {
    const waiting = screen({ phase: 'thinking', question: 'Time?', status: '', text: '' })
    expect(waiting).toEqual({ head: 'Thinking · tap to cancel', body: 'Time?' })
    const streaming = screen({ phase: 'thinking', question: 'Time?', status: 'is responding', text: '**Noon**' })
    expect(streaming).toEqual({ head: 'Muse is responding · tap to cancel', body: 'Noon' })
  })

  test('heard shows the countdown and the words', () => {
    expect(screen({ phase: 'heard', text: 'Call mom', left: 2 })).toEqual({
      head: 'Sending in 2 · tap to cancel',
      body: 'Call mom',
    })
  })

  test('a long answer says to swipe and a cut one says so', () => {
    const long = 'word '.repeat(200)
    expect(screen({ phase: 'answer', reply: long, partial: false }).head).toBe('Muse · ▼ swipe for more')
    expect(screen({ phase: 'answer', reply: 'Half an', partial: true }).head).toBe('Muse · cut off')
  })

  test('says so when Muse sends no text', () => {
    expect(screen({ phase: 'answer', reply: '', partial: false }).body).toBe('Muse sent no text.')
  })

  test('never exceeds what one display write accepts', () => {
    const long = 'word '.repeat(1000)
    expect(Array.from(screen({ phase: 'answer', reply: long, partial: false }).body).length).toBeLessThanOrEqual(
      MAX_UPGRADE_CHARS,
    )
    expect(Array.from(screen({ phase: 'error', message: long }).body).length).toBeLessThanOrEqual(MAX_UPGRADE_CHARS)
  })
})

test('plain strips the Markdown the lens cannot draw', () => {
  expect(plain('# Title\n\n- **one**\n- `two`\n\n[site](https://a.example)')).toBe('Title\n\n• one\n• two\n\nsite')
})

test('statusLine turns Muse status words into a head line', () => {
  expect(statusLine('')).toBe('Thinking')
  expect(statusLine('online')).toBe('Thinking')
  expect(statusLine('is working')).toBe('Muse is working')
  expect(statusLine('searching the web')).toBe('Searching the web')
})

test('clip counts characters, not UTF-16 units, and marks the cut', () => {
  expect(clip('abc', 10)).toBe('abc')
  expect(clip('😀😀😀😀😀', 4)).toBe('😀😀 …')
})

test('a tap records, sends, cancels or does nothing depending on the phase', () => {
  expect(tapAction('idle')).toBe('record')
  expect(tapAction('answer')).toBe('record')
  expect(tapAction('error')).toBe('record')
  expect(tapAction('listening')).toBe('send')
  expect(tapAction('heard')).toBe('cancel')
  expect(tapAction('thinking')).toBe('cancel')
  expect(tapAction('transcribing')).toBe('none')
  expect(tapAction('setup')).toBe('none')
})

test('a hold records only from a resting screen', () => {
  expect(canRecord('idle')).toBe(true)
  expect(canRecord('answer')).toBe(true)
  expect(canRecord('thinking')).toBe(false)
  expect(canRecord('listening')).toBe(false)
})

test('loudness is 0 for silence and 1 for loud speech', () => {
  expect(loudness(new Uint8Array(64))).toBe(0)
  const loud = new Uint8Array(64)
  new Int16Array(loud.buffer).fill(20000)
  expect(loudness(loud)).toBe(1)
  expect(loudness(new Uint8Array(0))).toBe(0)
})

describe('menu', () => {
  test('parses "Label | question" lines and caps the count', () => {
    const asks = parseQuickAsks('Brief me | Brief me on today.\n\nJust a question\n' + 'x | y\n'.repeat(10))
    expect(asks.length).toBe(MAX_QUICK_ASKS)
    expect(asks[0]).toEqual({ label: 'Brief me', prompt: 'Brief me on today.' })
    expect(asks[1]!.prompt).toBe('Just a question')
  })

  test('the defaults parse into three asks', () => {
    expect(parseQuickAsks(DEFAULT_QUICK_ASKS).length).toBe(3)
  })

  test('follow-ups appear only once there is an answer, and New chat is last', () => {
    const asks = parseQuickAsks(DEFAULT_QUICK_ASKS)
    const before = buildMenu(asks, false)
    const after = buildMenu(asks, true)
    expect(before.map((entry) => entry.label)).toEqual(['Brief me', 'Next event', 'Workout', 'New chat'])
    expect(after.slice(0, 3).map((entry) => entry.label)).toEqual(['Tell me more', 'Shorter', 'Save to my notes'])
    expect(after[after.length - 1]!.kind).toBe('new-chat')
    expect(after.length).toBeLessThanOrEqual(10)
    expect(new Set(after.map((entry) => entry.id)).size).toBe(after.length)
  })

  test('labels fit the 32-byte limit without splitting a character', () => {
    const entry = buildMenu(parseQuickAsks('é'.repeat(40) + ' | q'), false)[0]!
    expect(new TextEncoder().encode(entry.label).length).toBeLessThanOrEqual(MAX_LABEL_BYTES)
    expect(clipBytes('😀😀', 5)).toBe('😀')
  })
})

describe('history', () => {
  test('keeps the newest 20 exchanges', () => {
    let history: Exchange[] = []
    for (let i = 0; i < 25; i++) history = addExchange(history, { question: `q${i}`, reply: 'r', at: i })
    expect(history.length).toBe(MAX_HISTORY)
    expect(history[0]!.question).toBe('q5')
  })

  test('survives a round trip and ignores junk', () => {
    const history = addExchange([], { question: 'q', reply: 'r', at: 1 })
    expect(parseHistory(JSON.stringify(history))).toEqual(history)
    expect(parseHistory('not json')).toEqual([])
    expect(parseHistory('[{"question":1}]')).toEqual([])
    expect(parseHistory(null)).toEqual([])
  })
})

test('sseRecords returns whole records and keeps the unfinished tail', () => {
  const parsed = sseRecords('data: {"type":"delta","text":"Hi"}\n\ndata: broken\n\ndata: {"type":"do')
  expect(parsed.records).toEqual([{ type: 'delta', text: 'Hi' }])
  expect(parsed.rest).toBe('data: {"type":"do')
})

describe('normalizeUrl', () => {
  test('keeps the origin and port, drops trailing slashes and spaces', () => {
    expect(normalizeUrl(' https://box.example.ts.net:8446/ ')).toBe('https://box.example.ts.net:8446')
    expect(normalizeUrl('https://box.example.ts.net/muse/')).toBe('https://box.example.ts.net/muse')
  })

  test('rejects plain http and junk', () => {
    expect(normalizeUrl('http://box.example.ts.net')).toBe('')
    expect(normalizeUrl('box.example.ts.net')).toBe('')
    expect(normalizeUrl('')).toBe('')
  })
})

test('isConfigured needs both the address and the token', () => {
  expect(isConfigured({ url: 'https://a.ts.net', token: 't' })).toBe(true)
  expect(isConfigured({ url: '', token: 't' })).toBe(false)
  expect(isConfigured({ url: 'https://a.ts.net', token: '' })).toBe(false)
})
