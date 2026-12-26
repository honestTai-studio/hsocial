import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  HardDrive,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  buildMemorySnapshotMarkdown,
  computeMetricStats,
  formatMemoryCompactPair,
  formatMemoryMB,
  formatUptimeBrief,
  memorySegmentsFromBreakdown,
  resolveMemoryTone,
  useDetailedDeviceStats,
  useDeviceStats,
  type StatsHistoryPoint,
} from '../lib/device-stats'
import { useDesktopI18n } from '../lib/i18n'
import type { HsocialProcessBucket, MemoryPressureLevel, RemotePeerSummary, SystemStats } from '../types'
import { OsGlyph } from './OsGlyph'

function readFrontendJsHeapMB(): { usedMB: number; totalMB: number } | null {
  const perf = (typeof performance !== 'undefined' ? performance : null) as
    | (Performance & { memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number } })
    | null
  const mem = perf?.memory
  if (!mem || typeof mem.usedJSHeapSize !== 'number' || typeof mem.totalJSHeapSize !== 'number') return null
  const MB = 1024 * 1024
  return {
    usedMB: Math.round((mem.usedJSHeapSize / MB) * 10) / 10,
    totalMB: Math.round((mem.totalJSHeapSize / MB) * 10) / 10,
  }
}

function toneColors(tone: MemoryPressureLevel) {
  if (tone === 'critical') {
    return {
      fg: 'var(--danger)',
      bg: 'var(--danger-tint)',
      soft: 'var(--danger-soft)',
      border: 'var(--danger-border)',
      bar: 'var(--danger)',
    }
  }
  if (tone === 'warn') {
    return {
      fg: 'var(--warning)',
      bg: 'var(--warning-tint)',
      soft: 'var(--warning-soft)',
      border: 'var(--fox-border)',
      bar: 'var(--fox)',
    }
  }
  return {
    fg: 'var(--success)',
    bg: 'var(--success-tint)',
    soft: 'var(--success-soft)',
    border: 'var(--border-default)',
    bar: 'var(--accent)',
  }
}

function pressureLabel(tone: MemoryPressureLevel, t: (zh: string, en: string) => string): string {
  if (tone === 'critical') return t('内存紧张', 'High pressure')
  if (tone === 'warn') return t('内存偏高', 'Elevated')
  return t('内存充裕', 'Healthy')
}

function MiniSparkline({
  values,
  color,
  fixedMax,
}: {
  values: Array<number | null>
  color: string
  fixedMax?: number
}) {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  const w = 148
  const h = 30
  if (nums.length === 0) {
    return (
      <div className="flex h-[30px] items-center text-[10.5px]" style={{ color: 'var(--text-disabled)' }}>
        —
      </div>
    )
  }
  const maxVal = fixedMax ?? Math.max(...nums, 1) * 1.12
  const minVal = fixedMax ? 0 : Math.max(0, Math.min(...nums) * 0.85)
  const span = Math.max(1, maxVal - minVal)
  const pts = nums.map((v, i) => {
    const x = nums.length === 1 ? w - 3 : (i / (nums.length - 1)) * (w - 6) + 3
    const y = h - 3 - ((v - minVal) / span) * (h - 7)
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10] as const
  })
  const line = pts.map(([x, y]) => `${x},${y}`).join(' ')
  const area = `${pts[0][0]},${h - 1} ${line} ${pts[pts.length - 1][0]},${h - 1}`
  const last = pts[pts.length - 1]
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-[30px] w-full overflow-visible" aria-hidden="true">
      {pts.length >= 2 && (
        <>
          <polygon points={area} fill={color} opacity={0.12} />
          <polyline
            points={line}
            fill="none"
            stroke={color}
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      {pts.length === 1 && (
        <line x1={3} y1={last[1]} x2={w - 3} y2={last[1]} stroke={color} strokeWidth={1.2} strokeDasharray="3 3" opacity={0.5} />
      )}
      <circle cx={last[0]} cy={last[1]} r={2.5} fill={color} />
    </svg>
  )
}

