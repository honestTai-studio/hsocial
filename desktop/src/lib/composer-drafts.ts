import type { PromptAttachment } from '../types'

export function draftKey(hostId: string, kind: 'project' | 'session', id?: string | null) {
  return `hsocial:draft:${JSON.stringify([hostId, kind, id ?? null])}`
}

type Receipt = { id: string; settings: string }
interface Draft {
  text: string
  attachments: PromptAttachment[]
  retry?: Receipt
}

// Drafts stay in the current tab (and cross an update restart, see update-resume.ts). File data, preview URLs and absolute paths
// never belong in web storage. The receiver verifies the inbox IDs on send.
export function readDraft(key: string, hostId: string): Draft {
  try {
    const data = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof data?.text === 'string' && Array.isArray(data.attachments) && data.attachments.length <= 6 &&
        data.attachments.every((a: PromptAttachment) => a?.hostId === hostId && typeof a.id === 'string' &&
          typeof a.name === 'string' && typeof a.mime === 'string' && Number.isSafeInteger(a.size))) {
      const attachments = data.attachments.map(({ id, name, mime, size }: PromptAttachment) => ({ id, name, mime, size, hostId }))
      const retry = typeof data.retry?.id === 'string' && typeof data.retry.settings === 'string' ? data.retry : undefined
      return { text: data.text, attachments, retry }
    }
  } catch {}
  return { text: '', attachments: [] }
}

export function saveDraft(key: string, { text, attachments, retry }: Draft) {
  try {
    if (!text && !attachments.length) return sessionStorage.removeItem(key)
    const files = attachments.map(({ id, name, mime, size, hostId }) => ({ id, name, mime, size, hostId }))
    sessionStorage.setItem(key, JSON.stringify({ text, attachments: files, retry }))
  } catch {
    // Full or disabled storage should not prevent composing or sending.
    try { sessionStorage.removeItem(key) } catch {}
  }
}

export function clearAcceptedDraft(key: string, requestId: string) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (saved?.retry?.id === requestId) sessionStorage.removeItem(key)
  } catch {}
}
