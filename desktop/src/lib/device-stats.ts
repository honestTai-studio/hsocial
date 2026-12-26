import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SystemStats } from '../types'
import { workspaceRpc } from './execution'
import { appendStatsHistory, type StatsHistoryPoint } from './memory-format'

export {
  appendStatsHistory,
  buildMemorySnapshotMarkdown,
  computeMetricStats,
  formatMemoryCompactPair,
  formatMemoryMB,
  formatUptimeBrief,
  memorySegmentsFromBreakdown,
  resolveMemoryTone,
  type MemorySegment,
  type StatsHistoryPoint,
} from './memory-format'

/** Live CPU, memory and disk of one device: this one ('local') or a paired computer. */
export function fetchDeviceStats(hostId: string, opts?: { detailed?: boolean }): Promise<SystemStats> {
  return workspaceRpc<SystemStats>(hostId, 'system.stats', opts?.detailed ? { detailed: true } : {})
}

// --- Shared lightweight store so TopBar, Sidebar, Devices & Popover never double-poll ---
const statsStore = new Map<string, SystemStats>()
const historyStore = new Map<string, StatsHistoryPoint[]>()
const inflightBasic = new Map<string, Promise<SystemStats | null>>()
const inflightDetailed = new Map<string, Promise<SystemStats | null>>()
const listeners = new Set<() => void>()

interface DemandEntry {
  hosts: Set<string>
  intervalMs: number
}
const activeDemands = new Set<DemandEntry>()
const hostTimers = new Map<string, { intervalMs: number; timer: number }>()
let visibilityWired = false

function notifyListeners() {
  for (const fn of listeners) fn()
}

function commitSample(hostId: string, incoming: SystemStats, isDetailed: boolean) {
  const prev = statsStore.get(hostId)
  // Keep recent detailed breakdown intact when a lightweight background poll lands between detailed ticks.
  const keepRecentDetailed =
    !isDetailed &&
    prev &&
    prev.hsocialMemory &&
    (incoming.sampledAt ?? Date.now()) - (prev.sampledAt ?? 0) < 12_000
  const merged: SystemStats = keepRecentDetailed
    ? {
        ...prev,
        ...incoming,
        hsocialMemory: prev.hsocialMemory,
        runtime: prev.runtime,
        topProcesses: prev.topProcesses,
      }
    : incoming
  statsStore.set(hostId, merged)
  const prevHist = historyStore.get(hostId) ?? []
  historyStore.set(hostId, appendStatsHistory(prevHist, merged, 40))
  notifyListeners()
}

function pollOneBasic(hostId: string): Promise<SystemStats | null> {
  const existing = inflightBasic.get(hostId)
  if (existing) return existing
  const task = fetchDeviceStats(hostId)
    .then((s) => {
      if (s) commitSample(hostId, s, false)
      return s
    })
    .catch(() => null)
    .finally(() => {
      inflightBasic.delete(hostId)
    })
  inflightBasic.set(hostId, task)
  return task
}

function pollOneDetailed(hostId: string): Promise<SystemStats | null> {
  const existing = inflightDetailed.get(hostId)
  if (existing) return existing
  const task = fetchDeviceStats(hostId, { detailed: true })
    .then((s) => {
      if (s) commitSample(hostId, s, true)
      return s
    })
    .finally(() => {
      inflightDetailed.delete(hostId)
    })
  inflightDetailed.set(hostId, task)
  return task
}

function ensureVisibilityListener() {
  if (visibilityWired || typeof document === 'undefined') return
  visibilityWired = true
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      for (const hostId of hostTimers.keys()) void pollOneBasic(hostId)
    }
  })
}