function SegmentedMemoryBar({
  stats,
  isEn,
}: {
  stats: SystemStats
  isEn: boolean
}) {
  const total = stats.totalMemMB ?? 0
  const used = stats.memUsedMB ?? (total > 0 && stats.freeMemMB != null ? Math.max(0, total - stats.freeMemMB) : 0)
  const segments = memorySegmentsFromBreakdown(stats.memBreakdown, used)
  const sumMB = segments.reduce((acc, s) => acc + s.mb, 0)
  const denom = Math.max(total, sumMB, 1)

  return (
    <div>
      <div
        className="flex h-2 w-full gap-px overflow-hidden rounded-full"
        style={{ background: 'var(--bg-subtle)' }}
        role="meter"
        aria-label={isEn ? 'Physical memory usage' : '物理内存占用'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={stats.memPercent ?? 0}
      >
        {segments.map((seg) => (
          <div
            key={seg.id}
            style={{
              width: `${Math.max(1.5, (seg.mb / denom) * 100)}%`,
              background: seg.color,
            }}
            title={`${isEn ? seg.enLabel : seg.label}: ${formatMemoryMB(seg.mb)}`}
          />
        ))}
      </div>
      {segments.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.8px]" style={{ color: 'var(--text-secondary)' }}>
          {segments.map((seg) => (
            <span key={seg.id} className="inline-flex items-center gap-1.5">
              <span className="h-[7px] w-[7px] shrink-0 rounded-[2px]" style={{ background: seg.color }} />
              <span style={{ color: 'var(--text-tertiary)' }}>{isEn ? seg.enLabel : seg.label}</span>
              <span className="font-mono-code tabular-nums font-medium" style={{ color: 'var(--text-primary)' }}>
                {formatMemoryMB(seg.mb)}
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function HsocialBreakdownCard({
  stats,
  isLocal,
  compact = false,
}: {
  stats: SystemStats
  isLocal: boolean
  compact?: boolean
}) {
  const { isEn, t } = useDesktopI18n()
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const hm = stats.hsocialMemory
  const am = stats.appMemory
  const rt = stats.runtime
  const jsHeap = isLocal ? readFrontendJsHeapMB() : null

  if (!hm && !am) return null

  const rows: Array<{
    key: string
    label: string
    sub?: string
    rssMB: number
    count: number
    color: string
    bucket?: HsocialProcessBucket
  }> = []

  if (am || hm?.bridge) {
    const lag = rt?.eventLoopLagMs
    const subParts = [
      am ? `V8 ${formatMemoryMB(am.heapUsedMB)} / ${formatMemoryMB(am.heapTotalMB)}` : '',
      am && am.externalMB > 0 ? `${t('外部', 'Ext')} ${formatMemoryMB(am.externalMB)}` : '',
      lag ? `${t('事件循环', 'Loop')} ${lag.p50Ms}ms (p95 ${lag.p95Ms}ms)` : '',
    ].filter(Boolean)
    rows.push({
      key: 'bridge',
      label: t('Bridge 服务 (Node.js)', 'Bridge runtime (Node.js)'),
      sub: subParts.join(' · '),
      rssMB: hm?.bridge?.rssMB ?? am?.rssMB ?? 0,
      count: hm?.bridge?.count || 1,
      color: 'var(--accent)',
      bucket: hm?.bridge,
    })
  }

  if (hm && hm.desktop.count > 0) {
    rows.push({
      key: 'desktop',
      label: t('桌面端进程 (Tauri)', 'Desktop host (Tauri)'),
      sub: hm.desktop.cpuPercent > 0 ? `CPU ${hm.desktop.cpuPercent}%` : undefined,
      rssMB: hm.desktop.rssMB,
      count: hm.desktop.count,
      color: 'var(--fox)',
      bucket: hm.desktop,
    })
  }

  if (hm && (hm.agents.count > 0 || (rt?.activeRuns ?? 0) > 0)) {
    rows.push({
      key: 'agents',
      label: t('AI 智能体子进程', 'AI agent processes'),
      sub: hm.agents.count > 0 ? t(`${hm.agents.count} 个进程`, `${hm.agents.count} proc(s)`) : t('空闲', 'Idle'),
      rssMB: hm.agents.rssMB,
      count: hm.agents.count,
      color: '#a855f7',
      bucket: hm.agents,
    })
  }

  if (hm && (hm.terminals.count > 0 || (rt?.terminals ?? 0) > 0)) {
    rows.push({
      key: 'terminals',
      label: t('工作区终端 (PTY)', 'Workspace terminals'),
      sub: t(`${rt?.terminals ?? hm.terminals.count} 个活跃终端`, `${rt?.terminals ?? hm.terminals.count} active`),
      rssMB: hm.terminals.rssMB,
      count: hm.terminals.count,
      color: '#10b981',
      bucket: hm.terminals,
    })
  }

  if (hm && (hm.browser.count > 0 || (rt?.browserPages ?? 0) > 0)) {
    rows.push({
      key: 'browser',
      label: t('内置托管浏览器', 'Managed browser'),
      sub: t(`${rt?.browserPages ?? 0} 个页面`, `${rt?.browserPages ?? 0} page(s)`),
      rssMB: hm.browser.rssMB,
      count: hm.browser.count,
      color: '#0ea5e9',
      bucket: hm.browser,
    })
  }

  if (hm && (hm.mcp.count > 0 || (rt?.mcpUpstreams ?? 0) > 0)) {
    rows.push({
      key: 'mcp',
      label: t('MCP 上游服务', 'MCP upstreams'),
      sub: t(`${rt?.mcpUpstreams ?? hm.mcp.count} 个活跃连接`, `${rt?.mcpUpstreams ?? hm.mcp.count} active`),
      rssMB: hm.mcp.rssMB,
      count: hm.mcp.count,
      color: '#f59e0b',
      bucket: hm.mcp,
    })
  }

  const totalRssMB = hm?.totalRssMB ?? am?.rssMB ?? 0
  const pctTotal = hm?.percentOfTotal ?? (stats.totalMemMB ? Math.round((totalRssMB / stats.totalMemMB) * 1000) / 10 : null)

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
        <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
          {t('hsocial 自身内存占用', 'hsocial memory footprint')}
        </span>
        <span className="font-mono-code tabular-nums font-medium" style={{ color: 'var(--text-secondary)' }}>
          {formatMemoryMB(totalRssMB)}
          {pctTotal != null ? ` (${pctTotal}%)` : ''}
        </span>
      </div>
      <div
        className="overflow-hidden rounded-[9px] border"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      >
        {rows.map((row) => {
          const hasItems = Boolean(row.bucket && row.bucket.items.length > 0 && row.key !== 'bridge')
          const expanded = expandedKey === row.key
          return (
            <div key={row.key} className="border-b last:border-b-0" style={{ borderColor: 'var(--border-subtle)' }}>
              <button
                type="button"
                disabled={!hasItems}
                onClick={() => hasItems && setExpandedKey(expanded ? null : row.key)}
                aria-expanded={hasItems ? expanded : undefined}
                className={`flex w-full items-center gap-2 px-2.5 ${compact ? 'py-1.5' : 'py-2'} text-left text-[11.5px] transition hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:hover:bg-transparent`}
              >
                <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: row.color }} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                    {row.label}
                  </span>
                  {row.sub && (
                    <span className="block truncate text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {row.sub}
                    </span>
                  )}
                </span>
                <span className="font-mono-code shrink-0 text-[11.5px] font-medium tabular-nums" style={{ color: 'var(--text-primary)' }}>
                  {formatMemoryMB(row.rssMB)}
                </span>
                {hasItems &&
                  (expanded ? (
                    <ChevronDown size={11} style={{ color: 'var(--text-tertiary)' }} />
                  ) : (
                    <ChevronRight size={11} style={{ color: 'var(--text-tertiary)' }} />
                  ))}
              </button>
              {expanded && row.bucket && (
                <div
                  className="space-y-1 border-t px-3 py-1.5 pl-6 text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
                >
                  {row.bucket.items.map((item) => (
                    <div key={item.pid} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-secondary)' }}>
                        {item.name}
                        <span className="font-mono-code ml-1.5 text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                          PID {item.pid}
                        </span>
                      </span>
                      <span className="font-mono-code shrink-0 tabular-nums" style={{ color: 'var(--text-primary)' }}>
                        {formatMemoryMB(item.rssMB)}
                        {item.cpuPercent > 0 ? ` · ${item.cpuPercent}%` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}

        {jsHeap && (
          <div
            className={`flex items-center justify-between gap-2 border-t px-2.5 ${compact ? 'py-1.5' : 'py-2'} text-[11.5px]`}
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: '#ec4899' }} />
              <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('前端视图 JS 堆', 'Renderer JS heap')}
              </span>
            </div>
            <span className="font-mono-code shrink-0 text-[11px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {formatMemoryMB(jsHeap.usedMB)} / {formatMemoryMB(jsHeap.totalMB)}
            </span>
          </div>
        )}

        {rt && (
          <div
            className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t px-2.5 py-1.5 text-[10.5px]"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-tertiary)' }}
          >
            <span>{t(`会话 ${rt.sessions}`, `Sessions ${rt.sessions}`)}</span>
            {rt.activeRuns > 0 && (
              <span style={{ color: 'var(--fox-ink)' }}>{t(`运行中 ${rt.activeRuns}`, `${rt.activeRuns} running`)}</span>
            )}
            <span>{t(`终端 ${rt.terminals}`, `Terminals ${rt.terminals}`)}</span>
            <span>{t(`浏览器 ${rt.browserPages}`, `Browser ${rt.browserPages}`)}</span>
            <span>{`MCP ${rt.mcpUpstreams}`}</span>
            {stats.appUptimeSec != null && (
              <span className="ml-auto tabular-nums">
                {t('已运行', 'Up')} {formatUptimeBrief(stats.appUptimeSec, isEn)}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function TrendCards({ history }: { history: StatsHistoryPoint[] }) {
  const { t } = useDesktopI18n()
  const memMetric = computeMetricStats(history.map((p) => p.memPercent))
  const hasHsocialSeries = history.some((p) => p.hsocialRssMB != null)
  const appSeries = hasHsocialSeries ? history.map((p) => p.hsocialRssMB) : history.map((p) => p.bridgeRssMB)
  const appMetric = computeMetricStats(appSeries)

  const fmtDelta = (d: number | null, unit: string) => {
    if (d === null || Math.abs(d) < 0.1) return null
    const sign = d > 0 ? '+' : ''
    return `${sign}${Math.abs(d) >= 10 ? Math.round(d) : d}${unit}`
  }

  return (
    <div className="grid grid-cols-2 gap-1.5">
      <div
        className="rounded-[8px] border px-2.5 py-1.5"
        style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-1 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
          <span>{t('整机内存趋势', 'System RAM trend')}</span>
          {fmtDelta(memMetric.delta, '%') && (
            <span
              className="font-mono-code tabular-nums"
              style={{ color: (memMetric.delta ?? 0) > 1 ? 'var(--fox-ink)' : 'var(--text-tertiary)' }}
            >
              {fmtDelta(memMetric.delta, '%')}
            </span>
          )}
        </div>
        <MiniSparkline values={history.map((p) => p.memPercent)} color="var(--accent)" fixedMax={100} />
        <div className="flex items-center justify-between text-[10px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
          <span>{memMetric.min != null ? `${t('低', 'Min')} ${memMetric.min}%` : '—'}</span>
          <span>{memMetric.max != null ? `${t('峰', 'Peak')} ${memMetric.max}%` : ''}</span>
        </div>
      </div>

      <div
        className="rounded-[8px] border px-2.5 py-1.5"
        style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-1 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
          <span>{hasHsocialSeries ? t('hsocial RSS 趋势', 'hsocial RSS trend') : t('Bridge RSS 趋势', 'Bridge RSS trend')}</span>
          {fmtDelta(appMetric.delta, 'M') && (
            <span
              className="font-mono-code tabular-nums"
              style={{ color: (appMetric.delta ?? 0) > 20 ? 'var(--fox-ink)' : 'var(--text-tertiary)' }}
            >
              {fmtDelta(appMetric.delta, 'M')}
            </span>
          )}
        </div>
        <MiniSparkline values={appSeries} color="var(--fox)" />
        <div className="flex items-center justify-between text-[10px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
          <span>{appMetric.latest != null ? formatMemoryMB(appMetric.latest) : '—'}</span>
          <span>{appMetric.max != null ? `${t('峰', 'Peak')} ${formatMemoryMB(appMetric.max)}` : ''}</span>
        </div>
      </div>
    </div>
  )
}

interface SystemMemoryPillProps {
  peers?: RemotePeerSummary[]
  openSignal?: number
  onCopyText?: (text: string, label: string) => void
  onOpenDiagnostics?: () => void
}

/**
 * Compact TopBar memory & performance pill + interactive inspection popover.
 * Idle cost: shares the deduplicated basic `system.stats` poll (paused when hidden).
 * Detailed process scan & event-loop lag monitor only run while the popover is open.
 */
export function SystemMemoryPill({
  peers = [],
  openSignal = 0,
  onCopyText,
  onOpenDiagnostics,
}: SystemMemoryPillProps) {
  const { isEn, t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const [inspectHostId, setInspectHostId] = useState<string>('local')
  const [topProcsOpen, setTopProcsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const lastSignalRef = useRef(openSignal)

  const onlinePeers = useMemo(() => peers.filter((p) => p.online && !p.revoked), [peers])

  // Always keep a single lightweight reading for local machine in TopBar pill.
  const basicMap = useDeviceStats(['local'], true, 5000)
  const localBasic = basicMap.local ?? null

  // Reset inspect host to local if selected peer goes offline.
  useEffect(() => {
    if (inspectHostId !== 'local' && !onlinePeers.some((p) => p.hostId === inspectHostId)) {
      setInspectHostId('local')
    }
  }, [inspectHostId, onlinePeers])

  // Allow Command Palette to open the popover cleanly.
  useEffect(() => {
    if (openSignal > lastSignalRef.current) {
      lastSignalRef.current = openSignal
      setInspectHostId('local')
      setOpen(true)
    }
  }, [openSignal])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const detailed = useDetailedDeviceStats(inspectHostId, open, 2500)
  const activeStats = detailed.stats ?? (inspectHostId === 'local' ? localBasic : null)

  const pillPct = localBasic?.memPercent ?? null
  const pillTone = resolveMemoryTone(pillPct, localBasic?.memPressure)
  const pillPalette = toneColors(pillTone)
  const compactPair = formatMemoryCompactPair(localBasic?.memUsedMB, localBasic?.totalMemMB)

  const activeTone = resolveMemoryTone(activeStats?.memPercent, activeStats?.memPressure)
  const activePalette = toneColors(activeTone)
  const selectedPeer = inspectHostId === 'local' ? null : onlinePeers.find((p) => p.hostId === inspectHostId) ?? null
  const activeHostLabel = selectedPeer ? selectedPeer.name : t('本机', 'This device')

  const pillTooltip = localBasic
    ? [
        `${t('本机内存', 'Memory')} ${formatMemoryMB(localBasic.memUsedMB)} / ${formatMemoryMB(localBasic.totalMemMB)} (${pillPct ?? 0}%)`,
        localBasic.appMemory ? `Bridge ${formatMemoryMB(localBasic.appMemory.rssMB)}` : '',
        localBasic.cpuPercent != null ? `CPU ${localBasic.cpuPercent}%` : '',
        t('点击查看内存分布与性能监控', 'Click to inspect memory & performance'),
      ]
        .filter(Boolean)
        .join(' · ')
    : t('查看本机内存与性能', 'Inspect system memory & performance')

  function handleCopySnapshot() {
    if (!activeStats) return
    const md = buildMemorySnapshotMarkdown(activeStats, {
      hostLabel: activeHostLabel,
      isEn,
      frontendHeapMB: inspectHostId === 'local' ? readFrontendJsHeapMB() : null,
    })
    if (onCopyText) onCopyText(md, t('内存与性能快照', 'Memory & performance snapshot'))
    else void navigator.clipboard?.writeText(md)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1800)
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => {
            if (!v) setInspectHostId('local')
            return !v
          })
        }}
        aria-expanded={open}
        aria-label={t('本机内存与性能', 'System memory & performance')}
        title={pillTooltip}
        className="flex h-[27px] items-center gap-1.5 rounded-full border px-2 text-[11px] transition hover:border-[var(--border-strong)]"
        style={{
          background: open ? 'var(--bg-selected)' : pillTone === 'critical' ? pillPalette.soft : 'var(--bg-card-soft)',
          borderColor: open ? 'var(--border-strong)' : pillTone === 'critical' ? pillPalette.border : 'var(--border-default)',
          color: 'var(--text-secondary)',
        }}
      >
        <MemoryStick
          size={12}
          className="shrink-0"
          style={{ color: pillTone === 'normal' ? (open ? 'var(--accent)' : 'var(--text-tertiary)') : pillPalette.fg }}
        />
        <span className="hidden whitespace-nowrap font-medium @[520px]:inline" style={{ color: 'var(--text-secondary)' }}>
          {t('内存', 'RAM')}
        </span>
        {compactPair && (
          <span className="font-mono-code hidden tabular-nums font-semibold @[860px]:inline" style={{ color: 'var(--text-primary)' }}>
            {compactPair}
          </span>
        )}
        <span
          className="hidden h-[5px] w-6 overflow-hidden rounded-full @[440px]:block"
          style={{ background: 'var(--bg-subtle)' }}
        >
          <span
            className="block h-full rounded-full transition-all duration-300"
            style={{
              width: `${Math.max(4, pillPct ?? 0)}%`,
              background: pillPalette.bar,
            }}
          />
        </span>
        <span
          className="tabular-nums text-[10.8px] font-semibold"
          style={{ color: pillTone === 'normal' ? 'var(--text-primary)' : pillPalette.fg }}
        >
          {pillPct != null ? `${pillPct}%` : '—'}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('本机内存与性能', 'System memory & performance')}
          className="ks-picker-popover absolute top-[calc(100%+7px)] right-0 z-50 max-h-[82vh] w-[min(416px,calc(100vw-24px))] overflow-y-auto p-3 text-[12px]"
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {inspectHostId === 'local'
                    ? t('本机内存与性能', 'System Memory & Performance')
                    : t(`${activeHostLabel} · 内存与性能`, `${activeHostLabel} · Memory`)}
                </span>
                {activeStats && (
                  <span
                    className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{ background: activePalette.bg, color: activePalette.fg }}
                  >
                    {pressureLabel(activeTone, t)}
                  </span>
                )}
              </div>
              {activeStats && (
                <div className="mt-0.5 truncate text-[10.8px]" style={{ color: 'var(--text-tertiary)' }}>
                  {[
                    activeStats.osLabel || activeStats.platform,
                    activeStats.arch,
                    activeStats.cpuModel,
                    activeStats.cpuCores ? `${activeStats.cpuCores}${t('核', 'C')}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => detailed.setPaused((v) => !v)}
                title={detailed.paused ? t('恢复实时采样', 'Resume live sampling') : t('暂停实时采样', 'Pause live sampling')}
                className="hs-icon-btn !h-6.5 !w-6.5"
              >
                {detailed.paused ? <Play size={12} /> : <Pause size={12} />}
              </button>
              <button
                type="button"
                disabled={detailed.loading}
                onClick={() => void detailed.refresh()}
                title={t('立即刷新', 'Refresh now')}
                className="hs-icon-btn !h-6.5 !w-6.5"
              >
                <RefreshCw size={12} className={detailed.loading ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>

          {/* Optional device switcher when paired computers are online */}
          {onlinePeers.length > 0 && (
            <div className="mt-2 flex items-center gap-1 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setInspectHostId('local')}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-[10.8px] font-medium transition"
                style={{
                  borderColor: inspectHostId === 'local' ? 'var(--border-strong)' : 'var(--border-subtle)',
                  background: inspectHostId === 'local' ? 'var(--bg-selected)' : 'transparent',
                  color: inspectHostId === 'local' ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                <OsGlyph platform={localBasic?.platform || 'darwin'} size={10.5} />
                <span>{t('本机', 'This device')}</span>
              </button>
              {onlinePeers.map((peer) => {
                const selected = inspectHostId === peer.hostId
                return (
                  <button
                    key={peer.hostId}
                    type="button"
                    onClick={() => setInspectHostId(peer.hostId)}
                    className="inline-flex h-6 max-w-[140px] shrink-0 items-center gap-1 rounded-full border px-2 text-[10.8px] font-medium transition"
                    style={{
                      borderColor: selected ? 'var(--border-strong)' : 'var(--border-subtle)',
                      background: selected ? 'var(--bg-selected)' : 'transparent',
                      color: selected ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    <OsGlyph platform={peer.platform} headless={peer.headless} size={10.5} />
                    <span className="truncate">{peer.name}</span>
                  </button>
                )
              })}
            </div>
          )}

          {detailed.error && (
            <div
              className="mt-2 rounded-[8px] border px-2.5 py-1.5 text-[11px]"
              style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
            >
              {detailed.error}
            </div>
          )}

          {!activeStats ? (
            <div className="py-8 text-center text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('正在采集内存与性能数据…', 'Sampling system memory & performance…')}
            </div>
          ) : (
            <div className="mt-2.5 space-y-2.5">
              {/* Physical Memory Headline + Segmented Composition */}
              <div
                className="rounded-[10px] border p-2.5"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
              >
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-mono-code text-[16px] font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>
                      {formatMemoryMB(activeStats.memUsedMB)}
                    </span>
                    <span className="font-mono-code text-[11.5px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                      / {formatMemoryMB(activeStats.totalMemMB)} ({activeStats.memPercent ?? 0}%)
                    </span>
                  </div>
                  <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    {t('可用', 'Avail')} <strong className="font-mono-code font-semibold">{formatMemoryMB(activeStats.freeMemMB)}</strong>
                  </span>
                </div>

                <SegmentedMemoryBar stats={activeStats} isEn={isEn} />

                {activeStats.swapTotalMB != null && activeStats.swapTotalMB > 0 && (
                  <div
                    className="mt-2 flex items-center justify-between border-t pt-1.5 text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <span style={{ color: 'var(--text-tertiary)' }}>{t('交换空间 (Swap)', 'Swap used')}</span>
                    <span
                      className="font-mono-code tabular-nums font-medium"
                      style={{
                        color:
                          (activeStats.swapUsedMB ?? 0) > 2048 ||
                          (activeStats.swapUsedMB ?? 0) / activeStats.swapTotalMB > 0.65
                            ? 'var(--warning)'
                            : 'var(--text-primary)',
                      }}
                    >
                      {formatMemoryMB(activeStats.swapUsedMB)} / {formatMemoryMB(activeStats.swapTotalMB)}
                    </span>
                  </div>
                )}
              </div>

              {/* Live Trend Sparklines */}
              <TrendCards history={detailed.history} />

              {/* hsocial App Memory & Runtime Footprint */}
              <HsocialBreakdownCard stats={activeStats} isLocal={inspectHostId === 'local'} compact />

              {/* CPU / Load / Disk Quick Strip */}
              <div className="grid grid-cols-3 gap-1.5">
                <div
                  className="rounded-[8px] border px-2 py-1.5"
                  style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex items-center gap-1 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    <Cpu size={10.5} />
                    <span>CPU</span>
                  </div>
                  <div className="font-mono-code mt-0.5 text-[12.5px] font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>
                    {activeStats.cpuPercent != null ? `${activeStats.cpuPercent}%` : '—'}
                  </div>
                </div>

                <div
                  className="rounded-[8px] border px-2 py-1.5"
                  style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex items-center gap-1 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    <Activity size={10.5} />
                    <span>{activeStats.loadAvg ? t('系统负载', 'Load avg') : t('系统运行', 'OS uptime')}</span>
                  </div>
                  <div
                    className="font-mono-code mt-0.5 truncate text-[12px] font-semibold tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                    title={activeStats.loadAvg ? activeStats.loadAvg.map((v) => v.toFixed(2)).join(' / ') : undefined}
                  >
                    {activeStats.loadAvg
                      ? `${activeStats.loadAvg[0].toFixed(2)} · ${activeStats.loadAvg[1].toFixed(2)}`
                      : formatUptimeBrief(activeStats.osUptimeSec, isEn)}
                  </div>
                </div>

                <div
                  className="rounded-[8px] border px-2 py-1.5"
                  style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex items-center gap-1 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    <HardDrive size={10.5} />
                    <span>{t('磁盘可用', 'Disk free')}</span>
                  </div>
                  <div className="font-mono-code mt-0.5 truncate text-[12px] font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>
                    {activeStats.diskFreeMB != null ? formatMemoryMB(activeStats.diskFreeMB) : '—'}
                  </div>
                </div>
              </div>

              {/* Collapsible Top Processes on This Machine (local only, zero args/paths) */}
              {inspectHostId === 'local' && activeStats.topProcesses && activeStats.topProcesses.length > 0 && (
                <div
                  className="overflow-hidden rounded-[9px] border"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                >
                  <button
                    type="button"
                    aria-expanded={topProcsOpen}
                    onClick={() => setTopProcsOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] transition hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {topProcsOpen ? (
                        <ChevronDown size={11.5} style={{ color: 'var(--text-tertiary)' }} />
                      ) : (
                        <ChevronRight size={11.5} style={{ color: 'var(--text-tertiary)' }} />
                      )}
                      <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {t('本机高占用应用 Top 6', 'Top memory apps (Top 6)')}
                      </span>
                    </span>
                    {!topProcsOpen && (
                      <span className="font-mono-code truncate text-[10.5px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                        {activeStats.topProcesses[0].name} {formatMemoryMB(activeStats.topProcesses[0].rssMB)}
                      </span>
                    )}
                  </button>
                  {topProcsOpen && (
                    <div className="divide-y border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                      {(() => {
                        const maxRss = Math.max(1, activeStats.topProcesses[0]?.rssMB || 1)
                        return activeStats.topProcesses.map((proc) => (
                          <div key={proc.name} className="px-2.5 py-1.5">
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                                  {proc.name}
                                </span>
                                {proc.isHsocial && (
                                  <span
                                    className="shrink-0 rounded px-1 py-0.2 text-[9.5px] font-semibold"
                                    style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                                  >
                                    {t('本应用', 'This app')}
                                  </span>
                                )}
                                {proc.count > 1 && (
                                  <span className="shrink-0 text-[10px] tabular-nums" style={{ color: 'var(--text-disabled)' }}>
                                    ×{proc.count}
                                  </span>
                                )}
                              </span>
                              <span className="font-mono-code shrink-0 tabular-nums font-medium" style={{ color: 'var(--text-primary)' }}>
                                {formatMemoryMB(proc.rssMB)}
                              </span>
                            </div>
                            <div className="mt-1 h-1 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.max(4, Math.min(100, (proc.rssMB / maxRss) * 100))}%`,
                                  background: proc.isHsocial ? 'var(--fox)' : 'var(--accent)',
                                  opacity: proc.isHsocial ? 0.9 : 0.65,
                                }}
                              />
                            </div>
                          </div>
                        ))
                      })()}
                    </div>
                  )}
                </div>
              )}

              {/* Footer Actions */}
              <div className="flex items-center gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={handleCopySnapshot}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[8px] border px-2.5 py-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                >
                  {copied ? <Check size={12} style={{ color: 'var(--success)' }} /> : <Copy size={12} />}
                  <span>{copied ? t('已复制快照', 'Copied') : t('复制性能快照', 'Copy snapshot')}</span>
                </button>
                {onOpenDiagnostics && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      onOpenDiagnostics()
                    }}
                    className="inline-flex items-center justify-center gap-1 rounded-[8px] border px-2.5 py-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                  >
                    <SlidersHorizontal size={11.5} />
                    <span>{t('诊断页 →', 'Diagnostics →')}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Full diagnostics card for Settings -> Updates & checks (`updates` section).
 * Supports both local machine and paired remote computers.
 */
export function SystemMemorySection({
  hostId,
  hostLabel,
  offline = false,
  onToast,
}: {
  hostId: string
  hostLabel: string
  offline?: boolean
  onToast?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}) {
  const { isEn, t } = useDesktopI18n()
  const { stats, history, loading, error, paused, setPaused, refresh } = useDetailedDeviceStats(hostId, !offline, 3000)
  const tone = resolveMemoryTone(stats?.memPercent, stats?.memPressure)
  const palette = toneColors(tone)

  async function copySnapshot() {
    if (!stats) return
    const md = buildMemorySnapshotMarkdown(stats, {
      hostLabel,
      isEn,
      frontendHeapMB: hostId === 'local' ? readFrontendJsHeapMB() : null,
    })
    try {
      await navigator.clipboard.writeText(md)
      onToast?.('success', t('已复制内存与性能快照', 'Copied memory & performance snapshot'))
    } catch {
      onToast?.('error', t('复制失败', 'Copy failed'))
    }
  }

  return (
    <div className="set-card">
      <div
        data-row={t('本机内存与性能', 'System memory & performance')}
        className="set-extra space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {stats
                  ? `${formatMemoryMB(stats.memUsedMB)} / ${formatMemoryMB(stats.totalMemMB)} (${stats.memPercent ?? 0}%)`
                  : offline
                    ? t('设备当前离线', 'Device is offline')
                    : t('正在采样…', 'Sampling…')}
              </span>
              {stats && (
                <span
                  className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                  style={{ background: palette.bg, color: palette.fg }}
                >
                  {pressureLabel(tone, t)}
                </span>
              )}
            </div>
            {stats && (
              <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {[
                  stats.osLabel || stats.platform,
                  stats.arch,
                  stats.cpuModel,
                  stats.cpuCores ? `${stats.cpuCores} ${t('核', 'cores')}` : '',
                  stats.cpuPercent != null ? `CPU ${stats.cpuPercent}%` : '',
                  stats.diskFreeMB != null ? `${t('磁盘可用', 'Disk free')} ${formatMemoryMB(stats.diskFreeMB)}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={offline}
              onClick={() => setPaused((v) => !v)}
              className="hs-btn-surface inline-flex h-7.5 items-center gap-1 px-2.5 text-[12px] disabled:opacity-45"
            >
              {paused ? <Play size={12} /> : <Pause size={12} />}
              <span>{paused ? t('继续', 'Resume') : t('暂停', 'Pause')}</span>
            </button>
            <button
              type="button"
              disabled={offline || loading}
              onClick={() => void refresh()}
              className="hs-btn-surface inline-flex h-7.5 items-center gap-1 px-2.5 text-[12px] disabled:opacity-45"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
              <span>{t('刷新', 'Refresh')}</span>
            </button>
            {stats && (
              <button
                type="button"
                onClick={() => void copySnapshot()}
                className="hs-btn-surface inline-flex h-7.5 items-center gap-1 px-2.5 text-[12px]"
              >
                <Copy size={12} />
                <span>{t('复制快照', 'Copy')}</span>
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="text-[12px]" style={{ color: 'var(--danger)' }}>
            {error}
          </div>
        )}

        {stats && (
          <>
            <SegmentedMemoryBar stats={stats} isEn={isEn} />
            {stats.swapTotalMB != null && stats.swapTotalMB > 0 && (
              <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                <span style={{ color: 'var(--text-tertiary)' }}>{t('交换空间 (Swap)', 'Swap')}</span>
                <span className="font-mono-code tabular-nums">
                  {formatMemoryMB(stats.swapUsedMB)} / {formatMemoryMB(stats.swapTotalMB)}
                </span>
              </div>
            )}
            <TrendCards history={history} />
            <HsocialBreakdownCard stats={stats} isLocal={hostId === 'local'} />
          </>
        )}
      </div>
    </div>
  )
}
