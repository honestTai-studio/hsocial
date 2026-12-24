import { useEffect, useRef, useState } from 'react'
import type { SystemStats } from '../types'
import { workspaceRpc } from './execution'

/** Live CPU, memory and disk of one device: this one ('local') or a paired computer. */
export function fetchDeviceStats(hostId: string): Promise<SystemStats> {
  return workspaceRpc<SystemStats>(hostId, 'system.stats')
}

/** Polls the given devices while `active`. A device that is off or too old to answer simply has no entry. */
export function useDeviceStats(hostIds: string[], active: boolean, intervalMs = 4000): Record<string, SystemStats> {
  const key = hostIds.join(',')
  const current = useRef(hostIds)
  current.current = hostIds
  const [stats, setStats] = useState<Record<string, SystemStats>>({})
  useEffect(() => {
    if (!active || !key) return
    let alive = true
    const load = async () => {
      const answers = await Promise.all(current.current.map(async (id) => [id, await fetchDeviceStats(id).catch(() => null)] as const))
      if (!alive) return
      setStats((prev) => {
        const next = { ...prev }
        for (const [id, s] of answers) if (s) next[id] = s
        return next
      })
    }
    void load()
    const timer = window.setInterval(() => void load(), intervalMs)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [key, active, intervalMs])
  return stats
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
