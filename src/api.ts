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

export async function newChat(config: BridgeConfig): Promise<void> {
  await call<unknown>(
    config,
    '/v1/new',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    15_000,
  )
}
