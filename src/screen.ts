// What the glasses show in each phase, as pure text. One full-screen text
// container holds it; text longer than the screen scrolls with a swipe.

export type View =
  | { phase: 'setup' }
  | { phase: 'idle' }
  | { phase: 'listening' }
  | { phase: 'transcribing' }
  | { phase: 'thinking'; question: string }
  | { phase: 'answer'; reply: string }
  | { phase: 'error'; message: string }

// textContainerUpgrade accepts 2,000 characters; createStartUpPageContainer 1,000.
export const MAX_SCREEN_CHARS = 1900
const CUT_MARK = ' …'

export function clip(text: string, max = MAX_SCREEN_CHARS): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return chars.slice(0, max - CUT_MARK.length).join('').trimEnd() + CUT_MARK
}

export function screenText(view: View): string {
  switch (view.phase) {
    case 'setup':
      return 'Open Muse G2 on your phone and enter your bridge address.'
    case 'idle':
      return 'Tap to talk'
    case 'listening':
      return 'Listening\n\nTap to send'
    case 'transcribing':
      return 'Sending'
    case 'thinking':
      return clip(`${view.question}\n\nThinking`)
    case 'answer':
      return clip(view.reply || 'Muse sent no text.')
    case 'error':
      return clip(`${view.message}\n\nTap to try again`)
  }
}

/** A tap starts a recording from every phase except the ones that are busy. */
export function tapAction(phase: View['phase']): 'record' | 'send' | 'none' {
  if (phase === 'listening') return 'send'
  if (phase === 'transcribing' || phase === 'thinking' || phase === 'setup') return 'none'
  return 'record'
}
