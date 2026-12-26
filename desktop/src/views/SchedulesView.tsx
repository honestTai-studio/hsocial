import {
  AlertTriangle,
  Bot,
  Calendar,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  FolderOpen,
  History,
  Laptop,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import { AgentMark } from '../components/AgentMark'
import type { ConfirmRequest } from '../components/ConfirmModal'
import { subscribeEvents } from '../lib/api'
import { workspaceRpc, type ExecutionWorkspace } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import type {
  AcpAgentInfo,
  AcpAgentsResponse,
  AcpPermissionMode,
  BotsSnapshot,
  RemotePeerSummary,
  ScheduleExecutor,
  ScheduleJob,
  SchedulePolicy,
  ScheduleRunRecord,
  ScheduleRunStatus,
  SchedulesSnapshot,
  ScheduleTrigger,
  WorkbenchProject,
} from '../types'

interface Props {
  agents: AcpAgentInfo[]
  projects: WorkbenchProject[]
  peers: RemotePeerSummary[]
  snapshots?: Record<string, SchedulesSnapshot>
  onSnapshotsChange?: Dispatch<SetStateAction<Record<string, SchedulesSnapshot>>>
  initialSelectedKey?: string | null
  onOpenSession: (hostId: string, sessionId: string) => void
  onOpenFilePreview: (relPath: string, hostId?: string, sessionId?: string | null) => void
  onRequestConfirm?: (req: ConfirmRequest) => void
  onToast: (type: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

interface HostDescriptor {
  hostId: string
  name: string
  headless: boolean
  online: boolean
  grant: AcpPermissionMode
}

interface IndexedJob {
  hostId: string
  hostName: string
  headless: boolean
  hostGrant: AcpPermissionMode
  pausedAll: boolean
  job: ScheduleJob
}

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
]

const QUICK_TIMES = ['08:00', '09:00', '12:00', '18:00', '21:00', '23:00', '03:00']
const INTERVAL_PRESETS = [
  { min: 5, zh: '5 分钟', en: '5m' },
  { min: 15, zh: '15 分钟', en: '15m' },
  { min: 30, zh: '30 分钟', en: '30m' },
  { min: 60, zh: '1 小时', en: '1h' },
  { min: 120, zh: '2 小时', en: '2h' },
  { min: 240, zh: '4 小时', en: '4h' },
  { min: 360, zh: '6 小时', en: '6h' },
  { min: 720, zh: '12 小时', en: '12h' },
]

const WEEKDAY_ITEMS = [
  { day: 1, zh: '一', en: 'M' },
  { day: 2, zh: '二', en: 'T' },
  { day: 3, zh: '三', en: 'W' },
  { day: 4, zh: '四', en: 'T' },
  { day: 5, zh: '五', en: 'F' },
  { day: 6, zh: '六', en: 'S' },
  { day: 0, zh: '日', en: 'S' },
]

function detectBrowserTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function formatLocalDateTimeInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatCountdown(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '—'
  const diff = Date.parse(iso) - Date.now()
  if (!Number.isFinite(diff)) return '—'
  if (diff <= 0) return isEn ? 'due now' : '即将触发'
  const min = Math.floor(diff / 60_000)
  if (min < 1) return isEn ? '< 1m' : '1 分钟内'
  if (min < 60) return isEn ? `in ${min}m` : `${min} 分钟后`
  const hrs = Math.floor(min / 60)
  const remMin = min % 60
  if (hrs < 24) return isEn ? `in ${hrs}h ${remMin}m` : `${hrs} 小时 ${remMin} 分后`
  const days = Math.floor(hrs / 24)
  return isEn ? `in ${days}d` : `${days} 天后`
}

function formatRelAgo(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '—'
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000))
  if (!Number.isFinite(sec)) return '—'
  if (sec < 60) return isEn ? 'just now' : '刚刚'
  if (sec < 3600) return isEn ? `${Math.floor(sec / 60)}m ago` : `${Math.floor(sec / 60)} 分钟前`
  if (sec < 86_400) return isEn ? `${Math.floor(sec / 3600)}h ago` : `${Math.floor(sec / 3600)} 小时前`
  return isEn ? `${Math.floor(sec / 86_400)}d ago` : `${Math.floor(sec / 86_400)} 天前`
}

function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${ms}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

function formatTokens(n: number | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return ''
  if (n === 0) return '0 tok'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tok`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K tok`
  return `${n} tok`
}

function statusPillStyle(status: ScheduleRunStatus, tripped: boolean) {
  if (tripped) return { bg: 'var(--danger-tint)', color: 'var(--danger)' }
  switch (status) {
    case 'running':
      return { bg: 'var(--accent-soft)', color: 'var(--accent)' }
    case 'waiting_approval':
      return { bg: 'var(--warning-tint)', color: 'var(--warning)' }
    case 'succeeded':
      return { bg: 'var(--success-tint)', color: 'var(--success)' }
    case 'failed':
    case 'timed_out':
      return { bg: 'var(--danger-tint)', color: 'var(--danger)' }
    default:
      return { bg: 'var(--bg-subtle)', color: 'var(--text-secondary)' }
  }
}

function statusLabel(status: ScheduleRunStatus, tripped: boolean, isEn: boolean): string {
  if (tripped) return isEn ? 'Circuit Open' : '已熔断'
  switch (status) {
    case 'running':
      return isEn ? 'Running' : '运行中'
    case 'waiting_approval':
      return isEn ? 'Needs Approval' : '待审批'
    case 'succeeded':
      return isEn ? 'Succeeded' : '成功'
    case 'failed':
      return isEn ? 'Failed' : '失败'
    case 'timed_out':
      return isEn ? 'Timed out' : '超时'
    case 'skipped':
      return isEn ? 'Skipped' : '已跳过'
    case 'cancelled':
      return isEn ? 'Cancelled' : '已取消'
    default:
      return isEn ? 'Ready' : '就绪'
  }
}

function sourceLabel(source: string, isEn: boolean): string {
  switch (source) {
    case 'schedule':
      return isEn ? 'Scheduled' : '定时'
    case 'misfire':
      return isEn ? 'Catch-up' : '唤醒补跑'
    case 'manual':
      return isEn ? 'Manual' : '手动试跑'
    case 'retry':
      return isEn ? 'Retry' : '自动重试'
    case 'queued':
      return isEn ? 'Queued' : '排队接续'
    case 'recovered':
      return isEn ? 'Recovered' : '重启恢复'
    default:
      return source
  }
}

function permLabel(mode: AcpPermissionMode, isEn: boolean): string {
  if (mode === 'readonly') return isEn ? 'Read-only' : '只读安全'
  if (mode === 'full') return isEn ? 'Full' : '完全访问'
  return isEn ? 'Confirm Writes' : '写入推审批'
}

function misfireLabel(policy: SchedulePolicy, isEn: boolean): string {
  if (policy.misfire === 'skip') return isEn ? 'Skip missed' : '错点跳过'
  if (policy.misfire === 'run_once') return isEn ? 'Catch up once' : '上线必补一次'
  const min = Math.round((policy.catchUpWindowSec || 3600) / 60)
  return isEn ? `Catch-up ≤${min}m` : `${min}分内补跑`
}

function overlapLabel(overlap: SchedulePolicy['overlap'], isEn: boolean): string {
  if (overlap === 'queue') return isEn ? 'Queue next' : '防重叠排队'
  if (overlap === 'cancel_previous') return isEn ? 'Replace previous' : '覆盖旧任务'
  return isEn ? 'Skip overlap' : '防重叠跳过'
}

function VisualSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45"
      style={{
        background: checked ? 'var(--fox)' : 'var(--bg-subtle)',
        borderColor: checked ? 'var(--fox)' : 'var(--border-default)',
      }}
    >
      <span
        className="inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform"
        style={{ transform: checked ? 'translateX(17px)' : 'translateX(2px)' }}
      />
    </button>
  )
}

