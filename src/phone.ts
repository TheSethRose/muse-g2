// The page shown in the Even app on the phone: a typed question, recent
// exchanges, and the settings the glasses have no room for.

import type { BridgeConfig } from './api'
import type { Exchange } from './history'

type StatusKind = 'idle' | 'ok' | 'busy' | 'error'

export type Preferences = { quickAsks: string; sendDelay: number }

export type PhoneHandlers = {
  onSave(config: BridgeConfig): void
  onSend(text: string): void
  onNewChat(): void
  onPreferences(preferences: Preferences): void
}

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw new Error(`missing #${id} in index.html`)
  return found as T
}

export function mountPhone(config: BridgeConfig, preferences: Preferences, handlers: PhoneHandlers) {
  const url = el<HTMLInputElement>('bridge-url')
  const token = el<HTMLInputElement>('bridge-token')
  const question = el<HTMLTextAreaElement>('question')
  const send = el<HTMLButtonElement>('send')
  const status = el<HTMLDivElement>('status')
  const live = el<HTMLDivElement>('live')
  const history = el<HTMLDivElement>('history')
  const quickAsks = el<HTMLTextAreaElement>('quick-asks')
  const sendDelay = el<HTMLSelectElement>('send-delay')

  url.value = config.url
  token.value = config.token
  quickAsks.value = preferences.quickAsks
  sendDelay.value = String(preferences.sendDelay)

  el<HTMLButtonElement>('save').addEventListener('click', () => {
    handlers.onSave({ url: url.value, token: token.value.trim() })
  })
  el<HTMLButtonElement>('save-preferences').addEventListener('click', () => {
    handlers.onPreferences({ quickAsks: quickAsks.value, sendDelay: Number(sendDelay.value) })
  })
  send.addEventListener('click', () => {
    const text = question.value.trim()
    if (!text) return
    question.value = ''
    handlers.onSend(text)
  })
  el<HTMLButtonElement>('new-chat').addEventListener('click', () => handlers.onNewChat())

  return {
    setStatus(kind: StatusKind, text: string) {
      status.dataset.kind = kind
      status.textContent = text
    },
    setBusy(busy: boolean) {
      send.disabled = busy
    },
    setUrl(value: string) {
      url.value = value
    },
    /** The exchange in progress; empty hides it. */
    setLive(text: string) {
      live.textContent = text
    },
    setHistory(items: Exchange[]) {
      history.replaceChildren(
        ...[...items].reverse().map((item) => {
          const row = document.createElement('article')
          const asked = document.createElement('h2')
          asked.textContent = item.question
          const reply = document.createElement('p')
          reply.textContent = item.reply
          row.append(asked, reply)
          return row
        }),
      )
    },
  }
}
