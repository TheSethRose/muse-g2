// Client for the Muse G2 bridge (bridge/muse_g2_bridge.py).

export type BridgeConfig = { url: string; token: string }

export class BridgeFailure extends Error {}

/** Trims the address to an origin-style base with no trailing slash; '' if it is not https. */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:') return ''
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export function isConfigured(config: BridgeConfig): boolean {
  return Boolean(config.url && config.token)
}

async function call<T>(
  config: BridgeConfig,
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch(config.url + path, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${config.token}` },
      signal: controller.signal,
    })
  } catch {
    throw new BridgeFailure(
      controller.signal.aborted ? 'The bridge took too long.' : 'Cannot reach the bridge.',
    )
  } finally {
    clearTimeout(timer)
  }
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    // A proxy error page is not JSON; the status below still says what happened.
  }
  if (!response.ok) {
    const message = (payload as { error?: unknown } | null)?.error
    throw new BridgeFailure(typeof message === 'string' ? message : `The bridge answered ${response.status}.`)
  }
  return payload as T
}

export type Status = { ok: boolean; muse_name: string | null; voice: boolean }

export function status(config: BridgeConfig): Promise<Status> {
  return call<Status>(config, '/v1/status', { method: 'GET' }, 15_000)
}

export async function transcribe(config: BridgeConfig, wav: Uint8Array): Promise<string> {
  const result = await call<{ text?: string }>(
    config,
    '/v1/transcribe',
    { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav as BodyInit },
    75_000,
  )
  return (result.text ?? '').trim()
}

export type Answer = { reply: string; partial: boolean }

export function ask(config: BridgeConfig, text: string): Promise<Answer> {
  // The bridge waits up to 90 s for Muse by default; leave room for it to say so itself.
  return call<Answer>(
    config,
    '/v1/ask',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) },
    130_000,
  )
}

export type StreamEvent =
  | { type: 'status'; text: string }
  | { type: 'delta'; text: string }

export class Cancelled extends Error {}

// The bridge sends a ping every 5 s while Muse works; this long with nothing means the link died.
const STREAM_QUIET_MS = 30_000

/** Splits a server-sent-events buffer into its complete JSON records and the unfinished tail. */
export function sseRecords(buffer: string): { records: unknown[]; rest: string } {
  const blocks = buffer.split('\n\n')
  const rest = blocks.pop() ?? ''
  const records: unknown[] = []
  for (const block of blocks) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!data) continue
    try {
      records.push(JSON.parse(data))
    } catch {
      // A broken record is skipped; the final answer still arrives in "done".
    }
  }
  return { records, rest }
}

/**
 * Asks Muse and reports its status and text as they arrive. Resolves with the
 * final answer. Aborting `signal` rejects with Cancelled.
 */
export async function askStream(
  config: BridgeConfig,
  text: string,
  onEvent: (event: StreamEvent) => void,
  signal: AbortSignal,
): Promise<Answer> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort)
  let quiet: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const touch = () => {
    clearTimeout(quiet)
    quiet = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, STREAM_QUIET_MS)
  }
  try {
    touch()
    let response: Response
    try {
      response = await fetch(config.url + '/v1/ask/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      })
    } catch {
      if (signal.aborted) throw new Cancelled()
      throw new BridgeFailure(timedOut ? 'The bridge took too long.' : 'Cannot reach the bridge.')
    }
    if (!response.ok || !response.body) {
      let message: unknown
      try {
        message = ((await response.json()) as { error?: unknown }).error
      } catch {
        message = undefined
      }
      throw new BridgeFailure(typeof message === 'string' ? message : `The bridge answered ${response.status}.`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch {
        if (signal.aborted) throw new Cancelled()
        throw new BridgeFailure(timedOut ? 'The bridge went quiet.' : 'The connection to the bridge dropped.')
      }
      if (chunk.done) break
      touch()
      buffer += decoder.decode(chunk.value, { stream: true })
      const parsed = sseRecords(buffer)
      buffer = parsed.rest
      for (const record of parsed.records) {
        const event = record as { type?: string; text?: unknown; reply?: unknown; partial?: unknown; error?: unknown }
        if (event.type === 'done') {
          return { reply: typeof event.reply === 'string' ? event.reply : '', partial: Boolean(event.partial) }
        }
        if (event.type === 'error') {
          throw new BridgeFailure(typeof event.error === 'string' ? event.error : 'Muse did not answer.')
        }
        if ((event.type === 'status' || event.type === 'delta') && typeof event.text === 'string') {
          onEvent({ type: event.type, text: event.text })
        }
      }
    }
    throw new BridgeFailure('The bridge closed before Muse finished.')
  } finally {
    clearTimeout(quiet)
    signal.removeEventListener('abort', abort)
  }
}

export async function newChat(config: BridgeConfig): Promise<void> {
  await call<unknown>(
    config,
    '/v1/new',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    15_000,
  )
}
