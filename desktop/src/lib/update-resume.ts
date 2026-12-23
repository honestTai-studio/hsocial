// What the window would lose when an update restarts the app: the open session and
// unsent drafts. Kept in localStorage only across that restart, removed on launch.
const KEY = 'hsocial:update-resume'
const DRAFT = 'hsocial:draft:'
const VIEW = 'hsocial:resume-view'
const MAX_AGE_MS = 60 * 60_000

export interface UpdateView { hostId: string; sessionId: string }

export function keepForUpdate(fromVersion: string, tasks: number, view: UpdateView | null, now = Date.now()) {
  try {
    const drafts: Record<string, string> = {}
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i)
      if (key?.startsWith(DRAFT)) drafts[key] = sessionStorage.getItem(key) || ''
    }
    localStorage.setItem(KEY, JSON.stringify({ at: now, fromVersion, tasks, view, drafts }))
  } catch {}
}

export function forgetUpdate() {
  try { localStorage.removeItem(KEY) } catch {}
}

/** Runs before the first render, so the composer finds its draft. */
export function restoreAfterUpdate(now = Date.now()): { fromVersion: string; tasks: number } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null')
    localStorage.removeItem(KEY)
    if (!saved || typeof saved.fromVersion !== 'string') return null
    // Drafts are the user's text: they come back however long the restart took.
    for (const [key, value] of Object.entries(saved.drafts || {})) {
      if (key.startsWith(DRAFT) && typeof value === 'string' && !sessionStorage.getItem(key)) sessionStorage.setItem(key, value)
    }
    if (now - saved.at > MAX_AGE_MS) return null
    if (saved.view) sessionStorage.setItem(VIEW, JSON.stringify(saved.view))
    return { fromVersion: saved.fromVersion, tasks: Number(saved.tasks) || 0 }
  } catch { return null }
}
