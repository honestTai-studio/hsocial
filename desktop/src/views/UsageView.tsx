import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentMark } from '../components/AgentMark'
import { workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import { usageCache } from '../lib/usage-cache'
import type {
  AcpAgentInfo, OAuthProviderQuota, OAuthQuotasResponse, OAuthQuotaWindow, RemotePeerSummary, UsageBucket, UsageRangeKey, UsageSummarySnapshot,
} from '../types'

interface UsageViewProps {
  agents: AcpAgentInfo[]
  peers?: RemotePeerSummary[]
  onToast?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onUsageLoaded?: (snapshot: UsageSummarySnapshot) => void
}
type T = (zh: string, en: string) => string

// One fixed colour per agent, always stacked in this order. Checked for colour-blind readers in both themes.
const AGENTS = ['antigravity', 'claude-code', 'codex', 'gemini', 'qwen', 'opencode', 'kimi']
const NAMES: Record<string, string> = { antigravity: 'Antigravity', 'claude-code': 'Claude Code', codex: 'Codex', gemini: 'Gemini', qwen: 'Qwen Code', opencode: 'OpenCode', kimi: 'Kimi Code' }
const rank = (id: string) => (AGENTS.includes(id) ? AGENTS.indexOf(id) : AGENTS.length)
const color = (id: string) => `var(--usage-${rank(id) + 1})`

const short = (n: number) => {
  if (!Number.isFinite(n) || n <= 0) return '0'
  for (const [unit, size] of [['B', 1e9], ['M', 1e6], ['K', 1e3]] as const) if (n >= size) return `${(n / size).toFixed(n >= size * 100 ? 0 : 1)}${unit}`
  return String(Math.round(n))
}
const cachedShare = (b: UsageBucket) => {
  const input = b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
  return input ? Math.round((b.cacheReadTokens / input) * 100) : 0
}

function until(iso: string | null, now: number, t: T): string {
  const at = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(at)) return ''
  const min = Math.max(1, Math.round((at - now) / 60_000)), h = Math.floor(min / 60), d = Math.floor(h / 24)
  return d ? t(`${d} 天 ${h % 24} 小时后恢复`, `resets in ${d}d ${h % 24}h`) : h ? t(`${h} 小时 ${min % 60} 分后恢复`, `resets in ${h}h ${min % 60}m`) : t(`${min} 分钟后恢复`, `resets in ${min}m`)
}

function QuotaBar({ w, now }: { w: OAuthQuotaWindow; now: number }) {
  const { t, isEn } = useDesktopI18n()
  const left = Math.round(w.remainingPercent ?? 100 - (w.usedPercent ?? 0))
  const tone = left <= 5 ? 'var(--danger)' : left <= 25 ? 'var(--warning)' : 'var(--success)'
  return <div className="min-w-0">
    <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
      <span className="truncate text-[var(--text-secondary)]">{(isEn && w.enLabel) || w.label}</span>
      <span className="shrink-0 font-medium text-[var(--text-primary)] tabular-nums">{left <= 5 ? t(`快用完了，剩 ${left}%`, `Almost out, ${left}% left`) : t(`剩 ${left}%`, `${left}% left`)}</span>
    </div>
    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]" role="meter" aria-label={isEn ? w.enLabel : w.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={left}>
      <div className="h-full rounded-full" style={{ width: `${left}%`, background: tone }} />
    </div>
    <div className="mt-1 text-[12px] text-[var(--text-tertiary)]">{until(w.resetsAt, now, t) || t('还没开始计时', 'Not started yet')}</div>
  </div>
}

