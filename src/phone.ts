// The page shown in the Even app on the phone: settings, a typed question, and the last exchange.

import type { BridgeConfig } from './api'

type StatusKind = 'idle' | 'ok' | 'busy' | 'error'

export type PhoneHandlers = {
  onSave(config: BridgeConfig): void
  onSend(text: string): void
  onNewChat(): void
}

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw new Error(`missing #${id} in index.html`)
  return found as T
}

export function mountPhone(config: BridgeConfig, handlers: PhoneHandlers) {
  const url = el<HTMLInputElement>('bridge-url')
  const token = el<HTMLInputElement>('bridge-token')
  const question = el<HTMLTextAreaElement>('question')
  const send = el<HTMLButtonElement>('send')
  const status = el<HTMLDivElement>('status')
  const log = el<HTMLDivElement>('log')

  url.value = config.url
  token.value = config.token

  el<HTMLButtonElement>('save').addEventListener('click', () => {
    handlers.onSave({ url: url.value, token: token.value.trim() })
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
    setLog(text: string) {
      log.textContent = text
    },
  }
}
