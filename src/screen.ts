// What the glasses show in each phase, as pure text.
//
// The lens has two text containers: a one-line head (state and the next
// gesture) and a body below it. The body scrolls with a swipe when its text is
// longer than the space.

export type View =
  | { phase: 'setup' }
  | { phase: 'idle'; note?: string }
  | { phase: 'listening'; mode: 'hold' | 'tap'; seconds: number; levels: number[] }
  | { phase: 'transcribing' }
  | { phase: 'heard'; text: string; left: number }
  | { phase: 'thinking'; question: string; status: string; text: string }
  | { phase: 'answer'; reply: string; partial: boolean }
  | { phase: 'error'; message: string }

export type Screen = { head: string; body: string }

// textContainerUpgrade accepts 2,000 characters; a create or rebuild 1,000.
export const MAX_UPGRADE_CHARS = 1900
export const MAX_REBUILD_CHARS = 950
const CUT_MARK = ' …'

// Rough size of the body: the full lens holds about 8 lines of 50 characters,
// and the head takes one line. Used only to decide whether to say "swipe".
export const BODY_LINES = 7
const LINE_CHARS = 46

const BARS = '▁▂▃▄▅▆▇█'
export const METER_SLOTS = 5

export function clip(text: string, max = MAX_UPGRADE_CHARS): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return chars.slice(0, max - CUT_MARK.length).join('').trimEnd() + CUT_MARK
}

/** Removes the Markdown Muse sometimes sends anyway; the lens draws it as raw symbols. */
export function plain(text: string): string {
  return text
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[ \t]*[-*][ \t]+/gm, '• ')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function estimateLines(text: string): number {
  if (!text) return 0
  return text.split('\n').reduce((lines, line) => lines + Math.max(1, Math.ceil(Array.from(line).length / LINE_CHARS)), 0)
}

export function hasMore(text: string): boolean {
  return estimateLines(text) > BODY_LINES
}

/** One bar per recent second of sound, each 0 to 1, oldest first. */
export function meter(levels: number[]): string {
  return levels
    .slice(-METER_SLOTS)
    .map((level) => BARS[Math.min(BARS.length - 1, Math.max(0, Math.round(level * (BARS.length - 1))))])
    .join('')
}

export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/** Muse's own status words ("is working", "is responding") as a short head line. */
export function statusLine(status: string): string {
  const text = status.trim()
  if (!text || text.toLowerCase() === 'online') return 'Thinking'
  if (/^is\s/i.test(text)) return `Muse ${text}`
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function screen(view: View): Screen {
  switch (view.phase) {
    case 'setup':
      return { head: 'Muse', body: 'Open Muse G2 on your phone and enter your bridge address.' }
    case 'idle':
      return { head: 'Muse · hold to talk', body: view.note ?? ' ' }
    case 'listening': {
      const how = view.mode === 'hold' ? 'release to send' : 'tap to send'
      return { head: clip(`● ${clock(view.seconds)} ${meter(view.levels)} · ${how}`, 60), body: 'Listening' }
    }
    case 'transcribing':
      return { head: 'Sending', body: ' ' }
    case 'heard':
      return { head: `Sending in ${view.left} · tap to cancel`, body: clip(view.text) }
    case 'thinking': {
      const body = view.text ? plain(view.text) : view.question
      return { head: clip(`${statusLine(view.status)} · tap to cancel`, 60), body: clip(body) }
    }
    case 'answer': {
      const body = plain(view.reply) || 'Muse sent no text.'
      const hint = view.partial ? 'cut off' : hasMore(body) ? '▼ swipe for more' : 'hold to talk'
      return { head: `Muse · ${hint}`, body: clip(body) }
    }
    case 'error':
      return { head: 'Problem · hold to retry', body: clip(view.message) }
  }
}

/** What a tap does in each phase. */
export function tapAction(phase: View['phase']): 'record' | 'send' | 'cancel' | 'none' {
  switch (phase) {
    case 'listening':
      return 'send'
    case 'heard':
    case 'thinking':
      return 'cancel'
    case 'transcribing':
    case 'setup':
      return 'none'
    default:
      return 'record'
  }
}

/** A hold starts a recording only from a resting screen. */
export function canRecord(phase: View['phase']): boolean {
  return phase === 'idle' || phase === 'answer' || phase === 'error'
}
