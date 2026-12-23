import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  CheckCircle2,
  Clock,
  Cpu,
  Flame,
  Gauge,
  KeyRound,
  Layers,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Zap,
} from 'lucide-react'
import { usageCache } from '../lib/usage-cache'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentMark } from '../components/AgentMark'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type {
  AcpAgentInfo,
  OAuthProviderQuota,
  OAuthQuotasResponse,
  OAuthQuotaWindow,
  UsageRangeKey,
  UsageSummarySnapshot,
} from '../types'

interface UsageViewProps {
  agents: AcpAgentInfo[]
  onToast?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onUsageLoaded?: (snapshot: UsageSummarySnapshot) => void
}

const AGENT_META: Record<string, { label: string; color: string; tint: string }> = {
  'claude-code': { label: 'Claude Code', color: '#D97757', tint: 'rgba(217, 119, 87, 0.14)' },
  codex: { label: 'Codex', color: '#10A37F', tint: 'rgba(16, 163, 127, 0.14)' },
  antigravity: { label: 'Antigravity', color: '#4285F4', tint: 'rgba(66, 133, 244, 0.14)' },
  kimi: { label: 'Kimi Code', color: '#0EA5E9', tint: 'rgba(14, 165, 233, 0.14)' },
  gemini: { label: 'Gemini CLI', color: '#6366F1', tint: 'rgba(99, 102, 241, 0.14)' },
  qwen: { label: 'Qwen Code', color: '#8B5CF6', tint: 'rgba(139, 92, 246, 0.14)' },
  opencode: { label: 'OpenCode', color: '#F59E0B', tint: 'rgba(245, 158, 11, 0.14)' },
}

function getAgentMeta(agentId: string, agents: AcpAgentInfo[]) {
  const known = AGENT_META[agentId]
  const found = agents.find((a) => a.id === agentId)
  return {
    label: found?.name || known?.label || agentId,
    color: known?.color || '#64748B',
    tint: known?.tint || 'rgba(100, 116, 139, 0.14)',
  }
}

function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

function fmtInt(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString() : '0'
}

/** Rough public list-price equivalent (USD) for reference only. */
function estimateEquivalentUsd(bucket: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}): { totalUsd: number; savedUsd: number } {
  const inRate = 3.0 / 1_000_000
  const outRate = 15.0 / 1_000_000
  const cacheReadRate = 0.3 / 1_000_000
  const cacheWriteRate = 3.75 / 1_000_000
  const totalUsd =
    bucket.inputTokens * inRate +
    bucket.outputTokens * outRate +
    bucket.cacheReadTokens * cacheReadRate +
    bucket.cacheWriteTokens * cacheWriteRate
  const savedUsd = bucket.cacheReadTokens * (inRate - cacheReadRate)
  return { totalUsd, savedUsd }
}