export function SchedulesView({
  agents,
  projects,
  peers,
  snapshots: controlledSnapshots,
  onSnapshotsChange,
  initialSelectedKey = null,
  onOpenSession,
  onOpenFilePreview,
  onRequestConfirm,
  onToast,
}: Props) {
  const { t, isEn } = useDesktopI18n()

  const hosts = useMemo<HostDescriptor[]>(() => {
    const visiblePeers = peers.filter((p) => !p.revoked)
    return [
      { hostId: 'local', name: t('本机', 'This device'), headless: false, online: true, grant: 'full' },
      ...visiblePeers.map((p) => ({
        hostId: p.hostId,
        name: p.name,
        headless: Boolean(p.headless),
        online: Boolean(p.online),
        grant: p.grant,
      })),
    ]
  }, [peers, t])

  const [localSnapshots, setLocalSnapshots] = useState<Record<string, SchedulesSnapshot>>({})
  const snapshots = controlledSnapshots ?? localSnapshots
  const setSnapshots = onSnapshotsChange ?? setLocalSnapshots

  const [loading, setLoading] = useState(false)
  const [hostFilter, setHostFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'attention'>('all')
  const [query, setQuery] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(initialSelectedKey)
  const [runsByKey, setRunsByKey] = useState<Record<string, ScheduleRunRecord[]>>({})
  const [loadingRuns, setLoadingRuns] = useState(false)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [editorState, setEditorState] = useState<{ open: boolean; hostId: string; job: ScheduleJob | null }>({
    open: false,
    hostId: 'local',
    job: null,
  })
  const [nowTick, setNowTick] = useState(() => Date.now())

  useEffect(() => {
    if (initialSelectedKey) setSelectedKey(initialSelectedKey)
  }, [initialSelectedKey])

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [])

  const onlineHostKey = hosts.filter((h) => h.online).map((h) => h.hostId).join(',')

  const refreshAll = useCallback(async () => {
    setLoading(true)
    const ids = onlineHostKey ? onlineHostKey.split(',') : ['local']
    await Promise.all(
      ids.map(async (hid) => {
        try {
          const snap = await workspaceRpc<SchedulesSnapshot>(hid, 'schedules.list')
          if (snap && Array.isArray(snap.jobs)) {
            setSnapshots((prev) => ({ ...prev, [hid]: snap }))
          }
        } catch {}
      }),
    )
    setLoading(false)
  }, [onlineHostKey, setSnapshots])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // Subscribe locally as fallback when used uncontrolled
  useEffect(() => {
    if (controlledSnapshots) return
    return subscribeEvents(
      (ev) => {
        if (ev.channel === 'schedules:updated' && Array.isArray(ev.jobs)) {
          setSnapshots((prev) => ({ ...prev, local: ev }))
        } else if (ev.channel === 'peer:event' && ev.hostId && ev.event?.channel === 'schedules:updated') {
          const snap = ev.event as unknown as SchedulesSnapshot
          if (Array.isArray(snap.jobs)) {
            setSnapshots((prev) => ({ ...prev, [ev.hostId]: snap }))
          }
        }
      },
      () => {},
    )
  }, [controlledSnapshots, setSnapshots])

  const allItems = useMemo<IndexedJob[]>(() => {
    const out: IndexedJob[] = []
    for (const h of hosts) {
      const snap = snapshots[h.hostId]
      if (!snap) continue
      for (const job of snap.jobs || []) {
        out.push({
          hostId: h.hostId,
          hostName: h.hostId === 'local' ? t('本机', 'This device') : h.name,
          headless: h.headless,
          hostGrant: h.grant,
          pausedAll: Boolean(snap.settings?.pausedAll),
          job,
        })
      }
    }
    return out.sort((a, b) => {
      const aAtt = a.job.state.circuitTripped || a.job.state.lastStatus === 'waiting_approval' ? 1 : 0
      const bAtt = b.job.state.circuitTripped || b.job.state.lastStatus === 'waiting_approval' ? 1 : 0
      if (aAtt !== bAtt) return bAtt - aAtt
      return b.job.updatedAt.localeCompare(a.job.updatedAt)
    })
  }, [hosts, snapshots, t])

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return allItems.filter((item) => {
      if (hostFilter !== 'all' && item.hostId !== hostFilter) return false
      if (statusFilter === 'enabled' && (!item.job.enabled || item.pausedAll)) return false
      if (
        statusFilter === 'attention' &&
        !item.job.state.circuitTripped &&
        item.job.state.lastStatus !== 'waiting_approval' &&
        item.job.state.lastStatus !== 'failed' &&
        item.job.state.lastStatus !== 'timed_out'
      ) {
        return false
      }
      if (q) {
        const hay = `${item.job.name} ${item.job.description} ${item.hostName} ${item.job.scheduleText} ${item.job.executor.kind}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [allItems, hostFilter, statusFilter, query])

  const activeItem = useMemo(() => {
    if (selectedKey) {
      const found = filteredItems.find((x) => `${x.hostId}:${x.job.id}` === selectedKey)
      if (found) return found
    }
    return filteredItems[0] ?? null
  }, [filteredItems, selectedKey])

  const activeKey = activeItem ? `${activeItem.hostId}:${activeItem.job.id}` : null

  const loadRuns = useCallback(async (hostId: string, jobId: string) => {
    const key = `${hostId}:${jobId}`
    setLoadingRuns(true)
    try {
      const res = await workspaceRpc<{ runs: ScheduleRunRecord[] }>(hostId, 'schedules.runs', { id: jobId, limit: 30 })
      setRunsByKey((prev) => ({ ...prev, [key]: Array.isArray(res?.runs) ? res.runs : [] }))
    } catch {
      setRunsByKey((prev) => ({ ...prev, [key]: prev[key] ?? [] }))
    } finally {
      setLoadingRuns(false)
    }
  }, [])

  useEffect(() => {
    if (activeItem) {
      void loadRuns(activeItem.hostId, activeItem.job.id)
    }
  }, [activeItem?.hostId, activeItem?.job.id, activeItem?.job.state.lastRunAt, activeItem?.job.state.lastStatus, loadRuns])

  const kpis = useMemo(() => {
    const scope = hostFilter === 'all' ? allItems : allItems.filter((i) => i.hostId === hostFilter)
    const enabled = scope.filter((i) => i.job.enabled && !i.pausedAll && !i.job.state.circuitTripped).length
    const running = scope.filter((i) => i.job.running || i.job.state.lastStatus === 'running').length
    const attention = scope.filter(
      (i) => i.job.state.circuitTripped || i.job.state.lastStatus === 'waiting_approval' || i.job.state.lastStatus === 'failed' || i.job.state.lastStatus === 'timed_out',
    ).length
    let soonestIso: string | null = null
    let soonestMs = Infinity
    for (const i of scope) {
      if (!i.job.enabled || i.pausedAll || i.job.state.circuitTripped || !i.job.state.nextRunAt) continue
      const ms = Date.parse(i.job.state.nextRunAt)
      if (Number.isFinite(ms) && ms < soonestMs) {
        soonestMs = ms
        soonestIso = i.job.state.nextRunAt
      }
    }
    return { total: scope.length, enabled, running, attention, soonestIso }
  }, [allItems, hostFilter, nowTick])

  const withBusy = async (key: string, work: () => Promise<void>) => {
    setBusyIds((prev) => new Set(prev).add(key))
    try {
      await work()
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  const handleToggle = (item: IndexedJob) => {
    const key = `${item.hostId}:${item.job.id}`
    void withBusy(key, async () => {
      try {
        await workspaceRpc(item.hostId, 'schedules.toggle', { id: item.job.id, enabled: !item.job.enabled })
      } catch (err) {
        onToast('error', t('切换失败', 'Toggle failed'), err instanceof Error ? err.message : String(err))
      }
    })
  }

  const handleTrigger = (item: IndexedJob) => {
    const key = `${item.hostId}:${item.job.id}`
    void withBusy(key, async () => {
      try {
        if (item.job.running) {
          await workspaceRpc(item.hostId, 'schedules.cancelRun', { id: item.job.id })
          onToast('info', t('已停止当前运行', 'Run cancelled'), item.job.name)
        } else {
          await workspaceRpc(item.hostId, 'schedules.trigger', { id: item.job.id })
          onToast('success', t('已触发立即执行', 'Triggered run'), item.job.name)
        }
        void loadRuns(item.hostId, item.job.id)
      } catch (err) {
        onToast('error', t('执行失败', 'Trigger failed'), err instanceof Error ? err.message : String(err))
      }
    })
  }

  const handleResetBreaker = (item: IndexedJob) => {
    const key = `${item.hostId}:${item.job.id}`
    void withBusy(key, async () => {
      try {
        await workspaceRpc(item.hostId, 'schedules.resetBreaker', { id: item.job.id, enable: true })
        onToast('success', t('已解除熔断并恢复', 'Circuit breaker cleared'), item.job.name)
      } catch (err) {
        onToast('error', t('解除熔断失败', 'Failed to reset'), err instanceof Error ? err.message : String(err))
      }
    })
  }

  const handleDelete = (item: IndexedJob) => {
    const run = async () => {
      try {
        await workspaceRpc(item.hostId, 'schedules.delete', { id: item.job.id })
        if (selectedKey === `${item.hostId}:${item.job.id}`) setSelectedKey(null)
        onToast('info', t('已删除定时任务', 'Schedule deleted'), item.job.name)
      } catch (err) {
        onToast('error', t('删除失败', 'Delete failed'), err instanceof Error ? err.message : String(err))
      }
    }
    if (onRequestConfirm) {
      onRequestConfirm({
        title: t(`删除「${item.job.name}」？`, `Delete "${item.job.name}"?`),
        description: t('任务及其运行历史记录将被永久移除，已有会话保持不变。', 'This schedule and its run log will be removed. Past sessions stay.'),
        confirmLabel: t('删除', 'Delete'),
        danger: true,
        onConfirm: run,
      })
    } else {
      void run()
    }
  }

  const handleToggleHostPause = async (targetHostId: string) => {
    const cur = Boolean(snapshots[targetHostId]?.settings?.pausedAll)
    try {
      await workspaceRpc(targetHostId, 'schedules.setSettings', { pausedAll: !cur })
      onToast('info', !cur ? t('已暂停该设备所有定时', 'Paused all schedules on host') : t('已恢复该设备定时调度', 'Resumed schedules on host'))
    } catch (err) {
      onToast('error', t('操作失败', 'Action failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const activeHostDesc = hostFilter !== 'all' ? hosts.find((h) => h.hostId === hostFilter) ?? null : null
  const activeHostSnap = activeHostDesc ? snapshots[activeHostDesc.hostId] : null
  const activeRuns = activeKey ? runsByKey[activeKey] || [] : []

  const defaultCreateHost = useMemo(() => {
    if (hostFilter !== 'all') {
      const h = hosts.find((x) => x.hostId === hostFilter && x.online && x.grant !== 'readonly')
      if (h) return h.hostId
    }
    const cloud = hosts.find((h) => h.headless && h.online && h.grant !== 'readonly')
    return cloud?.hostId || 'local'
  }, [hostFilter, hosts])

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <CalendarClock size={18} style={{ color: 'var(--fox)' }} />
            <h1 className="text-[16px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {t('定时任务', 'Schedules')}
            </h1>
            {kpis.running > 0 && (
              <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                {t(`${kpis.running} 运行中`, `${kpis.running} running`)}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            {t(
              '可视化配置定时任务，或在任意对话中直接让智能体创建——创建后会立即同步显示在这里',
              'Configure visually here, or simply ask any agent in chat—created schedules appear here immediately',
            )}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {activeHostDesc && activeHostDesc.online && activeHostDesc.grant === 'full' && activeHostSnap && (
            <button
              type="button"
              onClick={() => void handleToggleHostPause(activeHostDesc.hostId)}
              className="hs-btn-surface flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
            >
              {activeHostSnap.settings.pausedAll ? <Play size={12.5} /> : <Pause size={12.5} />}
              <span>{activeHostSnap.settings.pausedAll ? t('恢复调度', 'Resume All') : t('暂停全部', 'Pause All')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void refreshAll()}
            disabled={loading}
            title={t('刷新所有节点', 'Refresh all devices')}
            className="hs-icon-btn !h-8 !w-8"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => setEditorState({ open: true, hostId: defaultCreateHost, job: null })}
            className="hs-btn-primary flex h-8 items-center gap-1.5 px-3 text-[12.5px]"
          >
            <Plus size={14} />
            <span>{t('新建定时', 'New Schedule')}</span>
          </button>
        </div>
      </div>

      {/* Host Scope + KPI Strip */}
      <div className="space-y-2.5 border-b px-5 py-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setHostFilter('all')}
              className="rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{
                background: hostFilter === 'all' ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                borderColor: hostFilter === 'all' ? 'var(--fox-border)' : 'var(--border-subtle)',
                color: hostFilter === 'all' ? 'var(--fox-ink)' : 'var(--text-secondary)',
              }}
            >
              {t(`全部设备 (${allItems.length})`, `All devices (${allItems.length})`)}
            </button>
            {hosts.map((h) => {
              const count = snapshots[h.hostId]?.jobs?.length ?? 0
              const active = hostFilter === h.hostId
              return (
                <button
                  key={h.hostId}
                  type="button"
                  onClick={() => setHostFilter(h.hostId)}
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    background: active ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                    borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                    color: active ? 'var(--fox-ink)' : 'var(--text-secondary)',
                    opacity: h.online ? 1 : 0.6,
                  }}
                >
                  {h.headless ? <Server size={11.5} /> : <Laptop size={11.5} />}
                  <span>{h.name}</span>
                  {h.headless && (
                    <span className="rounded px-1 text-[10px]" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                      7×24
                    </span>
                  )}
                  <span className="tabular-nums opacity-75">{count}</span>
                </button>
              )
            })}
          </div>

          <div className="flex items-center gap-2">
            <div className="hs-seg inline-flex">
              {(
                [
                  ['all', t('全部', 'All')],
                  ['enabled', t('启用中', 'Active')],
                  ['attention', t(`需处理${kpis.attention ? ` ${kpis.attention}` : ''}`, `Attention${kpis.attention ? ` ${kpis.attention}` : ''}`)],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setStatusFilter(id)}
                  className={`hs-seg-btn !px-2.5 !py-1 !text-[11px] ${statusFilter === id ? 'hs-seg-btn-active' : ''}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div
              className="flex h-7 w-[170px] items-center gap-1.5 rounded-[8px] border px-2"
              style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}
            >
              <Search size={12} style={{ color: 'var(--text-tertiary)' }} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('筛选任务…', 'Filter…')}
                className="min-w-0 flex-1 bg-transparent text-[12px] outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded-[10px] border px-3 py-2" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{t('启用中', 'Enabled')}</div>
            <div className="mt-0.5 text-[16px] font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>
              {kpis.enabled} <span className="text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>/ {kpis.total}</span>
            </div>
          </div>
          <div className="rounded-[10px] border px-3 py-2" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{t('下一次触发', 'Next run')}</div>
            <div className="mt-0.5 truncate text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {formatCountdown(kpis.soonestIso, isEn)}
            </div>
          </div>
          <div className="rounded-[10px] border px-3 py-2" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{t('运行中', 'Running')}</div>
            <div className="mt-0.5 text-[16px] font-semibold tabular-nums" style={{ color: kpis.running ? 'var(--accent)' : 'var(--text-primary)' }}>
              {kpis.running}
            </div>
          </div>
          <div className="rounded-[10px] border px-3 py-2" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{t('待处理 / 异常', 'Needs attention')}</div>
            <div className="mt-0.5 text-[16px] font-semibold tabular-nums" style={{ color: kpis.attention ? 'var(--fox-ink)' : 'var(--success)' }}>
              {kpis.attention}
            </div>
          </div>
        </div>
      </div>

      {/* Body Split: List + Detail/Runs */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {filteredItems.length === 0 ? (
            <div className="mx-auto flex max-w-[460px] flex-col items-center justify-center rounded-[14px] border border-dashed px-6 py-11 text-center" style={{ borderColor: 'var(--border-default)' }}>
              <CalendarClock size={28} style={{ color: 'var(--fox)' }} />
              <div className="mt-3 text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {allItems.length === 0 ? t('还没有定时任务', 'No schedules yet') : t('没有匹配的定时任务', 'No matching schedules')}
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                {t(
                  '点击下方按钮可视化创建，或直接在对话里对任意智能体说「每天早上 9 点帮我检查代码与 PR」，智能体会直接创建并立刻出现在这里。',
                  'Create one visually below, or just ask any agent in chat (e.g. "Review my PRs every weekday at 9am") — it will appear here right away.',
                )}
              </p>
              <button
                type="button"
                onClick={() => setEditorState({ open: true, hostId: defaultCreateHost, job: null })}
                className="hs-btn-primary mt-4 flex h-8.5 items-center gap-1.5 px-4 text-[12.5px]"
              >
                <Plus size={14} />
                <span>{t('可视化新建定时任务', 'Create Schedule Visually')}</span>
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              {filteredItems.map((item) => {
                const key = `${item.hostId}:${item.job.id}`
                const selected = key === activeKey
                const busy = busyIds.has(key)
                const st = statusPillStyle(item.job.running ? 'running' : item.job.state.lastStatus, item.job.state.circuitTripped)
                const canWrite = item.hostId === 'local' || item.hostGrant !== 'readonly'
                return (
                  <div
                    key={key}
                    onClick={() => setSelectedKey(key)}
                    className="cursor-pointer rounded-[12px] border p-3.5 transition"
                    style={{
                      background: selected ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                      borderColor: selected ? 'var(--fox-border)' : 'var(--border-subtle)',
                    }}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-semibold" style={{ color: item.job.enabled ? 'var(--text-primary)' : 'var(--text-tertiary)' }}>
                            {item.job.name}
                          </span>
                          <span className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: st.bg, color: st.color }}>
                            {statusLabel(item.job.running ? 'running' : item.job.state.lastStatus, item.job.state.circuitTripped, isEn)}
                          </span>
                          {(item.job.origin === 'mcp' || item.job.origin === 'bot_tag') && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                            >
                              <Sparkles size={9.5} />
                              {t('AI 创建', 'By Agent')}
                            </span>
                          )}
                          {item.pausedAll && (
                            <span className="rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}>
                              {t('节点已全局暂停', 'Host paused')}
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                          <span className="inline-flex items-center gap-1">
                            {item.headless ? <Server size={11} /> : <Laptop size={11} />}
                            {item.hostName}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            {item.job.executor.kind === 'shell_command' ? (
                              <>
                                <Terminal size={11} />
                                {item.job.executor.escalate ? t('Shell + 异常唤起 AI', 'Shell → AI on error') : 'Shell / CLI'}
                              </>
                            ) : item.job.executor.kind === 'bot_task' ? (
                              <>
                                <Bot size={11} />
                                {t('个人助理', 'Assistant')}
                              </>
                            ) : (
                              <>
                                {item.job.executor.agentId ? <AgentMark agentId={item.job.executor.agentId} size={12} /> : <Sparkles size={11} />}
                                {item.job.executor.agentId || t('自动选择智能体', 'Auto agent')}
                              </>
                            )}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Clock size={11} />
                            {isEn ? item.job.scheduleTextEn : item.job.scheduleText}
                            <span className="opacity-70">({item.job.trigger.timezone})</span>
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Shield size={11} />
                            {permLabel(item.job.permissionMode, isEn)}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                        {item.job.state.circuitTripped && canWrite && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleResetBreaker(item)}
                            className="hs-btn-surface flex h-7 items-center gap-1 px-2 text-[11px]"
                            style={{ color: 'var(--danger)' }}
                          >
                            <RotateCcw size={11.5} />
                            <span>{t('解除熔断', 'Reset')}</span>
                          </button>
                        )}
                        {canWrite && (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleTrigger(item)}
                              title={item.job.running ? t('停止运行', 'Cancel run') : t('立即运行一次', 'Run now')}
                              className="hs-btn-surface flex h-7 items-center gap-1 px-2 text-[11px]"
                            >
                              {busy ? <Loader2 size={11.5} className="animate-spin" /> : item.job.running ? <Square size={11} /> : <Play size={11} />}
                              <span>{item.job.running ? t('停止', 'Stop') : t('试跑', 'Run')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditorState({ open: true, hostId: item.hostId, job: item.job })}
                              title={t('可视化编辑', 'Visual edit')}
                              className="hs-icon-btn !h-7 !w-7"
                            >
                              <Pencil size={12.5} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDelete(item)}
                              title={t('删除', 'Delete')}
                              className="hs-icon-btn !h-7 !w-7"
                            >
                              <Trash2 size={12.5} />
                            </button>
                            <VisualSwitch
                              checked={item.job.enabled}
                              disabled={busy}
                              label={item.job.enabled ? t(`暂停「${item.job.name}」`, `Pause ${item.job.name}`) : t(`启用「${item.job.name}」`, `Enable ${item.job.name}`)}
                              onChange={() => handleToggle(item)}
                            />
                          </>
                        )}
                      </div>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      <span className="min-w-0 flex-1 truncate">
                        {item.job.state.circuitReason || item.job.state.lastSummary || item.job.description || t('尚未执行，可点右侧「试跑」立即验证', 'Never run yet — click Run to test')}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {item.job.enabled && !item.pausedAll && !item.job.state.circuitTripped
                          ? `${t('下次', 'Next')} ${formatCountdown(item.job.state.nextRunAt, isEn)}`
                          : t('未排期', 'Inactive')}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Right Detail & Run Ledger */}
        {activeItem && (
          <aside
            className="flex w-full shrink-0 flex-col border-t lg:w-[375px] lg:border-t-0 lg:border-l"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
          >
            <div className="border-b px-4 py-3" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {activeItem.job.name}
                  </div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {activeItem.hostName} · {isEn ? activeItem.job.scheduleTextEn : activeItem.job.scheduleText} · {activeItem.job.trigger.timezone}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {(activeItem.hostId === 'local' || activeItem.hostGrant !== 'readonly') && (
                    <button
                      type="button"
                      onClick={() => setEditorState({ open: true, hostId: activeItem.hostId, job: activeItem.job })}
                      className="hs-btn-surface flex h-7 items-center gap-1 px-2 text-[11px]"
                    >
                      <SlidersHorizontal size={11} />
                      <span>{t('配置', 'Configure')}</span>
                    </button>
                  )}
                  {activeItem.job.state.lastSessionId && (
                    <button
                      type="button"
                      onClick={() => onOpenSession(activeItem.hostId, activeItem.job.state.lastSessionId!)}
                      className="hs-btn-surface flex h-7 items-center gap-1 px-2 text-[11px]"
                    >
                      <ExternalLink size={11} />
                      <span>{t('会话', 'Session')}</span>
                    </button>
                  )}
                </div>
              </div>

              {activeItem.job.state.circuitTripped && (
                <div className="mt-2.5 flex items-start gap-2 rounded-[9px] border px-2.5 py-2 text-[11.5px]" style={{ background: 'var(--danger-tint)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}>
                  <ShieldAlert size={14} className="mt-0.5 shrink-0" />
                  <span>{activeItem.job.state.circuitReason || t('连续失败已触发自动熔断', 'Circuit breaker tripped')}</span>
                </div>
              )}

              <div className="mt-2.5 rounded-[9px] border p-2.5 text-[11.5px]" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {activeItem.job.executor.kind === 'shell_command' ? t('巡检命令', 'Command') : t('执行指令', 'Prompt')}
                </div>
                <pre className="mt-1 max-h-[96px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px]" style={{ color: 'var(--text-primary)' }}>
                  {activeItem.job.executor.kind === 'shell_command'
                    ? activeItem.job.executor.command
                    : activeItem.job.executor.prompt}
                </pre>
                {activeItem.job.executor.kind === 'shell_command' && activeItem.job.executor.escalate && (
                  <div className="mt-1.5 border-t pt-1.5 text-[11px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('异常时自动唤起 AI：', 'AI escalation: ')}
                    {activeItem.job.executor.escalate.agentPrompt.slice(0, 80)}
                  </div>
                )}
                <div className="mt-2 flex flex-wrap gap-1.5 text-[10.5px]">
                  {[
                    misfireLabel(activeItem.job.policy, isEn),
                    overlapLabel(activeItem.job.policy.overlap, isEn),
                    t(`超时 ${Math.round(activeItem.job.policy.timeoutSec / 60)}分`, `${activeItem.job.policy.timeoutSec}s timeout`),
                    t(`重试 ${activeItem.job.policy.maxRetries}次`, `${activeItem.job.policy.maxRetries} retries`),
                    t(`${activeItem.job.policy.circuitBreakerAfter}次熔断`, `breaker ${activeItem.job.policy.circuitBreakerAfter}`),
                  ].map((pill) => (
                    <span
                      key={pill}
                      className="rounded-md px-1.5 py-0.5"
                      style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
                    >
                      {pill}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between px-4 pt-3 pb-1.5">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                <History size={13} />
                <span>{t('运行账本', 'Run History')}</span>
                <span className="tabular-nums font-normal" style={{ color: 'var(--text-tertiary)' }}>
                  ({activeItem.job.state.succeededRuns}/{activeItem.job.state.totalRuns})
                </span>
              </div>
              <button
                type="button"
                onClick={() => void loadRuns(activeItem.hostId, activeItem.job.id)}
                className="hs-icon-btn !h-6 !w-6"
                title={t('刷新记录', 'Refresh runs')}
              >
                <RefreshCw size={11.5} className={loadingRuns ? 'animate-spin' : ''} />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              {activeRuns.length === 0 ? (
                <div className="rounded-[10px] border px-3 py-6 text-center text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                  {loadingRuns ? t('加载运行记录…', 'Loading runs…') : t('暂无运行记录', 'No runs recorded yet')}
                </div>
              ) : (
                <div className="space-y-2">
                  {activeRuns.map((run) => {
                    const st = statusPillStyle(run.status, false)
                    return (
                      <div
                        key={run.id}
                        className="space-y-1.5 rounded-[10px] border p-2.5"
                        style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5">
                            <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: st.bg, color: st.color }}>
                              {statusLabel(run.status, false, isEn)}
                            </span>
                            <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                              {sourceLabel(run.source, isEn)}
                            </span>
                            {run.escalated && (
                              <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
                                {t('已唤起 AI', 'Escalated')}
                              </span>
                            )}
                          </div>
                          <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                            {formatRelAgo(run.startedAt, isEn)}
                          </span>
                        </div>

                        {(run.summary || run.error) && (
                          <div className="line-clamp-3 text-[11.5px] leading-relaxed" style={{ color: run.error ? 'var(--danger)' : 'var(--text-secondary)' }}>
                            {run.error || run.summary}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                          <span className="font-mono">
                            {formatDuration(run.durationMs)}
                            {run.tokens !== undefined ? ` · ${formatTokens(run.tokens)}` : ''}
                            {run.exitCode !== undefined ? ` · exit ${run.exitCode}` : ''}
                          </span>
                          {run.sessionId && (
                            <button
                              type="button"
                              onClick={() => onOpenSession(activeItem.hostId, run.sessionId!)}
                              className="hs-btn-surface h-6 px-2 text-[10.5px]"
                            >
                              {t('打开会话', 'Open')}
                            </button>
                          )}
                        </div>

                        {run.artifacts && run.artifacts.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {run.artifacts.map((art) => (
                              <button
                                key={art}
                                type="button"
                                onClick={() => onOpenFilePreview(art, activeItem.hostId, run.sessionId)}
                                className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px]"
                                style={{ borderColor: 'var(--border-default)', color: 'var(--accent)' }}
                              >
                                <FileText size={10} />
                                <span className="max-w-[170px] truncate">{art}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      {editorState.open && (
        <ScheduleEditorModal
          hosts={hosts.filter((h) => h.online && h.grant !== 'readonly')}
          initialHostId={editorState.hostId}
          editingJob={editorState.job}
          localAgents={agents}
          localProjects={projects}
          onClose={() => setEditorState((prev) => ({ ...prev, open: false }))}
          onSaved={(hostId, job) => {
            setEditorState({ open: false, hostId, job: null })
            setSelectedKey(`${hostId}:${job.id}`)
            void refreshAll()
          }}
          onToast={onToast}
        />
      )}
    </div>
  )
}

interface EditorProps {
  hosts: HostDescriptor[]
  initialHostId: string
  editingJob: ScheduleJob | null
  localAgents: AcpAgentInfo[]
  localProjects: WorkbenchProject[]
  onClose: () => void
  onSaved: (hostId: string, job: ScheduleJob) => void
  onToast: (type: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

type VisualTriggerMode = 'daily' | 'weekly' | 'monthly' | 'interval' | 'once' | 'cron'

function deriveTriggerInitial(trigger?: ScheduleTrigger) {
  const tz = trigger?.timezone || detectBrowserTz()
  const base = {
    mode: 'weekly' as VisualTriggerMode,
    tz,
    hour: 9,
    minute: 0,
    days: [1, 2, 3, 4, 5],
    monthDay: 1,
    cronExpr: '0 9 * * 1-5',
    everyMinutes: 30,
    useWindow: true,
    winStartHour: 9,
    winEndHour: 22,
    runAt: formatLocalDateTimeInput(new Date(Date.now() + 3600_000)),
  }
  if (!trigger) return base
  if (trigger.kind === 'interval') {
    return {
      ...base,
      mode: 'interval' as VisualTriggerMode,
      everyMinutes: trigger.everyMinutes,
      useWindow: Boolean(trigger.activeWindow),
      winStartHour: Number((trigger.activeWindow?.start || '09:00').split(':')[0]) || 9,
      winEndHour: Number((trigger.activeWindow?.end || '22:00').split(':')[0]) || 22,
      days: trigger.activeWindow?.days || [1, 2, 3, 4, 5],
    }
  }
  if (trigger.kind === 'once') {
    const ts = Date.parse(trigger.runAt)
    return {
      ...base,
      mode: 'once' as VisualTriggerMode,
      runAt: Number.isFinite(ts) ? formatLocalDateTimeInput(new Date(ts)) : base.runAt,
    }
  }
  const fields = trigger.expr.trim().split(/\s+/)
  if (fields.length === 5 && /^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1]) && fields[3] === '*') {
    const minute = Number(fields[0])
    const hour = Number(fields[1])
    if (fields[2] === '*' && fields[4] === '*') {
      return { ...base, mode: 'daily' as VisualTriggerMode, hour, minute, cronExpr: trigger.expr }
    }
    if (fields[2] === '*' && /^[0-7,\-]+$/.test(fields[4])) {
      const parsedDays: number[] = []
      for (const seg of fields[4].split(',')) {
        if (seg.includes('-')) {
          const [a, b] = seg.split('-').map(Number)
          for (let d = a; d <= b; d++) parsedDays.push(d === 7 ? 0 : d)
        } else {
          const d = Number(seg)
          parsedDays.push(d === 7 ? 0 : d)
        }
      }
      const unique = [...new Set(parsedDays)].filter((d) => d >= 0 && d <= 6)
      if (unique.length > 0) {
        return { ...base, mode: 'weekly' as VisualTriggerMode, hour, minute, days: unique, cronExpr: trigger.expr }
      }
    }
    if (/^\d+$/.test(fields[2]) && fields[4] === '*') {
      const dom = Math.max(1, Math.min(31, Number(fields[2])))
      return { ...base, mode: 'monthly' as VisualTriggerMode, hour, minute, monthDay: dom, cronExpr: trigger.expr }
    }
  }
  return { ...base, mode: 'cron' as VisualTriggerMode, cronExpr: trigger.expr }
}

function ScheduleEditorModal({
  hosts,
  initialHostId,
  editingJob,
  localAgents,
  localProjects,
  onClose,
  onSaved,
  onToast,
}: EditorProps) {
  const { t, isEn } = useDesktopI18n()
  const initTrig = useMemo(() => deriveTriggerInitial(editingJob?.trigger), [editingJob])

  const [targetHostId, setTargetHostId] = useState(initialHostId)
  const [name, setName] = useState(editingJob?.name || '')
  const [description, setDescription] = useState(editingJob?.description || '')

  // Visual Trigger fields
  const [triggerMode, setTriggerMode] = useState<VisualTriggerMode>(initTrig.mode)
  const [timezone, setTimezone] = useState(initTrig.tz)
  const [hour, setHour] = useState(initTrig.hour)
  const [minute, setMinute] = useState(initTrig.minute)
  const [days, setDays] = useState<number[]>(initTrig.days)
  const [monthDay, setMonthDay] = useState(initTrig.monthDay)
  const [cronExpr, setCronExpr] = useState(initTrig.cronExpr)
  const [everyMinutes, setEveryMinutes] = useState(initTrig.everyMinutes)
  const [useWindow, setUseWindow] = useState(initTrig.useWindow)
  const [winStartHour, setWinStartHour] = useState(initTrig.winStartHour)
  const [winEndHour, setWinEndHour] = useState(initTrig.winEndHour)
  const [runAt, setRunAt] = useState(initTrig.runAt)

  // Executor fields
  const [execKind, setExecKind] = useState<ScheduleExecutor['kind']>(editingJob?.executor.kind || 'agent_session')
  const [prompt, setPrompt] = useState(
    editingJob?.executor.kind === 'agent_session' || editingJob?.executor.kind === 'bot_task'
      ? editingJob.executor.prompt
      : '',
  )
  const [projectId, setProjectId] = useState<string>(
    editingJob?.executor.kind === 'agent_session' || editingJob?.executor.kind === 'shell_command'
      ? editingJob.executor.projectId || ''
      : '',
  )
  const [agentId, setAgentId] = useState<string>(
    editingJob?.executor.kind === 'agent_session' ? (editingJob.executor.agentAuto ? '' : editingJob.executor.agentId || '') : '',
  )
  const [modelId, setModelId] = useState<string>(
    editingJob?.executor.kind === 'agent_session' ? editingJob.executor.modelId || '' : '',
  )
  const [sessionPolicy, setSessionPolicy] = useState<'isolated' | 'reuse_dedicated'>(
    editingJob?.executor.kind === 'agent_session' && editingJob.executor.sessionPolicy === 'reuse_dedicated'
      ? 'reuse_dedicated'
      : 'isolated',
  )
  const [botId, setBotId] = useState<string>(editingJob?.executor.kind === 'bot_task' ? editingJob.executor.botId : '')
  const [botDelivery, setBotDelivery] = useState<'isolated_job' | 'main_chat'>(
    editingJob?.executor.kind === 'bot_task' ? editingJob.executor.delivery : 'isolated_job',
  )
  const [command, setCommand] = useState<string>(editingJob?.executor.kind === 'shell_command' ? editingJob.executor.command : '')
  const [enableEscalate, setEnableEscalate] = useState<boolean>(
    editingJob?.executor.kind === 'shell_command' ? Boolean(editingJob.executor.escalate) : true,
  )
  const [escalateRegex, setEscalateRegex] = useState<string>(
    editingJob?.executor.kind === 'shell_command' ? editingJob.executor.escalate?.matchRegex || '' : '',
  )
  const [escalatePrompt, setEscalatePrompt] = useState<string>(
    editingJob?.executor.kind === 'shell_command'
      ? editingJob.executor.escalate?.agentPrompt || ''
      : t('分析上述命令失败原因，给出根因和修复建议，必要时将排查报告保存到 exports/。', 'Analyze the failure above, identify root cause, and save a diagnostic summary in exports/ if helpful.'),
  )

  // Permission & Policy
  const [permissionMode, setPermissionMode] = useState<AcpPermissionMode>(editingJob?.permissionMode || 'readonly')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [misfire, setMisfire] = useState<SchedulePolicy['misfire']>(editingJob?.policy.misfire || 'catch_up_window')
  const [catchUpMin, setCatchUpMin] = useState(Math.round((editingJob?.policy.catchUpWindowSec || 3600) / 60))
  const [overlap, setOverlap] = useState<SchedulePolicy['overlap']>(editingJob?.policy.overlap || 'skip')
  const [timeoutSec, setTimeoutSec] = useState(editingJob?.policy.timeoutSec || 600)
  const [maxRetries, setMaxRetries] = useState(editingJob?.policy.maxRetries ?? 1)
  const [breakerAfter, setBreakerAfter] = useState(editingJob?.policy.circuitBreakerAfter ?? 5)
  const [notifyOn, setNotifyOn] = useState<SchedulePolicy['notifyOn']>(editingJob?.policy.notifyOn || 'attention')

  // Host-specific dynamic resources
  const [hostAgents, setHostAgents] = useState<AcpAgentInfo[]>(localAgents.filter((a) => a.installed))
  const [hostProjects, setHostProjects] = useState<Array<{ id: string; name: string }>>(
    localProjects.map((p) => ({ id: p.id, name: p.name })),
  )
  const [hostBots, setHostBots] = useState<Array<{ id: string; name: string; handle: string }>>([])
  const [previewState, setPreviewState] = useState<{ text: string; runs: Array<{ localText: string }>; error: string | null }>({
    text: '',
    runs: [],
    error: null,
  })
  const [saving, setSaving] = useState(false)

  const selectedHost = hosts.find((h) => h.hostId === targetHostId) || hosts[0]
  const canShell = !selectedHost || selectedHost.hostId === 'local' || selectedHost.grant === 'full'

  useEffect(() => {
    let live = true
    if (targetHostId === 'local') {
      setHostAgents(localAgents.filter((a) => a.installed))
      setHostProjects(localProjects.map((p) => ({ id: p.id, name: p.name })))
    } else {
      void workspaceRpc<AcpAgentsResponse>(targetHostId, 'acp.agents')
        .then((res) => { if (live) setHostAgents((res.agents || []).filter((a) => a.installed)) })
        .catch(() => { if (live) setHostAgents([]) })
      void workspaceRpc<ExecutionWorkspace>(targetHostId, 'acp.workspace')
        .then((res) => { if (live) setHostProjects((res.projects || []).map((p) => ({ id: p.id, name: p.name }))) })
        .catch(() => { if (live) setHostProjects([]) })
    }
    void workspaceRpc<BotsSnapshot>(targetHostId, 'bots.list')
      .then((res) => {
        if (!live) return
        const bots = (res.bots || []).map((b) => ({ id: b.id, name: b.name, handle: b.handle }))
        setHostBots(bots)
        if (!botId && bots[0]) setBotId(bots[0].id)
      })
      .catch(() => { if (live) setHostBots([]) })
    return () => { live = false }
  }, [targetHostId, localAgents, localProjects])

  const pad2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, '0')
  const timeHHMM = `${pad2(hour)}:${pad2(minute)}`

  const builtTrigger = useMemo<ScheduleTrigger>(() => {
    if (triggerMode === 'interval') {
      const startH = Math.max(0, Math.min(22, winStartHour))
      const endH = Math.max(startH + 1, Math.min(23, winEndHour))
      return {
        kind: 'interval',
        everyMinutes: Math.max(1, Math.min(1440, Math.floor(Number(everyMinutes) || 30))),
        timezone,
        ...(useWindow
          ? {
              activeWindow: {
                start: `${pad2(startH)}:00`,
                end: `${pad2(endH)}:00`,
                ...(days.length > 0 && days.length < 7 ? { days } : {}),
              },
            }
          : {}),
      }
    }
    if (triggerMode === 'once') {
      return { kind: 'once', runAt, timezone }
    }
    if (triggerMode === 'cron') {
      return { kind: 'cron', expr: cronExpr.trim(), timezone }
    }
    if (triggerMode === 'daily') {
      return { kind: 'cron', expr: `${minute} ${hour} * * *`, timezone }
    }
    if (triggerMode === 'monthly') {
      return { kind: 'cron', expr: `${minute} ${hour} ${monthDay} * *`, timezone }
    }
    const dow = days.length === 0 || days.length === 7 ? '*' : [...days].sort((a, b) => a - b).join(',')
    return { kind: 'cron', expr: `${minute} ${hour} * * ${dow}`, timezone }
  }, [triggerMode, timezone, hour, minute, days, monthDay, cronExpr, everyMinutes, useWindow, winStartHour, winEndHour, runAt])

  useEffect(() => {
    let live = true
    const timer = window.setTimeout(() => {
      void workspaceRpc<{ scheduleText: string; scheduleTextEn: string; runs: Array<{ localText: string }> }>(
        targetHostId,
        'schedules.preview',
        { trigger: builtTrigger, count: 5 },
      )
        .then((res) => {
          if (live) {
            setPreviewState({
              text: isEn ? res.scheduleTextEn : res.scheduleText,
              runs: res.runs || [],
              error: null,
            })
          }
        })
        .catch((err) => {
          if (live) {
            setPreviewState({
              text: '',
              runs: [],
              error: err instanceof Error ? err.message : String(err),
            })
          }
        })
    }, 150)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [targetHostId, builtTrigger, isEn])

  const applyTemplate = (tpl: 'briefing' | 'pr_review' | 'health' | 'weekly') => {
    if (tpl === 'briefing') {
      setName(t('工作日早报与待办整理', 'Weekday Morning Briefing'))
      setTriggerMode('weekly')
      setHour(8); setMinute(30); setDays([1, 2, 3, 4, 5])
      setExecKind('agent_session')
      setPrompt(t('整理 {{date}} 重点信息与待办清单，将结构化早报保存到 exports/briefing-{{date}}.md。', 'Summarize key updates and action items for {{date}}, saving to exports/briefing-{{date}}.md.'))
      setPermissionMode('readonly')
    } else if (tpl === 'pr_review') {
      setName(t('工作日仓库提交风险审查', 'Weekday Repo Audit'))
      setTriggerMode('weekly')
      setHour(9); setMinute(30); setDays([1, 2, 3, 4, 5])
      setExecKind('agent_session')
      if (!projectId && hostProjects[0]) setProjectId(hostProjects[0].id)
      setPrompt(t('审查项目最近 24 小时的 Git 提交与改动，指出潜在边界 Bug 与安全隐患，并输出报告到 exports/audit-{{date}}.md。', 'Review Git commits from the last 24h for edge-case bugs and security issues, saving report to exports/audit-{{date}}.md.'))
      setPermissionMode('readonly')
    } else if (tpl === 'health') {
      setName(t('零 Token 健康巡检（异常唤起 AI）', 'Zero-Token Health Probe'))
      setTriggerMode('interval')
      setEveryMinutes(15); setUseWindow(true); setWinStartHour(8); setWinEndHour(23); setDays([0, 1, 2, 3, 4, 5, 6])
      if (canShell) {
        setExecKind('shell_command')
        setCommand('curl -fsS --max-time 8 https://example.com/health || exit 1')
        setEnableEscalate(true)
        setEscalateRegex('ERROR|502|503|TIMEOUT')
      }
      setPermissionMode('readonly')
    } else if (tpl === 'weekly') {
      setName(t('每周一项目进展周报', 'Monday Weekly Summary'))
      setTriggerMode('weekly')
      setHour(10); setMinute(0); setDays([1])
      setExecKind('agent_session')
      if (!projectId && hostProjects[0]) setProjectId(hostProjects[0].id)
      setPrompt(t('汇总过去一周代码进展、完成项与下周风险，生成简洁周报保存到 exports/weekly-{{date}}.md。', 'Summarize the past week of progress and risks into exports/weekly-{{date}}.md.'))
      setPermissionMode('readonly')
    }
  }

  const selectedAgentInfo = hostAgents.find((a) => a.id === agentId) || null

  const handleSave = async () => {
    if (!name.trim()) {
      onToast('error', t('请填写定时任务名称', 'Please enter a schedule name'))
      return
    }
    let executor: ScheduleExecutor
    if (execKind === 'shell_command') {
      if (!command.trim()) {
        onToast('error', t('请填写要执行的命令', 'Please enter a command'))
        return
      }
      executor = {
        kind: 'shell_command',
        command: command.trim(),
        projectId: projectId || null,
        ...(enableEscalate && escalatePrompt.trim()
          ? {
              escalate: {
                onNonZeroExit: true,
                ...(escalateRegex.trim() ? { matchRegex: escalateRegex.trim() } : {}),
                agentPrompt: escalatePrompt.trim(),
                agentId: agentId || null,
                permissionMode: permissionMode === 'readonly' ? 'readonly' : 'confirm_writes',
              },
            }
          : {}),
      }
    } else if (execKind === 'bot_task') {
      if (!botId || !prompt.trim()) {
        onToast('error', t('请选择助理并填写任务内容', 'Select an assistant and enter instructions'))
        return
      }
      executor = {
        kind: 'bot_task',
        botId,
        prompt: prompt.trim(),
        delivery: botDelivery,
      }
    } else {
      if (!prompt.trim()) {
        onToast('error', t('请填写智能体执行指令', 'Please enter the prompt'))
        return
      }
      executor = {
        kind: 'agent_session',
        prompt: prompt.trim(),
        projectId: projectId || null,
        agentId: agentId || null,
        agentAuto: !agentId,
        modelId: agentId ? modelId : '',
        sessionPolicy,
      }
    }

    setSaving(true)
    try {
      const res = await workspaceRpc<{ job: ScheduleJob }>(targetHostId, 'schedules.save', {
        job: {
          ...(editingJob ? { id: editingJob.id } : {}),
          name: name.trim(),
          description: description.trim(),
          enabled: editingJob ? editingJob.enabled : true,
          trigger: builtTrigger,
          executor,
          permissionMode,
          policy: {
            misfire,
            catchUpWindowSec: Math.max(60, Math.min(86_400, catchUpMin * 60)),
            overlap,
            timeoutSec: Math.max(10, Math.min(3600, timeoutSec)),
            maxRetries: Math.max(0, Math.min(3, maxRetries)),
            circuitBreakerAfter: Math.max(1, Math.min(20, breakerAfter)),
            notifyOn,
          },
        },
      })
      onToast('success', editingJob ? t('已更新定时任务', 'Schedule updated') : t('已创建定时任务', 'Schedule created'), res.job.name)
      onSaved(targetHostId, res.job)
    } catch (err) {
      onToast('error', t('保存失败', 'Save failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const toggleDay = (d: number) => {
    setDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]))
  }

  const tzOptions = useMemo(() => {
    const set = new Set([detectBrowserTz(), timezone, ...COMMON_TIMEZONES].filter(Boolean))
    return [...set]
  }, [timezone])

  const cronParts = useMemo(() => {
    const p = cronExpr.trim().split(/\s+/)
    return [p[0] || '*', p[1] || '*', p[2] || '*', p[3] || '*', p[4] || '*']
  }, [cronExpr])

  const updateCronPart = (idx: number, val: string) => {
    const next = [...cronParts]
    next[idx] = val.trim() || '*'
    setCronExpr(next.join(' '))
  }

  const setOnceQuick = (kind: '15m' | '1h' | 'tmr9' | 'mon9') => {
    const now = new Date()
    if (kind === '15m') now.setMinutes(now.getMinutes() + 15)
    else if (kind === '1h') now.setHours(now.getHours() + 1)
    else if (kind === 'tmr9') {
      now.setDate(now.getDate() + 1)
      now.setHours(9, 0, 0, 0)
    } else {
      const add = ((8 - now.getDay()) % 7) || 7
      now.setDate(now.getDate() + add)
      now.setHours(9, 0, 0, 0)
    }
    setRunAt(formatLocalDateTimeInput(now))
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="hs-card flex max-h-[92vh] w-full max-w-[740px] flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-[10px]" style={{ background: 'var(--fox-soft)', color: 'var(--fox)' }}>
              <CalendarClock size={17} />
            </div>
            <div>
              <div className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {editingJob ? t('可视化编辑定时任务', 'Visual Schedule Editor') : t('可视化新建定时任务', 'Visual Schedule Builder')}
              </div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {t('点选设备、周期、执行方式与安全护栏，实时预览下 5 次计划触发', 'Pick host, frequency, executor and guardrails with live next-5 preview')}
              </div>
            </div>
          </div>
          <button type="button" onClick={onClose} className="hs-icon-btn">
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Quick Visual Templates (new schedule only) */}
          {!editingJob && (
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                {t('一键场景模板（点选快速填入）', 'Quick Templates')}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {(
                  [
                    { id: 'briefing', title: t('工作日早报', 'Morning Brief'), sub: t('08:30 · AI 整理', '08:30 · AI'), Icon: Sparkles },
                    { id: 'pr_review', title: t('每日代码审查', 'Daily PR Audit'), sub: t('09:30 · 绑仓库', '09:30 · Repo'), Icon: FolderOpen },
                    { id: 'health', title: t('零 Token 监控', '0-Token Probe'), sub: t('15m · 异常唤 AI', '15m · Shell→AI'), Icon: Zap },
                    { id: 'weekly', title: t('每周项目周报', 'Weekly Report'), sub: t('周一 10:00', 'Mon 10:00'), Icon: Calendar },
                  ] as const
                ).map(({ id, title, sub, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => applyTemplate(id)}
                    className="flex flex-col items-start rounded-[10px] border px-3 py-2 text-left transition hover:border-[var(--fox-border)] hover:bg-[var(--fox-soft)]"
                    style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      <Icon size={12.5} style={{ color: 'var(--fox)' }} />
                      <span className="truncate">{title}</span>
                    </div>
                    <div className="mt-0.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{sub}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Step 1: Name & Execution Host Cards */}
          <div className="space-y-3 rounded-[12px] border p-3.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
            <label className="block space-y-1 text-[12px]">
              <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>{t('1. 任务名称', '1. Task Name')}</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('例如：工作日 9 点审查仓库 PR', 'e.g. Weekday 9am repo PR audit')}
                className="hs-input h-9 w-full px-3 text-[13px]"
              />
            </label>

            <div className="space-y-1.5">
              <div className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('选择执行设备', 'Execution Host')}</div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {hosts.map((h) => {
                  const active = targetHostId === h.hostId
                  return (
                    <button
                      key={h.hostId}
                      type="button"
                      disabled={Boolean(editingJob)}
                      onClick={() => setTargetHostId(h.hostId)}
                      className="flex items-center justify-between gap-2 rounded-[10px] border px-3 py-2.5 text-left transition disabled:opacity-65"
                      style={{
                        background: active ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                        borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]" style={{ background: active ? 'var(--bg-sheet)' : 'var(--bg-card-soft)', color: active ? 'var(--fox)' : 'var(--text-secondary)' }}>
                          {h.headless ? <Server size={14} /> : <Laptop size={14} />}
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{h.name}</div>
                          <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                            {h.headless ? t('云端 / NAS 常驻运行', 'Always-on server') : t('本机开机唤醒时运行', 'Runs while awake')}
                          </div>
                        </div>
                      </div>
                      <span
                        className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={{
                          background: h.headless ? 'var(--success-tint)' : 'var(--warning-tint)',
                          color: h.headless ? 'var(--success)' : 'var(--warning)',
                        }}
                      >
                        {h.headless ? '7×24' : t('唤醒运行', 'Awake')}
                      </span>
                    </button>
                  )
                })}
              </div>
              {selectedHost && !selectedHost.headless && (
                <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--warning)' }}>
                  <AlertTriangle size={12} className="shrink-0" />
                  <span>{t('本机合盖或退出桌面端不会触发，唤醒后按补跑策略执行；全天候任务推荐配对 Linux 服务器。', 'Sleeps with this computer (catch-up on wake). Pick a Linux server for 24/7.')}</span>
                </div>
              )}
            </div>
          </div>

          {/* Step 2: Visual Schedule & Time Configurator */}
          <div className="space-y-3 rounded-[12px] border p-3.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('2. 触发周期与时间', '2. Frequency & Time')}</span>
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ['daily', t('每天', 'Daily')],
                    ['weekly', t('每周', 'Weekly')],
                    ['monthly', t('每月', 'Monthly')],
                    ['interval', t('间隔循环', 'Interval')],
                    ['once', t('单次', 'Once')],
                    ['cron', 'Cron'],
                  ] as const
                ).map(([m, label]) => {
                  const active = triggerMode === m
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setTriggerMode(m)}
                      className="rounded-[8px] border px-2.5 py-1 text-[11.5px] font-medium transition"
                      style={{
                        background: active ? 'var(--fox)' : 'var(--bg-sheet)',
                        borderColor: active ? 'var(--fox)' : 'var(--border-subtle)',
                        color: active ? '#fff' : 'var(--text-secondary)',
                      }}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Visual Time Picker for Daily / Weekly / Monthly */}
            {(triggerMode === 'daily' || triggerMode === 'weekly' || triggerMode === 'monthly') && (
              <div className="space-y-3 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>{t('触发时刻', 'Trigger time')}</span>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={hour}
                        onChange={(e) => setHour(Number(e.target.value))}
                        aria-label={t('小时', 'Hour')}
                        className="hs-input font-mono h-7.5 px-2 text-[12.5px] font-semibold"
                      >
                        {Array.from({ length: 24 }, (_, i) => (
                          <option key={i} value={i}>{pad2(i)}</option>
                        ))}
                      </select>
                      <span className="font-mono font-bold" style={{ color: 'var(--text-tertiary)' }}>:</span>
                      <select
                        value={minute}
                        onChange={(e) => setMinute(Number(e.target.value))}
                        aria-label={t('分钟', 'Minute')}
                        className="hs-input font-mono h-7.5 px-2 text-[12.5px] font-semibold"
                      >
                        {Array.from({ length: 60 }, (_, i) => (
                          <option key={i} value={i}>{pad2(i)}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_TIMES.map((qt) => {
                      const active = timeHHMM === qt
                      const [qh, qm] = qt.split(':').map(Number)
                      return (
                        <button
                          key={qt}
                          type="button"
                          onClick={() => { setHour(qh); setMinute(qm) }}
                          className="rounded-md border px-2 py-0.5 font-mono text-[11px] transition"
                          style={{
                            background: active ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                            borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                            color: active ? 'var(--fox-ink)' : 'var(--text-secondary)',
                          }}
                        >
                          {qt}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {triggerMode === 'weekly' && (
                  <div className="space-y-1.5 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>{t('重复星期', 'Repeat days')}</span>
                      <div className="flex gap-1">
                        <button type="button" onClick={() => setDays([1, 2, 3, 4, 5])} className="hs-btn-surface h-6 px-2 text-[10.5px]">{t('工作日', 'Weekdays')}</button>
                        <button type="button" onClick={() => setDays([0, 6])} className="hs-btn-surface h-6 px-2 text-[10.5px]">{t('周末', 'Weekends')}</button>
                        <button type="button" onClick={() => setDays([0, 1, 2, 3, 4, 5, 6])} className="hs-btn-surface h-6 px-2 text-[10.5px]">{t('每天', 'All')}</button>
                      </div>
                    </div>
                    <div className="grid grid-cols-7 gap-1.5">
                      {WEEKDAY_ITEMS.map((w) => {
                        const on = days.includes(w.day)
                        return (
                          <button
                            key={w.day}
                            type="button"
                            onClick={() => toggleDay(w.day)}
                            className="h-8 rounded-[8px] border text-[12px] font-semibold transition"
                            style={{
                              background: on ? 'var(--fox)' : 'var(--bg-card-soft)',
                              borderColor: on ? 'var(--fox)' : 'var(--border-subtle)',
                              color: on ? '#fff' : 'var(--text-secondary)',
                            }}
                          >
                            {isEn ? w.en : `周${w.zh}`}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {triggerMode === 'monthly' && (
                  <div className="space-y-1.5 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      {t(`选择每月执行日期（当前：每月 ${monthDay} 日）`, `Pick day of month (Day ${monthDay})`)}
                    </div>
                    <div className="grid grid-cols-7 gap-1 sm:grid-cols-11">
                      {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => {
                        const on = monthDay === d
                        return (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setMonthDay(d)}
                            className="h-7 rounded-[6px] border font-mono text-[11px] font-medium transition"
                            style={{
                              background: on ? 'var(--fox)' : 'var(--bg-card-soft)',
                              borderColor: on ? 'var(--fox)' : 'var(--border-subtle)',
                              color: on ? '#fff' : 'var(--text-secondary)',
                            }}
                          >
                            {d}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Visual Interval + 24h Active Window Bar */}
            {triggerMode === 'interval' && (
              <div className="space-y-3 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>{t('执行间隔', 'Repeat interval')}</span>
                    <span className="font-mono font-semibold" style={{ color: 'var(--fox-ink)' }}>
                      {everyMinutes % 60 === 0
                        ? t(`每 ${everyMinutes / 60} 小时`, `Every ${everyMinutes / 60}h`)
                        : t(`每 ${everyMinutes} 分钟`, `Every ${everyMinutes}m`)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {INTERVAL_PRESETS.map((p) => {
                      const on = everyMinutes === p.min
                      return (
                        <button
                          key={p.min}
                          type="button"
                          onClick={() => setEveryMinutes(p.min)}
                          className="rounded-md border px-2.5 py-1 text-[11px] font-medium transition"
                          style={{
                            background: on ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                            borderColor: on ? 'var(--fox-border)' : 'var(--border-subtle)',
                            color: on ? 'var(--fox-ink)' : 'var(--text-secondary)',
                          }}
                        >
                          {isEn ? p.en : p.zh}
                        </button>
                      )
                    })}
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={720}
                    step={1}
                    value={Math.min(720, everyMinutes)}
                    onChange={(e) => setEveryMinutes(Number(e.target.value))}
                    className="w-full accent-[var(--fox)]"
                  />
                </div>

                <div className="space-y-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      {t('限定活跃时段（避免深夜空跑）', 'Active hours window')}
                    </span>
                    <VisualSwitch checked={useWindow} label={t('限定活跃时段', 'Toggle active window')} onChange={() => setUseWindow((v) => !v)} />
                  </div>
                  {useWindow && (
                    <div className="space-y-2">
                      {/* Visual 24-hour bar */}
                      <div className="relative h-5 w-full overflow-hidden rounded-full border" style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}>
                        <div
                          className="absolute inset-y-0 rounded-full transition-all"
                          style={{
                            left: `${(winStartHour / 24) * 100}%`,
                            width: `${(Math.max(1, winEndHour - winStartHour) / 24) * 100}%`,
                            background: 'var(--fox)',
                            opacity: 0.85,
                          }}
                        />
                        <div className="relative flex h-full items-center justify-between px-2.5 font-mono text-[9.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          <span>00:00</span>
                          <span>{pad2(winStartHour)}:00 — {pad2(winEndHour)}:00</span>
                          <span>24:00</span>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1 text-[11px]">
                          <span style={{ color: 'var(--text-tertiary)' }}>{t('开始小时', 'Start hour')}</span>
                          <select
                            value={winStartHour}
                            onChange={(e) => {
                              const next = Number(e.target.value)
                              setWinStartHour(next)
                              if (winEndHour <= next) setWinEndHour(Math.min(23, next + 1))
                            }}
                            className="hs-input h-7.5 w-full px-2 font-mono text-[11.5px]"
                          >
                            {Array.from({ length: 23 }, (_, i) => <option key={i} value={i}>{pad2(i)}:00</option>)}
                          </select>
                        </label>
                        <label className="space-y-1 text-[11px]">
                          <span style={{ color: 'var(--text-tertiary)' }}>{t('结束小时', 'End hour')}</span>
                          <select
                            value={winEndHour}
                            onChange={(e) => setWinEndHour(Number(e.target.value))}
                            className="hs-input h-7.5 w-full px-2 font-mono text-[11.5px]"
                          >
                            {Array.from({ length: 24 }, (_, i) => i).filter((i) => i > winStartHour).map((i) => (
                              <option key={i} value={i}>{pad2(i)}:00</option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Visual Once */}
            {triggerMode === 'once' && (
              <div className="space-y-2.5 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ['15m', t('15 分钟后', 'In 15m')],
                      ['1h', t('1 小时后', 'In 1h')],
                      ['tmr9', t('明天 09:00', 'Tomorrow 09:00')],
                      ['mon9', t('下周一 09:00', 'Next Mon 09:00')],
                    ] as const
                  ).map(([k, label]) => (
                    <button key={k} type="button" onClick={() => setOnceQuick(k)} className="hs-btn-surface h-7 px-2.5 text-[11px]">
                      {label}
                    </button>
                  ))}
                </div>
                <input type="datetime-local" value={runAt} onChange={(e) => setRunAt(e.target.value)} className="hs-input h-8.5 w-full px-2.5 font-mono text-[12.5px]" />
              </div>
            )}

            {/* Visual 5-Column Cron Builder */}
            {triggerMode === 'cron' && (
              <div className="space-y-2.5 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="grid grid-cols-5 gap-1.5">
                  {[t('分 (0-59)', 'Min'), t('时 (0-23)', 'Hour'), t('日 (1-31)', 'Day'), t('月 (1-12)', 'Month'), t('周 (0-6)', 'Dow')].map((label, idx) => (
                    <label key={label} className="space-y-1 text-center text-[10.5px]">
                      <span className="block" style={{ color: 'var(--text-tertiary)' }}>{label}</span>
                      <input
                        value={cronParts[idx]}
                        onChange={(e) => updateCronPart(idx, e.target.value)}
                        className="hs-input h-8 w-full px-1 text-center font-mono text-[12px] font-semibold"
                      />
                    </label>
                  ))}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { expr: '0 9 * * 1-5', label: t('工作日 09:00', 'Weekdays 09:00') },
                    { expr: '*/15 * * * *', label: t('每 15 分钟', 'Every 15m') },
                    { expr: '0 3 * * 0', label: t('周日 03:00', 'Sun 03:00') },
                    { expr: '0 10 1 * *', label: t('每月 1 日 10:00', 'Monthly 1st 10:00') },
                  ].map((p) => (
                    <button key={p.expr} type="button" onClick={() => setCronExpr(p.expr)} className="hs-btn-surface h-6.5 px-2 text-[10.5px]">
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Timezone + Live Next 5 Runs Visual Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {['Asia/Shanghai', 'UTC', 'America/Los_Angeles'].map((tz) => (
                  <button
                    key={tz}
                    type="button"
                    onClick={() => setTimezone(tz)}
                    className="rounded-md border px-2 py-0.5 text-[10.5px] transition"
                    style={{
                      background: timezone === tz ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                      borderColor: timezone === tz ? 'var(--fox-border)' : 'var(--border-subtle)',
                      color: timezone === tz ? 'var(--fox-ink)' : 'var(--text-tertiary)',
                    }}
                  >
                    {tz === 'Asia/Shanghai' ? '北京时间 (UTC+8)' : tz}
                  </button>
                ))}
              </div>
              <select value={timezone} onChange={(e) => setTimezone(e.target.value)} className="hs-input h-7 px-2 text-[11px]">
                {tzOptions.map((tz) => <option key={tz} value={tz}>{tz}</option>)}
              </select>
            </div>

            <div className="rounded-[9px] border px-3 py-2 text-[11.5px]" style={{ background: 'var(--bg-sheet)', borderColor: previewState.error ? 'var(--danger-border)' : 'var(--border-subtle)' }}>
              {previewState.error ? (
                <div style={{ color: 'var(--danger)' }}>{previewState.error}</div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold" style={{ color: 'var(--fox-ink)' }}>
                      {previewState.text || t('计算排期中…', 'Previewing…')}
                    </span>
                    <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('未来计划触发', 'Upcoming')}</span>
                  </div>
                  {previewState.runs.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[10.5px]" style={{ color: 'var(--text-secondary)' }}>
                      {previewState.runs.slice(0, 5).map((r, i) => (
                        <span key={i} className="rounded-md px-2 py-0.5" style={{ background: 'var(--bg-card-soft)' }}>
                          #{i + 1} {r.localText}
                        </span>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Step 3: Visual Executor & Agent Selector */}
          <div className="space-y-3 rounded-[12px] border p-3.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('3. 执行方式与内容', '3. Executor & Task')}</div>
            <div className={`grid grid-cols-1 gap-2 ${hostBots.length > 0 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
              {(
                [
                  {
                    id: 'agent_session' as const,
                    title: t('AI 智能体', 'AI Agent'),
                    desc: t('驱动任意已装模型做分析、代码审查与交付', 'Run any installed agent for reviews & reports'),
                    Icon: Sparkles,
                    disabled: false,
                  },
                  {
                    id: 'shell_command' as const,
                    title: t('Shell 零 Token 巡检', 'Shell + AI Escalate'),
                    desc: t('正常 0 Token，仅失败/命中关键词时唤起 AI', '0 tokens when OK; wakes AI only on failure'),
                    Icon: Terminal,
                    disabled: !canShell,
                  },
                  ...(hostBots.length > 0
                    ? [
                        {
                          id: 'bot_task' as const,
                          title: t('个人助理', 'Assistant'),
                          desc: t('沿用助理人设、长期记忆与草稿审批', 'Uses assistant persona, memory & drafts'),
                          Icon: Bot,
                          disabled: false,
                        },
                      ]
                    : []),
                ]
              ).map(({ id, title, desc, Icon, disabled }) => {
                const active = execKind === id
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={disabled}
                    onClick={() => setExecKind(id)}
                    className="flex flex-col items-start rounded-[10px] border p-2.5 text-left transition disabled:opacity-40"
                    style={{
                      background: active ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                      borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: active ? 'var(--fox-ink)' : 'var(--text-primary)' }}>
                      <Icon size={13.5} style={{ color: active ? 'var(--fox)' : 'var(--text-secondary)' }} />
                      <span>{title}</span>
                    </div>
                    <div className="mt-1 text-[10.5px] leading-snug" style={{ color: 'var(--text-tertiary)' }}>{desc}</div>
                  </button>
                )
              })}
            </div>

            {execKind === 'agent_session' && (
              <div className="space-y-3 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                {/* Visual Agent Picker */}
                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>{t('选择智能体', 'Agent')}</div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => { setAgentId(''); setModelId('') }}
                      className="inline-flex items-center gap-1.5 rounded-[8px] border px-2.5 py-1.5 text-[11.5px] font-medium transition"
                      style={{
                        background: !agentId ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                        borderColor: !agentId ? 'var(--fox-border)' : 'var(--border-subtle)',
                        color: !agentId ? 'var(--fox-ink)' : 'var(--text-secondary)',
                      }}
                    >
                      <Sparkles size={12} />
                      <span>{t('自动（按剩余配额）', 'Auto (quota)')}</span>
                    </button>
                    {hostAgents.map((a) => {
                      const active = agentId === a.id
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => { setAgentId(a.id); setModelId('') }}
                          className="inline-flex items-center gap-1.5 rounded-[8px] border px-2.5 py-1.5 text-[11.5px] font-medium transition"
                          style={{
                            background: active ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                            borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                            color: active ? 'var(--fox-ink)' : 'var(--text-secondary)',
                          }}
                        >
                          <AgentMark agentId={a.id} size={13} />
                          <span>{a.name}</span>
                        </button>
                      )
                    })}
                  </div>
                  {selectedAgentInfo && selectedAgentInfo.models.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 pt-1">
                      <span className="mr-1 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('模型：', 'Model:')}</span>
                      <button
                        type="button"
                        onClick={() => setModelId('')}
                        className="rounded-md border px-2 py-0.5 text-[10.5px]"
                        style={{
                          background: !modelId ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                          borderColor: !modelId ? 'var(--fox-border)' : 'var(--border-subtle)',
                          color: !modelId ? 'var(--fox-ink)' : 'var(--text-secondary)',
                        }}
                      >
                        {t('默认', 'Default')}
                      </button>
                      {selectedAgentInfo.models.slice(0, 6).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setModelId(m.id)}
                          className="rounded-md border px-2 py-0.5 text-[10.5px]"
                          style={{
                            background: modelId === m.id ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                            borderColor: modelId === m.id ? 'var(--fox-border)' : 'var(--border-subtle)',
                            color: modelId === m.id ? 'var(--fox-ink)' : 'var(--text-secondary)',
                          }}
                        >
                          {m.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Visual Project Chips + Session Policy */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="space-y-1">
                    <span className="inline-flex items-center gap-1 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      <FolderOpen size={11.5} /> {t('绑定项目目录', 'Project')}
                    </span>
                    <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="hs-input h-8 w-full px-2 text-[12px]">
                      <option value="">{t('默认隔离工作区', 'Default workspace')}</option>
                      {hostProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <span className="inline-flex items-center gap-1 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      <Repeat size={11.5} /> {t('会话上下文策略', 'Session context')}
                    </span>
                    <div className="hs-seg grid grid-cols-2">
                      <button
                        type="button"
                        onClick={() => setSessionPolicy('isolated')}
                        className={`hs-seg-btn !h-7.5 justify-center !text-[11px] ${sessionPolicy === 'isolated' ? 'hs-seg-btn-active' : ''}`}
                      >
                        {t('每次独立', 'Fresh')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSessionPolicy('reuse_dedicated')}
                        className={`hs-seg-btn !h-7.5 justify-center !text-[11px] ${sessionPolicy === 'reuse_dedicated' ? 'hs-seg-btn-active' : ''}`}
                      >
                        {t('复用记忆', 'Persistent')}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Prompt */}
                <label className="block space-y-1.5 text-[11.5px]">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>{t('到点执行的任务说明', 'Task prompt')}</span>
                    <div className="flex flex-wrap gap-1">
                      {[
                        { tok: '{{date}}', label: t('+ 日期', '+ Date') },
                        { tok: '{{weekday}}', label: t('+ 星期', '+ Day') },
                        { tok: '{{last_run.summary}}', label: t('+ 上次摘要', '+ Last summary') },
                      ].map((v) => (
                        <button
                          key={v.tok}
                          type="button"
                          onClick={() => setPrompt((p) => (p ? `${p} ${v.tok}` : v.tok))}
                          className="rounded border px-1.5 py-0.5 text-[10.5px] transition hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
                        >
                          {v.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <textarea
                    rows={3}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder={t('例如：检查 {{date}} 合并的提交并输出风险摘要到 exports/daily-review.md', 'e.g. Review commits merged on {{date}} and save summary to exports/daily-review.md')}
                    className="hs-input w-full resize-y px-2.5 py-2 text-[12.5px] leading-relaxed"
                  />
                </label>
              </div>
            )}

            {execKind === 'shell_command' && (
              <div className="space-y-2.5 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <label className="block space-y-1 text-[11.5px]">
                  <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>{t('巡检 Shell / CLI 命令（退出码 0 零 Token 静默通过）', 'Shell / CLI command (0 tokens on exit 0)')}</span>
                  <input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="curl -fsS https://api.example.com/health || exit 1"
                    className="hs-input font-mono h-8.5 w-full px-2.5 text-[12px]"
                  />
                </label>
                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('运行目录（可选绑定项目）', 'Working project')}</span>
                  <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="hs-input h-8 w-full px-2 text-[12px]">
                    <option value="">{t('默认调度目录', 'Default scheduler dir')}</option>
                    {hostProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
                <div className="flex items-center justify-between border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                  <span className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {t('失败或命中关键词时自动唤起 AI 诊断', 'Wake AI agent on failure or keyword match')}
                  </span>
                  <VisualSwitch checked={enableEscalate} label={t('开启异常唤起 AI', 'Toggle AI escalation')} onChange={() => setEnableEscalate((v) => !v)} />
                </div>
                {enableEscalate && (
                  <div className="space-y-2 rounded-[8px] p-2.5" style={{ background: 'var(--bg-card-soft)' }}>
                    <label className="block space-y-1 text-[11px]">
                      <span style={{ color: 'var(--text-secondary)' }}>{t('额外异常关键词正则（可选）', 'Optional error regex')}</span>
                      <input value={escalateRegex} onChange={(e) => setEscalateRegex(e.target.value)} placeholder="ERROR|502|CRITICAL" className="hs-input font-mono h-7.5 w-full px-2 text-[11.5px]" />
                    </label>
                    <label className="block space-y-1 text-[11px]">
                      <span style={{ color: 'var(--text-secondary)' }}>{t('唤起后的 AI 诊断指令', 'Diagnostic prompt')}</span>
                      <textarea rows={2} value={escalatePrompt} onChange={(e) => setEscalatePrompt(e.target.value)} className="hs-input w-full resize-y px-2 py-1.5 text-[11.5px]" />
                    </label>
                  </div>
                )}
              </div>
            )}

            {execKind === 'bot_task' && (
              <div className="space-y-2.5 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1 text-[11.5px]">
                    <span style={{ color: 'var(--text-secondary)' }}>{t('选择助理', 'Assistant')}</span>
                    <select value={botId} onChange={(e) => setBotId(e.target.value)} className="hs-input h-8 w-full px-2 text-[12px]">
                      {hostBots.map((b) => <option key={b.id} value={b.id}>{b.name} (@{b.handle})</option>)}
                    </select>
                  </label>
                  <div className="space-y-1 text-[11.5px]">
                    <span style={{ color: 'var(--text-secondary)' }}>{t('投递方式', 'Delivery')}</span>
                    <div className="hs-seg grid grid-cols-2">
                      <button type="button" onClick={() => setBotDelivery('isolated_job')} className={`hs-seg-btn !h-7.5 justify-center !text-[11px] ${botDelivery === 'isolated_job' ? 'hs-seg-btn-active' : ''}`}>
                        {t('独立工单', 'Job')}
                      </button>
                      <button type="button" onClick={() => setBotDelivery('main_chat')} className={`hs-seg-btn !h-7.5 justify-center !text-[11px] ${botDelivery === 'main_chat' ? 'hs-seg-btn-active' : ''}`}>
                        {t('主对话', 'Main Chat')}
                      </button>
                    </div>
                  </div>
                </div>
                <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={t('到点要助理做什么…', 'Instructions…')} className="hs-input w-full resize-y px-2.5 py-2 text-[12px]" />
              </div>
            )}
          </div>

          {/* Step 4: Visual Permission & Reliability Cards */}
          <div className="space-y-3 rounded-[12px] border p-3.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
            <div className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('4. 安全权限与护栏', '4. Permission & Guardrails')}</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  { id: 'readonly' as const, title: t('只读安全', 'Read-only'), sub: t('推荐 · 只分析与出报告', 'Recommended · Analyze only'), Icon: ShieldCheck, tint: 'var(--success)', disabled: false },
                  { id: 'confirm_writes' as const, title: t('写入推审批', 'Confirm Writes'), sub: t('遇变更推桌面与手机确认', 'Prompts you before writes'), Icon: Shield, tint: 'var(--warning)', disabled: false },
                  { id: 'full' as const, title: t('完全访问', 'Full Access'), sub: t('谨慎 · 无人值守全自动', 'Unattended edits & commands'), Icon: ShieldAlert, tint: 'var(--danger)', disabled: Boolean(selectedHost && selectedHost.grant !== 'full') },
                ]
              ).map(({ id, title, sub, Icon, tint, disabled }) => {
                const active = permissionMode === id
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={disabled}
                    onClick={() => setPermissionMode(id)}
                    className="flex flex-col items-start rounded-[10px] border p-2.5 text-left transition disabled:opacity-35"
                    style={{
                      background: active ? 'var(--fox-soft)' : 'var(--bg-sheet)',
                      borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      <Icon size={13.5} style={{ color: tint }} />
                      <span>{title}</span>
                    </div>
                    <div className="mt-0.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{sub}</div>
                  </button>
                )
              })}
            </div>

            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex items-center gap-1 text-[11.5px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{t('高级可靠性设置（休眠补跑、防重叠、超时、重试、熔断、通知）', 'Reliability & notification settings')}</span>
            </button>

            {showAdvanced && (
              <div className="space-y-2.5 rounded-[10px] border p-3" style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-subtle)' }}>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1">
                    <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>{t('休眠错点补跑', 'On missed run')}</span>
                    <div className="hs-seg grid grid-cols-3">
                      {([['catch_up_window', t('窗口补', 'Window')], ['skip', t('跳过', 'Skip')], ['run_once', t('必补', 'Once')]] as const).map(([v, l]) => (
                        <button key={v} type="button" onClick={() => setMisfire(v)} className={`hs-seg-btn !h-7 justify-center !px-1 !text-[10.5px] ${misfire === v ? 'hs-seg-btn-active' : ''}`}>{l}</button>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>{t('上一轮未完成时', 'On overlap')}</span>
                    <div className="hs-seg grid grid-cols-3">
                      {([['skip', t('跳过', 'Skip')], ['queue', t('排队', 'Queue')], ['cancel_previous', t('覆盖', 'Replace')]] as const).map(([v, l]) => (
                        <button key={v} type="button" onClick={() => setOverlap(v)} className={`hs-seg-btn !h-7 justify-center !px-1 !text-[10.5px] ${overlap === v ? 'hs-seg-btn-active' : ''}`}>{l}</button>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>{t('桌面通知时机', 'Notify me')}</span>
                    <div className="hs-seg grid grid-cols-3">
                      {([['attention', t('异常/产出', 'Important')], ['always', t('每次', 'Always')], ['never', t('静默', 'Off')]] as const).map(([v, l]) => (
                        <button key={v} type="button" onClick={() => setNotifyOn(v)} className={`hs-seg-btn !h-7 justify-center !px-1 !text-[10.5px] ${notifyOn === v ? 'hs-seg-btn-active' : ''}`}>{l}</button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <label className="space-y-1 text-[11px]">
                    <span style={{ color: 'var(--text-tertiary)' }}>{t('补跑窗口(分)', 'Window (m)')}</span>
                    <input type="number" min={1} max={1440} value={catchUpMin} onChange={(e) => setCatchUpMin(Number(e.target.value) || 60)} className="hs-input h-7.5 w-full px-2 text-[11.5px]" />
                  </label>
                  <label className="space-y-1 text-[11px]">
                    <span style={{ color: 'var(--text-tertiary)' }}>{t('超时(秒)', 'Timeout (s)')}</span>
                    <input type="number" min={10} max={3600} value={timeoutSec} onChange={(e) => setTimeoutSec(Number(e.target.value) || 600)} className="hs-input h-7.5 w-full px-2 text-[11.5px]" />
                  </label>
                  <label className="space-y-1 text-[11px]">
                    <span style={{ color: 'var(--text-tertiary)' }}>{t('失败重试(0-3)', 'Retries')}</span>
                    <input type="number" min={0} max={3} value={maxRetries} onChange={(e) => setMaxRetries(Number(e.target.value) || 0)} className="hs-input h-7.5 w-full px-2 text-[11.5px]" />
                  </label>
                  <label className="space-y-1 text-[11px]">
                    <span style={{ color: 'var(--text-tertiary)' }}>{t('连续失败熔断', 'Breaker')}</span>
                    <input type="number" min={1} max={20} value={breakerAfter} onChange={(e) => setBreakerAfter(Number(e.target.value) || 5)} className="hs-input h-7.5 w-full px-2 text-[11.5px]" />
                  </label>
                </div>
                <label className="block space-y-1 text-[11px]">
                  <span style={{ color: 'var(--text-tertiary)' }}>{t('备注说明（可选）', 'Notes (optional)')}</span>
                  <input value={description} onChange={(e) => setDescription(e.target.value)} className="hs-input h-7.5 w-full px-2.5 text-[11.5px]" />
                </label>
              </div>
            )}
          </div>
        </div>

        {/* Footer with Plain-Language Summary */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
          <div className="min-w-0 flex-1 truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            {selectedHost?.name || t('本机', 'Local')} · {previewState.text || '…'} · {permLabel(permissionMode, isEn)}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={onClose} className="hs-btn-surface h-8 px-3 text-[12px]">
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              disabled={saving || Boolean(previewState.error)}
              onClick={() => void handleSave()}
              className="hs-btn-primary flex h-8 items-center gap-1.5 px-4 text-[12px] disabled:opacity-45"
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              <span>{editingJob ? t('保存修改', 'Save') : t('创建定时任务', 'Create Schedule')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
