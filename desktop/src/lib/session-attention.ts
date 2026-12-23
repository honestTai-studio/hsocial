// "需要你" (needs you): which sessions wait on the user, across every device.
// Summaries carry only counts and flags, never the command or the error text.

export type AttentionKind = 'question' | 'approval' | 'reply' | 'error'

export interface AttentionFields {
  /** Pending approvals + questions the viewer can act on. */
  pendingCount: number
  questionCount: number
  /** The last thing that happened in the session was an error. */
  failed: boolean
}

interface EntryLike {
  kind: string
  status?: string
  localOnly?: boolean
}

/** From a full session update. Approvals marked localOnly can't be handled from another device. */
export function attentionFromEntries(entries: readonly EntryLike[] | null | undefined, remote = false): AttentionFields {
  const list = Array.isArray(entries) ? entries : []
  const waiting = list.filter((e) => e.status === 'pending')
  const questionCount = waiting.filter((e) => e.kind === 'question').length
  const approvals = waiting.filter((e) => e.kind === 'permission' && !(remote && e.localOnly)).length
  return { pendingCount: approvals + questionCount, questionCount, failed: list[list.length - 1]?.kind === 'error' }
}

/** From a paired device's digest. Older versions don't send questionCount / failed. */
export function attentionFromDigest(digest: Record<string, unknown>): AttentionFields {
  const questionCount = typeof digest.questionCount === 'number' ? digest.questionCount : 0
  const approvals = Array.isArray(digest.pending) ? digest.pending.length : 0
  return { pendingCount: approvals + questionCount, questionCount, failed: digest.failed === true }
}

export const ERROR_ATTENTION_MS = 24 * 60 * 60 * 1000

export interface AttentionCandidate {
  key: string
  online: boolean
  running: boolean
  updatedAt: string
  parentSessionId?: string | null
  pendingCount?: number
  questionCount?: number
  failed?: boolean
  /** The turn ended with the agent asking something in plain text. */
  awaitingReply?: boolean
}

/**
 * Questions and approvals stay until they are handled. Errors are news: they leave once the
 * session has been opened, or after a day. A failed subtask is its parent agent's business.
 */
export function attentionKind(
  c: AttentionCandidate,
  seenErrors: Record<string, string> = {},
  now = Date.now(),
): AttentionKind | null {
  if (!c.online) return null
  if (c.questionCount) return 'question'
  if (c.pendingCount) return 'approval'
  if (c.running || c.parentSessionId) return null
  if (c.awaitingReply) return 'reply'
  if (!c.failed) return null
  if ((seenErrors[c.key] ?? '') >= c.updatedAt) return null
  return now - Date.parse(c.updatedAt) < ERROR_ATTENTION_MS ? 'error' : null
}

/** A device that was unpaired since last time falls back to this one. */
export function resolveScopeHost(selectedHostId: string, peerHostIds: readonly string[]): string {
  return peerHostIds.includes(selectedHostId) ? selectedHostId : 'local'
}

export interface NeedsYouItem {
  key: string
  hostId: string
  hostName: string
  sessionId: string
  agentId: string
  title: string
  kind: AttentionKind
  updatedAt: string
  projectName?: string | null
}

interface SessionLike extends Omit<AttentionCandidate, 'key' | 'online' | 'running'> {
  id: string
  title: string
  agentId: string
  projectName?: string | null
}

export interface AttentionDevice {
  hostId: string
  name: string
  online: boolean
  sessions: readonly SessionLike[]
  running: ReadonlySet<string>
}

/** The one list behind the sidebar's "Needs you" group and the Dynamic Island. Newest first. */
export function collectNeeds(
  devices: readonly AttentionDevice[],
  seenErrors: Record<string, string> = {},
  replies: Record<string, unknown> = {},
  now = Date.now(),
): NeedsYouItem[] {
  return devices
    .flatMap((d) =>
      d.sessions.flatMap((s) => {
        const key = `${d.hostId}:${s.id}`
        const running = d.online && d.running.has(s.id)
        const kind = attentionKind({ ...s, key, online: d.online, running, awaitingReply: key in replies }, seenErrors, now)
        if (!kind) return []
        return [{ key, kind, hostId: d.hostId, hostName: d.name, sessionId: s.id, agentId: s.agentId, title: s.title, updatedAt: s.updatedAt, projectName: s.projectName }]
      }),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