function syncHostTimers() {
  ensureVisibilityListener()
  const desired = new Map<string, number>()
  for (const demand of activeDemands) {
    for (const hostId of demand.hosts) {
      const clamped = Math.max(2000, demand.intervalMs)
      const cur = desired.get(hostId)
      if (cur === undefined || clamped < cur) desired.set(hostId, clamped)
    }
  }
  for (const [hostId, rec] of hostTimers) {
    const nextInterval = desired.get(hostId)
    if (nextInterval === undefined || nextInterval !== rec.intervalMs) {
      window.clearInterval(rec.timer)
      hostTimers.delete(hostId)
    }
  }
  for (const [hostId, intervalMs] of desired) {
    if (hostTimers.has(hostId)) continue
    if (typeof document === 'undefined' || !document.hidden) {
      const existing = statsStore.get(hostId)
      const stale = !existing || Date.now() - (existing.sampledAt ?? 0) > Math.min(intervalMs, 2500)
      if (stale) void pollOneBasic(hostId)
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void pollOneBasic(hostId)
    }, intervalMs)
    hostTimers.set(hostId, { intervalMs, timer })
  }
}

export function getDeviceStatsHistory(hostId: string): StatsHistoryPoint[] {
  return historyStore.get(hostId) ?? []
}

/** Polls the given devices while `active` through a shared deduplicated store. */
export function useDeviceStats(hostIds: string[], active: boolean, intervalMs = 4000): Record<string, SystemStats> {
  const key = hostIds.join(',')
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const onUpdate = () => setTick((n) => n + 1)
    listeners.add(onUpdate)
    return () => {
      listeners.delete(onUpdate)
    }
  }, [])

  useEffect(() => {
    if (!active || !key) return
    const demand: DemandEntry = { hosts: new Set(key.split(',').filter(Boolean)), intervalMs }
    activeDemands.add(demand)
    syncHostTimers()
    return () => {
      activeDemands.delete(demand)
      syncHostTimers()
    }
  }, [key, active, intervalMs])

  return useMemo(() => {
    void tick
    const out: Record<string, SystemStats> = {}
    if (!key) return out
    for (const id of key.split(',')) {
      const s = statsStore.get(id)
      if (s) out[id] = s
    }
    return out
  }, [key, tick])
}

/**
 * On-demand detailed telemetry (OS memory breakdown + hsocial process tree + V8 heap + event loop lag + top processes).
 * Only polls when `active && !paused` and automatically pauses while the tab/window is hidden.
 */
export function useDetailedDeviceStats(hostId: string, active: boolean, intervalMs = 2500) {
  const [paused, setPaused] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [, setTick] = useState(0)
  const hostRef = useRef(hostId)
  hostRef.current = hostId

  useEffect(() => {
    const onUpdate = () => setTick((n) => n + 1)
    listeners.add(onUpdate)
    return () => {
      listeners.delete(onUpdate)
    }
  }, [])

  const refresh = useCallback(async () => {
    const target = hostRef.current
    if (!target) return
    setLoading(true)
    try {
      await pollOneDetailed(target)
      if (hostRef.current === target) setError(null)
    } catch (err) {
      if (hostRef.current === target) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (hostRef.current === target) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active || !hostId) return
    setError(null)
    if (!paused) void refresh()
    if (paused) return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void refresh()
    }, Math.max(1500, intervalMs))
    return () => window.clearInterval(timer)
  }, [active, hostId, paused, intervalMs, refresh])

  return {
    stats: statsStore.get(hostId) ?? null,
    history: historyStore.get(hostId) ?? [],
    loading,
    error,
    paused,
    setPaused,
    refresh,
  }
}

const finite = (v: number | null | undefined): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function gigabytes(mb: number | null | undefined): string {
  const v = finite(mb)
  if (v === undefined) return '—'
  return v >= 10240 ? `${Math.round(v / 1024)} GB` : `${(v / 1024).toFixed(1)} GB`
}

/** Short parts for a menu line: ['CPU 12%', '内存 38%']. */
export function liveStatsShort(s: SystemStats | null | undefined, en: boolean): string[] {
  if (!s) return []
  const out: string[] = []
  const cpu = finite(s.cpuPercent)
  if (cpu !== undefined) out.push(`CPU ${cpu}%`)
  const mem = finite(s.memPercent)
  if (mem !== undefined) out.push(`${en ? 'Memory' : '内存'} ${mem}%`)
  return out
}
