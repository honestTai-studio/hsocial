import type { AgentPlan, AgentPlanEntry } from '../types'

export type StepSegmentStatus = 'completed' | 'in_progress' | 'pending'

export interface PlanSummary {
  done: number
  inProgress: number
  total: number
  /** Active step number (e.g. 3 when 2 are done and #3 is in progress) or done count when idle. */
  displayCount: number
  currentLabel: string | null
  statuses: StepSegmentStatus[]
}

export function summarizePlan(plan: Pick<AgentPlan, 'entries'> | null | undefined): PlanSummary | null {
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length === 0) return null
  const entries = plan.entries
  let done = 0
  let inProgress = 0
  let currentLabel: string | null = null
  const statuses: StepSegmentStatus[] = []
  for (const e of entries) {
    if (e.status === 'completed') {
      done++
      statuses.push('completed')
    } else if (e.status === 'in_progress') {
      inProgress++
      if (!currentLabel) currentLabel = e.content
      statuses.push('in_progress')
    } else {
      statuses.push('pending')
    }
  }
  const total = entries.length
  const displayCount = inProgress > 0 ? Math.min(total, done + inProgress) : done
  return { done, inProgress, total, displayCount, currentLabel, statuses }
}

export function StepProgressRing({
  entries,
  statuses: rawStatuses,
  size = 16,
  strokeWidth = 2.4,
  dark = false,
  running = false,
  className = '',
}: {
  entries?: readonly Pick<AgentPlanEntry, 'status'>[]
  statuses?: readonly StepSegmentStatus[]
  size?: number
  strokeWidth?: number
  dark?: boolean
  running?: boolean
  className?: string
}) {
  const list: StepSegmentStatus[] =
    rawStatuses && rawStatuses.length > 0
      ? [...rawStatuses]
      : (entries ?? []).map((e) => (e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending'))

  const total = list.length
  if (total === 0) return null

  // Order segments cleanly around the ring: completed first, then in_progress, then pending
  // (matching the visual progression in the Dynamic Island segmented ring).
  const ordered: StepSegmentStatus[] = [
    ...list.filter((s) => s === 'completed'),
    ...list.filter((s) => s === 'in_progress'),
    ...list.filter((s) => s === 'pending'),
  ]

  // Cap visual segments at 12 for crisp legibility on small rings.
  const segCount = Math.min(ordered.length, 12)
  const segments: StepSegmentStatus[] =
    ordered.length <= segCount
      ? ordered
      : Array.from({ length: segCount }, (_, idx) => {
          const start = Math.floor((idx * ordered.length) / segCount)
          const end = Math.max(start + 1, Math.floor(((idx + 1) * ordered.length) / segCount))
          const slice = ordered.slice(start, end)
          if (slice.every((s) => s === 'completed')) return 'completed'
          if (slice.some((s) => s === 'in_progress')) return 'in_progress'
          if (slice.some((s) => s === 'completed')) return 'in_progress'
          return 'pending'
        })

  const r = (size - strokeWidth) / 2
  const cx = size / 2
  const cy = size / 2
  const circumference = 2 * Math.PI * r
  const gap = segCount === 1 ? 0 : Math.min(3.4, Math.max(1.8, circumference / (segCount * 4.2)))
  const segLen = Math.max(1.2, circumference / segCount - gap)

  const colorFor = (status: StepSegmentStatus) => {
    if (status === 'completed') return dark ? '#34d399' : 'var(--success)'
    if (status === 'in_progress') return dark ? '#ff6b35' : 'var(--fox, #f97316)'
    return dark ? 'rgba(255, 255, 255, 0.22)' : 'color-mix(in srgb, var(--text-tertiary) 28%, transparent)'
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      className={`shrink-0 ${className}`}
      style={{ transform: 'rotate(-90deg)' }}
    >
      {segments.map((status, idx) => {
        const offset = -(idx * (circumference / segCount) + gap / 2)
        return (
          <circle
            key={idx}
            cx={cx}
            cy={cy}
            r={r}
            fill="none"
            stroke={colorFor(status)}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={`${segLen} ${circumference}`}
            strokeDashoffset={offset}
            className={running && status === 'in_progress' ? 'ks-ring-pulse' : undefined}
          />
        )
      })}
    </svg>
  )
}
