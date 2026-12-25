import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Download, Loader2, Monitor, RefreshCw, Search, Settings2, X } from 'lucide-react'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentMark } from '../components/AgentMark'
import { PROVIDER_AGENTS, type ProvidersState } from '../components/settings/ProvidersPage'
import { subscribeEvents } from '../lib/api'
import { workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import { usageCache } from '../lib/usage-cache'
import type {
  AcpAgentInfo,
  DailyUsageRow,
  HourlyUsageRow,
  ModelUsageRow,
  OAuthProviderQuota,
  OAuthQuotasResponse,
  OAuthQuotaWindow,
  RemotePeerSummary,
  UsageBucket,
  UsageRangeKey,
  UsageSeriesPoint,
  UsageSessionRow,
  UsageSessionsPage,
  UsageSummarySnapshot,
} from '../types'

interface UsageViewProps {
  agents: AcpAgentInfo[]
  peers?: RemotePeerSummary[]
  onToast?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onUsageLoaded?: (snapshot: UsageSummarySnapshot) => void
  onOpenAgentSettings?: (hostId: string, agentId: string) => void
  onProviderSwitched?: (hostId: string) => void
}

type T = (zh: string, en: string) => string
type TrendMode = 'agent' | 'tokens' | 'requests'
type LedgerTab = 'models' | 'agents' | 'daily' | 'sessions'
type SortDir = 'asc' | 'desc'

// One fixed colour per agent, always stacked in this order. Checked for colour-blind readers in both themes.
const AGENTS = ['antigravity', 'claude-code', 'codex', 'gemini', 'qwen', 'opencode', 'kimi']
const NAMES: Record<string, string> = {
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
  qwen: 'Qwen Code',
  opencode: 'OpenCode',
  kimi: 'Kimi Code',
}
const rank = (id: string) => (AGENTS.includes(id) ? AGENTS.indexOf(id) : AGENTS.length)
const color = (id: string) => `var(--usage-${rank(id) + 1})`
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

const short = (n: number) => {
  if (!Number.isFinite(n) || n <= 0) return '0'
  for (const [unit, size] of [['B', 1e9], ['M', 1e6], ['K', 1e3]] as const) {
    if (n >= size) return `${(n / size).toFixed(n >= size * 100 ? 0 : 1)}${unit}`
  }
  return String(Math.round(n))
}

const totalInputOf = (b: UsageBucket) => b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
const cachedShare = (b: UsageBucket) => {
  const input = totalInputOf(b)
  return input ? Math.round((b.cacheReadTokens / input) * 100) : 0
}
const sharePct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0)

function until(iso: string | null, now: number, t: T): string {
  const at = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(at)) return ''
  const min = Math.max(1, Math.round((at - now) / 60_000))
  const h = Math.floor(min / 60)
  const d = Math.floor(h / 24)
  return d
    ? t(`${d} 天 ${h % 24} 小时后恢复`, `resets in ${d}d ${h % 24}h`)
    : h
      ? t(`${h} 小时 ${min % 60} 分后恢复`, `resets in ${h}h ${min % 60}m`)
      : t(`${min} 分钟后恢复`, `resets in ${min}m`)
}

function formatShortTime(iso: string) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

function csvCell(v: unknown) {
  let s = String(v ?? '')
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function downloadCsv(filename: string, headers: string[], rows: Array<Array<unknown>>) {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))]
  const blob = new Blob([`\uFEFF${lines.join('\n')}`], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** A round number at or above the largest bar, so the scale is easy to read. */
function niceMax(n: number) {
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, n)))
  return [1, 2, 2.5, 5, 10].map((k) => k * unit).find((v) => v >= n) ?? n
}

function TokenBar4({ b, className = '' }: { b: UsageBucket; className?: string }) {
  const sum = b.cacheReadTokens + b.cacheWriteTokens + b.inputTokens + b.outputTokens
  if (sum <= 0) return <div className={`usage-bar-4 ${className}`} />
  const segs: Array<[number, string]> = [
    [b.cacheReadTokens, 'var(--tok-cache-read)'],
    [b.cacheWriteTokens, 'var(--tok-cache-write)'],
    [b.inputTokens, 'var(--tok-input)'],
    [b.outputTokens, 'var(--tok-output)'],
  ]
  return (
    <div className={`usage-bar-4 ${className}`} aria-hidden="true">
      {segs.filter(([v]) => v > 0).map(([v, bg], idx) => (
        <div key={idx} style={{ flexGrow: v, flexBasis: 0, background: bg }} />
      ))}
    </div>
  )
}

function QuotaBar({ w, now }: { w: OAuthQuotaWindow; now: number }) {
  const { t, isEn } = useDesktopI18n()
  const left = Math.max(0, Math.min(100, Math.round(w.remainingPercent ?? 100 - (w.usedPercent ?? 0))))
  const tone = left <= 5 ? 'var(--danger)' : left <= 25 ? 'var(--warning)' : 'var(--success)'
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
        <span className="truncate text-[var(--text-secondary)]">{(isEn && w.enLabel) || w.label}</span>
        <span className="shrink-0 font-medium text-[var(--text-primary)] tabular-nums">
          {left <= 5 ? t(`快用完了，剩 ${left}%`, `Almost out, ${left}% left`) : t(`剩 ${left}%`, `${left}% left`)}
        </span>
      </div>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]"
        role="meter"
        aria-label={isEn ? w.enLabel : w.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={left}
      >
        <div className="h-full rounded-full" style={{ width: `${left}%`, background: tone }} />
      </div>
      <div className="mt-1 text-[11.5px] text-[var(--text-tertiary)]">{until(w.resetsAt, now, t) || t('还没开始计时', 'Not started yet')}</div>
    </div>
  )
}

