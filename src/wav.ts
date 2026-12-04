// The G2 microphone delivers PCM, signed 16-bit little-endian, mono, 16 kHz.
export const SAMPLE_RATE = 16000
const BYTES_PER_SAMPLE = 2

/** Seconds of audio in a run of PCM bytes. */
export function pcmSeconds(byteLength: number): number {
  return byteLength / (SAMPLE_RATE * BYTES_PER_SAMPLE)
}

/** Wraps PCM chunks in a 44-byte WAV header so a transcription server can read them. */
export function encodeWav(chunks: Uint8Array[]): Uint8Array {
  const dataLength = chunks.reduce((total, chunk) => total + chunk.length, 0)
  const out = new Uint8Array(44 + dataLength)
  const view = new DataView(out.buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataLength, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true) // size of the format block
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * BYTES_PER_SAMPLE, true) // bytes per second
  view.setUint16(32, BYTES_PER_SAMPLE, true) // bytes per frame
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, dataLength, true)
  let offset = 44
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/**
 * The host sends audio as a Uint8Array, a plain number array or a base64
 * string, depending on the app version. Returns null for anything else.
 */
export function toPcm(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (Array.isArray(value)) return Uint8Array.from(value as number[])
  if (typeof value === 'string' && value.length > 0) {
    try {
      const binary = atob(value)
      const out = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
      return out
    } catch {
      return null
    }
  }
  return null
}

// Speech at arm's length from the glasses peaks near this RMS; louder reads as full.
const FULL_SCALE_RMS = 2800

/** How loud a PCM chunk is, 0 to 1, for the level meter. */
export function loudness(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.length / BYTES_PER_SAMPLE)
  if (samples === 0) return 0
  const view = new DataView(pcm.buffer, pcm.byteOffset, samples * BYTES_PER_SAMPLE)
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const sample = view.getInt16(i * BYTES_PER_SAMPLE, true)
    sum += sample * sample
  }
  return Math.min(1, Math.sqrt(sum / samples) / FULL_SCALE_RMS)
}
