import type { SessionArtifact } from '../types'
import { resolveChatFileTarget } from './file-preview-utils.ts'

export type ChatArtifact = SessionArtifact & { target: string }

/** All blocks of a turn share one file list. Publish times come from the same host as
 * the messages, including when a peer is running the session. */
export function indexTurnArtifacts(
  blocks: readonly ({ kind: 'steps' } | { kind: 'single'; entry: { kind: string; at: string } })[],
  artifacts: readonly ChatArtifact[],
) {
  const turns: { start: number; end: number; files: ChatArtifact[] }[] = []
  const byBlock = blocks.map((block, index) => {
    const user = block.kind === 'single' && block.entry.kind === 'user' ? block.entry : null
    if (user || !turns.length) turns.push({ start: user ? Date.parse(user.at) || 0 : 0, end: index, files: [] })
    const turn = turns[turns.length - 1]
    turn.end = index
    return turn
  })
  turns.reverse()
  for (const file of artifacts) {
    // A republish replaces the file in place, but both the original and latest request can open it.
    const latest = turns.find((turn) => turn.start <= file.updatedAt)
    latest?.files.unshift(file)
    if (latest && file.createdAt < latest.start) {
      turns.find((turn) => turn.start <= file.createdAt)?.files.unshift(file)
    }
  }
  return byBlock
}

/** A published file can be named by a relative path, an absolute link or its preview target.
 * Always open it through the target authorized for this device. */
export function publishedFile(
  ref: string, files: readonly ChatArtifact[], project: { id: string; path?: string | null } | null, sessionId: string,
) {
  if (!files.length) return undefined
  const key = (path: string) => {
    const resolved = resolveChatFileTarget(path, project, sessionId)
    return resolved.mode === 'preview' ? resolved.target : `project-files/${resolved.projectId}/${resolved.relPath}`
  }
  const target = key(ref)
  return files.find((file) => target === file.target ||
    (file.projectId ?? null) === (project?.id ?? null) && target === key(file.relPath))
}