function Quotas({ quotas, now }: { quotas: OAuthQuotasResponse; now: number }) {
  const { t, isEn } = useDesktopI18n()
  const lowest = (p: OAuthProviderQuota) => Math.min(...p.windows.map((w) => w.remainingPercent ?? 100 - (w.usedPercent ?? 0)))
  const shown = quotas.providers.filter((p) => p.windows.length).sort((a, b) => lowest(a) - lowest(b))
  const others = quotas.providers.filter((p) => !p.windows.length && p.status !== 'not_installed')
  if (!shown.length && !others.length) return null
  return <section>
    <h2 className="mb-2.5 text-[15px] font-semibold">{t('还剩多少额度', 'Quota left')}</h2>
    <div className="divide-y divide-[var(--border-subtle)] rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
      {shown.map((p) => <div key={p.agentId} className="grid items-center gap-x-6 gap-y-3 px-4 py-3.5 sm:grid-cols-[170px_minmax(0,1fr)]">
        <div className="flex min-w-0 items-center gap-2.5"><AgentMark agentId={p.agentId} size={18} />
          <div className="min-w-0"><div className="truncate text-[13.5px] font-medium">{(isEn && p.enName) || p.name}</div>{p.planLabel && <div className="truncate text-[12px] text-[var(--text-tertiary)]">{p.planLabel}</div>}</div></div>
        <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">{p.windows.slice(0, 4).map((w) => <QuotaBar key={w.id} w={w} now={now} />)}</div>
      </div>)}
      {others.map((p) => <div key={p.agentId} className="flex items-center gap-2.5 px-4 py-3 text-[13px]">
        <AgentMark agentId={p.agentId} size={18} /><span className="font-medium">{(isEn && p.enName) || p.name}</span>
        <span className="min-w-0 flex-1 truncate text-right text-[var(--text-tertiary)]" title={isEn ? p.enNote : p.note}>{p.status === 'relay_mode' ? t('在用中转，按中转的余额计', 'Uses a relay, billed there') : p.status === 'needs_login' ? t('没有登录官方账号', 'Not signed in') : p.status === 'expired' ? t('登录已过期', 'Sign-in expired') : isEn ? p.enNote : p.note}</span>
      </div>)}
    </div>
  </section>
}

/** A round number at or above the largest bar, so the scale is easy to read. */
function niceMax(n: number) {
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, n)))
  return [1, 2, 2.5, 5, 10].map((k) => k * unit).find((v) => v >= n) ?? n
}

function Trend({ series, ids, name }: { series: Array<{ key: string; label: string; totalTokens: number; requests: number; byAgent: Record<string, number> }>; ids: string[]; name: (id: string) => string }) {
  const { t } = useDesktopI18n()
  const [at, setAt] = useState<number | null>(null)
  const max = niceMax(Math.max(...series.map((p) => p.totalTokens)))
  const every = Math.ceil(series.length / 10)
  return <div>
    <div className="relative ml-11 h-[190px]" onMouseLeave={() => setAt(null)}>
      {[1, 0.5, 0].map((f) => <div key={f} className="pointer-events-none absolute inset-x-0 border-t border-[var(--border-subtle)]" style={{ top: `${(1 - f) * 100}%` }}>
        <span className="absolute -left-11 w-9 -translate-y-1/2 text-right text-[11.5px] text-[var(--text-tertiary)] tabular-nums">{f ? short(max * f) : '0'}</span></div>)}
      <div className="absolute inset-0 flex items-end">
        {series.map((p, i) => <div key={p.key} tabIndex={0} aria-label={`${p.label} ${short(p.totalTokens)}`} onMouseEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)}
          className={`relative flex h-full min-w-0 flex-1 items-end justify-center rounded-[4px] outline-none ${at === i ? 'bg-[var(--bg-hover)]' : ''}`}>
          <div className="flex w-[64%] max-w-[26px] flex-col-reverse gap-[2px] overflow-hidden rounded-t-[4px]" style={{ height: `${(p.totalTokens / max) * 100}%` }}>
            {ids.filter((id) => p.byAgent[id] > 0).map((id) => <div key={id} className="min-h-px" style={{ flexGrow: p.byAgent[id], flexBasis: 0, background: color(id) }} />)}
          </div>
          {at === i && p.totalTokens > 0 && <div className={`pointer-events-none absolute top-0 z-10 w-[176px] rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-card)] px-3 py-2 text-[12px] shadow-lg ${i > series.length / 2 ? 'right-full mr-1' : 'left-full ml-1'}`}>
            <div className="mb-1 flex justify-between font-semibold"><span>{p.label}</span><span className="tabular-nums">{short(p.totalTokens)}</span></div>
            {[...ids].filter((id) => p.byAgent[id] > 0).sort((a, b) => p.byAgent[b] - p.byAgent[a]).map((id) => <div key={id} className="flex items-center gap-1.5 text-[var(--text-secondary)]"><i className="size-2 shrink-0 rounded-[2px]" style={{ background: color(id) }} /><span className="truncate">{name(id)}</span><span className="ml-auto tabular-nums">{short(p.byAgent[id])}</span></div>)}
            <div className="mt-1 text-[var(--text-tertiary)]">{t(`${p.requests} 次请求`, `${p.requests} requests`)}</div>
          </div>}
        </div>)}
      </div>
    </div>
    <div className="mt-1.5 ml-11 flex text-[11.5px] text-[var(--text-tertiary)] tabular-nums">{series.map((p, i) => <span key={p.key} className="min-w-0 flex-1 text-center whitespace-nowrap">{i % every === 0 ? p.label : ''}</span>)}</div>
    {ids.length > 1 && <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-[var(--text-secondary)]">{ids.map((id) => <span key={id} className="inline-flex items-center gap-1.5"><i className="size-2.5 rounded-[3px]" style={{ background: color(id) }} />{name(id)}</span>)}</div>}
  </div>
}

