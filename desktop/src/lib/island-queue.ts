// What the Dynamic Island shows, and in which order. Pure data: the App feeds it, the HUD draws it.
import type { NeedsYouItem } from './session-attention'

export type IslandKind = 'approval' | 'question' | 'reply' | 'drive' | 'error' | 'done'

interface ItemBase {
  /** Changes whenever there is something new to look at, so the HUD opens for it once. */
  id: string
  sessionId: string
  hostId: string
  agentId: string
  agentName: string
  /** Session title · device · project */
  where: string
}

export type IslandItem = ItemBase &
  (
    | {
        kind: 'approval'
        permissionId: string
        command: string
        /** false = the command can't be shown in full (or inline approval is off): open the session instead. */
        inline: boolean
      }
    | {
        kind: 'question'
        prompt: string
        /** Present only when one tap can answer it. */
        choice?: { questionId: string; fieldId: string; options: { value: string | boolean; label: string }[] }
        secret: boolean
      }
    | { kind: 'reply' | 'error' | 'done'; text: string; isSchedule?: boolean; tab?: 'schedules'; scheduleKey?: string }
    | { kind: 'drive'; window: string; held: boolean; silent?: boolean }
  )

export interface IslandRunPlan {
  done: number
  inProgress: number
  total: number
  displayCount: number
  currentLabel?: string | null
  statuses: Array<'completed' | 'in_progress' | 'pending'>
}

export interface IslandRun {
  key: string
  sessionId: string
  hostId: string
  agentId: string
  title: string
  where: string
  /** Unknown when the session was already running before the app started. */
  startedAt: number | null
  plan?: IslandRunPlan | null
  isSchedule?: boolean
  tab?: 'schedules'
  scheduleKey?: string
}

export interface IslandPayload {
  visible: boolean
  en: boolean
  items: IslandItem[]
  runs: IslandRun[]
  runningCount: number
  /** An action that didn't go through, shown on that card. */
  notice: { id: string; text: string } | null
}

export type IslandAction =
  | { type: 'allow' | 'reject'; item: IslandItem }
  | { type: 'answer'; item: IslandItem; value: string | boolean }
  | { type: 'take' | 'release' | 'stop'; item: IslandItem }
  | { type: 'focus'; sessionId: string; hostId: string; id?: string; tab?: 'schedules'; scheduleKey?: string; focusMain: true }

const ORDER: IslandKind[] = ['approval', 'question', 'reply', 'drive', 'error', 'done']
/** Counted in "N waiting", same as the sidebar's list. */
const WAITING: ReadonlySet<IslandKind> = new Set(['approval', 'question', 'reply', 'error'])

export const ISLAND_OPEN_MS: Record<IslandKind, number> = {
  approval: 8000,
  question: 8000,
  reply: 8000,
  drive: 3000,
  error: 8000,
  done: 5000,
}

export function sortIslandItems(items: IslandItem[]): IslandItem[] {
  return [...items].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
}

export function waitingCount(items: readonly IslandItem[]): number {
  return items.filter((i) => WAITING.has(i.kind)).length
}

const COMMAND_COLUMNS = 50
const COMMAND_LINES = 3

/** Approving on the island is only offered when every character of the command is visible there. */
export function commandFits(command: string): boolean {
  // Hidden or direction-changing characters can make a command read differently from what runs.
  if (/[\p{Cf}\p{Zl}\p{Zp}]|[^\P{Cc}\n\t]/u.test(command)) return false
  const lines = command.split('\n').reduce((n, line) => {
    let columns = 0
    for (const ch of line) columns += ch === '\t' ? 8 : ch.codePointAt(0)! > 0x10ff ? 2 : 1
    return n + Math.max(1, Math.ceil(columns / COMMAND_COLUMNS))
  }, 0)
  return lines <= COMMAND_LINES
}

interface EntryLike {
  id: string
  kind: string
  status?: string
  localOnly?: boolean
  command?: string
  text?: string
  title?: string
  message?: string
  questions?: {
    id: string
    prompt: string
    kind: string
    isSecret?: boolean
    options?: { id: string; label: string }[]
  }[]
}

export function firstLine(text: string | undefined): string {
  return (text || '').split('\n').map((l) => l.replace(/^[\s#>*-]+/, '').replace(/\*\*|`/g, '').trim()).find(Boolean)?.slice(0, 160) || ''
}

/** Turn one "Needs you" row plus its session entries into a card. Null when it was handled meanwhile. */
export function islandItemFor(
  need: NeedsYouItem,
  entries: readonly EntryLike[] | null,
  opts: { agentName: string; hostLabel: string; inlineApprovals: boolean; reply?: string; en?: boolean },
): IslandItem | null {
  const base: ItemBase = {
    id: `${need.key}:${need.kind}`,
    sessionId: need.sessionId,
    hostId: need.hostId,
    agentId: need.agentId,
    agentName: opts.agentName,
    where: [need.title, opts.hostLabel, need.projectName].filter(Boolean).join(' · '),
  }
  const list = entries || []
  if (need.kind === 'reply') return { ...base, kind: 'reply', id: `${base.id}:${need.updatedAt}`, text: opts.reply || '' }
  if (need.kind === 'error') {
    const last = list[list.length - 1]
    return {
      ...base,
      kind: 'error',
      id: `${base.id}:${need.updatedAt}`,
      text: (last?.kind === 'error' && firstLine(last.text)) || (opts.en ? 'The session failed' : '会话执行出错'),
    }
  }
  if (need.kind === 'approval') {
    const e = list.find((x) => x.kind === 'permission' && x.status === 'pending' && !(need.hostId !== 'local' && x.localOnly))
    if (!e) return null
    const command = e.command || ''
    return { ...base, kind: 'approval', id: `${need.key}:${e.id}`, permissionId: e.id, command, inline: opts.inlineApprovals && Boolean(command) && commandFits(command) }
  }
  const e = list.find((x) => x.kind === 'question' && x.status === 'pending')
  if (!e) return null
  const questions = e.questions || []
  const q = questions[0]
  const secret = questions.some((x) => x.isSecret)
  const options =
    q?.kind === 'boolean'
      ? [
          { value: true, label: opts.en ? 'Yes' : '是' },
          { value: false, label: opts.en ? 'No' : '否' },
        ]
      : q?.kind === 'single'
        ? (q.options || []).map((o) => ({ value: o.id, label: o.label }))
        : []
  const tappable = questions.length === 1 && !secret && options.length > 0 && options.length <= 4
  return {
    ...base,
    kind: 'question',
    id: `${need.key}:${e.id}`,
    prompt: secret ? '' : q?.prompt || e.message || e.title || '',
    secret,
    ...(tappable && { choice: { questionId: e.id, fieldId: q.id, options } }),
  }
}
