import { formatShortcut } from '../lib/shortcut'
import { gigabytes, liveStatsShort, useDeviceStats } from '../lib/device-stats'
import {
  BarChart3,
  Bug,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FolderPlus,
  LayoutGrid,
  Sparkles,
  Bot,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Smartphone,
  SquarePen,
  Store,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConfirmRequest } from './ConfirmModal'
import { isMacDesktop } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type {
  AcpAgentInfo,
  AcpSessionSummary,
  DoctorCheck,
  NavTab,
  RemotePeerSummary,
  ThemeMode,
  UpdaterStatusSnapshot,
  WorkbenchProject,
} from '../types'
import { AgentMark } from './AgentMark'
import { DeviceScopePicker } from './DeviceScopePicker'
import { DeviceTools } from './DeviceTools'
import { HostProjects } from './HostProjects'
import { NeedsYou } from './NeedsYou'
import { resolveScopeHost, type NeedsYouItem } from '../lib/session-attention'
import { OsGlyph, peerTransportLabel } from './OsGlyph'

export type SidebarPanel = 'sessions' | 'devices'

interface SidebarProps {
  updaterStatus?: UpdaterStatusSnapshot
  updateNotice?: ReactNode
  onOpenUpdates: () => void
  collapsed: boolean
  pinned?: boolean
  onTogglePin?: () => void
  isOverlay?: boolean
  onCloseOverlay?: () => void
  onToggleCollapse: () => void
  activePanel?: SidebarPanel
  onSelectPanel?: (panel: SidebarPanel) => void
  canBack: boolean
  canForward: boolean
  onBack: () => void
  onForward: () => void
  activeTab: NavTab
  onSelectTab: (tab: NavTab) => void
  localPlatform?: string
  acpSessions: AcpSessionSummary[]
  activeSessionId: string | null
  activeSessionHostId?: string
  selectedHostId?: string
  /** Device scope = the host new sessions start on. */
  onSelectHost?: (hostId: string) => void
  runningSessionIds: Set<string>
  remotePeers?: RemotePeerSummary[]
  /** Sessions waiting on the user, across every device. */
  needsYouItems: NeedsYouItem[]
  peerSessionsByHost?: Record<string, AcpSessionSummary[]>
  peerRunningIdsByHost?: Record<string, string[]>
  onSelectAcpSession: (sessionId: string) => void
  onSelectPeerSession?: (hostId: string, sessionId: string) => void
  onNewAcpSession: (targetHostId?: string, agent?: AcpAgentInfo) => void
  onDeleteAcpSession: (sessionId: string) => void
  onDeletePeerSession?: (hostId: string, sessionId: string) => void
  onExpandPeerHost?: (hostId: string) => void
  onRequestConfirm?: (req: ConfirmRequest) => void
  onRenameSession?: (hostId: string, sessionId: string, title: string) => void
  doctorChecks: DoctorCheck[]
  version: string
  themeMode: ThemeMode
  onCycleTheme: () => void
  onOpenSettings: () => void
  onOpenFeedback?: () => void
  onOpenOnboarding?: () => void
  agentUpdatesCount?: number
  onlinePeerCount?: number
  todayTokens?: number
  projects?: WorkbenchProject[]
  selectedProjectId?: string | null
  onStartProject: (hostId: string, projectId: string) => void
  onPickProjectFolder?: () => void
}

function ExplorerSection({
  id,
  title,
  count,
  children,
  action,
}: {
  id: string
  title: string
  count?: number
  children: ReactNode
  action?: ReactNode
}) {
  const key = `hsocial-explorer-folded-${id}`
  const [open, setOpen] = useState(() => localStorage.getItem(key) !== '1')
  return (
    <section className="mb-1.5 min-w-0">
      <div className="flex h-7 items-center gap-1 px-2 text-[var(--text-tertiary)]">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            localStorage.setItem(key, open ? '1' : '0')
            setOpen(!open)
          }}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left text-[11px] font-semibold tracking-wide uppercase hover:bg-[var(--bg-hover)]"
        >
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          <span className="truncate">{title}</span>
          {count !== undefined && <span className="ml-auto text-[10.5px] font-medium tabular-nums">{count}</span>}
        </button>
        {action}
      </div>
      {open && children}
    </section>
  )
}

function formatRelativeShort(iso: string, isEn: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diffSec < 60) return isEn ? 'now' : '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`
  return `${Math.floor(diffSec / 86400)}d`
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return String(Math.round(tokens))
}

/**
 * Single-column left sidebar:
 * - Clean macOS titlebar clearance with Back/Forward/Collapse controls
 * - Unified Sessions & Workspaces tree (no redundant double 50px icon rail or cramped left terminal)
 * - Compact workspace nav strip (Marketplace / Usage / Devices) + Settings footer
 */