type Line = UsageBucket & { key: string; label: string; agentId: string }
/** Who used how much: one bar per row, longest first, with the exact numbers one click away. */
function Ranking({ title, rows, total }: { title: string; rows: Line[]; total: number }) {
  const { t } = useDesktopI18n()
  const [open, setOpen] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const top = rows[0]?.totalTokens || 1
  return <section className="min-w-0">
    <h2 className="mb-2.5 text-[15px] font-semibold">{title}</h2>
    <div className="rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2">
      {(all ? rows : rows.slice(0, 6)).map((r) => <div key={r.key}>
        <button type="button" aria-expanded={open === r.key} onClick={() => setOpen(open === r.key ? null : r.key)} className="block w-full rounded-[9px] px-2.5 py-2 text-left hover:bg-[var(--bg-hover)]">
          <div className="flex items-center gap-2 text-[13px]"><AgentMark agentId={r.agentId} size={14} /><span className="min-w-0 flex-1 truncate">{r.label}</span>
            <span className="font-medium tabular-nums">{short(r.totalTokens)}</span><span className="w-9 text-right text-[12px] text-[var(--text-tertiary)] tabular-nums">{Math.round((r.totalTokens / Math.max(1, total)) * 100)}%</span>
            {open === r.key ? <ChevronDown size={12} className="text-[var(--text-tertiary)]" /> : <ChevronRight size={12} className="text-[var(--text-tertiary)]" />}</div>
          <div className="mt-1.5 h-1.5 rounded-[4px]" style={{ width: `${Math.max(1, (r.totalTokens / top) * 100)}%`, background: color(r.agentId) }} />
        </button>
        {open === r.key && <dl className="grid grid-cols-2 gap-x-6 gap-y-1 px-3 pt-1 pb-3 text-[12.5px] sm:grid-cols-4">
          {[[t('发出', 'Input'), short(r.inputTokens)], [t('收到', 'Output'), short(r.outputTokens)], [t('重复利用', 'From cache'), `${cachedShare(r)}%`], [t('请求', 'Requests'), r.requests.toLocaleString()]].map(([k, v]) => <div key={k}><dt className="text-[var(--text-tertiary)]">{k}</dt><dd className="font-medium tabular-nums">{v}</dd></div>)}
        </dl>}
      </div>)}
      {rows.length > 6 && <button type="button" className="set-link px-2.5 py-1.5" onClick={() => setAll(!all)}>{all ? t('收起', 'Show less') : t(`全部 ${rows.length} 个`, `All ${rows.length}`)}</button>}
    </div>
  </section>
}

