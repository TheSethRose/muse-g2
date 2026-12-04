// The glasses menu (tap, then hold): quick asks set on the phone, follow-ups
// for the answer on screen, and New chat.

export type QuickAsk = { label: string; prompt: string }

export type MenuEntry =
  | { id: number; label: string; kind: 'ask'; prompt: string }
  | { id: number; label: string; kind: 'new-chat' }

export const MAX_QUICK_ASKS = 5
// The firmware limit for one menu label is 32 UTF-8 bytes.
export const MAX_LABEL_BYTES = 32
export const MENU_NEW_CHAT = 20
const FIRST_FOLLOW_UP = 1
const FIRST_QUICK_ASK = 11

export const DEFAULT_QUICK_ASKS = [
  'Brief me | Brief me on today: my calendar, the weather and anything I should know.',
  'Next event | What is my next calendar event?',
  'Workout | What is my workout today?',
].join('\n')

const FOLLOW_UPS: QuickAsk[] = [
  { label: 'Tell me more', prompt: 'Tell me more about that.' },
  { label: 'Shorter', prompt: 'Say that again in one short sentence.' },
  { label: 'Save to my notes', prompt: 'Save your last answer to my notes.' },
]

export function clipBytes(text: string, maxBytes = MAX_LABEL_BYTES): string {
  const encoder = new TextEncoder()
  let out = ''
  for (const char of Array.from(text)) {
    if (encoder.encode(out + char).length > maxBytes) break
    out += char
  }
  return out.trimEnd()
}

/** One quick ask per line, as "Label | what to ask". A line with no bar is both. */
export function parseQuickAsks(text: string): QuickAsk[] {
  const asks: QuickAsk[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const bar = line.indexOf('|')
    const prompt = (bar === -1 ? line : line.slice(bar + 1)).trim()
    const label = clipBytes((bar === -1 ? line : line.slice(0, bar)).trim() || prompt)
    if (!prompt || !label) continue
    asks.push({ label, prompt })
    if (asks.length === MAX_QUICK_ASKS) break
  }
  return asks
}

/** Follow-ups come first and only once there is an answer to follow up on. */
export function buildMenu(quickAsks: QuickAsk[], hasAnswer: boolean): MenuEntry[] {
  const entries: MenuEntry[] = []
  if (hasAnswer) {
    FOLLOW_UPS.forEach((ask, i) => entries.push({ id: FIRST_FOLLOW_UP + i, kind: 'ask', ...ask }))
  }
  quickAsks
    .slice(0, MAX_QUICK_ASKS)
    .forEach((ask, i) => entries.push({ id: FIRST_QUICK_ASK + i, kind: 'ask', ...ask }))
  entries.push({ id: MENU_NEW_CHAT, kind: 'new-chat', label: 'New chat' })
  return entries
}