function formatResetCountdown(resetsAt: string | null, nowMs: number, isEn: boolean): { countdown: string; exact: string } | null {
  if (!resetsAt) return null
  const targetMs = Date.parse(resetsAt)
  if (!Number.isFinite(targetMs)) return null
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000))
  const d = new Date(targetMs)
  const today = new Date(nowMs)
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const exact = sameDay
    ? (isEn ? `Today ${hhmm}` : `今天 ${hhmm}`)
    : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hhmm}`

  if (diffSec <= 0) {
    return { countdown: isEn ? 'Resetting now' : '即将重置', exact }
  }
  const days = Math.floor(diffSec / 86400)
  const hours = Math.floor((diffSec % 86400) / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (days > 0) {
    return {
      countdown: isEn ? `Resets in ${days}d ${hours}h` : `${days} 天 ${hours} 小时后重置`,
      exact,
    }
  }
  if (hours > 0) {
    return {
      countdown: isEn ? `Resets in ${hours}h ${mins}m` : `${hours} 小时 ${mins} 分后重置`,
      exact,
    }
  }
  return {
    countdown: isEn ? `Resets in ${Math.max(1, mins)}m` : `${Math.max(1, mins)} 分钟后重置`,
    exact,
  }
}

function quotaTone(remainingPct: number | null, status: string) {
  if (status === 'exceeded' || (remainingPct !== null && remainingPct <= 5)) {
    return { bar: '#EF4444', fg: '#DC2626', bg: 'rgba(239, 68, 68, 0.12)' }
  }
  if (status === 'warning' || (remainingPct !== null && remainingPct <= 25)) {
    return { bar: '#F59E0B', fg: '#D97706', bg: 'rgba(245, 158, 11, 0.13)' }
  }
  return { bar: '#10B981', fg: '#059669', bg: 'rgba(16, 185, 129, 0.12)' }
}

function QuotaWindowBar({ w, nowMs, isEn }: { w: OAuthQuotaWindow; nowMs: number; isEn: boolean }) {
  const rem = w.remainingPercent ?? (w.usedPercent !== null ? Math.max(0, Math.round((100 - w.usedPercent) * 10) / 10) : null)
  const used = w.usedPercent ?? (rem !== null ? Math.max(0, Math.round((100 - rem) * 10) / 10) : null)
  const tone = quotaTone(rem, w.status)
  const resetInfo = formatResetCountdown(w.resetsAt, nowMs, isEn)
  return (
    <div className="space-y-1.5 rounded-[10px] border px-3 py-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
          {isEn ? w.enLabel : w.label}
        </span>
        <div className="flex shrink-0 items-center gap-2 tabular-nums">
          {rem !== null && (
            <span className="rounded-full px-1.5 py-0.2 text-[11px] font-semibold" style={{ background: tone.bg, color: tone.fg }}>
              {isEn ? `${rem}% left` : `剩余 ${rem}%`}
            </span>
          )}
          {used !== null && (
            <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {isEn ? `Used ${used}%` : `已用 ${used}%`}
            </span>
          )}
        </div>
      </div>

      {/* Dual-tone bar: colored remaining vs subtle used track */}
      <div className="relative h-2 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
        <div
          className="h-full rounded-full transition-all duration-500"
          style={{
            width: `${Math.max(rem !== null && rem > 0 ? 3 : 0, Math.min(100, rem ?? 0))}%`,
            background: tone.bar,
          }}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
        <span className="inline-flex items-center gap-1">
          <Clock size={10.5} />
          {resetInfo ? (
            <span>
              <strong className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                {resetInfo.countdown}
              </strong>{' '}
              · {resetInfo.exact}
            </span>
          ) : (
            <span>{isEn ? 'Full · starts ticking on next use' : '满额 · 下次调用起开始计时'}</span>
          )}
        </span>
        {w.used != null && w.limit != null && w.unit && (
          <span className="font-mono-code">
            {w.used.toFixed(2)} / {w.limit.toFixed(2)} {w.unit}
          </span>
        )}
      </div>
    </div>
  )
}

function ProviderQuotaCard({
  provider,
  agentUsage,
  nowMs,
  isEn,
  t,
}: {
  provider: OAuthProviderQuota
  agentUsage?: { totalTokens: number; requests: number; cacheReadTokens: number } | null
  nowMs: number
  isEn: boolean
  t: (zh: string, en: string) => string
}) {
  const meta = AGENT_META[provider.agentId] || { label: provider.name, color: '#64748B', tint: 'rgba(100,116,139,0.12)' }
  const isOk = provider.status === 'ok' && provider.windows.length > 0
  const isRelay = provider.status === 'relay_mode'
  const isWarning = provider.status === 'expired' || provider.status === 'needs_login' || provider.status === 'error'

  const lowestRemaining = useMemo(() => {
    const vals = provider.windows.map((w) => w.remainingPercent).filter((v): v is number => v !== null)
    return vals.length > 0 ? Math.min(...vals) : null
  }, [provider.windows])

  const statusBadge = isOk
    ? { label: t('实时配额', 'Live Quota'), bg: 'var(--success-tint)', fg: 'var(--success)' }
    : isRelay
      ? { label: t('API / 中转', 'Relay / API'), bg: 'rgba(99, 102, 241, 0.12)', fg: '#6366F1' }
      : provider.status === 'connected_no_window'
        ? { label: t('OAuth 已连', 'OAuth Active'), bg: 'var(--success-tint)', fg: 'var(--success)' }
        : provider.status === 'pending_session'
          ? { label: t('待会话同步', 'Sync on Run'), bg: 'var(--accent-soft)', fg: 'var(--accent)' }
          : provider.status === 'expired'
            ? { label: t('令牌过期', 'Expired'), bg: 'rgba(245, 158, 11, 0.14)', fg: '#D97706' }
            : provider.status === 'not_installed'
              ? { label: t('未安装', 'Not Installed'), bg: 'var(--bg-subtle)', fg: 'var(--text-tertiary)' }
              : { label: t('未登录', 'Sign In'), bg: 'var(--bg-subtle)', fg: 'var(--text-tertiary)' }

  return (
    <div
      className="flex flex-col justify-between gap-3 rounded-[15px] border p-4 transition hover:border-[var(--border-strong)]"
      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
    >
      <div className="space-y-3">
        {/* Card Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className="flex h-9.5 w-9.5 shrink-0 items-center justify-center rounded-[11px]"
              style={{ background: meta.tint }}
            >
              <AgentMark agentId={provider.agentId} size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {isEn ? provider.enName : provider.name}
                </span>
                {provider.planLabel && (
                  <span
                    className="truncate rounded-md px-1.5 py-0.2 text-[10px] font-medium"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                  >
                    {provider.planLabel}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full"
                  style={{ background: isOk || provider.status === 'connected_no_window' ? '#10B981' : isRelay ? '#6366F1' : isWarning ? '#F59E0B' : 'var(--text-disabled)' }}
                />
                <span>
                  {provider.authMode === 'oauth'
                    ? t('OAuth 订阅认证', 'OAuth Subscription')
                    : provider.authMode === 'relay'
                      ? t('第三方中转 / API', 'Custom Relay / API')
                      : t('本地未认证', 'Not Authenticated')}
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-col items-end gap-1">
            <span className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: statusBadge.bg, color: statusBadge.fg }}>
              {statusBadge.label}
            </span>
            {lowestRemaining !== null && (
              <span className="tabular text-[10.5px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                {t(`最低剩余 ${lowestRemaining}%`, `Min ${lowestRemaining}% left`)}
              </span>
            )}
          </div>
        </div>

        {/* Quota Windows or Honest Fallback */}
        {provider.windows.length > 0 ? (
          <div className="space-y-2">
            {provider.windows.slice(0, 4).map((w) => (
              <QuotaWindowBar key={w.id} w={w} nowMs={nowMs} isEn={isEn} />
            ))}
          </div>
        ) : (
          <div
            className="rounded-[10px] border border-dashed px-3 py-3 text-[11.5px] leading-relaxed"
            style={{ borderColor: 'var(--border-default)', background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
          >
            <div className="flex items-start gap-2">
              {isRelay ? (
                <KeyRound size={13.5} className="mt-0.5 shrink-0" style={{ color: '#6366F1' }} />
              ) : isWarning ? (
                <AlertTriangle size={13.5} className="mt-0.5 shrink-0" style={{ color: '#D97706' }} />
              ) : (
                <CheckCircle2 size={13.5} className="mt-0.5 shrink-0" style={{ color: 'var(--success)' }} />
              )}
              <span>{isEn ? provider.enNote : provider.note}</span>
            </div>
          </div>
        )}
      </div>

      {/* Local Token Footnote per Engine */}
      <div
        className="flex items-center justify-between border-t pt-2.5 text-[11px]"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
      >
        <span>{t('当前周期本地用量', 'Local period usage')}</span>
        <span className="tabular font-mono-code font-medium" style={{ color: 'var(--text-secondary)' }}>
          {agentUsage && agentUsage.totalTokens > 0
            ? `${fmtTok(agentUsage.totalTokens)} · ${fmtInt(agentUsage.requests)} ${t('次', 'req')}`
            : t('暂无记录', 'No activity')}
        </span>
      </div>
    </div>
  )
}

const USAGE_KEY = 'summary'
const QUOTAS_KEY = 'quotas'

export function UsageView({ agents, onToast, onUsageLoaded }: UsageViewProps) {
  const { isEn, t } = useDesktopI18n()
  // Stale-while-revalidate: paint the last snapshot instantly, refresh quietly in the background.
  const [data, setData] = useState<UsageSummarySnapshot | null>(() => usageCache.peek<UsageSummarySnapshot>(USAGE_KEY)?.value ?? null)
  const [quotas, setQuotas] = useState<OAuthQuotasResponse | null>(() => usageCache.peek<OAuthQuotasResponse>(QUOTAS_KEY)?.value ?? null)
  const [quotaError, setQuotaError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingQuotas, setLoadingQuotas] = useState(true)
  const [range, setRange] = useState<UsageRangeKey>('7d')
  const [chartType, setChartType] = useState<'bar' | 'area'>('bar')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [hoverDayIdx, setHoverDayIdx] = useState<number | null>(null)
  const [agentFilter, setAgentFilter] = useState<string>('all')
  const [modelSort, setModelSort] = useState<'total' | 'requests' | 'cache'>('total')
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Keep callbacks in refs so App re-renders (e.g. setTodayTokens / pushToast) NEVER re-trigger mount effects or flicker!
  const onToastRef = useRef(onToast)
  onToastRef.current = onToast
  const onUsageLoadedRef = useRef(onUsageLoaded)
  onUsageLoadedRef.current = onUsageLoaded
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [])

  const loadUsage = useCallback(async (forceRefresh = false) => {
    setLoading(true)
    try {
      const res = await rpc<UsageSummarySnapshot>('usage.summary', { forceRefresh })
      usageCache.put(USAGE_KEY, res)
      setData(res)
      onUsageLoadedRef.current?.(res)
    } catch (err) {
      onToastRef.current?.(
        'error',
        tRef.current('读取本地用量失败', 'Failed to load local usage'),
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      setLoading(false)
    }
  }, [])

  const loadQuotas = useCallback(async (forceRefresh = false) => {
    setLoadingQuotas(true)
    setQuotaError(null)
    try {
      const res = await rpc<OAuthQuotasResponse>('usage.quotas', { forceRefresh })
      usageCache.put(QUOTAS_KEY, res)
      setQuotas(res)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/未知 Bridge 方法|unknown/i.test(msg)) {
        setQuotaError(
          tRef.current(
            '当前连接的旧版 Bridge 进程尚未包含 usage.quotas 接口；请重启工作台服务或打开 http://127.0.0.1:18620/ 预览。',
            'Connected bridge process predates usage.quotas; restart the workbench service or open http://127.0.0.1:18620/.',
          ),
        )
      } else {
        setQuotaError(msg)
        if (forceRefresh) {
          onToastRef.current?.('error', tRef.current('读取 OAuth 账号配额失败', 'Failed to load OAuth quotas'), msg)
        }
      }
    } finally {
      setLoadingQuotas(false)
    }
  }, [])

  useEffect(() => {
    void loadUsage(false)
    void loadQuotas(false)
  }, [loadUsage, loadQuotas])

  const activeRange = useMemo(() => {
    if (!data) return null
    if (data.ranges && data.ranges[range]) return data.ranges[range]
    const bucket = range === '1d' ? data.today : range === '7d' ? data.last7d : data.last30d
    return {
      range,
      bucket,
      previousBucket: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0 },
      byAgent: data.byAgent,
      byModel: data.byModel,
      series: data.daily.slice(-7).map((d) => ({ ...d, key: d.day, label: d.day.slice(5), byAgent: d.byAgent || {} })),
      insights: [],
    }
  }, [data, range])

  const bucket = activeRange?.bucket ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0 }
  const prevBucket = activeRange?.previousBucket ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0 }
  const series = activeRange?.series ?? []
  const byAgent = activeRange?.byAgent ?? []
  const byModel = activeRange?.byModel ?? []
  const insights = activeRange?.insights ?? []
  const daily30 = data?.daily30 ?? data?.daily ?? []
  const hourly24 = data?.hourly ?? []

  const deltaPct = useMemo(() => {
    if (!prevBucket.totalTokens) return null
    return Math.round(((bucket.totalTokens - prevBucket.totalTokens) / prevBucket.totalTokens) * 100)
  }, [bucket.totalTokens, prevBucket.totalTokens])

  const cacheHitPct = useMemo(() => {
    const denom = bucket.inputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens
    return denom > 0 ? Math.round((bucket.cacheReadTokens / denom) * 1000) / 10 : 0
  }, [bucket])

  const avgPerReq = bucket.requests > 0 ? Math.round(bucket.totalTokens / bucket.requests) : 0
  const estCost = useMemo(() => estimateEquivalentUsd(bucket), [bucket])

  const activeAgentIds = useMemo(() => byAgent.map((a) => a.agentId), [byAgent])
  const agentUsageById = useMemo(() => {
    const m = new Map<string, { totalTokens: number; requests: number; cacheReadTokens: number }>()
    for (const a of byAgent) m.set(a.agentId, a)
    return m
  }, [byAgent])

  const maxSeriesTok = useMemo(() => Math.max(1, ...series.map((s) => s.totalTokens)), [series])
  const maxDaily30 = useMemo(() => Math.max(1, ...daily30.map((d) => d.totalTokens)), [daily30])
  const maxHourly = useMemo(() => Math.max(1, ...hourly24.map((h) => h.totalTokens)), [hourly24])
  const peakHour = useMemo(() => {
    if (hourly24.length === 0) return null
    const sorted = [...hourly24].sort((a, b) => b.totalTokens - a.totalTokens)
    return sorted[0]?.totalTokens > 0 ? sorted[0] : null
  }, [hourly24])

  // Filtered & sorted model rows
  const filteredModels = useMemo(() => {
    const list = agentFilter === 'all' ? byModel : byModel.filter((m) => m.agentId === agentFilter)
    return [...list].sort((a, b) => {
      if (modelSort === 'requests') return b.requests - a.requests
      if (modelSort === 'cache') {
        const ra = a.cacheReadTokens / Math.max(1, a.inputTokens + a.cacheReadTokens + a.cacheWriteTokens)
        const rb = b.cacheReadTokens / Math.max(1, b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens)
        return rb - ra
      }
      return b.totalTokens - a.totalTokens
    })
  }, [agentFilter, byModel, modelSort])

  // Donut segments for Agent Share
  const donutSegments = useMemo(() => {
    const total = Math.max(1, bucket.totalTokens)
    const r = 46
    const circ = 2 * Math.PI * r
    let acc = 0
    return byAgent.map((a) => {
      const frac = a.totalTokens / total
      const dash = frac * circ
      const offset = -acc * circ
      acc += frac
      return {
        ...a,
        pct: Math.round(frac * 1000) / 10,
        dash,
        circ,
        offset,
        meta: getAgentMeta(a.agentId, agents),
      }
    })
  }, [agents, bucket.totalTokens, byAgent])

  const hoveredPoint = hoverIdx !== null && series[hoverIdx] ? series[hoverIdx] : null
  const rangeLabel = range === '1d' ? t('今日', 'Today') : range === '7d' ? t('近 7 天', 'Last 7d') : t('近 30 天', 'Last 30d')

  return (
    <div className="h-full overflow-y-auto px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-[1160px] space-y-6">
        {/* Page Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
                {t('用量与配额', 'Usage & Quotas')}
              </h1>
              <span
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
              >
                <ShieldCheck size={11.5} style={{ color: 'var(--success)' }} />
                <span>{t('本地零代理统计 · 仅读数值', 'Local Zero-Proxy Telemetry')}</span>
              </span>
            </div>
            <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
              {t(
                '统一监控 Antigravity / Claude Code / Codex / Kimi Code 订阅配额剩余与重置时间，并深度分析本地多智能体 Token 消耗与缓存收益。',
                'Track OAuth subscription quotas & reset timers for Antigravity, Claude Code, Codex & Kimi Code alongside local multi-agent token analytics.',
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Period Switcher */}
            <div className="hs-seg inline-flex">
              {(['1d', '7d', '30d'] as UsageRangeKey[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setRange(key)
                    setHoverIdx(null)
                  }}
                  className={`hs-seg-btn !h-[28px] !px-3 !text-[12px] ${range === key ? 'hs-seg-btn-active' : ''}`}
                >
                  {key === '1d' ? t('今日', 'Today') : key === '7d' ? t('7 天', '7 Days') : t('30 天', '30 Days')}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={loading || loadingQuotas}
              onClick={() => {
                void loadUsage(true)
                void loadQuotas(true)
              }}
              className="hs-btn-surface flex h-[32px] items-center gap-1.5 px-3 text-[12px]"
            >
              <RefreshCw size={12.5} className={loading || loadingQuotas ? 'animate-spin' : ''} />
              <span>{t('全部刷新', 'Refresh All')}</span>
            </button>
          </div>
        </div>

        {/* ==================== SECTION 1: OAUTH ACCOUNT QUOTA DECK ==================== */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Gauge size={15.5} style={{ color: 'var(--accent)' }} />
              <h2 className="text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('OAuth 订阅账号配额与重置倒计时', 'OAuth Subscription Quotas & Reset Timers')}
              </h2>
              {quotas?.checkedAt && (
                <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  · {t('同步于', 'Synced')} {new Date(quotas.checkedAt).toLocaleTimeString()}
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={loadingQuotas}
              onClick={() => void loadQuotas(true)}
              className="hs-btn-ghost flex h-7 items-center gap-1 px-2.5 text-[11.5px]"
            >
              {loadingQuotas ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              <span>{t('刷新配额', 'Refresh Quotas')}</span>
            </button>
          </div>

          {loadingQuotas && !quotas ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-[178px] animate-pulse rounded-[15px] border p-4"
                  style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
                />
              ))}
            </div>
          ) : quotaError && !quotas ? (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border px-4 py-3 text-[12px]"
              style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
            >
              <span className="flex items-center gap-2">
                <AlertTriangle size={14} style={{ color: '#D97706' }} />
                <span>{quotaError}</span>
              </span>
              <button type="button" onClick={() => void loadQuotas(true)} className="hs-btn-surface h-7 px-2.5 text-[11.5px]">
                {t('重试', 'Retry')}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {(quotas?.providers || []).map((provider) => (
                <ProviderQuotaCard
                  key={provider.agentId}
                  provider={provider}
                  agentUsage={agentUsageById.get(provider.agentId) || null}
                  nowMs={nowMs}
                  isEn={isEn}
                  t={t}
                />
              ))}
            </div>
          )}
        </section>

        {/* ==================== SECTION 2: KPI OVERVIEW STRIP ==================== */}
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {/* KPI 1: Total Tokens */}
          <div className="rounded-[15px] border p-4" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              <span className="flex items-center gap-1.5 font-medium">
                <Flame size={13} style={{ color: '#D97757' }} />
                {t(`${rangeLabel}总消耗`, `${rangeLabel} Total`)}
              </span>
              {deltaPct !== null && (
                <span
                  className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.2 text-[10.5px] font-semibold tabular-nums"
                  style={{
                    background: deltaPct >= 0 ? 'rgba(217, 119, 87, 0.13)' : 'var(--success-tint)',
                    color: deltaPct >= 0 ? '#D97757' : 'var(--success)',
                  }}
                >
                  {deltaPct >= 0 ? <ArrowUpRight size={10.5} /> : <ArrowDownRight size={10.5} />}
                  {Math.abs(deltaPct)}%
                </span>
              )}
            </div>
            <div className="tabular mt-2 text-[26px] font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {fmtTok(bucket.totalTokens)}
            </div>
            <div className="mt-2 flex items-center gap-2 text-[11px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              <span>↑ {fmtTok(bucket.inputTokens)}</span>
              <span>·</span>
              <span>↓ {fmtTok(bucket.outputTokens)}</span>
            </div>
          </div>

          {/* KPI 2: Prompt Cache Hit Rate */}
          <div className="rounded-[15px] border p-4" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              <span className="flex items-center gap-1.5 font-medium">
                <Zap size={13} style={{ color: '#10B981' }} />
                {t('Prompt 缓存命中', 'Cache Hit Rate')}
              </span>
              <span className="rounded-full px-1.5 py-0.2 text-[10.5px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                {cacheHitPct >= 50 ? t('高效', 'Great') : cacheHitPct > 0 ? t('良好', 'Good') : '—'}
              </span>
            </div>
            <div className="tabular mt-2 text-[26px] font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {cacheHitPct}%
            </div>
            <div className="mt-2 text-[11px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              {t(`命中 ${fmtTok(bucket.cacheReadTokens)} · 写入 ${fmtTok(bucket.cacheWriteTokens)}`, `Read ${fmtTok(bucket.cacheReadTokens)} · Write ${fmtTok(bucket.cacheWriteTokens)}`)}
            </div>
          </div>

          {/* KPI 3: Requests & Avg */}
          <div className="rounded-[15px] border p-4" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              <span className="flex items-center gap-1.5 font-medium">
                <Activity size={13} style={{ color: '#3B82F6' }} />
                {t('调用次数与均值', 'Requests & Avg')}
              </span>
              <span className="text-[10.5px]">{t(`${byAgent.length} 个引擎`, `${byAgent.length} agents`)}</span>
            </div>
            <div className="tabular mt-2 text-[26px] font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {fmtInt(bucket.requests)}
            </div>
            <div className="mt-2 text-[11px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              {t(`单次均值 ${fmtTok(avgPerReq)} tokens`, `Avg ${fmtTok(avgPerReq)} / req`)}
            </div>
          </div>

          {/* KPI 4: Equivalent API Value & Cache Savings */}
          <div className="rounded-[15px] border p-4" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              <span className="flex items-center gap-1.5 font-medium">
                <Sparkles size={13} style={{ color: '#8B5CF6' }} />
                {t('等效 API 估值', 'Est. API Value')}
              </span>
              <span className="text-[10.5px]">{t('参考价', 'Ref')}</span>
            </div>
            <div className="tabular mt-2 text-[26px] font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              ${estCost.totalUsd.toFixed(estCost.totalUsd >= 100 ? 0 : 2)}
            </div>
            <div className="mt-2 text-[11px] tabular-nums" style={{ color: 'var(--success)' }}>
              {t(`缓存约省 $${estCost.savedUsd.toFixed(2)}`, `Cache saved ~$${estCost.savedUsd.toFixed(2)}`)}
            </div>
          </div>
        </section>

        {/* ==================== SECTION 3: INTERACTIVE TREND + AGENT DONUT ==================== */}
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Interactive Multi-Agent Trend Chart */}
          <div className="flex flex-col justify-between rounded-[15px] border p-4 lg:col-span-8" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-1.5 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {chartType === 'bar' ? <BarChart3 size={14.5} style={{ color: 'var(--accent)' }} /> : <TrendingUp size={14.5} style={{ color: 'var(--accent)' }} />}
                  <span>{t(`${rangeLabel}多智能体用量趋势`, `${rangeLabel} Multi-Agent Trend`)}</span>
                </h3>
                <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  {hoveredPoint
                    ? `${hoveredPoint.label} · ${fmtTok(hoveredPoint.totalTokens)} tokens · ${fmtInt(hoveredPoint.requests)} ${t('次请求', 'requests')}`
                    : t('悬停柱体或节点查看各引擎拆分明细', 'Hover any bar or point for per-agent breakdown')}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <div className="hs-seg inline-flex">
                  <button
                    type="button"
                    onClick={() => setChartType('bar')}
                    className={`hs-seg-btn !h-[24px] !px-2 !text-[11px] ${chartType === 'bar' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('堆叠柱状', 'Stacked')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartType('area')}
                    className={`hs-seg-btn !h-[24px] !px-2 !text-[11px] ${chartType === 'area' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('曲线面积', 'Area')}
                  </button>
                </div>
              </div>
            </div>

            {/* Chart Canvas */}
            <div className="relative h-[210px] w-full pt-3">
              {series.length === 0 || bucket.totalTokens === 0 ? (
                <div className="flex h-full items-center justify-center text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t('当前时间范围内暂无用量记录', 'No usage recorded in this period')}
                </div>
              ) : chartType === 'bar' ? (
                <div className="flex h-full items-end gap-2 px-1 pb-6">
                  {series.map((pt, idx) => {
                    const heightPct = pt.totalTokens > 0 ? Math.max(4, (pt.totalTokens / maxSeriesTok) * 100) : 0
                    const isHover = hoverIdx === idx
                    const agentEntries = Object.entries(pt.byAgent || {}).sort((a, b) => b[1] - a[1])
                    return (
                      <div
                        key={pt.key}
                        onMouseEnter={() => setHoverIdx(idx)}
                        onMouseLeave={() => setHoverIdx(null)}
                        className="group relative flex h-full flex-1 flex-col items-center justify-end"
                      >
                        {isHover && pt.totalTokens > 0 && (
                          <div
                            className="pointer-events-none absolute -top-2 z-20 min-w-[148px] -translate-y-full rounded-[10px] border px-2.5 py-2 text-[11px] shadow-lg"
                            style={{ background: 'var(--bg-card)', borderColor: 'var(--border-default)', color: 'var(--text-primary)' }}
                          >
                            <div className="flex items-center justify-between gap-3 font-semibold">
                              <span>{pt.label}</span>
                              <span className="tabular font-mono-code">{fmtTok(pt.totalTokens)}</span>
                            </div>
                            <div className="mt-1 space-y-0.5">
                              {agentEntries.slice(0, 4).map(([aid, tok]) => {
                                const m = getAgentMeta(aid, agents)
                                return (
                                  <div key={aid} className="flex items-center justify-between gap-2 text-[10.5px]">
                                    <span className="flex items-center gap-1 truncate" style={{ color: 'var(--text-secondary)' }}>
                                      <span className="h-2 w-2 rounded-full" style={{ background: m.color }} />
                                      <span className="truncate">{m.label}</span>
                                    </span>
                                    <span className="tabular font-mono-code" style={{ color: 'var(--text-tertiary)' }}>
                                      {fmtTok(tok)}
                                    </span>
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        )}
                        <div className="flex h-full w-full items-end justify-center">
                          <div
                            className="flex w-full max-w-[44px] flex-col-reverse overflow-hidden rounded-t-[7px] transition-all duration-300"
                            style={{
                              height: `${heightPct}%`,
                              opacity: hoverIdx !== null && !isHover ? 0.55 : 1,
                              transform: isHover ? 'scaleY(1.02)' : undefined,
                              transformOrigin: 'bottom',
                              background: pt.totalTokens === 0 ? 'var(--bg-subtle)' : undefined,
                            }}
                          >
                            {agentEntries.length > 0 ? (
                              agentEntries.map(([aid, tok]) => (
                                <div
                                  key={aid}
                                  style={{
                                    height: `${(tok / Math.max(1, pt.totalTokens)) * 100}%`,
                                    background: getAgentMeta(aid, agents).color,
                                  }}
                                />
                              ))
                            ) : (
                              <div className="h-full w-full" style={{ background: 'var(--accent)' }} />
                            )}
                          </div>
                        </div>
                        <span
                          className="absolute -bottom-5 text-[10.5px] tabular-nums"
                          style={{ color: isHover ? 'var(--text-primary)' : 'var(--text-tertiary)', fontWeight: isHover ? 600 : 400 }}
                        >
                          {pt.label}
                        </span>
                      </div>
                    )
                  })}
                </div>
              ) : (
                (() => {
                  const W = 640
                  const H = 160
                  const padX = 18
                  const padY = 12
                  const step = series.length > 1 ? (W - padX * 2) / (series.length - 1) : 0
                  const coords = series.map((pt, i) => ({
                    x: padX + i * step,
                    y: H - padY - (pt.totalTokens / maxSeriesTok) * (H - padY * 2),
                    pt,
                  }))
                  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
                  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(H - padY).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(H - padY).toFixed(1)} Z`
                  return (
                    <div className="relative h-full w-full pb-5">
                      <svg viewBox={`0 0 ${W} ${H}`} className="h-full w-full overflow-visible" preserveAspectRatio="none">
                        <defs>
                          <linearGradient id="hsocialUsageAreaGrad" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="#3B82F6" stopOpacity="0.32" />
                            <stop offset="100%" stopColor="#3B82F6" stopOpacity="0.02" />
                          </linearGradient>
                        </defs>
                        {[0.25, 0.5, 0.75, 1].map((frac) => {
                          const gy = H - padY - frac * (H - padY * 2)
                          return <line key={frac} x1={padX} y1={gy} x2={W - padX} y2={gy} stroke="var(--border-subtle)" strokeDasharray="3 4" />
                        })}
                        <path d={areaPath} fill="url(#hsocialUsageAreaGrad)" />
                        <path d={linePath} fill="none" stroke="#3B82F6" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
                        {coords.map((c, idx) => (
                          <g key={c.pt.key} onMouseEnter={() => setHoverIdx(idx)} onMouseLeave={() => setHoverIdx(null)} className="cursor-pointer">
                            <circle cx={c.x} cy={c.y} r={hoverIdx === idx ? 5.5 : 3.5} fill="#3B82F6" stroke="var(--bg-surface)" strokeWidth="2" />
                            <circle cx={c.x} cy={c.y} r={14} fill="transparent" />
                          </g>
                        ))}
                      </svg>
                      <div className="mt-1 flex justify-between px-2 text-[10.5px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                        {series.map((pt, idx) => (
                          <span key={pt.key} style={{ color: hoverIdx === idx ? 'var(--text-primary)' : undefined, fontWeight: hoverIdx === idx ? 600 : undefined }}>
                            {pt.label}
                          </span>
                        ))}
                      </div>
                    </div>
                  )
                })()
              )}
            </div>

            {/* Legend */}
            {activeAgentIds.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-3 border-t pt-2.5 text-[11px]" style={{ borderColor: 'var(--border-subtle)' }}>
                {activeAgentIds.map((aid) => {
                  const m = getAgentMeta(aid, agents)
                  return (
                    <button
                      key={aid}
                      type="button"
                      onClick={() => setAgentFilter((cur) => (cur === aid ? 'all' : aid))}
                      className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 transition hover:bg-[var(--bg-hover)]"
                      style={{
                        background: agentFilter === aid ? m.tint : undefined,
                        color: agentFilter === aid ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <span className="h-2 w-2 rounded-full" style={{ background: m.color }} />
                      <span>{m.label}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* Interactive Agent Share Donut */}
          <div className="flex flex-col justify-between rounded-[15px] border p-4 lg:col-span-4" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div>
              <h3 className="flex items-center gap-1.5 text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Cpu size={14.5} style={{ color: 'var(--accent)' }} />
                <span>{t('智能体负载分布', 'Agent Share')}</span>
              </h3>
              <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {t('点击引擎可筛选下方模型账单', 'Click an engine to filter models below')}
              </p>
            </div>

            {donutSegments.length === 0 ? (
              <div className="flex flex-1 items-center justify-center py-8 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                {t('暂无分布数据', 'No data yet')}
              </div>
            ) : (
              <div className="my-3 flex flex-col items-center gap-3">
                <div className="relative h-[132px] w-[132px]">
                  <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90">
                    <circle cx="60" cy="60" r="46" fill="none" stroke="var(--bg-subtle)" strokeWidth="13" />
                    {donutSegments.map((seg) => (
                      <circle
                        key={seg.agentId}
                        cx="60"
                        cy="60"
                        r="46"
                        fill="none"
                        stroke={seg.meta.color}
                        strokeWidth={agentFilter === seg.agentId ? '16' : '13'}
                        strokeDasharray={`${seg.dash} ${seg.circ}`}
                        strokeDashoffset={seg.offset}
                        className="cursor-pointer transition-all duration-300"
                        opacity={agentFilter !== 'all' && agentFilter !== seg.agentId ? 0.3 : 1}
                        onClick={() => setAgentFilter((cur) => (cur === seg.agentId ? 'all' : seg.agentId))}
                      />
                    ))}
                  </svg>
                  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
                    <span className="tabular text-[16px] font-bold" style={{ color: 'var(--text-primary)' }}>
                      {fmtTok(bucket.totalTokens)}
                    </span>
                    <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                      {rangeLabel}
                    </span>
                  </div>
                </div>

                <div className="w-full space-y-1.5">
                  {donutSegments.slice(0, 5).map((seg) => {
                    const selected = agentFilter === seg.agentId
                    return (
                      <button
                        key={seg.agentId}
                        type="button"
                        onClick={() => setAgentFilter((cur) => (cur === seg.agentId ? 'all' : seg.agentId))}
                        className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2 py-1 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                        style={{ background: selected ? 'var(--bg-selected)' : undefined }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: seg.meta.color }} />
                          <AgentMark agentId={seg.agentId} size={13} />
                          <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                            {seg.meta.label}
                          </span>
                        </span>
                        <span className="tabular shrink-0 font-mono-code text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                          {seg.pct}% · {fmtTok(seg.totalTokens)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* ==================== SECTION 4: 30-DAY HEATMAP + 24H RHYTHM ==================== */}
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* 30-Day Activity Intensity Heatmap */}
          <div className="rounded-[15px] border p-4 lg:col-span-6" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('近 30 天编码热力图', '30-Day Activity Heatmap')}
                </h3>
                <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {hoverDayIdx !== null && daily30[hoverDayIdx]
                    ? `${daily30[hoverDayIdx].day} · ${fmtTok(daily30[hoverDayIdx].totalTokens)} tokens · ${fmtInt(daily30[hoverDayIdx].requests)} ${t('次请求', 'req')}`
                    : t('颜色越深代表当日 Token 消耗越高', 'Darker tiles indicate higher daily token volume')}
                </p>
              </div>
              <div className="flex items-center gap-1 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                <span>{t('少', 'Less')}</span>
                {[0.08, 0.28, 0.55, 0.82, 1].map((op) => (
                  <span key={op} className="h-2.5 w-2.5 rounded-[3px]" style={{ background: `rgba(16, 163, 127, ${op})` }} />
                ))}
                <span>{t('多', 'More')}</span>
              </div>
            </div>

            <div className="grid grid-cols-10 gap-1.5 sm:grid-cols-15">
              {daily30.map((d, idx) => {
                const intensity = d.totalTokens > 0 ? Math.max(0.18, Math.pow(d.totalTokens / maxDaily30, 0.65)) : 0
                return (
                  <div
                    key={d.day}
                    onMouseEnter={() => setHoverDayIdx(idx)}
                    onMouseLeave={() => setHoverDayIdx(null)}
                    title={`${d.day}: ${fmtTok(d.totalTokens)} (${d.requests})`}
                    className="aspect-square rounded-[5px] border transition hover:scale-110"
                    style={{
                      background: intensity > 0 ? `rgba(16, 163, 127, ${intensity.toFixed(2)})` : 'var(--bg-subtle)',
                      borderColor: hoverDayIdx === idx ? 'var(--text-primary)' : 'transparent',
                    }}
                  />
                )
              })}
            </div>
          </div>

          {/* 24-Hour Peak Rhythm */}
          <div className="rounded-[15px] border p-4 lg:col-span-6" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('24 小时活跃节律（近 30 天）', '24-Hour Coding Rhythm (30d)')}
                </h3>
                <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {peakHour
                    ? t(`最高峰时段 ${String(peakHour.hour).padStart(2, '0')}:00 · 累计 ${fmtTok(peakHour.totalTokens)}`, `Peak hour ${String(peakHour.hour).padStart(2, '0')}:00 · ${fmtTok(peakHour.totalTokens)}`)
                    : t('按小时统计你的 AI 协作高峰时段', 'Hourly distribution of your AI sessions')}
                </p>
              </div>
            </div>

            <div className="flex h-[78px] items-end gap-1 pt-2">
              {(hourly24.length > 0 ? hourly24 : Array.from({ length: 24 }, (_, hour) => ({ hour, totalTokens: 0, requests: 0 }))).map((h) => {
                const pct = h.totalTokens > 0 ? Math.max(8, (h.totalTokens / maxHourly) * 100) : 4
                const isPeak = peakHour && peakHour.hour === h.hour
                return (
                  <div
                    key={h.hour}
                    title={`${String(h.hour).padStart(2, '0')}:00 · ${fmtTok(h.totalTokens)} (${h.requests})`}
                    className="flex h-full flex-1 flex-col items-center justify-end"
                  >
                    <div
                      className="w-full rounded-t-[3px] transition-all"
                      style={{
                        height: `${pct}%`,
                        background: h.totalTokens === 0 ? 'var(--bg-subtle)' : isPeak ? '#D97757' : 'var(--accent)',
                        opacity: h.totalTokens === 0 ? 0.6 : isPeak ? 1 : 0.72,
                      }}
                    />
                  </div>
                )
              })}
            </div>
            <div className="mt-1.5 flex justify-between text-[10px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              <span>00:00</span>
              <span>06:00</span>
              <span>12:00</span>
              <span>18:00</span>
              <span>23:00</span>
            </div>
          </div>
        </section>

        {/* ==================== SECTION 5: FILTERABLE MODEL LEDGER ==================== */}
        <section className="rounded-[15px] border p-4" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers size={14.5} style={{ color: 'var(--accent)' }} />
              <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('模型明细账单', 'Model Breakdown')} ({filteredModels.length})
              </h3>
              {agentFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setAgentFilter('all')}
                  className="rounded-full px-2 py-0.5 text-[11px] font-medium hover:underline"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  {getAgentMeta(agentFilter, agents).label} ×
                </button>
              )}
            </div>

            <div className="hs-seg inline-flex">
              {(
                [
                  { id: 'total', label: t('按总消耗', 'Total') },
                  { id: 'requests', label: t('按调用数', 'Requests') },
                  { id: 'cache', label: t('按缓存率', 'Cache %') },
                ] as const
              ).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setModelSort(s.id)}
                  className={`hs-seg-btn !h-[24px] !px-2.5 !text-[11px] ${modelSort === s.id ? 'hs-seg-btn-active' : ''}`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          {filteredModels.length === 0 ? (
            <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('当前筛选条件下暂无模型用量记录', 'No model usage records match this filter')}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left text-[12px]">
                <thead>
                  <tr className="border-b text-[11px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    <th className="py-2 pr-3 font-medium">{t('模型与引擎', 'Model & Engine')}</th>
                    <th className="py-2 px-2 text-right font-medium">{t('输入', 'Input')}</th>
                    <th className="py-2 px-2 text-right font-medium">{t('输出', 'Output')}</th>
                    <th className="py-2 px-2 text-right font-medium">{t('缓存命中', 'Cache')}</th>
                    <th className="py-2 px-2 text-right font-medium">{t('请求', 'Reqs')}</th>
                    <th className="py-2 pl-3 text-right font-medium">{t('总计', 'Total')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                  {filteredModels.slice(0, 16).map((row) => {
                    const meta = getAgentMeta(row.agentId, agents)
                    const share = bucket.totalTokens > 0 ? Math.max(2, (row.totalTokens / bucket.totalTokens) * 100) : 0
                    const denom = row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens
                    const rowCachePct = denom > 0 ? Math.round((row.cacheReadTokens / denom) * 100) : 0
                    return (
                      <tr key={`${row.agentId}:${row.model}`} className="transition hover:bg-[var(--bg-hover)]">
                        <td className="py-2.5 pr-3">
                          <div className="flex items-center gap-2">
                            <AgentMark agentId={row.agentId} size={14} />
                            <div className="min-w-0">
                              <div className="font-mono-code truncate text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                                {row.model}
                              </div>
                              <div className="mt-1 h-1 w-28 overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                                <div className="h-full rounded-full" style={{ width: `${Math.min(100, share)}%`, background: meta.color }} />
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="tabular font-mono-code py-2.5 px-2 text-right" style={{ color: 'var(--text-secondary)' }}>
                          {fmtTok(row.inputTokens)}
                        </td>
                        <td className="tabular font-mono-code py-2.5 px-2 text-right" style={{ color: 'var(--text-secondary)' }}>
                          {fmtTok(row.outputTokens)}
                        </td>
                        <td className="tabular py-2.5 px-2 text-right">
                          <span
                            className="rounded-full px-1.5 py-0.5 font-mono-code text-[10.5px] font-medium"
                            style={{
                              background: rowCachePct >= 45 ? 'var(--success-tint)' : 'var(--bg-subtle)',
                              color: rowCachePct >= 45 ? 'var(--success)' : 'var(--text-tertiary)',
                            }}
                          >
                            {rowCachePct}%
                          </span>
                        </td>
                        <td className="tabular font-mono-code py-2.5 px-2 text-right" style={{ color: 'var(--text-secondary)' }}>
                          {fmtInt(row.requests)}
                        </td>
                        <td className="tabular font-mono-code py-2.5 pl-3 text-right font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {fmtTok(row.totalTokens)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* ==================== SECTION 6: SMART INSIGHTS & DATA SOURCES ==================== */}
        {insights.length > 0 && (
          <section className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {insights.map((ins, i) => (
              <div
                key={i}
                className="rounded-[13px] border p-3.5"
                style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <Sparkles size={13} style={{ color: ins.kind === 'success' ? 'var(--success)' : 'var(--accent)' }} />
                  <span>{isEn ? ins.enTitle : ins.title}</span>
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {isEn ? ins.enDetail : ins.detail}
                </p>
              </div>
            ))}
          </section>
        )}

        {data?.sources && (
          <div className="flex flex-wrap items-center justify-between gap-2 pb-4 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            <span>
              {t('已扫描本地数据源：', 'Local sources scanned: ')}
              Claude ({data.sources.claudeFiles}) · Codex ({data.sources.codexFiles}) · Kimi ({data.sources.kimiFiles ?? 0}) · Gemini ({data.sources.geminiFiles ?? 0}) · OpenCode ({data.sources.opencodeFiles ?? 0}) · {t('台账', 'Ledger')} ({data.sources.ledgerRecords})
            </span>
            <span>{t('统计时间', 'Scanned')} {new Date(data.scannedAt).toLocaleTimeString()}</span>
          </div>
        )}
      </div>
    </div>
  )
}