export function UsageView({ agents, peers = [], onToast, onUsageLoaded }: UsageViewProps) {
  const { t } = useDesktopI18n()
  const [hostId, setHostId] = useState('local')
  const [range, setRange] = useState<UsageRangeKey>('7d')
  const [data, setData] = useState<UsageSummarySnapshot | null>(null)
  const [quotas, setQuotas] = useState<OAuthQuotasResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const calls = useRef({ onToast, onUsageLoaded, t })
  calls.current = { onToast, onUsageLoaded, t }
  const seq = useRef(0)
  const devices = peers.filter((p) => !p.revoked && p.online)

  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(id) }, [])
  // A device that went offline cannot be read any more.
  useEffect(() => { if (hostId !== 'local' && !peers.some((p) => p.hostId === hostId && p.online && !p.revoked)) setHostId('local') }, [hostId, peers])

  const load = useCallback(async (forceRefresh: boolean) => {
    const mine = ++seq.current, key = (name: string) => (hostId === 'local' ? name : `${name}:${hostId}`)
    // The last numbers at once, the new ones as soon as they are there.
    setData(usageCache.peek<UsageSummarySnapshot>(key('summary'))?.value ?? null)
    setQuotas(usageCache.peek<OAuthQuotasResponse>(key('quotas'))?.value ?? null)
    setLoading(true); setError('')
    const [usage, quota] = await Promise.allSettled([
      workspaceRpc<UsageSummarySnapshot>(hostId, 'usage.summary', { forceRefresh }), workspaceRpc<OAuthQuotasResponse>(hostId, 'usage.quotas', { forceRefresh }),
    ])
    if (seq.current !== mine) return
    setLoading(false)
    if (usage.status === 'fulfilled') {
      usageCache.put(key('summary'), usage.value); setData(usage.value)
      if (hostId === 'local') calls.current.onUsageLoaded?.(usage.value)
    } else setError(usage.reason instanceof Error ? usage.reason.message : String(usage.reason))
    if (quota.status === 'fulfilled') { usageCache.put(key('quotas'), quota.value); setQuotas(quota.value) }
    else if (forceRefresh) calls.current.onToast?.('error', calls.current.t('读取额度失败', 'Could not load quotas'))
  }, [hostId])
  useEffect(() => { void load(false) }, [load])

  const name = useCallback((id: string) => agents.find((a) => a.id === id)?.name.replace(/^Google /, '') || NAMES[id] || id, [agents])
  const view = data?.ranges?.[range]
  const total = view?.bucket.totalTokens ?? 0
  const ids = useMemo(() => [...new Set((view?.byAgent ?? []).filter((a) => a.totalTokens > 0).map((a) => a.agentId))].sort((a, b) => rank(a) - rank(b)), [view])
  const before = view?.previousBucket.totalTokens ?? 0
  const change = before ? Math.round(((total - before) / before) * 100) : null
  const span = range === '1d' ? t('今天', 'Today') : range === '7d' ? t('最近 7 天', 'Last 7 days') : t('最近 30 天', 'Last 30 days')
  const previous = range === '1d' ? t('昨天', 'yesterday') : range === '7d' ? t('前 7 天', 'the 7 days before') : t('前 30 天', 'the 30 days before')

  return <div className="usage-page h-full overflow-y-auto px-5 py-6 text-[var(--text-primary)] sm:px-8"><div className="mx-auto max-w-[980px] space-y-7">
    <header className="flex flex-wrap items-center gap-2.5">
      <div className="hs-seg inline-flex">{(['1d', '7d', '30d'] as const).map((key) => <button key={key} type="button" aria-pressed={range === key} onClick={() => setRange(key)} className={`hs-seg-btn !h-[28px] !px-3 !text-[12.5px] ${range === key ? 'hs-seg-btn-active' : ''}`}>
        {key === '1d' ? t('今天', 'Today') : key === '7d' ? t('7 天', '7 days') : t('30 天', '30 days')}</button>)}</div>
      {devices.length > 0 && <div className="hs-seg inline-flex max-w-full overflow-x-auto">{[{ hostId: 'local', name: t('本机', 'This device') }, ...devices].map((d) => <button key={d.hostId} type="button" aria-pressed={hostId === d.hostId} onClick={() => setHostId(d.hostId)} className={`hs-seg-btn !h-[28px] !px-3 !text-[12.5px] whitespace-nowrap ${hostId === d.hostId ? 'hs-seg-btn-active' : ''}`}>{d.name}</button>)}</div>}
      <button type="button" disabled={loading} onClick={() => void load(true)} className="hs-icon-btn ml-auto" aria-label={t('刷新', 'Refresh')} title={data ? `${t('刷新，上次', 'Refresh, last')} ${new Date(data.scannedAt).toLocaleTimeString()}` : t('刷新', 'Refresh')}><RefreshCw size={15} className={loading ? 'animate-spin' : ''} /></button>
    </header>
    {error && <p role="alert" className="set-note-bad">{t(`读取用量失败：${error}`, `Could not load usage: ${error}`)}</p>}

    {quotas && <Quotas quotas={quotas} now={now} />}

    {view ? <>
      <section>
        <h2 className="text-[13px] text-[var(--text-secondary)]">{t(`${span}用了`, `${span}`)}</h2>
        <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-[38px] leading-tight font-semibold tracking-tight">{short(total)}</span><span className="text-[14px] text-[var(--text-secondary)]">tokens</span>
          {change !== null && total > 0 && <span className="text-[13px] text-[var(--text-secondary)]">{change === 0 ? t(`和${previous}差不多`, `about the same as ${previous}`) : change > 0 ? t(`比${previous}多 ${change}%`, `${change}% more than ${previous}`) : t(`比${previous}少 ${-change}%`, `${-change}% less than ${previous}`)}</span>}
        </div>
        {total > 0 && <p className="mt-1 text-[13px] text-[var(--text-secondary)]">{t(`${view.bucket.requests.toLocaleString()} 次请求，其中 ${cachedShare(view.bucket)}% 的内容是重复利用的，价格更低。`, `${view.bucket.requests.toLocaleString()} requests. ${cachedShare(view.bucket)}% of the input came from cache, which costs less.`)}</p>}
        <div className="mt-4 rounded-[14px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 pt-5 pb-4">
          {total > 0 ? <Trend series={view.series} ids={ids} name={name} /> : <p className="py-14 text-center text-[13px] text-[var(--text-tertiary)]">{t('这段时间还没有用量', 'Nothing used in this period')}</p>}
        </div>
      </section>
      {total > 0 && <div className="grid gap-6 lg:grid-cols-2">
        <Ranking title={t('哪个智能体用得多', 'By agent')} total={total} rows={view.byAgent.filter((a) => a.totalTokens > 0).map((a) => ({ ...a, key: a.agentId, label: name(a.agentId) })).sort((a, b) => b.totalTokens - a.totalTokens)} />
        <Ranking title={t('哪个模型用得多', 'By model')} total={total} rows={view.byModel.filter((m) => m.totalTokens > 0).map((m) => ({ ...m, key: `${m.agentId}:${m.model}`, label: m.model })).sort((a, b) => b.totalTokens - a.totalTokens)} />
      </div>}
    </> : !error && <div className="h-[300px] animate-pulse rounded-[14px] bg-[var(--bg-subtle)]" aria-label={t('正在读取', 'Loading')} />}
  </div></div>
}
