import type { MemoryPressureLevel, SystemMemoryBreakdown, SystemStats } from '../types'

export interface StatsHistoryPoint {
  at: number
  memPercent: number | null
  memUsedMB: number | null
  cpuPercent: number | null
  bridgeRssMB: number | null
  hsocialRssMB: number | null
}

export interface MemorySegment {
  id: 'app' | 'wired' | 'compressed' | 'cached'
  label: string
  enLabel: string
  mb: number
  color: string
}

const finite = (v: number | null | undefined): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** Format MB neatly: `< 1024 MB` -> `285 MB`, `>= 1024 MB` -> `1.4 GB` or `16 GB`. */
export function formatMemoryMB(mb: number | null | undefined): string {
  const v = finite(mb)
  if (v === undefined) return '—'
  if (v < 1024) return `${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10} MB`
  const gb = v / 1024
  return gb >= 100 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`
}

/** Short pill label such as `12.6/16G` or `6.4/32G`. */
export function formatMemoryCompactPair(usedMB: number | null | undefined, totalMB: number | null | undefined): string {
  const used = finite(usedMB)
  const total = finite(totalMB)
  if (used === undefined || total === undefined || total <= 0) return ''
  const usedG = used / 1024
  const totalG = total / 1024
  const u = usedG >= 100 ? `${Math.round(usedG)}` : usedG.toFixed(1)
  const t = totalG >= 10 || Math.abs(totalG - Math.round(totalG)) < 0.05 ? `${Math.round(totalG)}` : totalG.toFixed(1)
  return `${u}/${t}G`
}

export function formatUptimeBrief(sec: number | null | undefined, isEn: boolean): string {
  const s = finite(sec)
  if (s === undefined || s < 0) return '—'
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return isEn ? `${d}d ${h}h` : `${d}天${h}时`
  if (h > 0) return isEn ? `${h}h ${m}m` : `${h}时${m}分`
  return isEn ? `${Math.max(1, m)}m` : `${Math.max(1, m)}分`
}

export function resolveMemoryTone(
  memPercent: number | null | undefined,
  pressure: MemoryPressureLevel | null | undefined,
): MemoryPressureLevel {
  if (pressure === 'critical') return 'critical'
  if (pressure === 'warn') return memPercent != null && memPercent >= 95 ? 'critical' : 'warn'
  const pct = finite(memPercent)
  if (pct !== undefined) {
    if (pct >= 88) return 'critical'
    if (pct >= 75) return 'warn'
  }
  return 'normal'
}

export function memorySegmentsFromBreakdown(
  breakdown: SystemMemoryBreakdown | null | undefined,
  usedMB: number | null | undefined,
): MemorySegment[] {
  const out: MemorySegment[] = []
  const push = (id: MemorySegment['id'], label: string, enLabel: string, mb: number | null | undefined, color: string) => {
    const v = finite(mb)
    if (v !== undefined && v > 0) out.push({ id, label, enLabel, mb: v, color })
  }
  if (breakdown) {
    push('app', '应用', 'App', breakdown.appMB, '#3b82f6')
    push('wired', '联动', 'Wired', breakdown.wiredMB, '#f97316')
    push('compressed', '压缩', 'Compressed', breakdown.compressedMB, '#a855f7')
    push('cached', '缓存', 'Cached', breakdown.cachedMB, '#10b981')
  }
  if (out.length === 0) {
    push('app', '已用', 'Used', usedMB, '#3b82f6')
  }
  return out
}

export function appendStatsHistory(
  prev: StatsHistoryPoint[],
  stats: SystemStats,
  maxLen = 40,
): StatsHistoryPoint[] {
  const at = finite(stats.sampledAt) ?? Date.now()
  const point: StatsHistoryPoint = {
    at,
    memPercent: finite(stats.memPercent) ?? null,
    memUsedMB: finite(stats.memUsedMB) ?? null,
    cpuPercent: finite(stats.cpuPercent) ?? null,
    bridgeRssMB: finite(stats.appMemory?.rssMB) ?? null,
    hsocialRssMB: finite(stats.hsocialMemory?.totalRssMB) ?? null,
  }
  const last = prev[prev.length - 1]
  if (last && at - last.at < 800) {
    const merged: StatsHistoryPoint = {
      ...last,
      ...point,
      hsocialRssMB: point.hsocialRssMB ?? last.hsocialRssMB,
    }
    return [...prev.slice(0, -1), merged]
  }
  const next = [...prev, point]
  return next.length > maxLen ? next.slice(next.length - maxLen) : next
}

export function computeMetricStats(values: Array<number | null | undefined>): {
  latest: number | null
  min: number | null
  max: number | null
  delta: number | null
} {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (nums.length === 0) return { latest: null, min: null, max: null, delta: null }
  const first = nums[0]
  const latest = nums[nums.length - 1]
  let min = first
  let max = first
  for (const n of nums) {
    if (n < min) min = n
    if (n > max) max = n
  }
  return {
    latest,
    min,
    max,
    delta: nums.length >= 2 ? Math.round((latest - first) * 10) / 10 : null,
  }
}

/**
 * Secret-free diagnostic snapshot in Markdown for performance tuning logs or GitHub issues.
 */
export function buildMemorySnapshotMarkdown(
  stats: SystemStats,
  opts: {
    hostLabel?: string
    isEn?: boolean
    frontendHeapMB?: { usedMB: number; totalMB: number } | null
  } = {},
): string {
  const isEn = Boolean(opts.isEn)
  const host = opts.hostLabel || stats.hostName || (isEn ? 'This device' : '本机')
  const used = stats.memUsedMB ?? (stats.totalMemMB != null && stats.freeMemMB != null ? Math.max(0, stats.totalMemMB - stats.freeMemMB) : null)
  const lines: string[] = [
    `### ${isEn ? 'System Memory & Performance Snapshot' : '本机内存与性能快照'} (${host})`,
    `- **${isEn ? 'Time' : '采样时间'}**: ${new Date(stats.sampledAt || Date.now()).toISOString()}`,
    `- **${isEn ? 'System' : '系统'}**: ${stats.osLabel || stats.platform} (${stats.arch}) · ${stats.cpuModel || 'CPU'}${stats.cpuCores ? ` (${stats.cpuCores}C)` : ''}`,
    `- **${isEn ? 'Memory' : '物理内存'}**: ${formatMemoryMB(used)} / ${formatMemoryMB(stats.totalMemMB)} (${stats.memPercent ?? '—'}%) · ${isEn ? 'Available' : '可用'} ${formatMemoryMB(stats.freeMemMB)} · ${isEn ? 'Pressure' : '压力'} ${stats.memPressure || 'normal'}`,
  ]
  if (stats.memBreakdown) {
    const b = stats.memBreakdown
    const parts = [
      b.appMB != null ? `${isEn ? 'App' : '应用'} ${formatMemoryMB(b.appMB)}` : '',
      b.wiredMB != null ? `${isEn ? 'Wired' : '联动'} ${formatMemoryMB(b.wiredMB)}` : '',
      b.compressedMB != null ? `${isEn ? 'Compressed' : '压缩'} ${formatMemoryMB(b.compressedMB)}` : '',
      b.cachedMB != null ? `${isEn ? 'Cached' : '缓存'} ${formatMemoryMB(b.cachedMB)}` : '',
      b.freeMB != null ? `${isEn ? 'Free' : '空闲'} ${formatMemoryMB(b.freeMB)}` : '',
    ].filter(Boolean)
    if (parts.length > 0) lines.push(`- **${isEn ? 'Breakdown' : '内存分布'}**: ${parts.join(' · ')}`)
  }
  if (stats.swapTotalMB && stats.swapTotalMB > 0) {
    lines.push(`- **Swap**: ${formatMemoryMB(stats.swapUsedMB)} / ${formatMemoryMB(stats.swapTotalMB)}`)
  }
  if (stats.hsocialMemory) {
    const hm = stats.hsocialMemory
    lines.push(
      `- **hsocial ${isEn ? 'Total RSS' : '进程合计'}**: ${formatMemoryMB(hm.totalRssMB)}${hm.percentOfTotal != null ? ` (${hm.percentOfTotal}%)` : ''} · ${hm.processCount} ${isEn ? 'procs' : '个进程'}`,
    )
    const buckets = [
      ['Bridge', hm.bridge],
      [isEn ? 'Desktop' : '桌面壳', hm.desktop],
      [isEn ? 'Agents' : '智能体', hm.agents],
      [isEn ? 'Terminals' : '终端', hm.terminals],
      [isEn ? 'Browser' : '浏览器', hm.browser],
      ['MCP', hm.mcp],
    ] as const
    const sub = buckets.filter(([, b]) => b.count > 0 || b.rssMB > 0).map(([label, b]) => `${label} ${formatMemoryMB(b.rssMB)} (${b.count})`)
    if (sub.length > 0) lines.push(`  - ${sub.join(' · ')}`)
  }
  if (stats.appMemory) {
    const am = stats.appMemory
    lines.push(
      `- **Bridge V8**: RSS ${formatMemoryMB(am.rssMB)} · Heap ${formatMemoryMB(am.heapUsedMB)} / ${formatMemoryMB(am.heapTotalMB)} · Ext ${formatMemoryMB(am.externalMB)}`,
    )
  }
  if (opts.frontendHeapMB) {
    lines.push(
      `- **${isEn ? 'Renderer JS Heap' : '前端 JS 堆'}**: ${formatMemoryMB(opts.frontendHeapMB.usedMB)} / ${formatMemoryMB(opts.frontendHeapMB.totalMB)}`,
    )
  }
  if (stats.runtime) {
    const r = stats.runtime
    const lag = r.eventLoopLagMs ? ` · Loop p50 ${r.eventLoopLagMs.p50Ms}ms / p95 ${r.eventLoopLagMs.p95Ms}ms` : ''
    lines.push(
      `- **${isEn ? 'Runtime' : '运行态'}**: ${isEn ? 'Sessions' : '会话'} ${r.sessions} (${r.activeRuns} ${isEn ? 'running' : '运行中'}) · ${isEn ? 'Terminals' : '终端'} ${r.terminals} · ${isEn ? 'Browser' : '浏览器'} ${r.browserPages} · MCP ${r.mcpUpstreams}${lag}`,
    )
  }
  lines.push(
    `- **CPU / ${isEn ? 'Disk' : '磁盘'}**: CPU ${stats.cpuPercent ?? '—'}%${stats.loadAvg ? ` · Load ${stats.loadAvg.join(' / ')}` : ''}${stats.diskTotalMB ? ` · ${isEn ? 'Disk free' : '磁盘可用'} ${formatMemoryMB(stats.diskFreeMB)} / ${formatMemoryMB(stats.diskTotalMB)}` : ''}`,
  )
  if (stats.topProcesses && stats.topProcesses.length > 0) {
    lines.push(`- **${isEn ? 'Top Memory Apps' : '高占用进程'}**: ${stats.topProcesses.map((p) => `${p.name}${p.count > 1 ? `×${p.count}` : ''} ${formatMemoryMB(p.rssMB)}`).join(', ')}`)
  }
  return lines.join('\n')
}
