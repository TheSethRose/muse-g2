// The recent exchanges, kept on the phone so the last answer survives a restart.

export type Exchange = { question: string; reply: string; at: number }

export const MAX_HISTORY = 20
// Storage holds one string; keep each answer small enough that 20 of them stay light.
const MAX_STORED_CHARS = 4000

export function addExchange(history: Exchange[], exchange: Exchange): Exchange[] {
  const trimmed = { ...exchange, reply: exchange.reply.slice(0, MAX_STORED_CHARS) }
  return [...history, trimmed].slice(-MAX_HISTORY)
}

export function parseHistory(raw: string | null | undefined): Exchange[] {
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value
      .filter(
        (item): item is Exchange =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as Exchange).question === 'string' &&
          typeof (item as Exchange).reply === 'string' &&
          typeof (item as Exchange).at === 'number',
      )
      .slice(-MAX_HISTORY)
  } catch {
    return []
  }
}
