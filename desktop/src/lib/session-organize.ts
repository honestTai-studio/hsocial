import type { AcpSessionSummary } from '../types'

export type SessionViewFilter = 'active' | 'running' | 'archived'
export type TimeBucketKey = 'today' | 'yesterday' | 'week' | 'older'

export interface SessionTreeNode {
  session: AcpSessionSummary
  children: SessionTreeNode[]
  descendantCount: number
}

export interface TimeBucketGroup<T> {
  key: TimeBucketKey
  items: T[]
}

export const DEFAULT_VISIBLE_PER_PROJECT = 5

/**
 * Classifies an ISO timestamp into local calendar buckets:
 * today, yesterday, past 7 days, or older.
 */
export function getTimeBucket(iso: string | undefined | null, now = new Date()): TimeBucketKey {
  if (!iso) return 'older'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return 'older'
  const d = new Date(ts)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfItem = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const dayDiff = Math.floor((startOfToday - startOfItem) / 86_400_000)
  if (dayDiff <= 0) return 'today'
  if (dayDiff === 1) return 'yesterday'
  if (dayDiff < 7) return 'week'
  return 'older'
}

export function timeBucketLabel(key: TimeBucketKey, isEn: boolean): string {
  switch (key) {
    case 'today':
      return isEn ? 'Today' : '今天'
    case 'yesterday':
      return isEn ? 'Yesterday' : '昨天'
    case 'week':
      return isEn ? 'Past 7 days' : '近 7 天'
    case 'older':
      return isEn ? 'Earlier' : '更早'
  }
}

export function matchesSessionQuery(
  session: AcpSessionSummary,
  rawQuery: string,
  extraHaystack = '',
): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const tokens = q.split(/\s+/).filter(Boolean)
  const hay = [
    session.title || '',
    session.projectName || '',
    session.delegateRole || '',
    session.agentId || '',
    session.modelId || '',
    extraHaystack || '',
  ]
    .join(' ')
    .toLowerCase()
  return tokens.every((tok) => hay.includes(tok))
}

/**
 * Organizes a flat session list into a parent-child forest while preserving
 * newest-first order at every level and safely promoting cycles/orphans to roots.
 */
export function buildSessionTree(list: readonly AcpSessionSummary[]): SessionTreeNode[] {
  const byId = new Map<string, AcpSessionSummary>()
  for (const s of list) byId.set(s.id, s)

  const childrenMap = new Map<string, AcpSessionSummary[]>()
  const roots: AcpSessionSummary[] = []
  for (const s of list) {
    const pid = s.parentSessionId
    if (pid && pid !== s.id && byId.has(pid)) {
      const arr = childrenMap.get(pid) ?? []
      arr.push(s)
      childrenMap.set(pid, arr)
    } else {
      roots.push(s)
    }
  }

  const visited = new Set<string>()
  const build = (session: AcpSessionSummary, depth: number): SessionTreeNode => {
    visited.add(session.id)
    const rawChildren = depth < 5 ? childrenMap.get(session.id) ?? [] : []
    const children: SessionTreeNode[] = []
    let descendantCount = 0
    for (const child of rawChildren) {
      if (visited.has(child.id)) continue
      const node = build(child, depth + 1)
      children.push(node)
      descendantCount += 1 + node.descendantCount
    }
    return { session, children, descendantCount }
  }

  const result: SessionTreeNode[] = []
  for (const r of roots) {
    if (!visited.has(r.id)) result.push(build(r, 0))
  }
  for (const s of list) {
    if (!visited.has(s.id)) result.push(build(s, 0))
  }
  return result
}

export function treeNodeContains(
  node: SessionTreeNode,
  predicate: (session: AcpSessionSummary) => boolean,
): boolean {
  if (predicate(node.session)) return true
  return node.children.some((child) => treeNodeContains(child, predicate))
}

export function treeHasMatchingDescendant(
  node: SessionTreeNode,
  predicate: (session: AcpSessionSummary) => boolean,
): boolean {
  return node.children.some((child) => treeNodeContains(child, predicate))
}

/**
 * Slices root session nodes for compact project display while always keeping
 * running, attention-requiring, or currently selected threads visible.
 */
export function sliceVisibleRoots(
  roots: readonly SessionTreeNode[],
  opts: {
    limit?: number
    expanded?: boolean
    runningIds?: ReadonlySet<string>
    selectedId?: string | null
  } = {},
): { visible: SessionTreeNode[]; hiddenCount: number } {
  const limit = Math.max(1, opts.limit ?? DEFAULT_VISIBLE_PER_PROJECT)
  if (opts.expanded || roots.length <= limit) {
    return { visible: [...roots], hiddenCount: 0 }
  }

  const isMustShow = (node: SessionTreeNode) =>
    treeNodeContains(
      node,
      (s) =>
        Boolean(opts.selectedId && s.id === opts.selectedId) ||
        Boolean(opts.runningIds?.has(s.id)) ||
        (s.pendingCount ?? 0) > 0,
    )

  const visible: SessionTreeNode[] = []
  const seen = new Set<string>()
  for (let i = 0; i < roots.length; i++) {
    const node = roots[i]
    if (i < limit || isMustShow(node)) {
      visible.push(node)
      seen.add(node.session.id)
    }
  }
  return { visible, hiddenCount: Math.max(0, roots.length - seen.size) }
}

/**
 * Groups items into local-date buckets in chronological order (today -> older).
 */
export function groupByTimeBucket<T>(
  items: readonly T[],
  getTimestamp: (item: T) => string | undefined | null,
  now = new Date(),
): TimeBucketGroup<T>[] {
  const order: TimeBucketKey[] = ['today', 'yesterday', 'week', 'older']
  const buckets = new Map<TimeBucketKey, T[]>()
  for (const item of items) {
    const key = getTimeBucket(getTimestamp(item), now)
    const arr = buckets.get(key) ?? []
    arr.push(item)
    buckets.set(key, arr)
  }
  const out: TimeBucketGroup<T>[] = []
  for (const key of order) {
    const arr = buckets.get(key)
    if (arr && arr.length > 0) out.push({ key, items: arr })
  }
  return out
}
