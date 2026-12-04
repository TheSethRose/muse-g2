import { describe, expect, test } from 'bun:test'
import { isConfigured, normalizeUrl } from './api'
import { clip, MAX_SCREEN_CHARS, screenText, tapAction } from './screen'
import { encodeWav, pcmSeconds, toPcm } from './wav'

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

describe('screenText', () => {
  test('shows the question while waiting and only the reply after', () => {
    expect(screenText({ phase: 'thinking', question: 'What time is it?' })).toBe('What time is it?\n\nThinking')
    expect(screenText({ phase: 'answer', reply: 'Noon.' })).toBe('Noon.')
  })

  test('says so when Muse sends no text', () => {
    expect(screenText({ phase: 'answer', reply: '' })).toBe('Muse sent no text.')
  })

  test('never exceeds what one display write accepts', () => {
    const long = 'word '.repeat(1000)
    expect(Array.from(screenText({ phase: 'answer', reply: long })).length).toBeLessThanOrEqual(MAX_SCREEN_CHARS)
    expect(Array.from(screenText({ phase: 'error', message: long })).length).toBeLessThanOrEqual(MAX_SCREEN_CHARS)
  })
})

test('clip counts characters, not UTF-16 units, and marks the cut', () => {
  expect(clip('abc', 10)).toBe('abc')
  expect(clip('😀😀😀😀😀', 4)).toBe('😀😀 …')
})

test('a tap records, sends, or does nothing depending on the phase', () => {
  expect(tapAction('idle')).toBe('record')
  expect(tapAction('answer')).toBe('record')
  expect(tapAction('error')).toBe('record')
  expect(tapAction('listening')).toBe('send')
  expect(tapAction('transcribing')).toBe('none')
  expect(tapAction('thinking')).toBe('none')
  expect(tapAction('setup')).toBe('none')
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