function QuotasAndRoutes({
  quotas,
  providersState,
  canSwitch,
  switchingAgent,
  now,
  onSwitchRoute,
  onOpenSettings,
}: {
  quotas: OAuthQuotasResponse | null
  providersState: ProvidersState | null
  canSwitch: boolean
  switchingAgent: string
  now: number
  onSwitchRoute: (agentId: string, id: string, label: string) => void
  onOpenSettings?: (agentId: string) => void
}) {
  const { t, isEn } = useDesktopI18n()
  const rows = useMemo(() => {
    const quotaList = quotas?.providers ?? []
    const byId = new Map<string, OAuthProviderQuota>()
    for (const p of quotaList) byId.set(p.agentId, p)
    const ids = new Set<string>(quotaList.filter((p) => p.status !== 'not_installed').map((p) => p.agentId))
    if (providersState?.agents) {
      for (const [id, slot] of Object.entries(providersState.agents)) {
        if (slot && (slot.items.length > 0 || slot.unsaved || (slot.current && slot.current !== 'official'))) {
          ids.add(id)
        }
      }
    }
    const list = [...ids].map((agentId) => ({
      agentId,
      quota: byId.get(agentId) ?? null,
      slot: providersState?.agents[agentId] ?? null,
    }))
    const lowest = (q: OAuthProviderQuota | null) =>
      q && q.windows.length ? Math.min(...q.windows.map((w) => w.remainingPercent ?? 100 - (w.usedPercent ?? 0))) : 200
    list.sort((a, b) => lowest(a.quota) - lowest(b.quota) || rank(a.agentId) - rank(b.agentId))
    return list
  }, [quotas, providersState])

  if (!rows.length) return null

  return (
    <section>
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold">{t('额度与当前线路', 'Quotas & live routes')}</h2>
        {canSwitch && (
          <span className="text-[12px] text-[var(--text-tertiary)]">
            {t('可直接切换通道，写入本机配置后立即生效', 'Switch routes inline; writes local CLI config immediately')}
          </span>
        )}
      </div>
      <div className="divide-y divide-[var(--border-subtle)] rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
        {rows.map(({ agentId, quota, slot }) => {
          const displayName = (isEn && quota?.enName) || quota?.name || NAMES[agentId] || agentId
          const activeCard = slot?.current && slot.current !== 'official'
            ? slot.items.find((x) => x.id === slot.current) ?? null
            : null
          const isRelay = Boolean(activeCard || slot?.unsaved || quota?.activeRelay?.host || quota?.status === 'relay_mode')
          const relayLabel = activeCard
            ? `${activeCard.name}${activeCard.keyTail ? ` (••••${activeCard.keyTail})` : ''}`
            : slot?.unsaved
              ? `${slot.unsaved}${slot.unsavedTail ? ` (••••${slot.unsavedTail})` : ''}`
              : quota?.activeRelay?.host || t('自定义中转', 'Custom relay')
          const switchable = canSwitch && PROVIDER_AGENTS.includes(agentId) && Boolean(slot)
          const busy = switchingAgent === agentId

          return (
            <div
              key={agentId}
              className="grid items-center gap-x-5 gap-y-3 px-4 py-3.5 md:grid-cols-[248px_minmax(0,1fr)_auto]"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <AgentMark agentId={agentId} size={20} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium" title={displayName}>{displayName}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--text-tertiary)]">
                    {quota?.planLabel && !isRelay && <span className="prov-tag">{quota.planLabel}</span>}
                    <span className="truncate" title={isRelay ? relayLabel : undefined}>
                      {isRelay ? t(`中转 · ${relayLabel}`, `Relay · ${relayLabel}`) : t('官方账号', 'Official account')}
                    </span>
                  </div>
                </div>
              </div>

              <div className="min-w-0">
                {quota && quota.windows.length > 0 ? (
                  <div className="space-y-2">
                    {isRelay && (
                      <div className="text-[12px] text-[var(--text-secondary)]">
                        {t(
                          `当前请求实际走「${relayLabel}」，不扣下方官方订阅额度。`,
                          `Active traffic uses "${relayLabel}"; official quota below is not billed.`,
                        )}
                      </div>
                    )}
                    <div className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
                      {quota.windows.slice(0, 4).map((w) => (
                        <QuotaBar key={w.id} w={w} now={now} />
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="truncate text-[12.5px] text-[var(--text-secondary)]" title={quota ? (isEn ? quota.enNote : quota.note) : ''}>
                    {isRelay
                      ? t(`已接入「${relayLabel}」，费用按中转计，本地仍统计 Token 明细`, `Routed via "${relayLabel}". Billed by relay; local token ledger still active.`)
                      : quota?.status === 'needs_login'
                        ? t('未登录官方账号', 'Official account not signed in')
                        : quota?.status === 'expired'
                          ? t('官方登录已过期', 'Official sign-in expired')
                          : quota
                            ? (isEn ? quota.enNote : quota.note)
                            : t('使用中转或 CLI 本地凭证', 'Using local CLI credentials')}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-1.5">
                {switchable && slot && (slot.items.length > 0 || slot.current !== 'official') && (
                  <div className="relative flex items-center">
                    {busy && <Loader2 size={13} className="mr-1.5 animate-spin text-[var(--text-tertiary)]" />}
                    <select
                      aria-label={t(`切换 ${displayName} 线路`, `Switch ${displayName} route`)}
                      disabled={Boolean(switchingAgent)}
                      value={slot.current || '__unsaved__'}
                      onChange={(e) => {
                        const nextId = e.target.value
                        if (nextId === '__unsaved__') return
                        const label = nextId === 'official'
                          ? t('官方账号', 'Official account')
                          : slot.items.find((x) => x.id === nextId)?.name || nextId
                        onSwitchRoute(agentId, nextId, label)
                      }}
                      className="hs-input h-7.5 max-w-[152px] px-2 text-[12px]"
                    >
                      <option value="official">{t('官方账号', 'Official')}</option>
                      {slot.unsaved && !slot.current && (
                        <option value="__unsaved__" disabled>{slot.unsaved}</option>
                      )}
                      {slot.items.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={() => onOpenSettings(agentId)}
                    className="hs-icon-btn !h-7.5 !w-7.5"
                    title={t(`配置 ${displayName} 供应商`, `Configure ${displayName} providers`)}
                    aria-label={t(`配置 ${displayName}`, `Configure ${displayName}`)}
                  >
                    <Settings2 size={14} />
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** Isolated trend chart so mouse hover NEVER re-renders the rest of UsageView or tables. */
const TrendChart = memo(function TrendChart({
  series,
  ids,
  mode,
  pinnedDay,
  onToggleDay,
  name,
}: {
  series: UsageSeriesPoint[]
  ids: string[]
  mode: TrendMode
  pinnedDay: string | null
  onToggleDay: (day: string) => void
  name: (id: string) => string
}) {
  const { t } = useDesktopI18n()
  const [at, setAt] = useState<number | null>(null)
  const metric = (p: UsageSeriesPoint) => (mode === 'requests' ? p.requests : p.totalTokens)
  const max = niceMax(Math.max(1, ...series.map(metric)))
  const every = Math.max(1, Math.ceil(series.length / 10))

  return (
    <div>
      <div className="relative ml-11 h-[182px]" onMouseLeave={() => setAt(null)}>
        {[1, 0.5, 0].map((f) => (
          <div
            key={f}
            className="pointer-events-none absolute inset-x-0 border-t border-[var(--border-subtle)]"
            style={{ top: `${(1 - f) * 100}%` }}
          >
            <span className="absolute -left-11 w-9 -translate-y-1/2 text-right text-[11px] text-[var(--text-tertiary)] tabular-nums">
              {f ? short(max * f) : '0'}
            </span>
          </div>
        ))}
        <div className="absolute inset-0 flex items-end">
          {series.map((p, i) => {
            const val = metric(p)
            const clickable = DAY_RE.test(p.key)
            const pinned = clickable && pinnedDay === p.key
            const heightPct = val > 0 ? Math.max(2, (val / max) * 100) : 0
            return (
              <div
                key={p.key}
                tabIndex={0}
                role={clickable ? 'button' : undefined}
                aria-pressed={clickable ? pinned : undefined}
                aria-label={`${p.label} ${short(val)}`}
                onClick={() => clickable && onToggleDay(p.key)}
                onKeyDown={(e) => {
                  if (clickable && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault()
                    onToggleDay(p.key)
                  }
                }}
                onMouseEnter={() => setAt(i)}
                onFocus={() => setAt(i)}
                onBlur={() => setAt(null)}
                className={`relative flex h-full min-w-0 flex-1 items-end justify-center rounded-[4px] outline-none ${clickable ? 'cursor-pointer' : ''} ${at === i || pinned ? 'bg-[var(--bg-hover)]' : ''}`}
              >
                <div
                  className={`flex w-[62%] max-w-[26px] flex-col-reverse gap-[1.5px] overflow-hidden rounded-t-[4px] ${pinned ? 'ring-2 ring-[var(--control-on)] ring-offset-1 ring-offset-[var(--bg-surface)]' : ''}`}
                  style={{ height: `${heightPct}%` }}
                >
                  {mode === 'requests' ? (
                    <div className="h-full w-full" style={{ background: 'var(--control-on)' }} />
                  ) : mode === 'tokens' ? (
                    [
                      [p.cacheReadTokens, 'var(--tok-cache-read)'],
                      [p.cacheWriteTokens, 'var(--tok-cache-write)'],
                      [p.inputTokens, 'var(--tok-input)'],
                      [p.outputTokens, 'var(--tok-output)'],
                    ]
                      .filter(([v]) => Number(v) > 0)
                      .map(([v, bg], idx) => (
                        <div key={idx} className="min-h-px" style={{ flexGrow: Number(v), flexBasis: 0, background: String(bg) }} />
                      ))
                  ) : (
                    ids
                      .filter((id) => (p.byAgent[id] ?? 0) > 0)
                      .map((id) => (
                        <div key={id} className="min-h-px" style={{ flexGrow: p.byAgent[id], flexBasis: 0, background: color(id) }} />
                      ))
                  )}
                </div>

                {at === i && val > 0 && (
                  <div
                    className={`pointer-events-none absolute top-0 z-20 w-[198px] rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-card)] px-3 py-2 text-[12px] shadow-lg ${i > series.length / 2 ? 'right-full mr-1' : 'left-full ml-1'}`}
                  >
                    <div className="mb-1 flex justify-between font-semibold">
                      <span>{p.label}</span>
                      <span className="tabular-nums">
                        {mode === 'requests' ? `${p.requests.toLocaleString()} ${t('次', 'req')}` : short(p.totalTokens)}
                      </span>
                    </div>
                    {mode === 'tokens' ? (
                      <div className="space-y-0.5 text-[var(--text-secondary)]">
                        {[
                          [t('缓存读取', 'Cache read'), p.cacheReadTokens, 'var(--tok-cache-read)'],
                          [t('缓存写入', 'Cache write'), p.cacheWriteTokens, 'var(--tok-cache-write)'],
                          [t('纯输入', 'Input'), p.inputTokens, 'var(--tok-input)'],
                          [t('输出', 'Output'), p.outputTokens, 'var(--tok-output)'],
                        ].map(([lbl, num, bg]) => (
                          <div key={String(lbl)} className="flex items-center gap-1.5">
                            <i className="size-2 shrink-0 rounded-[2px]" style={{ background: String(bg) }} />
                            <span>{lbl}</span>
                            <span className="ml-auto tabular-nums">{short(Number(num))}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      [...ids]
                        .filter((id) => (p.byAgent[id] ?? 0) > 0)
                        .sort((a, b) => (p.byAgent[b] ?? 0) - (p.byAgent[a] ?? 0))
                        .map((id) => (
                          <div key={id} className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                            <i className="size-2 shrink-0 rounded-[2px]" style={{ background: color(id) }} />
                            <span className="truncate">{name(id)}</span>
                            <span className="ml-auto tabular-nums">{short(p.byAgent[id])}</span>
                          </div>
                        ))
                    )}
                    <div className="mt-1 border-t border-[var(--border-subtle)] pt-1 text-[11.5px] text-[var(--text-tertiary)]">
                      {t(`${p.requests.toLocaleString()} 次请求 · 缓存命中 ${cachedShare(p)}%`, `${p.requests.toLocaleString()} req · ${cachedShare(p)}% cache`)}
                      {clickable && <div className="mt-0.5">{t('点击柱条筛选当日明细', 'Click bar to filter day')}</div>}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <div className="mt-1.5 ml-11 flex text-[11px] text-[var(--text-tertiary)] tabular-nums">
        {series.map((p, i) => (
          <span key={p.key} className="min-w-0 flex-1 text-center whitespace-nowrap">
            {i % every === 0 ? p.label : ''}
          </span>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[var(--text-secondary)]">
        {mode === 'tokens'
          ? [
              [t('缓存读取', 'Cache read'), 'var(--tok-cache-read)'],
              [t('缓存写入', 'Cache write'), 'var(--tok-cache-write)'],
              [t('纯输入', 'Input'), 'var(--tok-input)'],
              [t('输出', 'Output'), 'var(--tok-output)'],
            ].map(([lbl, bg]) => (
              <span key={lbl} className="inline-flex items-center gap-1.5">
                <i className="size-2.5 rounded-[3px]" style={{ background: bg }} />
                {lbl}
              </span>
            ))
          : mode === 'agent' && ids.length > 1
            ? ids.map((id) => (
                <span key={id} className="inline-flex items-center gap-1.5">
                  <i className="size-2.5 rounded-[3px]" style={{ background: color(id) }} />
                  {name(id)}
                </span>
              ))
            : null}
      </div>
    </div>
  )
})

/** Isolated 24h hourly activity distribution. */
const HourlyChart = memo(function HourlyChart({ hourly }: { hourly: HourlyUsageRow[] }) {
  const { t } = useDesktopI18n()
  const [at, setAt] = useState<number | null>(null)
  const rows = useMemo(() => {
    const map = new Map<number, HourlyUsageRow>()
    for (const h of hourly) map.set(h.hour, h)
    return Array.from({ length: 24 }, (_, hour) => map.get(hour) ?? { hour, totalTokens: 0, requests: 0 })
  }, [hourly])
  const peak = useMemo(() => rows.reduce((best, r) => (r.totalTokens > best.totalTokens ? r : best), rows[0]), [rows])
  const max = Math.max(1, ...rows.map((r) => r.totalTokens))
  const hovered = at !== null ? rows[at] : null

  return (
    <div className="flex h-full flex-col rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 pt-4 pb-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-medium">{t('24 小时活跃分布', '24h activity')}</h3>
        <span className="text-[11.5px] text-[var(--text-tertiary)] tabular-nums">
          {hovered
            ? `${String(hovered.hour).padStart(2, '0')}:00 · ${short(hovered.totalTokens)} (${hovered.requests})`
            : peak.totalTokens > 0
              ? t(`高峰 ${String(peak.hour).padStart(2, '0')}:00`, `Peak ${String(peak.hour).padStart(2, '0')}:00`)
              : t('近 30 天', 'Last 30d')}
        </span>
      </div>
      <div className="mt-4 flex flex-1 items-end gap-[3px] min-h-[146px]" onMouseLeave={() => setAt(null)}>
        {rows.map((r) => {
          const pct = r.totalTokens > 0 ? Math.max(4, (r.totalTokens / max) * 100) : 2
          const active = at === r.hour
          return (
            <div
              key={r.hour}
              onMouseEnter={() => setAt(r.hour)}
              className="flex h-full min-w-0 flex-1 items-end"
              title={`${String(r.hour).padStart(2, '0')}:00 · ${short(r.totalTokens)} tokens · ${r.requests} req`}
            >
              <div
                className="w-full rounded-t-[3px] transition-opacity"
                style={{
                  height: `${pct}%`,
                  background: r.totalTokens > 0 ? 'var(--control-on)' : 'var(--bg-subtle)',
                  opacity: r.totalTokens === 0 ? 0.65 : active || at === null ? 0.9 : 0.4,
                }}
              />
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-[11px] text-[var(--text-tertiary)] tabular-nums">
        <span>00</span>
        <span>06</span>
        <span>12</span>
        <span>18</span>
        <span>23</span>
      </div>
      <div className="mt-2.5 text-[11.5px] text-[var(--text-tertiary)] tabular-nums">
        {peak.totalTokens > 0
          ? t(`峰值时段消耗 ${short(peak.totalTokens)} · ${peak.requests.toLocaleString()} 次请求`, `Peak hour: ${short(peak.totalTokens)} · ${peak.requests.toLocaleString()} req`)
          : t('暂无小时级分布数据', 'No hourly activity yet')}
      </div>
    </div>
  )
})

function Pager({
  page,
  totalPages,
  total,
  pageSize,
  loading,
  onPage,
  onPageSize,
}: {
  page: number
  totalPages: number
  total: number
  pageSize: number
  loading?: boolean
  onPage: (p: number) => void
  onPageSize: (s: number) => void
}) {
  const { t } = useDesktopI18n()
  return (
    <div className="usage-pager">
      <div className="flex items-center gap-3 tabular-nums">
        <span>{t(`共 ${total.toLocaleString()} 条 · 第 ${page} / ${Math.max(1, totalPages)} 页`, `${total.toLocaleString()} items · Page ${page} / ${Math.max(1, totalPages)}`)}</span>
        <label className="inline-flex items-center gap-1.5">
          <span>{t('每页', 'Per page')}</span>
          <select
            aria-label={t('每页条数', 'Rows per page')}
            value={pageSize}
            onChange={(e) => onPageSize(Number(e.target.value))}
            className="hs-input h-6.5 px-1.5 text-[12px]"
          >
            <option value={10}>10</option>
            <option value={20}>20</option>
            <option value={50}>50</option>
          </select>
        </label>
      </div>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={loading || page <= 1}
          onClick={() => onPage(page - 1)}
          className="hs-btn-surface h-7 px-2.5 text-[12px] disabled:opacity-45"
        >
          {t('上一页', 'Prev')}
        </button>
        <button
          type="button"
          disabled={loading || page >= totalPages}
          onClick={() => onPage(page + 1)}
          className="hs-btn-surface h-7 px-2.5 text-[12px] disabled:opacity-45"
        >
          {t('下一页', 'Next')}
        </button>
      </div>
    </div>
  )
}

function SortTh({
  label,
  active,
  dir,
  align = 'right',
  onClick,
}: {
  label: string
  active: boolean
  dir: SortDir
  align?: 'left' | 'right'
  onClick: () => void
}) {
  return (
    <th className={align === 'right' ? 'num' : ''}>
      <button
        type="button"
        onClick={onClick}
        className={`inline-flex items-center gap-1 hover:text-[var(--text-primary)] ${active ? 'text-[var(--text-primary)] font-semibold' : ''}`}
      >
        <span>{label}</span>
        {active && (dir === 'desc' ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
      </button>
    </th>
  )
}

export function UsageView({
  agents,
  peers = [],
  onToast,
  onUsageLoaded,
  onOpenAgentSettings,
  onProviderSwitched,
}: UsageViewProps) {
  const { t, isEn } = useDesktopI18n()
  const [hostId, setHostId] = useState('local')
  const [range, setRange] = useState<UsageRangeKey>('7d')
  const [agentFilter, setAgentFilter] = useState<string>('all')
  const [trendMode, setTrendMode] = useState<TrendMode>('agent')
  const [pinnedDay, setPinnedDay] = useState<string | null>(null)
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('models')
  const [searchDraft, setSearchDraft] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [sortBy, setSortBy] = useState<string>('totalTokens')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const [hostMenuOpen, setHostMenuOpen] = useState(false)
  const hostMenuRef = useRef<HTMLDivElement | null>(null)

  const [data, setData] = useState<UsageSummarySnapshot | null>(null)
  const [quotas, setQuotas] = useState<OAuthQuotasResponse | null>(null)
  const [providersState, setProvidersState] = useState<ProvidersState | null>(null)
  const [switchingAgent, setSwitchingAgent] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)

  // Lazy server-paginated sessions state
  const [sessionsPage, setSessionsPage] = useState<UsageSessionsPage | null>(null)
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState('')
  const sessionsSeq = useRef(0)

  const calls = useRef({ onToast, onUsageLoaded, onProviderSwitched, t })
  calls.current = { onToast, onUsageLoaded, onProviderSwitched, t }
  const seq = useRef(0)

  const devices = useMemo(() => peers.filter((p) => !p.revoked && p.online), [peers])
  const activePeer = useMemo(() => (hostId === 'local' ? null : devices.find((p) => p.hostId === hostId) ?? null), [devices, hostId])
  const canSwitch = hostId === 'local' || activePeer?.grant === 'full'

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => {
    if (!hostMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (hostMenuRef.current && !hostMenuRef.current.contains(e.target as Node)) setHostMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHostMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [hostMenuOpen])

  // A device that went offline cannot be read any more.
  useEffect(() => {
    if (hostId !== 'local' && !peers.some((p) => p.hostId === hostId && p.online && !p.revoked)) {
      setHostId('local')
    }
  }, [hostId, peers])

  // Debounce search input by 200ms to keep filtering & session RPC smooth under large datasets.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchDraft.trim())
      setPage(1)
    }, 200)
    return () => window.clearTimeout(timer)
  }, [searchDraft])

  // Reset pagination & day pin cleanly when switching scope.
  useEffect(() => {
    setPage(1)
    setExpandedKey(null)
  }, [hostId, range, agentFilter, ledgerTab, pinnedDay, pageSize])

  useEffect(() => {
    setPinnedDay(null)
  }, [hostId, range])

  const load = useCallback(async (forceRefresh: boolean) => {
    const mine = ++seq.current
    const key = (k: string) => (hostId === 'local' ? k : `${k}:${hostId}`)
    setData(usageCache.peek<UsageSummarySnapshot>(key('summary'))?.value ?? null)
    setQuotas(usageCache.peek<OAuthQuotasResponse>(key('quotas'))?.value ?? null)
    setLoading(true)
    setError('')
    const tasks: [
      Promise<UsageSummarySnapshot>,
      Promise<OAuthQuotasResponse>,
      Promise<ProvidersState | null>,
    ] = [
      workspaceRpc<UsageSummarySnapshot>(hostId, 'usage.summary', { forceRefresh }),
      workspaceRpc<OAuthQuotasResponse>(hostId, 'usage.quotas', { forceRefresh }),
      canSwitch ? workspaceRpc<ProvidersState>(hostId, 'providers.list', {}).catch(() => null) : Promise.resolve(null),
    ]
    const [usage, quota, prov] = await Promise.allSettled(tasks)
    if (seq.current !== mine) return
    setLoading(false)
    if (usage.status === 'fulfilled') {
      usageCache.put(key('summary'), usage.value)
      setData(usage.value)
      if (hostId === 'local') calls.current.onUsageLoaded?.(usage.value)
    } else {
      setError(usage.reason instanceof Error ? usage.reason.message : String(usage.reason))
    }
    if (quota.status === 'fulfilled') {
      usageCache.put(key('quotas'), quota.value)
      setQuotas(quota.value)
    } else if (forceRefresh) {
      calls.current.onToast?.('error', calls.current.t('读取额度失败', 'Could not load quotas'))
    }
    if (prov.status === 'fulfilled') setProvidersState(prov.value)
  }, [hostId, canSwitch])

  useEffect(() => { void load(false) }, [load])

  // Live linkage: when a provider changes in Settings (or another window), refresh quotas & route indicators immediately.
  useEffect(() => {
    const stop = subscribeEvents((raw) => {
      const ev = hostId === 'local' ? raw : raw?.channel === 'peer:event' && raw.hostId === hostId ? raw.event : null
      if (ev?.channel === 'providers:changed') {
        usageCache.clear(hostId === 'local' ? 'quotas' : `quotas:${hostId}`)
        void Promise.allSettled([
          workspaceRpc<OAuthQuotasResponse>(hostId, 'usage.quotas', { forceRefresh: true }),
          canSwitch ? workspaceRpc<ProvidersState>(hostId, 'providers.list', {}) : Promise.resolve(null),
        ]).then(([qRes, pRes]) => {
          if (qRes.status === 'fulfilled') {
            usageCache.put(hostId === 'local' ? 'quotas' : `quotas:${hostId}`, qRes.value)
            setQuotas(qRes.value)
          }
          if (pRes.status === 'fulfilled' && pRes.value) setProvidersState(pRes.value)
        })
      }
    }, () => {})
    return stop
  }, [hostId, canSwitch])

  // Lazy server-side paginated fetch ONLY when the Sessions tab is active.
  const loadSessions = useCallback(async (forceRefresh = false) => {
    const mine = ++sessionsSeq.current
    setSessionsLoading(true)
    setSessionsError('')
    try {
      const serverSort = ['lastAt', 'totalTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'requests'].includes(sortBy)
        ? sortBy
        : 'lastAt'
      const res = await workspaceRpc<UsageSessionsPage>(hostId, 'usage.sessions', {
        range,
        agentId: agentFilter === 'all' ? '' : agentFilter,
        day: pinnedDay || '',
        query: searchQuery,
        sortBy: serverSort,
        sortDir,
        page,
        pageSize,
        forceRefresh,
      })
      if (sessionsSeq.current !== mine) return
      setSessionsPage(res)
    } catch (err) {
      if (sessionsSeq.current !== mine) return
      setSessionsError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sessionsSeq.current === mine) setSessionsLoading(false)
    }
  }, [hostId, range, agentFilter, pinnedDay, searchQuery, sortBy, sortDir, page, pageSize])

  useEffect(() => {
    if (ledgerTab === 'sessions') void loadSessions(false)
  }, [ledgerTab, loadSessions])

  const handleSwitchRoute = useCallback(async (agentId: string, id: string, label: string) => {
    setSwitchingAgent(agentId)
    try {
      const next = await workspaceRpc<ProvidersState>(hostId, 'providers.use', { agentId, id })
      setProvidersState(next)
      const qKey = hostId === 'local' ? 'quotas' : `quotas:${hostId}`
      usageCache.clear(qKey)
      calls.current.onProviderSwitched?.(hostId)
      const q = await workspaceRpc<OAuthQuotasResponse>(hostId, 'usage.quotas', { forceRefresh: true }).catch(() => null)
      if (q) {
        usageCache.put(qKey, q)
        setQuotas(q)
      }
      const agName = NAMES[agentId] || agentId
      calls.current.onToast?.(
        'success',
        calls.current.t(`${agName} 已切换到 ${label}`, `${agName} switched to ${label}`),
        calls.current.t('已写入本地 CLI 配置文件，新会话与终端立即生效。', 'Local CLI config updated; new turns & terminal follow immediately.'),
      )
    } catch (err) {
      calls.current.onToast?.('error', calls.current.t('切换失败', 'Switch failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setSwitchingAgent('')
    }
  }, [hostId])

  const name = useCallback(
    (id: string) => agents.find((a) => a.id === id)?.name.replace(/^Google /, '') || NAMES[id] || id,
    [agents],
  )

  const view = data?.ranges?.[range]
  const allAgentIds = useMemo(
    () => [...new Set((view?.byAgent ?? []).filter((a) => a.totalTokens > 0).map((a) => a.agentId))].sort((a, b) => rank(a) - rank(b)),
    [view],
  )

  // Filtered overview bucket (supports global agentFilter).
  const activeBucket: UsageBucket = useMemo(() => {
    if (!view) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0 }
    if (agentFilter === 'all') return view.bucket
    return view.byAgent.find((a) => a.agentId === agentFilter) ?? {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, requests: 0,
    }
  }, [view, agentFilter])

  const total = activeBucket.totalTokens
  const before = agentFilter === 'all' ? (view?.previousBucket.totalTokens ?? 0) : 0
  const change = before ? Math.round(((total - before) / before) * 100) : null
  const avgPerReq = activeBucket.requests > 0 ? Math.round(activeBucket.totalTokens / activeBucket.requests) : 0
  const inputTotal = totalInputOf(activeBucket)
  const ioRatio = activeBucket.outputTokens > 0 ? (inputTotal / activeBucket.outputTokens).toFixed(1) : '—'

  const span = range === '1d' ? t('今天', 'Today') : range === '7d' ? t('最近 7 天', 'Last 7 days') : t('最近 30 天', 'Last 30 days')
  const previous = range === '1d' ? t('昨天', 'yesterday') : range === '7d' ? t('前 7 天', 'the 7 days before') : t('前 30 天', 'the 30 days before')

  // Trend series respecting agentFilter cleanly
  const chartSeries = useMemo(() => {
    const raw = view?.series ?? []
    if (agentFilter === 'all') return raw
    return raw.map((p) => {
      const agTok = p.byAgent[agentFilter] ?? 0
      const ratio = p.totalTokens > 0 ? agTok / p.totalTokens : 0
      return {
        ...p,
        totalTokens: agTok,
        inputTokens: Math.round(p.inputTokens * ratio),
        outputTokens: Math.round(p.outputTokens * ratio),
        cacheReadTokens: Math.round(p.cacheReadTokens * ratio),
        cacheWriteTokens: Math.round(p.cacheWriteTokens * ratio),
        requests: Math.round(p.requests * ratio),
        byAgent: agTok > 0 ? { [agentFilter]: agTok } : {},
      }
    })
  }, [view, agentFilter])

  const chartIds = useMemo(
    () => (agentFilter === 'all' ? allAgentIds : [agentFilter]),
    [agentFilter, allAgentIds],
  )

  const toggleSort = useCallback((col: string) => {
    setPage(1)
    setSortBy((prev) => {
      if (prev === col) {
        setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
        return prev
      }
      setSortDir('desc')
      return col
    })
  }, [])

  const switchTab = (next: LedgerTab) => {
    setLedgerTab(next)
    setExpandedKey(null)
    setPage(1)
    if (next === 'sessions') setSortBy('lastAt')
    else if (next === 'daily') setSortBy('day')
    else setSortBy('totalTokens')
    setSortDir('desc')
  }

  // ---- Filtered & sorted ledger datasets (memoized, paginated) ----
  const modelRows = useMemo(() => {
    const q = searchQuery.toLowerCase()
    const list = (view?.byModel ?? []).filter((m) => {
      if (m.totalTokens <= 0) return false
      if (agentFilter !== 'all' && m.agentId !== agentFilter) return false
      if (q && !m.model.toLowerCase().includes(q) && !name(m.agentId).toLowerCase().includes(q)) return false
      return true
    })
    const mul = sortDir === 'asc' ? 1 : -1
    const valOf = (m: ModelUsageRow) => {
      if (sortBy === 'inputTokens') return m.inputTokens
      if (sortBy === 'outputTokens') return m.outputTokens
      if (sortBy === 'cacheReadTokens') return m.cacheReadTokens
      if (sortBy === 'requests') return m.requests
      if (sortBy === 'cacheHit') return cachedShare(m)
      return m.totalTokens
    }
    return [...list].sort((a, b) => (valOf(a) - valOf(b)) * mul || b.totalTokens - a.totalTokens)
  }, [view, agentFilter, searchQuery, sortBy, sortDir, name])

  const agentRows = useMemo(() => {
    const q = searchQuery.toLowerCase()
    const list = (view?.byAgent ?? []).filter((a) => {
      if (a.totalTokens <= 0) return false
      if (agentFilter !== 'all' && a.agentId !== agentFilter) return false
      if (q && !name(a.agentId).toLowerCase().includes(q) && !a.agentId.toLowerCase().includes(q)) return false
      return true
    })
    const mul = sortDir === 'asc' ? 1 : -1
    const valOf = (a: UsageBucket) => {
      if (sortBy === 'inputTokens') return a.inputTokens
      if (sortBy === 'outputTokens') return a.outputTokens
      if (sortBy === 'cacheReadTokens') return a.cacheReadTokens
      if (sortBy === 'requests') return a.requests
      if (sortBy === 'cacheHit') return cachedShare(a)
      return a.totalTokens
    }
    return [...list].sort((a, b) => (valOf(a) - valOf(b)) * mul || b.totalTokens - a.totalTokens)
  }, [view, agentFilter, searchQuery, sortBy, sortDir, name])

  const dailyRows = useMemo(() => {
    const q = searchQuery.toLowerCase()
    const base: Array<DailyUsageRow & { label: string }> = range === '30d' && data?.daily30?.length
      ? data.daily30.map((d) => ({ ...d, label: d.day }))
      : (view?.series ?? []).map((p) => ({
          day: p.key,
          label: p.label,
          inputTokens: p.inputTokens,
          outputTokens: p.outputTokens,
          cacheReadTokens: p.cacheReadTokens,
          cacheWriteTokens: p.cacheWriteTokens,
          totalTokens: p.totalTokens,
          requests: p.requests,
          byAgent: p.byAgent,
        }))
    const filtered = base
      .map((row) => {
        if (agentFilter === 'all') return row
        const agTok = row.byAgent?.[agentFilter] ?? 0
        const ratio = row.totalTokens > 0 ? agTok / row.totalTokens : 0
        return {
          ...row,
          totalTokens: agTok,
          inputTokens: Math.round(row.inputTokens * ratio),
          outputTokens: Math.round(row.outputTokens * ratio),
          cacheReadTokens: Math.round(row.cacheReadTokens * ratio),
          cacheWriteTokens: Math.round(row.cacheWriteTokens * ratio),
          requests: Math.round(row.requests * ratio),
          byAgent: agTok > 0 ? { [agentFilter]: agTok } : {},
        }
      })
      .filter((row) => {
        if (pinnedDay && row.day !== pinnedDay) return false
        if (q && !row.day.toLowerCase().includes(q) && !row.label.toLowerCase().includes(q)) return false
        return row.totalTokens > 0 || row.requests > 0
      })

    const mul = sortDir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      if (sortBy === 'day') return a.day.localeCompare(b.day) * mul
      if (sortBy === 'requests') return (a.requests - b.requests) * mul
      if (sortBy === 'cacheHit') return (cachedShare(a) - cachedShare(b)) * mul
      return (a.totalTokens - b.totalTokens) * mul
    })
  }, [range, data?.daily30, view?.series, agentFilter, pinnedDay, searchQuery, sortBy, sortDir])

  const clientRowsCount = ledgerTab === 'models' ? modelRows.length : ledgerTab === 'agents' ? agentRows.length : dailyRows.length
  const clientTotalPages = Math.max(1, Math.ceil(clientRowsCount / pageSize))
  const safePage = Math.min(page, ledgerTab === 'sessions' ? (sessionsPage?.totalPages ?? 1) : clientTotalPages)
  const sliceStart = (safePage - 1) * pageSize
  const pagedModels = useMemo(() => modelRows.slice(sliceStart, sliceStart + pageSize), [modelRows, sliceStart, pageSize])
  const pagedAgents = useMemo(() => agentRows.slice(sliceStart, sliceStart + pageSize), [agentRows, sliceStart, pageSize])
  const pagedDaily = useMemo(() => dailyRows.slice(sliceStart, sliceStart + pageSize), [dailyRows, sliceStart, pageSize])

  const handleExportCsv = () => {
    const stamp = new Date().toISOString().slice(0, 10)
    if (ledgerTab === 'models') {
      downloadCsv(
        `hsocial-usage-models-${range}-${stamp}.csv`,
        ['Agent', 'Model', 'TotalTokens', 'CacheRead', 'CacheWrite', 'Input', 'Output', 'CacheHit%', 'Requests'],
        modelRows.map((m) => [name(m.agentId), m.model, m.totalTokens, m.cacheReadTokens, m.cacheWriteTokens, m.inputTokens, m.outputTokens, cachedShare(m), m.requests]),
      )
    } else if (ledgerTab === 'agents') {
      downloadCsv(
        `hsocial-usage-agents-${range}-${stamp}.csv`,
        ['Agent', 'TotalTokens', 'CacheRead', 'CacheWrite', 'Input', 'Output', 'CacheHit%', 'Requests'],
        agentRows.map((a) => [name(a.agentId), a.totalTokens, a.cacheReadTokens, a.cacheWriteTokens, a.inputTokens, a.outputTokens, cachedShare(a), a.requests]),
      )
    } else if (ledgerTab === 'daily') {
      downloadCsv(
        `hsocial-usage-daily-${range}-${stamp}.csv`,
        ['Period', 'TotalTokens', 'CacheRead', 'CacheWrite', 'Input', 'Output', 'CacheHit%', 'Requests'],
        dailyRows.map((d) => [d.day, d.totalTokens, d.cacheReadTokens, d.cacheWriteTokens, d.inputTokens, d.outputTokens, cachedShare(d), d.requests]),
      )
    } else if (sessionsPage?.items.length) {
      downloadCsv(
        `hsocial-usage-sessions-${range}-p${sessionsPage.page}-${stamp}.csv`,
        ['LastAt', 'Agent', 'Project', 'Model', 'TotalTokens', 'CacheRead', 'CacheWrite', 'Input', 'Output', 'CacheHit%', 'Requests'],
        sessionsPage.items.map((s) => [s.lastAt, name(s.agentId), s.project, s.model, s.totalTokens, s.cacheReadTokens, s.cacheWriteTokens, s.inputTokens, s.outputTokens, s.cacheHitRate, s.requests]),
      )
    }
    onToast?.('success', t('已导出当前明细 CSV', 'Exported CSV'))
  }

  const handleRefresh = () => {
    void load(true)
    if (ledgerTab === 'sessions') void loadSessions(true)
  }

  const sources = data?.sources
  const totalFiles = sources
    ? (sources.claudeFiles + sources.codexFiles + (sources.geminiFiles ?? 0) + (sources.kimiFiles ?? 0) + (sources.qwenFiles ?? 0) + (sources.opencodeFiles ?? 0))
    : 0

  return (
    <div className="usage-page h-full overflow-y-auto px-5 py-6 text-[var(--text-primary)] sm:px-8">
      <div className="mx-auto max-w-[1040px] space-y-6">
        {/* Top Control Bar: Clean Time Axis + Unified Machine Popover Picker */}
        <header className="flex flex-wrap items-center gap-2.5">
          <div className="hs-seg inline-flex">
            {(['1d', '7d', '30d'] as const).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={range === key}
                onClick={() => setRange(key)}
                className={`hs-seg-btn !h-[28px] !px-3 !text-[12.5px] ${range === key ? 'hs-seg-btn-active' : ''}`}
              >
                {key === '1d' ? t('今天', 'Today') : key === '7d' ? t('7 天', '7 days') : t('30 天', '30 days')}
              </button>
            ))}
          </div>

          {devices.length > 0 && (
            <div ref={hostMenuRef} className="relative">
              <button
                type="button"
                aria-expanded={hostMenuOpen}
                aria-haspopup="menu"
                onClick={() => setHostMenuOpen((v) => !v)}
                className="hs-btn-surface inline-flex h-[32px] items-center gap-2 px-3 text-[12.5px]"
              >
                <Monitor size={13.5} className="text-[var(--text-tertiary)]" />
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
                <span className="max-w-[140px] truncate font-medium">
                  {hostId === 'local' ? t('本机', 'This device') : activePeer?.name || hostId}
                </span>
                <span className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
                  ({devices.length + 1})
                </span>
                <ChevronDown size={13} className={`text-[var(--text-tertiary)] transition-transform ${hostMenuOpen ? 'rotate-180' : ''}`} />
              </button>
              {hostMenuOpen && (
                <div
                  role="menu"
                  aria-label={t('选择统计设备', 'Select host machine')}
                  className="ks-picker-popover absolute top-[calc(100%+6px)] left-0 z-30 min-w-[210px] p-1.5"
                >
                  <div className="px-2.5 py-1 text-[11px] text-[var(--text-tertiary)]">
                    {t('切换统计机器', 'Switch machine')}
                  </div>
                  {[
                    { id: 'local', label: t('本机', 'This device'), sub: t('当前电脑', 'Local') },
                    ...devices.map((d) => ({
                      id: d.hostId,
                      label: d.name,
                      sub: d.platform || t('已连接节点', 'Online peer'),
                    })),
                  ].map((item) => {
                    const selected = hostId === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          setHostId(item.id)
                          setHostMenuOpen(false)
                        }}
                        className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                        style={{ background: selected ? 'var(--bg-selected)' : undefined }}
                      >
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)]" />
                        <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                        <span className="text-[11px] text-[var(--text-tertiary)]">{item.sub}</span>
                        {selected && <Check size={13} className="shrink-0 text-[var(--control-on)]" />}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          <div className="ml-auto flex items-center gap-2">
            {data?.scannedAt && (
              <span className="hidden text-[12px] text-[var(--text-tertiary)] tabular-nums sm:inline">
                {t(`更新于 ${new Date(data.scannedAt).toLocaleTimeString()}`, `Updated ${new Date(data.scannedAt).toLocaleTimeString()}`)}
              </span>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={handleRefresh}
              className="hs-icon-btn"
              aria-label={t('刷新', 'Refresh')}
              title={t('重新扫描日志并刷新额度', 'Rescan logs & refresh quotas')}
            >
              <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </header>

        {error && <p role="alert" className="set-note-bad">{t(`读取用量失败：${error}`, `Could not load usage: ${error}`)}</p>}

        {/* Section 1: Quotas & Live Routes */}
        <QuotasAndRoutes
          quotas={quotas}
          providersState={providersState}
          canSwitch={canSwitch}
          switchingAgent={switchingAgent}
          now={now}
          onSwitchRoute={(agentId, id, label) => void handleSwitchRoute(agentId, id, label)}
          onOpenSettings={onOpenAgentSettings ? (agentId) => onOpenAgentSettings(hostId, agentId) : undefined}
        />

        {/* Section 2–5: Token Overview, Trend + 24h, Paginated Ledger, Insights */}
        {view ? (
          <>
            {/* 1-Click Agent Filter Chips (with icons & token share) */}
            {allAgentIds.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('按智能体快速筛选', 'Quick filter by agent')}>
                <button
                  type="button"
                  aria-pressed={agentFilter === 'all'}
                  onClick={() => setAgentFilter('all')}
                  className="inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    borderColor: agentFilter === 'all' ? 'var(--control-on)' : 'var(--border-default)',
                    background: agentFilter === 'all' ? 'var(--bg-selected)' : 'var(--bg-surface)',
                    color: agentFilter === 'all' ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  <span>{t('全部智能体', 'All agents')}</span>
                  <span className="font-mono-code text-[11px] opacity-70 tabular-nums">{short(view.bucket.totalTokens)}</span>
                </button>
                {allAgentIds.map((id) => {
                  const row = view.byAgent.find((a) => a.agentId === id)
                  const active = agentFilter === id
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setAgentFilter(active ? 'all' : id)}
                      className="inline-flex h-[30px] items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{
                        borderColor: active ? 'var(--control-on)' : 'var(--border-default)',
                        background: active ? 'var(--bg-selected)' : 'var(--bg-surface)',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <AgentMark agentId={id} size={14} />
                      <span>{name(id)}</span>
                      {row && <span className="font-mono-code text-[11px] opacity-70 tabular-nums">{short(row.totalTokens)}</span>}
                    </button>
                  )
                })}
              </div>
            )}

            {/* Section 2: Detailed 4-Part Token Overview */}
            <section>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
                    <span>{t(`${span}消耗`, `${span}`)}</span>
                    {agentFilter !== 'all' && (
                      <span className="prov-tag">
                        {name(agentFilter)}
                        <button type="button" onClick={() => setAgentFilter('all')} aria-label={t('清除智能体筛选', 'Clear agent filter')} className="ml-0.5 hover:text-[var(--text-primary)]">
                          <X size={11} />
                        </button>
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="text-[36px] leading-tight font-semibold tracking-tight tabular-nums" title={total.toLocaleString()}>
                      {short(total)}
                    </span>
                    <span className="text-[14px] text-[var(--text-secondary)]">tokens</span>
                    {change !== null && total > 0 && (
                      <span className="text-[13px] text-[var(--text-secondary)]">
                        {change === 0
                          ? t(`和${previous}持平`, `same as ${previous}`)
                          : change > 0
                            ? t(`比${previous}多 ${change}%`, `+${change}% vs ${previous}`)
                            : t(`比${previous}少 ${-change}%`, `-${-change}% vs ${previous}`)}
                      </span>
                    )}
                  </div>
                </div>
                {total > 0 && (
                  <div className="text-[12.5px] text-[var(--text-secondary)] tabular-nums">
                    {t(
                      `缓存命中 ${cachedShare(activeBucket)}% · 输入/输出比 ${ioRatio}:1`,
                      `${cachedShare(activeBucket)}% cache hit · ${ioRatio}:1 in/out`,
                    )}
                  </div>
                )}
              </div>

              <div className="mt-3 overflow-hidden rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
                <div className="px-4 pt-3.5 pb-3">
                  <TokenBar4 b={activeBucket} />
                </div>
                <div className="grid grid-cols-2 divide-x divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)] sm:grid-cols-5 sm:divide-y-0">
                  {[
                    {
                      dot: 'var(--tok-cache-read)',
                      label: t('缓存读取', 'Cache read'),
                      value: short(activeBucket.cacheReadTokens),
                      exact: activeBucket.cacheReadTokens.toLocaleString(),
                      sub: t(`占输入 ${cachedShare(activeBucket)}%`, `${cachedShare(activeBucket)}% of input`),
                    },
                    {
                      dot: 'var(--tok-cache-write)',
                      label: t('缓存写入', 'Cache write'),
                      value: short(activeBucket.cacheWriteTokens),
                      exact: activeBucket.cacheWriteTokens.toLocaleString(),
                      sub: t(`占输入 ${sharePct(activeBucket.cacheWriteTokens, inputTotal)}%`, `${sharePct(activeBucket.cacheWriteTokens, inputTotal)}% of input`),
                    },
                    {
                      dot: 'var(--tok-input)',
                      label: t('纯输入', 'New input'),
                      value: short(activeBucket.inputTokens),
                      exact: activeBucket.inputTokens.toLocaleString(),
                      sub: t(`占输入 ${sharePct(activeBucket.inputTokens, inputTotal)}%`, `${sharePct(activeBucket.inputTokens, inputTotal)}% of input`),
                    },
                    {
                      dot: 'var(--tok-output)',
                      label: t('模型输出', 'Output'),
                      value: short(activeBucket.outputTokens),
                      exact: activeBucket.outputTokens.toLocaleString(),
                      sub: t(`占总计 ${sharePct(activeBucket.outputTokens, total)}%`, `${sharePct(activeBucket.outputTokens, total)}% of total`),
                    },
                    {
                      dot: 'var(--text-tertiary)',
                      label: t('请求与会话', 'Requests'),
                      value: activeBucket.requests.toLocaleString(),
                      exact: `${activeBucket.requests.toLocaleString()} req`,
                      sub: [
                        t(`均 ${short(avgPerReq)}/次`, `avg ${short(avgPerReq)}`),
                        agentFilter === 'all' && view.sessionCount ? t(`${view.sessionCount} 会话`, `${view.sessionCount} sess`) : '',
                      ].filter(Boolean).join(' · '),
                    },
                  ].map((m) => (
                    <div key={m.label} className="min-w-0 px-3.5 py-3">
                      <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-tertiary)]">
                        <i className="size-2 shrink-0 rounded-[2px]" style={{ background: m.dot }} />
                        <span className="truncate">{m.label}</span>
                      </div>
                      <div className="mt-1 text-[17px] font-semibold tabular-nums" title={m.exact}>{m.value}</div>
                      <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-tertiary)] tabular-nums">{m.sub}</div>
                    </div>
                  ))}
                </div>
              </div>
            </section>

            {/* Section 3: Trend Chart + 24h Distribution */}
            <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_272px]">
              <div className="min-w-0 rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 pt-4 pb-3.5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-[13px] font-medium">{t('消耗趋势', 'Usage trend')}</h3>
                    {pinnedDay && (
                      <span className="prov-tag">
                        {t(`已筛选 ${pinnedDay}`, `Day ${pinnedDay}`)}
                        <button type="button" onClick={() => setPinnedDay(null)} aria-label={t('取消日期筛选', 'Clear day filter')} className="ml-0.5 hover:text-[var(--text-primary)]">
                          <X size={11} />
                        </button>
                      </span>
                    )}
                  </div>
                  <div className="hs-seg inline-flex">
                    {([
                      ['agent', t('按智能体', 'By agent')],
                      ['tokens', t('按 4 类 Token', 'By token type')],
                      ['requests', t('按请求数', 'Requests')],
                    ] as const).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={trendMode === mode}
                        onClick={() => setTrendMode(mode)}
                        className={`hs-seg-btn !h-[24px] !px-2.5 !text-[11.5px] ${trendMode === mode ? 'hs-seg-btn-active' : ''}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {total > 0 ? (
                  <TrendChart
                    series={chartSeries}
                    ids={chartIds}
                    mode={trendMode}
                    pinnedDay={pinnedDay}
                    onToggleDay={(day) => setPinnedDay((old) => (old === day ? null : day))}
                    name={name}
                  />
                ) : (
                  <p className="py-16 text-center text-[13px] text-[var(--text-tertiary)]">{t('这段时间还没有用量记录', 'Nothing used in this period')}</p>
                )}
              </div>

              <HourlyChart hourly={data?.hourly ?? []} />
            </section>

            {/* Section 4: Paginated Usage Ledger (4 Tabs) */}
            <section>
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-[15px] font-semibold">{t('用量明细账本', 'Detailed usage ledger')}</h2>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  disabled={ledgerTab === 'sessions' ? !(sessionsPage?.items.length) : clientRowsCount === 0}
                  className="hs-btn-surface inline-flex h-7.5 items-center gap-1.5 px-2.5 text-[12px] disabled:opacity-45"
                >
                  <Download size={13} />
                  {t('导出 CSV', 'Export CSV')}
                </button>
              </div>

              <div className="overflow-hidden rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
                {/* Tabs + Search Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
                  <div className="hs-seg inline-flex overflow-x-auto">
                    {([
                      ['models', t('按模型', 'By model'), modelRows.length],
                      ['agents', t('按智能体', 'By agent'), agentRows.length],
                      ['daily', t('按日明细', 'Daily'), dailyRows.length],
                      ['sessions', t('会话流水', 'Sessions'), sessionsPage?.total ?? view.sessionCount ?? null],
                    ] as const).map(([tab, label, count]) => (
                      <button
                        key={tab}
                        type="button"
                        aria-pressed={ledgerTab === tab}
                        onClick={() => switchTab(tab)}
                        className={`hs-seg-btn !h-[26px] !px-2.5 !text-[12px] whitespace-nowrap ${ledgerTab === tab ? 'hs-seg-btn-active' : ''}`}
                      >
                        {label}
                        {count !== null && <span className="ml-1 text-[11px] opacity-70 tabular-nums">{count}</span>}
                      </button>
                    ))}
                  </div>

                  <div className="relative min-w-[180px] flex-1 sm:max-w-[240px]">
                    <Search size={13} className="pointer-events-none absolute top-2 left-2.5 text-[var(--text-tertiary)]" />
                    <input
                      type="search"
                      value={searchDraft}
                      onChange={(e) => setSearchDraft(e.target.value)}
                      aria-label={t('搜索明细', 'Search ledger')}
                      placeholder={
                        ledgerTab === 'sessions'
                          ? t('搜索项目、模型或智能体…', 'Search project, model, agent…')
                          : t('筛选模型、智能体或日期…', 'Filter model, agent, date…')
                      }
                      className="hs-input h-[28px] w-full pr-2.5 pl-7.5 text-[12px]"
                    />
                  </div>
                </div>

                {/* Tab 1: Models (Client-Paginated) */}
                {ledgerTab === 'models' && (
                  <>
                    <div className="usage-table-wrap">
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>{t('模型与智能体', 'Model & agent')}</th>
                            <SortTh label={t('总 Token', 'Total')} active={sortBy === 'totalTokens'} dir={sortDir} onClick={() => toggleSort('totalTokens')} />
                            <SortTh label={t('缓存读取', 'Cache read')} active={sortBy === 'cacheReadTokens'} dir={sortDir} onClick={() => toggleSort('cacheReadTokens')} />
                            <SortTh label={t('纯输入', 'Input')} active={sortBy === 'inputTokens'} dir={sortDir} onClick={() => toggleSort('inputTokens')} />
                            <SortTh label={t('输出', 'Output')} active={sortBy === 'outputTokens'} dir={sortDir} onClick={() => toggleSort('outputTokens')} />
                            <SortTh label={t('缓存命中', 'Cache %')} active={sortBy === 'cacheHit'} dir={sortDir} onClick={() => toggleSort('cacheHit')} />
                            <SortTh label={t('请求数', 'Req')} active={sortBy === 'requests'} dir={sortDir} onClick={() => toggleSort('requests')} />
                          </tr>
                        </thead>
                        <tbody>
                          {pagedModels.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="py-10 text-center text-[var(--text-tertiary)]">
                                {t('没有匹配的模型记录', 'No matching models')}
                              </td>
                            </tr>
                          ) : (
                            pagedModels.map((m) => {
                              const rowKey = `${m.agentId}:${m.model}`
                              const open = expandedKey === rowKey
                              const hit = cachedShare(m)
                              return (
                                <Fragment key={rowKey}>
                                  <tr
                                    className="usage-row-btn"
                                    onClick={() => setExpandedKey(open ? null : rowKey)}
                                  >
                                    <td>
                                      <div className="flex items-center gap-2 min-w-0">
                                        {open ? <ChevronDown size={13} className="shrink-0 text-[var(--text-tertiary)]" /> : <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />}
                                        <AgentMark agentId={m.agentId} size={14} />
                                        <span className="font-mono-code truncate font-medium" title={m.model}>{m.model}</span>
                                        <span className="prov-tag">{name(m.agentId)}</span>
                                      </div>
                                    </td>
                                    <td className="num font-medium" title={m.totalTokens.toLocaleString()}>
                                      {short(m.totalTokens)}
                                      <span className="ml-1.5 text-[11px] text-[var(--text-tertiary)]">{sharePct(m.totalTokens, total)}%</span>
                                    </td>
                                    <td className="num text-[var(--text-secondary)]">{short(m.cacheReadTokens)}</td>
                                    <td className="num text-[var(--text-secondary)]">{short(m.inputTokens)}</td>
                                    <td className="num text-[var(--text-secondary)]">{short(m.outputTokens)}</td>
                                    <td className="num">{hit}%</td>
                                    <td className="num">{m.requests.toLocaleString()}</td>
                                  </tr>
                                  {open && (
                                    <tr className="bg-[var(--bg-subtle)]/55">
                                      <td colSpan={7} className="!py-3 !px-5">
                                        <div className="space-y-2">
                                          <TokenBar4 b={m} />
                                          <div className="grid grid-cols-2 gap-3 text-[12px] sm:grid-cols-5 tabular-nums">
                                            <div><span className="text-[var(--text-tertiary)]">{t('缓存读取', 'Cache read')}</span><div className="font-medium">{m.cacheReadTokens.toLocaleString()}</div></div>
                                            <div><span className="text-[var(--text-tertiary)]">{t('缓存写入', 'Cache write')}</span><div className="font-medium">{m.cacheWriteTokens.toLocaleString()}</div></div>
                                            <div><span className="text-[var(--text-tertiary)]">{t('纯输入', 'Input')}</span><div className="font-medium">{m.inputTokens.toLocaleString()}</div></div>
                                            <div><span className="text-[var(--text-tertiary)]">{t('输出', 'Output')}</span><div className="font-medium">{m.outputTokens.toLocaleString()}</div></div>
                                            <div><span className="text-[var(--text-tertiary)]">{t('均次消耗', 'Avg / req')}</span><div className="font-medium">{short(m.requests ? m.totalTokens / m.requests : 0)}</div></div>
                                          </div>
                                        </div>
                                      </td>
                                    </tr>
                                  )}
                                </Fragment>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                    <Pager page={safePage} totalPages={clientTotalPages} total={modelRows.length} pageSize={pageSize} onPage={setPage} onPageSize={setPageSize} />
                  </>
                )}

                {/* Tab 2: Agents */}
                {ledgerTab === 'agents' && (
                  <>
                    <div className="usage-table-wrap">
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>{t('智能体', 'Agent')}</th>
                            <SortTh label={t('总 Token', 'Total')} active={sortBy === 'totalTokens'} dir={sortDir} onClick={() => toggleSort('totalTokens')} />
                            <SortTh label={t('缓存读取', 'Cache read')} active={sortBy === 'cacheReadTokens'} dir={sortDir} onClick={() => toggleSort('cacheReadTokens')} />
                            <SortTh label={t('纯输入', 'Input')} active={sortBy === 'inputTokens'} dir={sortDir} onClick={() => toggleSort('inputTokens')} />
                            <SortTh label={t('输出', 'Output')} active={sortBy === 'outputTokens'} dir={sortDir} onClick={() => toggleSort('outputTokens')} />
                            <SortTh label={t('缓存命中', 'Cache %')} active={sortBy === 'cacheHit'} dir={sortDir} onClick={() => toggleSort('cacheHit')} />
                            <SortTh label={t('请求数', 'Req')} active={sortBy === 'requests'} dir={sortDir} onClick={() => toggleSort('requests')} />
                          </tr>
                        </thead>
                        <tbody>
                          {pagedAgents.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="py-10 text-center text-[var(--text-tertiary)]">
                                {t('没有匹配的智能体记录', 'No matching agents')}
                              </td>
                            </tr>
                          ) : (
                            pagedAgents.map((a) => {
                              const open = expandedKey === a.agentId
                              const subModels = (view.byModel ?? []).filter((m) => m.agentId === a.agentId).slice(0, 6)
                              return (
                                <Fragment key={a.agentId}>
                                  <tr className="usage-row-btn" onClick={() => setExpandedKey(open ? null : a.agentId)}>
                                    <td>
                                      <div className="flex items-center gap-2">
                                        {open ? <ChevronDown size={13} className="shrink-0 text-[var(--text-tertiary)]" /> : <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />}
                                        <AgentMark agentId={a.agentId} size={15} />
                                        <span className="font-medium">{name(a.agentId)}</span>
                                        {a.estimatedTokens ? <span className="prov-tag">{t('含估算', 'Est.')}</span> : null}
                                      </div>
                                    </td>
                                    <td className="num font-medium">
                                      {short(a.totalTokens)}
                                      <span className="ml-1.5 text-[11px] text-[var(--text-tertiary)]">{sharePct(a.totalTokens, total)}%</span>
                                    </td>
                                    <td className="num text-[var(--text-secondary)]">{short(a.cacheReadTokens)}</td>
                                    <td className="num text-[var(--text-secondary)]">{short(a.inputTokens)}</td>
                                    <td className="num text-[var(--text-secondary)]">{short(a.outputTokens)}</td>
                                    <td className="num">{cachedShare(a)}%</td>
                                    <td className="num">{a.requests.toLocaleString()}</td>
                                  </tr>
                                  {open && (
                                    <tr className="bg-[var(--bg-subtle)]/55">
                                      <td colSpan={7} className="!py-3 !px-5">
                                        <div className="space-y-2.5 text-[12px]">
                                          <TokenBar4 b={a} />
                                          {subModels.length > 0 && (
                                            <div className="flex flex-wrap gap-2">
                                              {subModels.map((m) => (
                                                <span key={m.model} className="prov-tag font-mono-code">
                                                  {m.model} · {short(m.totalTokens)}
                                                </span>
                                              ))}
                                            </div>
                                          )}
                                          <div className="flex items-center justify-between text-[var(--text-tertiary)]">
                                            <span>
                                              {a.estimatedTokens
                                                ? t(`其中 ${short(a.estimatedTokens)} 为智能体未上报时的估算值`, `${short(a.estimatedTokens)} estimated where agent omitted usage`)
                                                : t(`缓存写入 ${short(a.cacheWriteTokens)} · 均次 ${short(a.requests ? a.totalTokens / a.requests : 0)}`, `Cache write ${short(a.cacheWriteTokens)} · avg ${short(a.requests ? a.totalTokens / a.requests : 0)}/req`)}
                                            </span>
                                            <button
                                              type="button"
                                              className="set-link"
                                              onClick={(e) => {
                                                e.stopPropagation()
                                                setAgentFilter(a.agentId)
                                                switchTab('sessions')
                                              }}
                                            >
                                              {t('查看该智能体会话流水 →', 'View sessions →')}
                                            </button>
                                          </div>
                                        </div>
                                      </td>
                                    </tr>
                                  )}
                                </Fragment>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                    {agentRows.length > pageSize && (
                      <Pager page={safePage} totalPages={clientTotalPages} total={agentRows.length} pageSize={pageSize} onPage={setPage} onPageSize={setPageSize} />
                    )}
                  </>
                )}

                {/* Tab 3: Daily (Paginated, uses daily30 for 30d) */}
                {ledgerTab === 'daily' && (
                  <>
                    <div className="usage-table-wrap">
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <SortTh label={range === '1d' ? t('时段', 'Slot') : t('日期', 'Date')} active={sortBy === 'day'} dir={sortDir} align="left" onClick={() => toggleSort('day')} />
                            <SortTh label={t('总 Token', 'Total')} active={sortBy === 'totalTokens'} dir={sortDir} onClick={() => toggleSort('totalTokens')} />
                            <th className="num">{t('缓存读取', 'Cache read')}</th>
                            <th className="num">{t('纯输入 / 输出', 'In / Out')}</th>
                            <SortTh label={t('缓存命中', 'Cache %')} active={sortBy === 'cacheHit'} dir={sortDir} onClick={() => toggleSort('cacheHit')} />
                            <SortTh label={t('请求数', 'Req')} active={sortBy === 'requests'} dir={sortDir} onClick={() => toggleSort('requests')} />
                          </tr>
                        </thead>
                        <tbody>
                          {pagedDaily.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-10 text-center text-[var(--text-tertiary)]">
                                {t('没有匹配的按日记录', 'No daily records')}
                              </td>
                            </tr>
                          ) : (
                            pagedDaily.map((d) => {
                              const open = expandedKey === d.day
                              const byAg = Object.entries(d.byAgent || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
                              return (
                                <Fragment key={d.day}>
                                  <tr className="usage-row-btn" onClick={() => setExpandedKey(open ? null : d.day)}>
                                    <td className="font-mono-code font-medium">
                                      <div className="flex items-center gap-2">
                                        {open ? <ChevronDown size={13} className="shrink-0 text-[var(--text-tertiary)]" /> : <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />}
                                        <span>{d.label}</span>
                                      </div>
                                    </td>
                                    <td className="num font-medium">{short(d.totalTokens)}</td>
                                    <td className="num text-[var(--text-secondary)]">{short(d.cacheReadTokens)}</td>
                                    <td className="num text-[var(--text-secondary)]">{short(d.inputTokens)} / {short(d.outputTokens)}</td>
                                    <td className="num">{cachedShare(d)}%</td>
                                    <td className="num">{d.requests.toLocaleString()}</td>
                                  </tr>
                                  {open && (
                                    <tr className="bg-[var(--bg-subtle)]/55">
                                      <td colSpan={6} className="!py-3 !px-5">
                                        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                                          <div className="flex flex-wrap gap-2">
                                            {byAg.map(([agId, tok]) => (
                                              <span key={agId} className="prov-tag">
                                                <i className="size-2 rounded-[2px]" style={{ background: color(agId) }} />
                                                {name(agId)} · {short(tok)}
                                              </span>
                                            ))}
                                          </div>
                                          {DAY_RE.test(d.day) && (
                                            <button
                                              type="button"
                                              className="set-link"
                                              onClick={(e) => {
                                                e.stopPropagation()
                                                setPinnedDay(d.day)
                                                switchTab('sessions')
                                              }}
                                            >
                                              {t('查看当日会话流水 →', 'View sessions for this day →')}
                                            </button>
                                          )}
                                        </div>
                                      </td>
                                    </tr>
                                  )}
                                </Fragment>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                    <Pager page={safePage} totalPages={clientTotalPages} total={dailyRows.length} pageSize={pageSize} onPage={setPage} onPageSize={setPageSize} />
                  </>
                )}

                {/* Tab 4: Sessions (Lazy Server-Side Paginated via usage.sessions RPC) */}
                {ledgerTab === 'sessions' && (
                  <>
                    {sessionsError ? (
                      <div className="px-4 py-8 text-center text-[12.5px] text-[var(--danger)]">{sessionsError}</div>
                    ) : (
                      <div className="usage-table-wrap">
                        <table className="usage-table">
                          <thead>
                            <tr>
                              <SortTh label={t('最近活跃', 'Last active')} active={sortBy === 'lastAt'} dir={sortDir} align="left" onClick={() => toggleSort('lastAt')} />
                              <th>{t('智能体与项目', 'Agent & project')}</th>
                              <th>{t('主模型', 'Model')}</th>
                              <SortTh label={t('总 Token', 'Total')} active={sortBy === 'totalTokens'} dir={sortDir} onClick={() => toggleSort('totalTokens')} />
                              <SortTh label={t('缓存读取', 'Cache read')} active={sortBy === 'cacheReadTokens'} dir={sortDir} onClick={() => toggleSort('cacheReadTokens')} />
                              <SortTh label={t('请求数', 'Req')} active={sortBy === 'requests'} dir={sortDir} onClick={() => toggleSort('requests')} />
                            </tr>
                          </thead>
                          <tbody>
                            {sessionsLoading && !sessionsPage ? (
                              <tr>
                                <td colSpan={6} className="py-10 text-center">
                                  <Loader2 size={16} className="mx-auto animate-spin text-[var(--text-tertiary)]" />
                                </td>
                              </tr>
                            ) : !sessionsPage?.items.length ? (
                              <tr>
                                <td colSpan={6} className="py-10 text-center text-[var(--text-tertiary)]">
                                  {t('当前筛选条件下没有会话明细', 'No sessions match current filters')}
                                </td>
                              </tr>
                            ) : (
                              sessionsPage.items.map((s: UsageSessionRow) => {
                                const open = expandedKey === s.sessionKey
                                return (
                                  <Fragment key={s.sessionKey}>
                                    <tr className="usage-row-btn" onClick={() => setExpandedKey(open ? null : s.sessionKey)}>
                                      <td className="font-mono-code whitespace-nowrap text-[var(--text-secondary)]">
                                        <div className="flex items-center gap-1.5">
                                          {open ? <ChevronDown size={13} className="shrink-0 text-[var(--text-tertiary)]" /> : <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />}
                                          <span>{formatShortTime(s.lastAt)}</span>
                                        </div>
                                      </td>
                                      <td>
                                        <div className="flex items-center gap-2 min-w-0">
                                          <AgentMark agentId={s.agentId} size={14} />
                                          <span className="truncate font-medium" title={s.project}>{s.project || name(s.agentId)}</span>
                                          <span className="prov-tag">{name(s.agentId)}</span>
                                        </div>
                                      </td>
                                      <td className="font-mono-code max-w-[200px] truncate text-[var(--text-secondary)]" title={s.models?.join(', ') || s.model}>
                                        {s.model}
                                        {s.models && s.models.length > 1 && <span className="ml-1 text-[11px] text-[var(--text-tertiary)]">+{s.models.length - 1}</span>}
                                      </td>
                                      <td className="num font-medium" title={s.totalTokens.toLocaleString()}>
                                        {short(s.totalTokens)}
                                      </td>
                                      <td className="num text-[var(--text-secondary)]">
                                        {short(s.cacheReadTokens)}
                                        <span className="ml-1 text-[11px] text-[var(--text-tertiary)]">({s.cacheHitRate}%)</span>
                                      </td>
                                      <td className="num">{s.requests.toLocaleString()}</td>
                                    </tr>
                                    {open && (
                                      <tr className="bg-[var(--bg-subtle)]/55">
                                        <td colSpan={6} className="!py-3 !px-5">
                                          <div className="space-y-2 text-[12px]">
                                            <TokenBar4 b={s} />
                                            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5 tabular-nums">
                                              <div><span className="text-[var(--text-tertiary)]">{t('缓存读取', 'Cache read')}</span><div className="font-medium">{s.cacheReadTokens.toLocaleString()}</div></div>
                                              <div><span className="text-[var(--text-tertiary)]">{t('缓存写入', 'Cache write')}</span><div className="font-medium">{s.cacheWriteTokens.toLocaleString()}</div></div>
                                              <div><span className="text-[var(--text-tertiary)]">{t('纯输入', 'Input')}</span><div className="font-medium">{s.inputTokens.toLocaleString()}</div></div>
                                              <div><span className="text-[var(--text-tertiary)]">{t('输出', 'Output')}</span><div className="font-medium">{s.outputTokens.toLocaleString()}</div></div>
                                              <div><span className="text-[var(--text-tertiary)]">{t('时间范围', 'Time span')}</span><div className="font-mono-code font-medium">{formatShortTime(s.startedAt)}</div></div>
                                            </div>
                                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-tertiary)]">
                                              <span>
                                                {s.sourceKind === 'ledger' ? t('来源：工作台调用记录', 'Source: Workbench ledger') : t('来源：本机 CLI 日志（仅统计数值，不读取正文）', 'Source: Local CLI logs (counts only)')}
                                              </span>
                                              {s.models && s.models.length > 1 && (
                                                <span className="font-mono-code">{s.models.join(' · ')}</span>
                                              )}
                                            </div>
                                          </div>
                                        </td>
                                      </tr>
                                    )}
                                  </Fragment>
                                )
                              })
                            )}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <Pager
                      page={sessionsPage?.page ?? page}
                      totalPages={sessionsPage?.totalPages ?? 1}
                      total={sessionsPage?.total ?? 0}
                      pageSize={pageSize}
                      loading={sessionsLoading}
                      onPage={setPage}
                      onPageSize={setPageSize}
                    />
                  </>
                )}
              </div>
            </section>

            {/* Section 5: Insights & Local Data Source Footer */}
            {view.insights && view.insights.length > 0 && (
              <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {view.insights.slice(0, 3).map((item, idx) => (
                  <div key={idx} className="rounded-[12px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-3">
                    <div className="text-[12.5px] font-medium">{isEn ? item.enTitle : item.title}</div>
                    <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">{isEn ? item.enDetail : item.detail}</p>
                  </div>
                ))}
              </section>
            )}

            {sources && (
              <footer className="pb-2 text-[11.5px] text-[var(--text-tertiary)]">
                {t(
                  `仅在本地只读扫描 ${totalFiles} 份 CLI 日志（Claude ${sources.claudeFiles} · Codex ${sources.codexFiles} · Gemini ${sources.geminiFiles ?? 0} · Kimi ${sources.kimiFiles ?? 0} · Qwen ${sources.qwenFiles ?? 0} · OpenCode ${sources.opencodeFiles ?? 0}）与 ${sources.ledgerRecords} 条工作台记录；不读取或上传任何密钥与对话原文。`,
                  `Read-only local scan of ${totalFiles} CLI log files and ${sources.ledgerRecords} workbench records. No keys or conversation text are read or uploaded.`,
                )}
              </footer>
            )}
          </>
        ) : (
          !error && <div className="h-[320px] animate-pulse rounded-[14px] bg-[var(--bg-subtle)]" aria-label={t('正在读取', 'Loading')} />
        )}
      </div>
    </div>
  )
}