export function Sidebar({
  collapsed,
  pinned = true,
  isOverlay = false,
  onCloseOverlay,
  onToggleCollapse,
  activePanel,
  onSelectPanel,
  canBack,
  canForward,
  onBack,
  onForward,
  activeTab,
  onSelectTab,
  localPlatform,
  acpSessions,
  activeSessionId,
  activeSessionHostId = 'local',
  selectedHostId = 'local',
  onSelectHost,
  runningSessionIds,
  needsYouItems,
  remotePeers = [],
  peerSessionsByHost = {},
  peerRunningIdsByHost = {},
  onSelectAcpSession,
  onSelectPeerSession,
  onNewAcpSession,
  onDeleteAcpSession,
  onDeletePeerSession,
  onExpandPeerHost,
  onRequestConfirm,
  onRenameSession,
  doctorChecks,
  version,
  updaterStatus,
  updateNotice,
  onOpenUpdates,
  themeMode,
  onCycleTheme,
  onOpenSettings,
  onOpenFeedback,
  onOpenOnboarding,
  agentUpdatesCount = 0,
  onlinePeerCount = 0,
  todayTokens = 0,
  projects = [],
  selectedProjectId = null,
  onStartProject,
  onPickProjectFolder,
}: SidebarProps) {
  const { isEn, toggleLang, t } = useDesktopI18n()
  const [expandedHosts, setExpandedHosts] = useState<Set<string>>(() => new Set((localStorage.getItem('hsocial-folded-devices') ?? '').includes('"local"') ? [] : ['local']))
  const [internalPanel, setInternalPanel] = useState<SidebarPanel>('sessions')
  const panel = activePanel ?? internalPanel
  const setPanel = (next: SidebarPanel) => {
    setInternalPanel(next)
    onSelectPanel?.(next)
  }

  const [width, setWidth] = useState(() =>
    Math.max(236, Math.min(380, Number(localStorage.getItem('hsocial-left-width')) || 266)),
  )
  const [pins, setPins] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('hsocial-pins') || '[]')
      return Array.isArray(saved) ? saved : []
    } catch {
      return []
    }
  })

  const visiblePeers = remotePeers.filter((p) => !p.revoked)
  // Live CPU and memory beside each device group in the all-devices tree.
  const statIds = useMemo(() => ['local', ...visiblePeers.filter((p) => p.online).map((p) => p.hostId)], [visiblePeers])
  const deviceStats = useDeviceStats(statIds, true, 4000)
  const statTip = (id: string) => {
    const s = deviceStats[id]
    if (!s) return undefined
    return [s.osLabel, s.cpuModel, s.cpuCores ? `${s.cpuCores} ${t('核', 'cores')}` : '', s.totalMemMB ? gigabytes(s.totalMemMB) : '', s.cpuPercent != null ? `CPU ${s.cpuPercent}%` : '', s.memUsedMB != null && s.totalMemMB ? `${t('内存', 'Memory')} ${gigabytes(s.memUsedMB)} / ${gigabytes(s.totalMemMB)} (${s.memPercent ?? 0}%)` : '', s.diskTotalMB ? `${t('磁盘', 'Disk')} ${gigabytes(s.diskFreeMB)} ${t('可用', 'free')}` : ''].filter(Boolean).join(' · ') || undefined
  }
  const [showAllPref, setShowAllPref] = useState(() => localStorage.getItem('hsocial-device-scope-v2') !== 'one')
  const showAll = showAllPref && visiblePeers.length > 0
  const scopeHost = resolveScopeHost(selectedHostId, visiblePeers.map((p) => p.hostId))
  const contextHost = showAll && activeTab === 'session' ? activeSessionHostId : scopeHost
  const setShowAll = (next: boolean) => {
    setShowAllPref(next)
    localStorage.setItem('hsocial-device-scope-v2', next ? 'all' : 'one')
  }
  // Devices are open when they first show up online; folding one is remembered.
  const [foldedHosts, setFoldedHosts] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('hsocial-folded-devices') || '[]') as string[]) } catch { return new Set() }
  })
  const openedHosts = useRef(new Set<string>())
  const onlineHosts = visiblePeers.filter((p) => p.online).map((p) => p.hostId).join()
  useEffect(() => {
    if (!showAll) return
    const fresh = onlineHosts.split(',').filter((id) => id && !openedHosts.current.has(id) && !foldedHosts.has(id))
    if (!fresh.length) return
    for (const id of fresh) { openedHosts.current.add(id); onExpandPeerHost?.(id) }
    setExpandedHosts((prev) => new Set([...prev, ...fresh]))
  }, [showAll, onlineHosts, foldedHosts, onExpandPeerHost])
  // One menu for every session action: opened from the row's ⋯ button or by right-click.
  const [rowMenu, setRowMenu] = useState<{
    hostId: string
    sessionId: string
    title: string
    canDelete: boolean
    x: number
    y: number
  } | null>(null)
  const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!rowMenu) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      if (e instanceof MouseEvent && menuRef.current?.contains(e.target as Node)) return
      setRowMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [rowMenu])
  useEffect(() => {
    localStorage.setItem('hsocial-left-width', String(width))
  }, [width])
  useEffect(() => {
    localStorage.setItem('hsocial-pins', JSON.stringify(pins))
  }, [pins])

  const rows = [{ hostId: 'local', name: t('本机', 'This device'), online: true }, ...visiblePeers]
    .flatMap((device) => {
      const local = device.hostId === 'local'
      const sessions = local ? acpSessions : peerSessionsByHost[device.hostId] || []
      const running = local ? runningSessionIds : new Set(peerRunningIdsByHost[device.hostId] || [])
      return sessions.map((s) => ({
        s,
        device,
        key: `${device.hostId}:${s.id}`,
        running: device.online && running.has(s.id),
      }))
    })
    .sort((a, b) => b.s.updatedAt.localeCompare(a.s.updatedAt))

  const pinnedSessions = rows.filter(({ key, device }) => pins.includes(key) && (showAll || device.hostId === scopeHost))
  const runningByHost: Record<string, number> = { local: runningSessionIds.size }
  for (const p of visiblePeers) runningByHost[p.hostId] = peerRunningIdsByHost[p.hostId]?.length ?? 0

  function togglePinSession(key: string) {
    setPins((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
  }

  function autoHideIfOverlay() {
    if (!pinned || isOverlay) {
      onCloseOverlay?.()
    }
  }

  function group(id: string, label: string, items: typeof rows) {
    return (
      <ExplorerSection id={id} title={label} count={items.length}>
        <div className="px-2">
          {items.map(({ key, s, device }) => (
            <div key={key} className="group flex items-center rounded-lg px-2 hover:bg-[var(--bg-hover)]">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-left text-[12.5px] text-[var(--text-primary)]"
                onClick={() => {
                  if (device.hostId === 'local') onSelectAcpSession(s.id)
                  else onSelectPeerSession?.(device.hostId, s.id)
                  autoHideIfOverlay()
                }}
              >
                <AgentMark agentId={s.agentId} size={14} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{s.title}</span>
                  {showAll && device.hostId !== 'local' && (
                    <span className="block truncate text-[11px] text-[var(--text-tertiary)]">{device.name}</span>
                  )}
                </span>
              </button>
              <button
                type="button"
                className="hs-icon-btn !h-5 !w-5"
                title={t('取消置顶', 'Unpin')}
                onClick={() => togglePinSession(key)}
              >
                <PinOff size={12} />
              </button>
            </div>
          ))}
        </div>
      </ExplorerSection>
    )
  }

  const toggleHostExpanded = (hostId: string) => {
    setFoldedHosts((prev) => {
      const next = new Set(prev)
      if (expandedHosts.has(hostId)) next.add(hostId)
      else next.delete(hostId)
      localStorage.setItem('hsocial-folded-devices', JSON.stringify([...next]))
      return next
    })
    setExpandedHosts((prev) => {
      const next = new Set(prev)
      if (next.has(hostId)) {
        next.delete(hostId)
      } else {
        next.add(hostId)
        if (hostId !== 'local') onExpandPeerHost?.(hostId)
      }
      return next
    })
  }

  useEffect(() => {
    if (contextHost) setExpandedHosts((prev) => (prev.has(contextHost) ? prev : new Set(prev).add(contextHost)))
  }, [contextHost, activeSessionId, selectedProjectId])

  if (collapsed) return null

  const startProject = (hostId: string, projectId: string) => {
    onStartProject(hostId, projectId)
    autoHideIfOverlay()
  }

  const isMacNative = isMacDesktop()
  const hostPlatform = localPlatform || (isMacNative ? 'darwin' : 'win32')
  const needsYou = (
    <NeedsYou
      items={needsYouItems}
      onOpen={(item) => {
        if (item.hostId === 'local') onSelectAcpSession(item.sessionId)
        else onSelectPeerSession?.(item.hostId, item.sessionId)
        autoHideIfOverlay()
      }}
    />
  )
  const doctorOk = doctorChecks.length === 0 || doctorChecks.every((c) => c.ok)
  const floating = !pinned || isOverlay

  return (
    <aside
      aria-label={t('会话与工作区侧边栏', 'Sessions & workspace sidebar')}
      className={`flex h-full shrink-0 select-none flex-col ${
        floating ? 'fixed inset-y-0 left-0 z-30 max-w-[85vw] border-r' : 'relative'
      }`}
      style={{
        width,
        background: 'var(--bg-sidebar)',
        borderColor: floating ? 'var(--border-default)' : 'transparent',
        boxShadow: floating ? '14px 0 38px -10px rgba(0, 0, 0, 0.22)' : undefined,
      }}
    >
      {/* Top Window Bar (macOS traffic-light safe) */}
      <div
        data-tauri-drag-region
        className={`flex h-[46px] shrink-0 items-center justify-between gap-1 px-2.5 ${
          isMacNative ? 'pl-[76px]' : ''
        }`}
      >
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onToggleCollapse}
            title={`${t('收起侧边栏', 'Hide sidebar')} (${formatShortcut('mod+b')})`}
            className="hs-icon-btn !h-7 !w-7"
          >
            <PanelLeftClose size={15} />
          </button>
          <button
            type="button"
            onClick={onBack}
            disabled={!canBack}
            title={t('后退', 'Back')}
            className="hs-icon-btn !h-7 !w-7"
          >
            <ChevronLeft size={14.5} />
          </button>
          <button
            type="button"
            onClick={onForward}
            disabled={!canForward}
            title={t('前进', 'Forward')}
            className="hs-icon-btn !h-7 !w-7"
          >
            <ChevronRight size={14.5} />
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            onNewAcpSession(contextHost)
            autoHideIfOverlay()
          }}
          title={`${t('新建会话', 'New session')} (${formatShortcut('mod+n')})`}
          className="flex h-7 items-center gap-1.5 rounded-[8px] px-2.5 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-primary)' }}
        >
          <SquarePen size={14} style={{ color: 'var(--fox)' }} />
          <span>{t('新建', 'New')}</span>
        </button>
      </div>

      {/* Optional compact Sessions / Devices pill switcher when user has paired devices or opens devices */}
      {(
        <div className="shrink-0 px-2.5 pb-1.5">
          <div className="hs-seg grid w-full grid-cols-2">
            <button
              type="button"
              onClick={() => setPanel('sessions')}
              className={`hs-seg-btn !h-[24px] justify-center !text-[11.5px] ${panel === 'sessions' ? 'hs-seg-btn-active' : ''}`}
            >
              <span>{t('会话', 'Sessions')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setPanel('devices')
                for (const p of visiblePeers) if (p.online) onExpandPeerHost?.(p.hostId)
              }}
              className={`hs-seg-btn !h-[24px] justify-center !text-[11.5px] ${panel === 'devices' ? 'hs-seg-btn-active' : ''}`}
            >
              <Bot size={12} className="mr-1" />
              <span>{t('智能体', 'Agents')}</span>
            </button>
          </div>
        </div>
      )}

      <div className="shrink-0 space-y-0.5 px-2 pb-1">
        {([
          { id: 'bots', label: t('助理', 'Assistant'), Icon: Sparkles },
          { id: 'artifacts', label: 'Artifact', Icon: LayoutGrid },
        ] as const).map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            aria-current={activeTab === id ? 'page' : undefined}
            onClick={() => {
              onSelectTab(id)
              autoHideIfOverlay()
            }}
            className="flex h-8 w-full items-center gap-2 rounded-[8px] px-2.5 text-left text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{ background: activeTab === id ? 'var(--bg-selected)' : undefined, color: activeTab === id ? 'var(--text-primary)' : 'var(--text-secondary)' }}
          >
            <Icon size={14} style={{ color: activeTab === id ? 'var(--fox)' : 'var(--icon-default)' }} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Main Scroll Area */}
      {panel === 'devices' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {needsYou}
          <DeviceTools
            key={contextHost}
            initialHost={contextHost}
            peers={visiblePeers}
            platform={localPlatform}
            onManage={() => {
              onSelectTab('mobile')
              autoHideIfOverlay()
            }}
            onNew={(host, agent) => {
              onNewAcpSession(host, agent)
              autoHideIfOverlay()
            }}
          />
        </div>
      ) : (
        <>
        <DeviceScopePicker
          localPlatform={hostPlatform}
          peers={visiblePeers}
          hostId={scopeHost}
          showAll={showAll}
          runningByHost={runningByHost}
          onSelect={(hostId) => {
            setShowAll(false)
            onSelectHost?.(hostId)
          }}
          onShowAll={() => {
            setShowAll(true)
            for (const p of visiblePeers) if (p.online) onExpandPeerHost?.(p.hostId)
          }}
          onManage={() => {
            onSelectTab('mobile')
            autoHideIfOverlay()
          }}
        />
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-0.5">
          {needsYou}
          {!!pinnedSessions.length && group('pinned', t('置顶', 'Pinned'), pinnedSessions)}

          <section aria-label={t('项目与会话', 'Projects & sessions')} className="mb-1.5 min-w-0">
            <div className="px-2">
              {(() => {
                const localExpanded = !showAll || expandedHosts.has('local')
                const localHasActive =
                  (activeTab === 'session' && activeSessionHostId === 'local') ||
                  (activeTab === 'new-session' && selectedHostId === 'local' && visiblePeers.length > 0)
                const localRunningCount = runningSessionIds.size

                const renderSessionRows = (
                  list: AcpSessionSummary[],
                  hostId: string,
                  runningSet: Set<string>,
                  onOpen: (sid: string) => void,
                  onDel?: (sid: string) => void,
                ) => {
                  if (list.length === 0) {
                    return (
                      <button
                        type="button"
                        onClick={() => {
                          onNewAcpSession(hostId)
                          autoHideIfOverlay()
                        }}
                        className="flex w-full items-center gap-2 rounded-[8px] px-3 py-1.5 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        <Plus size={12.5} />
                        <span className="truncate">
                          {hostId === 'local'
                            ? t('开始第一个会话', 'Start your first session')
                            : t('在此设备发起新会话', 'Start a session on this device')}
                        </span>
                      </button>
                    )
                  }
                  const byId = new Map(list.map((s) => [s.id, s]))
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
                  const treeRows: Array<{ session: AcpSessionSummary; depth: number }> = []
                  const walk = (s: AcpSessionSummary, depth: number) => {
                    if (visited.has(s.id) || depth > 5) return
                    visited.add(s.id)
                    treeRows.push({ session: s, depth })
                    for (const child of childrenMap.get(s.id) ?? []) {
                      walk(child, depth + 1)
                    }
                  }
                  for (const r of roots) walk(r, 0)
                  for (const s of list) {
                    if (!visited.has(s.id)) walk(s, 0)
                  }

                  return (
                    <div className="space-y-0.5 pb-1">
                      {treeRows.map(({ session: s, depth }) => {
                        const selected =
                          activeTab === 'session' && activeSessionHostId === hostId && s.id === activeSessionId
                        const isRunning = runningSet.has(s.id)
                        return (
                          <div
                            key={`${hostId}:${s.id}`}
                            style={{
                              paddingLeft: depth > 0 ? `${Math.min(depth, 4) * 14}px` : undefined,
                            }}
                          >
                            <div
                              className="group relative flex h-[30px] w-full items-center rounded-[8px] transition hover:bg-[var(--bg-hover)]"
                              onContextMenu={(e) => {
                                e.preventDefault()
                                setRowMenu({ hostId, sessionId: s.id, title: s.title, canDelete: !!onDel, x: e.clientX, y: e.clientY })
                              }}
                              style={{
                                background: selected || rowMenu?.sessionId === s.id ? 'var(--bg-selected)' : undefined,
                                borderLeft: depth > 0 ? '1px solid var(--border-subtle)' : undefined,
                              }}
                            >
                              {renaming?.key === `${hostId}:${s.id}` ? (
                                <input
                                  autoFocus
                                  value={renaming.value}
                                  aria-label={t('重命名会话', 'Rename session')}
                                  onChange={(e) => setRenaming({ key: renaming.key, value: e.target.value })}
                                  onBlur={() => setRenaming(null)}
                                  onKeyDown={(e) => {
                                    if (e.nativeEvent.isComposing) return
                                    if (e.key === 'Escape') setRenaming(null)
                                    if (e.key === 'Enter') {
                                      const next = renaming.value.trim()
                                      if (next && next !== s.title) onRenameSession?.(hostId, s.id, next)
                                      setRenaming(null)
                                    }
                                  }}
                                  className="hs-input mx-1 h-[24px] min-w-0 flex-1 px-2 text-[12.5px]"
                                />
                              ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  onOpen(s.id)
                                  autoHideIfOverlay()
                                }}
                                className="flex h-full min-w-0 flex-1 items-center gap-2 px-2.5 text-left text-[12.5px]"
                                style={{
                                  color: selected ? 'var(--text-primary)' : 'var(--text-secondary)',
                                  fontWeight: selected ? 550 : 440,
                                }}
                              >
                                <AgentMark agentId={s.agentId} size={depth > 0 ? 12.5 : 14} />
                                <span className="min-w-0 flex-1 truncate">{s.title}</span>
                                {s.delegateRole && (
                                  <span
                                    className="shrink-0 rounded px-1 py-0.2 text-[9.5px] font-medium"
                                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                                  >
                                    {s.delegateRole}
                                  </span>
                                )}
                              </button>
                              )}

                              {/* Status sits in a fixed slot; ⋯ only swaps in on hover so nothing shifts */}
                              <div className="flex w-[30px] shrink-0 items-center justify-end pr-2">
                                {isRunning ? (
                                  <span
                                    className="ks-turn-dot h-[7px] w-[7px] rounded-full group-hover:hidden"
                                    style={{ background: 'var(--attention-dot)' }}
                                    title={t('正在执行…', 'Running…')}
                                  />
                                ) : (
                                  <span className="tabular text-[10.5px] group-hover:hidden" style={{ color: 'var(--text-disabled)' }}>
                                    {pins.includes(`${hostId}:${s.id}`) ? <Pin size={10} className="inline" /> : formatRelativeShort(s.updatedAt, isEn)}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  aria-label={t('会话操作', 'Session actions')}
                                  aria-haspopup="menu"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    const r = e.currentTarget.getBoundingClientRect()
                                    setRowMenu({ hostId, sessionId: s.id, title: s.title, canDelete: !!onDel, x: r.left, y: r.bottom + 4 })
                                  }}
                                  className="hidden h-5 w-5 items-center justify-center rounded-[5px] text-[var(--text-tertiary)] hover:bg-[var(--bg-selected)] hover:text-[var(--text-primary)] focus:inline-flex group-hover:inline-flex"
                                >
                                  <MoreHorizontal size={13} />
                                </button>
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )
                }

                return (
                  <div>
                    {/* Local Machine Group */}
                    {(showAll || scopeHost === 'local') && <div>
                      {showAll && <div className="group flex h-[31px] items-center justify-between rounded-[8px] px-2 transition hover:bg-[var(--bg-hover)]">
                        <button
                          type="button"
                          onClick={() => toggleHostExpanded('local')}
                          className="flex h-full min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          <OsGlyph
                            platform={hostPlatform}
                            size={13.5}
                            style={{ color: 'var(--text-primary)' }}
                          />
                          <span className="truncate text-[12.8px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {t('本机', 'This device')}
                          </span>
                          {localExpanded ? (
                            <ChevronDown size={12.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                          ) : (
                            <ChevronRight size={12.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                          )}
                        </button>

                        <div className="flex shrink-0 items-center gap-1 pr-0.5">
                          {liveStatsShort(deviceStats.local, isEn).length > 0 && (
                            <span className="shrink-0 text-[10.5px] tabular-nums" style={{ color: 'var(--text-tertiary)' }} title={statTip('local')}>
                              {liveStatsShort(deviceStats.local, isEn).join(' · ')}
                            </span>
                          )}
                          {localRunningCount > 0 && !localExpanded && (
                            <span className="ks-turn-dot h-[6.5px] w-[6.5px] rounded-full" style={{ background: 'var(--attention-dot)' }} />
                          )}
                          {localHasActive && visiblePeers.length > 0 && (
                            <span className="h-[6.5px] w-[6.5px] rounded-full" style={{ background: '#2563EB' }} />
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              onNewAcpSession('local')
                              autoHideIfOverlay()
                            }}
                            title={t('在本机新建会话', 'New session on this device')}
                            className="hs-icon-btn !h-5.5 !w-5.5 opacity-0 transition-opacity group-hover:opacity-100"
                          >
                            <Plus size={12.5} />
                          </button>
                        </div>
                      </div>}

                      {localExpanded && (
                        <HostProjects
                          projects={projects}
                          sessions={acpSessions}
                          running={runningSessionIds}
                          selectedId={localHasActive || (activeTab === 'new-session' && selectedHostId === 'local') ? selectedProjectId : null}
                          onStart={(id) => startProject('local', id)}
                          renderSessions={(items) =>
                            renderSessionRows(items, 'local', runningSessionIds, onSelectAcpSession, onDeleteAcpSession)
                          }
                        />
                      )}
                    </div>}

                    {/* Paired Remote Machine Groups */}
                    {visiblePeers.filter((p) => showAll || p.hostId === scopeHost).map((peer) => {
                      const expanded = !showAll || expandedHosts.has(peer.hostId)
                      const pSessions = peerSessionsByHost[peer.hostId] ?? []
                      const pRunningSet = new Set(peer.online ? peerRunningIdsByHost[peer.hostId] ?? [] : [])
                      const isFocused =
                        (activeTab === 'session' && activeSessionHostId === peer.hostId) ||
                        (activeTab === 'new-session' && selectedHostId === peer.hostId)
                      const routeLabel = peerTransportLabel(peer, isEn)
                      const canDeletePeer = peer.online && peer.grant !== 'readonly' && Boolean(onDeletePeerSession)

                      return (
                        <div key={peer.hostId} className={showAll ? 'mt-1.5 border-t pt-1.5' : ''} style={{ borderColor: 'var(--border-subtle)' }}>
                          {showAll && <div className="group flex h-[31px] items-center justify-between rounded-[8px] px-2 transition hover:bg-[var(--bg-hover)]">
                            <button
                              type="button"
                              onClick={() => toggleHostExpanded(peer.hostId)}
                              className="flex h-full min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              <OsGlyph
                                platform={peer.platform}
                                headless={peer.headless}
                                size={13.5}
                                style={{ color: peer.online ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
                              />
                              <span
                                className="truncate text-[12.8px] font-semibold"
                                style={{ color: peer.online ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                              >
                                {peer.name}
                              </span>
                              {expanded ? (
                                <ChevronDown size={12.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                              ) : (
                                <ChevronRight size={12.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                              )}
                            </button>

                            <div className="flex shrink-0 items-center gap-1.5 pr-0.5">
                              {liveStatsShort(deviceStats[peer.hostId], isEn).length > 0 && (
                                <span className="shrink-0 text-[10.5px] tabular-nums" style={{ color: 'var(--text-tertiary)' }} title={statTip(peer.hostId)}>
                                  {liveStatsShort(deviceStats[peer.hostId], isEn).join(' · ')}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onNewAcpSession(peer.hostId)
                                  autoHideIfOverlay()
                                }}
                                title={t(`在「${peer.name}」新建会话`, `New session on ${peer.name}`)}
                                className="hs-icon-btn !h-5.5 !w-5.5"
                              >
                                <Plus size={12.5} />
                              </button>

                              <div className="flex items-center gap-1.5">
                                {(isFocused || pRunningSet.size > 0) && (
                                  <span
                                    className="h-[6.5px] w-[6.5px] rounded-full"
                                    style={{ background: pRunningSet.size > 0 ? 'var(--attention-dot)' : '#2563EB' }}
                                  />
                                )}
                                <span
                                  className="h-[6.5px] w-[6.5px] rounded-full"
                                  style={{ background: peer.online ? 'var(--success)' : 'var(--text-disabled)' }}
                                />
                                <span className="text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                                  {routeLabel}
                                </span>
                              </div>
                            </div>
                          </div>}

                          {expanded && (
                            <HostProjects
                              peer={peer}
                              sessions={pSessions}
                              running={pRunningSet}
                              selectedId={isFocused ? selectedProjectId : null}
                              onStart={(id) => startProject(peer.hostId, id)}
                              renderSessions={(items) =>
                                renderSessionRows(
                                  items,
                                  peer.hostId,
                                  pRunningSet,
                                  (sid) => onSelectPeerSession?.(peer.hostId, sid),
                                  canDeletePeer ? (sid) => onDeletePeerSession?.(peer.hostId, sid) : undefined,
                                )
                              }
                            />
                          )}
                        </div>
                      )
                    })}
                    {onPickProjectFolder && (showAll || scopeHost === 'local') && (
                      <button
                        type="button"
                        onClick={onPickProjectFolder}
                        className="mt-1 flex h-7 w-full items-center gap-2 rounded-[8px] px-2.5 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        <FolderPlus size={13} />
                        <span>{t('添加项目文件夹…', 'Add project folder…')}</span>
                      </button>
                    )}
                  </div>
                )
              })()}
            </div>
          </section>
        </div>
        </>
      )}

      {updateNotice}

      {/* Single footer row: destinations + settings. Theme, language, guide and version live in
          Settings / the command palette; the gear carries a dot for updates or health issues. */}
      <div className="flex shrink-0 items-center gap-1 border-t px-2 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
        {[
          { id: 'marketplace' as const, label: t('市场', 'Market'), icon: Store, badge: null as string | null, hint: '' },
          {
            id: 'usage' as const,
            label: t('用量', 'Usage'),
            icon: BarChart3,
            badge: null as string | null,
            hint: todayTokens > 0 ? t(`今日 ${formatCompactTokens(todayTokens)} tokens`, `Today ${formatCompactTokens(todayTokens)} tokens`) : '',
          },
          {
            id: 'mobile' as const,
            label: t('设备', 'Devices'),
            icon: Smartphone,
            badge: onlinePeerCount > 0 ? String(onlinePeerCount) : null,
            hint: '',
          },
        ].map(({ id, label, icon: Icon, badge, hint }) => {
          const active = activeTab === id
          return (
            <button
              key={id}
              type="button"
              title={hint || label}
              onClick={() => {
                onSelectTab(id)
                autoHideIfOverlay()
              }}
              className="relative flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[8px] px-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{
                background: active ? 'var(--bg-selected)' : undefined,
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              <Icon size={13.5} className="shrink-0" style={{ color: active ? 'var(--fox)' : 'var(--icon-default)' }} />
              <span className="whitespace-nowrap">{label}</span>
              {badge && (
                <span
                  className="tabular shrink-0 rounded-full px-1 text-[9.5px] font-semibold"
                  style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
                >
                  {badge}
                </span>
              )}
            </button>
          )
        })}
        {onOpenFeedback && (
          <button
            type="button"
            onClick={() => {
              onOpenFeedback()
              autoHideIfOverlay()
            }}
            title={t('反馈问题与崩溃日志', 'Report a bug or crash')}
            aria-label={t('反馈问题与崩溃日志', 'Report a bug or crash')}
            className="hs-icon-btn !h-8 !w-8 shrink-0"
          >
            <Bug size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          title={[
            `${t('设置', 'Settings')} (${formatShortcut('mod+,')})`,
            `v${updaterStatus?.currentVersion || version}`,
            !doctorOk ? t('环境检查有异常', 'Health check needs attention') : '',
            agentUpdatesCount > 0 ? t(`${agentUpdatesCount} 个智能体可更新`, `${agentUpdatesCount} agent updates`) : '',
          ]
            .filter(Boolean)
            .join(' · ')}
          className="hs-icon-btn relative !h-8 !w-8 shrink-0"
        >
          <Settings size={14.5} />
          {(agentUpdatesCount > 0 || !doctorOk || updaterStatus?.updateAvailable) && (
            <span
              className="absolute top-1.5 right-1.5 h-[7px] w-[7px] rounded-full"
              style={{ background: !doctorOk ? 'var(--attention-dot)' : 'var(--fox)', boxShadow: '0 0 0 1.5px var(--bg-sidebar)' }}
            />
          )}
        </button>
      </div>

      {rowMenu && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={rowMenu.title}
          className="fixed z-50 min-w-[184px] rounded-[10px] border p-1 text-[12.5px]"
          style={{
            left: Math.min(rowMenu.x, window.innerWidth - 200),
            top: Math.min(rowMenu.y, window.innerHeight - 170),
            background: 'var(--bg-card)',
            borderColor: 'var(--border-default)',
            boxShadow: '0 12px 32px -8px rgb(0 0 0 / 22%)',
          }}
        >
          {(() => {
            const key = `${rowMenu.hostId}:${rowMenu.sessionId}`
            const pinned = pins.includes(key)
            const item = 'flex h-8 w-full items-center gap-2 rounded-[7px] px-2.5 text-left transition hover:bg-[var(--bg-hover)]'
            return (
              <>
                <button type="button" role="menuitem" className={item} onClick={() => { togglePinSession(key); setRowMenu(null) }}>
                  {pinned ? <PinOff size={13} /> : <Pin size={13} />}
                  {pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin')}
                </button>
                {onRenameSession && (
                  <button
                    type="button"
                    role="menuitem"
                    className={item}
                    onClick={() => {
                      setRenaming({ key, value: rowMenu.title })
                      setRowMenu(null)
                    }}
                  >
                    <Pencil size={13} />
                    {t('重命名', 'Rename')}
                  </button>
                )}
                {rowMenu.canDelete && (
                  <>
                    <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
                    <button
                      type="button"
                      role="menuitem"
                      className={`${item} text-[var(--danger)]`}
                      onClick={() => {
                        const { hostId, sessionId, title } = rowMenu
                        setRowMenu(null)
                        const run = () => (hostId === 'local' ? onDeleteAcpSession(sessionId) : onDeletePeerSession?.(hostId, sessionId))
                        if (!onRequestConfirm) return run()
                        onRequestConfirm({
                          title: t('删除这个会话？', 'Delete this session?'),
                          description: t(`「${title}」及其对话记录会被移除，无法恢复。`, `"${title}" and its transcript will be removed. This can't be undone.`),
                          confirmLabel: t('删除', 'Delete'),
                          danger: true,
                          onConfirm: run,
                        })
                      }}
                    >
                      <Trash2 size={13} />
                      {t('删除…', 'Delete…')}
                    </button>
                  </>
                )}
              </>
            )
          })()}
        </div>
      )}

      {/* Right Edge Resize Handle */}
      {!floating && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('调整侧栏宽度', 'Resize sidebar')}
          tabIndex={0}
          className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-[var(--fox-border)]"
          onDoubleClick={() => setWidth(266)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              setWidth((w) => Math.max(236, Math.min(380, w + (e.key === 'ArrowLeft' ? -12 : 12))))
            }
          }}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              setWidth(Math.max(236, Math.min(380, e.clientX)))
            }
          }}
        />
      )}
    </aside>
  )
}
