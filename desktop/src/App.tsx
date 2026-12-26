import { branchChangeEvent, limitPermission, notifyProjectChange, projectsEvent, workspaceRpc } from './lib/execution'
import { draftKey } from './lib/composer-drafts'
import { inboxChanged, inboxEvent, useTransfers } from './lib/transfers'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AccountsModal } from './components/AccountsModal'
import { BugFeedbackModal, type FeedbackKind } from './components/BugFeedbackModal'
import { getModelEffortInfo } from './components/AgentModelPicker'
import { CommandPalette } from './components/CommandPalette'
import { ConfirmModal, type ConfirmRequest } from './components/ConfirmModal'
import { MobilePairingPrompt } from './components/MobilePairingPrompt'
import { OnboardingModal } from './components/OnboardingModal'
import { ProjectFolderDialog } from './components/ProjectFolderDialog'
import { ProviderDeepLinkModal } from './components/ProviderDeepLinkModal'
import { SelectionQuotePopover } from './components/SelectionQuotePopover'
import { Sidebar, type SidebarPanel } from './components/Sidebar'
import { RightToolRail, SidePanel, railToolForTab, type SidePanelTab } from './components/SidePanel'
import type { PanelArtifact } from './components/FilePreviewPane'
import { railToolAvailability, toggleTerminalSplit, type RailToolId } from './lib/panel-tools'
import { useToolActivity } from './lib/tool-activity'
import { firstLine, type IslandRun } from './lib/island-queue'
import { attentionFromDigest, attentionFromEntries, collectNeeds } from './lib/session-attention'
import { installSelectScope } from './lib/select-scope'
import { summarizePlan } from './components/StepProgressRing'
import { useIsland, useIslandScreen } from './lib/use-island'
import { ToastStack, type ToastItem } from './components/Toast'
import { useComputerStatus, stopComputer } from './lib/computer'
import { RemoteDesktop } from './components/RemoteDesktop'
import { hasDesktop } from './lib/remote-desktop'
import { syncBrowserProfile } from './components/BrowserPane'
import { TopBar } from './components/TopBar'
import { TransferModal } from './components/TransferModal'
import { UpdateModal, UpdateNotice, useUpdater } from './components/UpdateModal'
import {
  copyText,
  DEEPLINK_PREVIEW_WINDOW_EVENT,
  isMacDesktop,
  isTauri,
  EXTERNAL_OPEN_FAILED,
  pickLocalPath,
  rpc,
  subscribeDeepLinks,
  subscribeEvents,
  syncWindowTheme,
  type DeepLinkPreview,
} from './lib/api'
import { resolveAgentPermissionOption } from './lib/agent-permissions'
import { artifactTarget, resolveChatFileTarget } from './lib/file-preview-utils'
import { computeSessionTelemetry } from './lib/session-telemetry'
import { useDesktopI18n } from './lib/i18n'
import {
  dispatchDesktopNotification,
  extractAgentQuestion,
  loadNotificationSettings,
  playNotificationSound,
  saveNotificationSettings,
  syncWindowBadge,
  type NotificationSettings,
  type NotificationSoundKind,
} from './lib/notifications'
import type {
  AcpAgentInfo,
  AcpAgentsResponse,
  AcpPermissionMode,
  AcpQueuedPrompt,
  AcpSessionDetail,
  AcpSessionSummary,
  AgentLifecycleSettings,
  AgentOneClickSetupResponse,
  AuthHealthResponse,
  BotsSnapshot,
  BotSummary,
  CatalogResponse,
  CrashLogEntry,
  CrashLogsPage,
  DoctorCheck,
  NavTab,
  OnboardingState,
  PromptAttachment,
  RemotePeerSummary,
  ScheduleJob,
  SchedulesSnapshot,
  ThemeMode,
  WorkbenchProject,
} from './types'
import { ArtifactsView } from './views/ArtifactsView'
import { BotsView } from './views/BotsView'
import { SchedulesView } from './views/SchedulesView'
import { MarketplaceView } from './views/MarketplaceView'
import { MobileView } from './views/MobileView'
import { NewSessionView } from './views/NewSessionView'
import { ProjectsView } from './views/ProjectsView'
import { SessionView, type DelegateSubAgentPayload } from './views/SessionView'
import { SettingsView } from './views/SettingsView'
import { UsageView } from './views/UsageView'

function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function App({ updated = null }: { updated?: { fromVersion: string; tasks: number } | null }) {
  const { isEn, t } = useDesktopI18n()
  const updater = useUpdater()
  const updateModal = updater.open && <UpdateModal updater={updater} />
  const openUpdates = () => {
    updater.setOpen(true)
    if (updater.status?.phase === 'idle') void updater.run('check')
  }

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('hsocial-desktop-theme')
    return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'light'
  })
  // Session list stays visible by default; ⌘B hides it. The old
  // auto-hide drawer default is migrated once, later choices are respected.
  const [sidebarPinned, setSidebarPinned] = useState<boolean>(() => {
    try {
      if (localStorage.getItem('hsocial.sidebar.v2') !== '1') {
        localStorage.setItem('hsocial.sidebar.v2', '1')
        localStorage.setItem('hsocial-left-drawer-pinned', '1')
        return true
      }
      return localStorage.getItem('hsocial-left-drawer-pinned') !== '0'
    } catch {
      return true
    }
  })
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('hsocial-left-drawer-pinned') === '0'
    } catch {
      return false
    }
  })
  const [activeSidebarPanel, setActiveSidebarPanel] = useState<SidebarPanel>('sessions')
  const [transferModalOpen, setTransferModalOpen] = useState(false)
  const [transferModalHost, setTransferModalHost] = useState('local')
  const [deepLinkQueue, setDeepLinkQueue] = useState<Array<{ preview: DeepLinkPreview; initialHostId: string }>>([])
  const [schedulesByHost, setSchedulesByHost] = useState<Record<string, SchedulesSnapshot>>({})
  const [recentScheduleKey, setRecentScheduleKey] = useState<string | null>(null)
  const [feedbackModal, setFeedbackModal] = useState<{ open: boolean; kind?: FeedbackKind; crash?: CrashLogEntry | null }>({ open: false })
  const [unackCrash, setUnackCrash] = useState<CrashLogEntry | null>(null)
  const transferJobs = useTransfers()
  const activeTransferCount = transferJobs.filter((j) => j.state === 'running').length
  const [compactingContext, setCompactingContext] = useState(false)
  const [windowFocused, setWindowFocused] = useState(() => (typeof document !== 'undefined' ? document.hasFocus() : true))
  useEffect(installSelectScope, [])
  const islandScreen = useIslandScreen()
  const islandScreenRef = useRef(islandScreen)
  islandScreenRef.current = islandScreen
  // Sessions whose last turn ended with a plain-text question: key -> the question.
  const [awaitingReplies, setAwaitingReplies] = useState<Record<string, string>>({})
  // Failed sessions leave "Needs you" once opened: key -> updatedAt at that moment.
  const [seenErrors, setSeenErrors] = useState<Record<string, string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('hsocial-seen-errors') || '{}')
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
    } catch {
      return {}
    }
  })
  const runStartsRef = useRef<Record<string, number>>({})
  const announceRef = useRef<ReturnType<typeof useIsland>['announce']>(() => {})
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1380,
  )

  useEffect(() => {
    try {
      localStorage.setItem('hsocial-left-drawer-pinned', sidebarPinned ? '1' : '0')
    } catch {}
  }, [sidebarPinned])

  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth
      setViewportWidth((prev) => {
        if (prev >= 940 && w < 940) setSidebarCollapsed(true)
        return w
      })
    }
    const onFocus = () => setWindowFocused(true)
    const onBlur = () => setWindowFocused(false)
    window.addEventListener('resize', onResize)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    const openTransfer = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail
      if (typeof detail === 'string' && detail) setTransferModalHost(detail)
      setTransferModalOpen(true)
    }
    const onDeepLinkWindow = (e: Event) => {
      const detail = (e as CustomEvent<{ preview?: DeepLinkPreview; initialHostId?: string }>).detail
      if (detail?.preview?.ticketId) {
        setDeepLinkQueue((prev) => [...prev, { preview: detail.preview!, initialHostId: detail.initialHostId || 'local' }])
      }
    }
    window.addEventListener('workbench:transfers', openTransfer)
    window.addEventListener(inboxEvent, openTransfer)
    window.addEventListener(DEEPLINK_PREVIEW_WINDOW_EVENT, onDeepLinkWindow)
    return () => {
      window.removeEventListener('workbench:transfers', openTransfer)
      window.removeEventListener(inboxEvent, openTransfer)
      window.removeEventListener(DEEPLINK_PREVIEW_WINDOW_EVENT, onDeepLinkWindow)
    }
  }, [])

  // Resizing the left tool window can change the available space without a window resize.
  const [compactPanel, setCompactPanel] = useState(false)
  const observeWorkspace = useCallback((element: HTMLElement | null) => {
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompactPanel(entry.contentRect.width < 824)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const [dockedPanelOpen, setDockedPanelOpen] = useState(() => localStorage.getItem('hsocial-sidepanel-open') === '1')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const sidePanelOpen = compactPanel ? drawerOpen : dockedPanelOpen
  const setSidePanelOpen = compactPanel ? setDrawerOpen : setDockedPanelOpen
  const computer = useComputerStatus()
  const [sidePanelTab, setSidePanelTab] = useState<SidePanelTab>('files')
  const [sideChangedCount, setSideChangedCount] = useState(0)
  const [sideTerminalCount, setSideTerminalCount] = useState(0)
  const [terminalFocus, setTerminalFocus] = useState<{ sessionId: string | null; seq: number } | null>(null)
  // What the preview shows is remembered per conversation (see previewKey).
  const [previewTargets, setPreviewTargets] = useState<Record<string, string | null>>({})
  const previewKeyRef = useRef('')
  const setPreviewTarget = useCallback((target: string | null) => {
    const key = previewKeyRef.current
    setPreviewTargets((prev) => (prev[key] === target ? prev : { ...prev, [key]: target }))
  }, [])
  const [inspectorFileRequest, setInspectorFileRequest] = useState<{ projectId?: string | null; sessionId?: string | null; relPath: string; seq: number } | null>(null)
  const inspectorFileSeqRef = useRef(0)
  const [focusTerminal, setFocusTerminal] = useState<{ id: string; seq: number; sessionId: string | null } | null>(null)
  const [desktopHost, setDesktopHost] = useState<{ hostId: string; name: string; platform: string; share?: number } | null>(null)
  const [viewers, setViewers] = useState<Array<{ id: string; name: string }>>([])
  const [botPreviewHostId, setBotPreviewHostId] = useState('local')

  const [terminalSplit, setTerminalSplit] = useState(() => localStorage.getItem('hsocial-terminal-split') === '1')
  useEffect(() => {
    try {
      localStorage.setItem('hsocial-terminal-split', terminalSplit ? '1' : '0')
    } catch {}
  }, [terminalSplit])

  const openSidePanel = useCallback((tab: SidePanelTab, opts?: { focusAgent?: boolean }) => {
    // The pinned terminal is already on screen: focus it there instead of hiding the tool above it.
    const alreadyPinned = tab === 'terminal' && opts?.focusAgent && terminalSplit && sidePanelOpen
    if (!alreadyPinned) setSidePanelTab(tab)
    setSidePanelOpen(true)
    if (tab === 'terminal' && opts?.focusAgent) {
      setTerminalFocus((prev) => ({ sessionId: activeSessionIdRef.current, seq: (prev?.seq ?? 0) + 1 }))
    }
  }, [setSidePanelOpen, sidePanelOpen, terminalSplit])
  const lastCodeTabRef = useRef<'files' | 'changes'>('files')
  const lastUpperTabRef = useRef<SidePanelTab>('files')
  useEffect(() => {
    if (sidePanelTab === 'files' || sidePanelTab === 'changes') lastCodeTabRef.current = sidePanelTab
    if (sidePanelTab !== 'terminal') lastUpperTabRef.current = sidePanelTab
  }, [sidePanelTab])
  const handleToggleTerminalSplit = useCallback((shownTab: SidePanelTab) => {
    const next = toggleTerminalSplit({ open: sidePanelOpen, split: terminalSplit, terminalShown: shownTab === 'terminal' })
    setTerminalSplit(next.split)
    if (next.leaveTerminal) setSidePanelTab(lastUpperTabRef.current)
    setSidePanelOpen(true)
  }, [sidePanelOpen, setSidePanelOpen, terminalSplit])
  const toggleRightTool = useCallback((tool: RailToolId, shownTab: SidePanelTab) => {
    if (sidePanelOpen && railToolForTab(shownTab) === tool) {
      setSidePanelOpen(false)
    } else {
      setSidePanelTab(tool === 'code' ? lastCodeTabRef.current : tool)
      setSidePanelOpen(true)
    }
  }, [sidePanelOpen, setSidePanelOpen])

  // Back / Forward navigation stack
  const [navigation, setNavigation] = useState<{ stack: NavTab[]; index: number }>({
    stack: ['new-session'],
    index: 0,
  })
  const activeTab = navigation.stack[navigation.index]

  const navigate = useCallback((nextTab: NavTab) => {
    setNavigation((prev) => {
      const cur = prev.stack[prev.index]
      if (cur === nextTab) return prev
      const stack = [...prev.stack.slice(0, prev.index + 1), nextTab].slice(-30)
      return { stack, index: stack.length - 1 }
    })
  }, [])

  function moveHistory(delta: number) {
    setNavigation((prev) => ({
      ...prev,
      index: Math.max(0, Math.min(prev.stack.length - 1, prev.index + delta)),
    }))
  }

  // Core workspace state
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null)
  const [health, setHealth] = useState<AuthHealthResponse | null>(null)
  const [doctorChecks, setDoctorChecks] = useState<DoctorCheck[]>([])
  const [bootError, setBootError] = useState<string | null>(null)

  // AI Agent, Session & Multi-Host state
  const [acpAgents, setAcpAgents] = useState<AcpAgentInfo[]>([])
  const [acpSessions, setAcpSessions] = useState<AcpSessionSummary[]>([])
  const [botSessionIds, setBotSessionIds] = useState<Set<string>>(() => new Set())
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  const botsRevision = useRef(0)
  // Assistants made on this computer before they moved to servers: their chats stay out of the session list.
  const applyBots = useCallback((data: BotsSnapshot) => {
    botsRevision.current++
    setBotSessionIds(new Set(data.bots.flatMap((bot) => bot.mainSessionId ? [bot.mainSessionId] : [])))
  }, [])
  const refreshBots = useCallback(async () => {
    const request = ++botsRevision.current
    try {
      const data = await rpc<BotsSnapshot>('bots.list')
      if (botsRevision.current === request) applyBots(data)
    } catch {}
  }, [applyBots])
  const [activeSession, setActiveSession] = useState<AcpSessionDetail | null>(null)
  const composingNew = activeTab === 'new-session' || (activeTab === 'session' && !activeSession)
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set())
  const [remotePeers, setRemotePeers] = useState<RemotePeerSummary[]>([])
  const [onlinePeerCount, setOnlinePeerCount] = useState(0)
  const [todayTokens, setTodayTokens] = useState(0)

  const [workbenchProjects, setWorkbenchProjects] = useState<WorkbenchProject[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() => {
    try {
      return localStorage.getItem('hsocial-active-project-id') || null
    } catch {
      return null
    }
  })

  const [selectedHostId, setSelectedHostId] = useState(() => localStorage.getItem('hsocial-execution-host') || 'local')
  const [peerProjects, setPeerProjects] = useState<Record<string, string | null>>(() => {
    try { return JSON.parse(localStorage.getItem('hsocial-peer-projects') || '{}') || {} } catch { return {} }
  })
  const executionProjectId = selectedHostId === 'local' ? selectedProjectId : peerProjects[selectedHostId] ?? null
  const selectedPeer = remotePeers.find((peer) => peer.hostId === selectedHostId)
  const selectedCeiling = selectedHostId === 'local' ? 'full' : selectedPeer?.grant ?? 'readonly'
  const selectExecutionProject = (id: string | null) => {
    selectSessionSeqRef.current++
    if (selectedHostId === 'local') setSelectedProjectId(id)
    else setPeerProjects((prev) => ({ ...prev, [selectedHostId]: id }))
  }
  useEffect(() => { localStorage.setItem('hsocial-execution-host', selectedHostId) }, [selectedHostId])
  useEffect(() => { localStorage.setItem('hsocial-peer-projects', JSON.stringify(peerProjects)) }, [peerProjects])
  const [activeSessionHostId, setActiveSessionHostId] = useState<string>('local')
  const [peerSessionsByHost, setPeerSessionsByHost] = useState<Record<string, AcpSessionSummary[]>>({})
  const [peerRunningIdsByHost, setPeerRunningIdsByHost] = useState<Record<string, string[]>>({})
  const [peerAgentsByHost, setPeerAgentsByHost] = useState<Record<string, AcpAgentInfo[]>>({})
  const [peerAgentPrefByHost, setPeerAgentPrefByHost] = useState<
    Record<string, { agentId: string; modelId: string; effort: string | null }>
  >(() => {
    try { return JSON.parse(localStorage.getItem('hsocial-peer-agents') || '{}') || {} } catch { return {} }
  })
  useEffect(() => { localStorage.setItem('hsocial-peer-agents', JSON.stringify(peerAgentPrefByHost)) }, [peerAgentPrefByHost])

  const [notifySettings, setNotifySettings] = useState<NotificationSettings>(() => loadNotificationSettings())
  const notifySettingsRef = useRef(notifySettings)
  const notifiedPermissionsRef = useRef<Set<string>>(new Set())
  const prevRunningLocalRef = useRef<Set<string>>(new Set())
  const notifiedBotJobsRef = useRef<Map<string, string>>(new Map())
  const notifiedUpdateVerRef = useRef<string | null>(null)

  const activeSessionIdRef = useRef<string | null>(null)
  const activeSessionHostIdRef = useRef<string>('local')
  const subscribedPeerRef = useRef<{ hostId: string; sessionId: string } | null>(null)
  const peerHydratedRef = useRef<Set<string>>(new Set())
  const selectSessionSeqRef = useRef<number>(0)

  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => localStorage.getItem('hsocial-acp-agent') || 'codex')
  const [selectedModelId, setSelectedModelId] = useState<string>(() => localStorage.getItem('hsocial-acp-model') || '')
  const [selectedEffort, setSelectedEffort] = useState<string | null>(() => localStorage.getItem('hsocial-acp-effort') || 'high')
  const [selectedFastMode, setSelectedFastMode] = useState<boolean>(() => localStorage.getItem('hsocial-acp-fast-mode') === '1')
  const [permissionMode, setPermissionMode] = useState<AcpPermissionMode>(() => {
    const saved = localStorage.getItem('hsocial-acp-perm')
    return saved === 'readonly' || saved === 'confirm_writes' || saved === 'full' ? saved : 'confirm_writes'
  })
  const [peerPermissions, setPeerPermissions] = useState<Record<string, AcpPermissionMode>>(() => {
    try { return JSON.parse(localStorage.getItem('hsocial-peer-permissions') || '{}') || {} } catch { return {} }
  })
  useEffect(() => { localStorage.setItem('hsocial-peer-permissions', JSON.stringify(peerPermissions)) }, [peerPermissions])
  const draftMode = selectedHostId === 'local' ? permissionMode : peerPermissions[selectedHostId] ?? 'confirm_writes'
  const [agentPermByAgent, setAgentPermByAgent] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem('hsocial-agent-perm-map')
      const parsed = raw ? JSON.parse(raw) : null
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  })
  const [draftAcpPrompt, setDraftAcpPrompt] = useState<string | undefined>(undefined)

  // Global overlays
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [memoryPopoverSeq, setMemoryPopoverSeq] = useState(0)
  const [settingsModalOpen, setSettingsModalOpen] = useState(false)
  /** Opens the settings at a specific section or agent provider page (local or paired server). */
  const [settingsStart, setSettingsStart] = useState<{ hostId?: string; agentId?: string; section?: 'updates' } | null>(null)
  useEffect(() => { if (!settingsModalOpen) setSettingsStart(null) }, [settingsModalOpen])
  const [accountsModal, setAccountsModal] = useState<{ open: boolean; platformId: string | null }>({
    open: false,
    platformId: null,
  })
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const [onboardingState, setOnboardingState] = useState<OnboardingState | null>(null)
  const onboardingAutoPromptedRef = useRef(false)
  const [agentSettings, setAgentSettings] = useState<AgentLifecycleSettings>({
    autoUpdateEnabled: true,
    checkIntervalHours: 12,
    lastCheckAt: null,
  })
  const [checkingAgentUpdates, setCheckingAgentUpdates] = useState(false)
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const pushToast = useCallback((kind: ToastItem['kind'], title: string, detail?: string, action?: ToastItem['action']) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setToasts((prev) => [...prev.slice(-3), { id, kind, title, detail, action }])
    // Something waiting on the user stays until handled (or 60s), the rest fades quickly.
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, kind === 'attention' ? 60_000 : 4500)
  }, [])

  const tRef = useRef(t)
  tRef.current = t
  useEffect(() => {
    const failed = () => pushToast('error', tRef.current('无法打开链接', 'Could not open link'),
      isTauri() ? tRef.current('请检查系统默认浏览器设置。', 'Check your default browser settings.')
        : tRef.current('请允许此页面打开新标签页。', 'Allow this page to open new tabs.'))
    window.addEventListener(EXTERNAL_OPEN_FAILED, failed)
    return () => window.removeEventListener(EXTERNAL_OPEN_FAILED, failed)
  }, [pushToast])

  useEffect(() => {
    return subscribeDeepLinks((notice) => {
      if (notice.kind === 'preview' && notice.preview?.ticketId) {
        setDeepLinkQueue((prev) => [...prev, { preview: notice.preview, initialHostId: 'local' }])
      } else if (notice.kind === 'error') {
        pushToast('error', tRef.current('一键导入失败', 'Import link failed'), notice.message)
      }
    })
  }, [pushToast])

  const prevRunningPeerRef = useRef<Set<string>>(new Set())
  const notifiedQuestionsRef = useRef<Set<string>>(new Set())
  const openSessionRef = useRef<(hostId: string, sessionId: string) => void>(() => {})
  /**
   * One place that decides what deserves the user's attention for a session
   * update, local or from a linked device: approvals, agent questions,
   * completions and errors.
   */
  const notifySessionChangeRef = useRef<(hostId: string, s: AcpSessionDetail, wasRunning: boolean, isRunning: boolean) => void>(() => {})
  notifySessionChangeRef.current = (hostId, s, wasRunning, isRunning) => {
    const ns = notifySettingsRef.current
    const hostLabel = hostId === 'local' ? '' : `${remotePeers.find((p) => p.hostId === hostId)?.name || t('远程设备', 'Remote device')} · `
    const sessionTitle = s.title || t('会话', 'Session')
    const open = { label: t('查看', 'Open'), onClick: () => openSessionRef.current(hostId, s.id) }
    const viewingFocused = activeSessionIdRef.current === s.id && activeSessionHostIdRef.current === hostId && document.hasFocus()
    const send = (kind: 'approval' | 'done' | 'error', title: string, body: string, attention: boolean) =>
      void dispatchDesktopNotification({
        title,
        body,
        kind,
        settings: ns,
        onIsland: ns.dynamicIslandEnabled && islandScreen.notch && islandScreen.sole
          // What the island leaves out still needs its banner.
          && !botSessionIds.has(s.id) && !(s.parentSessionId && kind !== 'approval'),
        onClick: open.onClick,
        onInAppNotify: (toastKind, tt, detail) => pushToast(attention ? 'attention' : toastKind, tt, detail, open),
      })

    const key = `${hostId}:${s.id}`
    if (isRunning) {
      const asked = [...s.entries].reverse().find((e) => e.kind === 'user')
      const at = asked ? Date.parse(asked.at) : NaN
      if (hostId === 'local' && Number.isFinite(at)) runStartsRef.current[key] = at
      setAwaitingReplies((prev) => {
        if (!(key in prev)) return prev
        const { [key]: _done, ...rest } = prev
        return rest
      })
    }

    if (ns.permissionNeeded) {
      for (const entry of s.entries) {
        if ((entry.kind !== 'permission' && entry.kind !== 'question') || entry.status !== 'pending') continue
        if (entry.kind === 'permission' && hostId !== 'local' && entry.localOnly) continue
        const key = `${hostId}:${entry.id}`
        if (notifiedPermissionsRef.current.has(key)) continue
        notifiedPermissionsRef.current.add(key)
        if (viewingFocused) {
          if (ns.soundEnabled) playNotificationSound('approval')
          continue
        }
        if (entry.kind === 'question') {
          const summary = entry.title || entry.questions?.[0]?.prompt || t('等待你做出选择', 'Waiting for your choice')
          send('approval', t('Agent 请你做选择', 'Agent is asking a question'), `${hostLabel}${sessionTitle} · ${String(summary).slice(0, 100)}`, true)
        } else {
          send('approval', t('Agent 需要你授权', 'Agent needs approval'), `${hostLabel}${sessionTitle} · ${String(entry.command || '').slice(0, 100)}`, true)
        }
      }
    }
    if (!wasRunning || isRunning) return
    const last = s.entries[s.entries.length - 1]
    if (last?.kind === 'error') {
      if (ns.errors && !viewingFocused) send('error', t('会话执行出错', 'Session error'), `${hostLabel}${sessionTitle} · ${String(last.text || '').slice(0, 100)}`, false)
      return
    }
    const lastReply = [...s.entries].reverse().find((e) => e.kind === 'assistant')
    const question = lastReply && lastReply.kind === 'assistant' ? extractAgentQuestion(lastReply.text) : null
    if (question && lastReply && !notifiedQuestionsRef.current.has(`${hostId}:${lastReply.id}`)) {
      notifiedQuestionsRef.current.add(`${hostId}:${lastReply.id}`)
      // A question always notifies (sound only when already looking at it).
      if (viewingFocused) {
        if (ns.soundEnabled) playNotificationSound('approval')
        return
      }
      send('approval', t('Agent 在等你回复', 'Agent is waiting for your reply'), `${hostLabel}${sessionTitle} · ${question}`, true)
      setAwaitingReplies((prev) => ({ ...prev, [key]: question }))
      return
    }
    // A finished subtask is its parent agent's business.
    if (!viewingFocused && !s.parentSessionId && !botSessionIds.has(s.id)) {
      announceRef.current({
        id: `done:${key}:${s.updatedAt}`,
        sessionId: s.id,
        hostId,
        agentId: s.agentId,
        title: sessionTitle,
        projectName: s.projectName,
        text: firstLine(lastReply?.kind === 'assistant' ? lastReply.text : '') || t('任务已完成', 'Task completed'),
      })
    }
    if (ns.turnCompleted && !viewingFocused) {
      send('done', t('本轮任务已完成', 'Turn completed'), `${hostLabel}${sessionTitle}`, false)
    }
  }

  /**
   * Sessions on linked devices that aren't open here only send a digest. Same reminders,
   * from what the digest carries.
   */
  const digestSeenRef = useRef<Record<string, { running: boolean; questions: number }>>({})
  const notifyDigestRef = useRef<(hostId: string, d: Record<string, unknown>) => void>(() => {})
  notifyDigestRef.current = (hostId, d) => {
    const sid = String(d.id)
    const key = `${hostId}:${sid}`
    const before = digestSeenRef.current[key]
    const questions = typeof d.questionCount === 'number' ? d.questionCount : 0
    digestSeenRef.current[key] = { running: d.running === true, questions }
    // The open session gets full updates, handled above.
    if (activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sid) return
    const ns = notifySettingsRef.current
    const title = typeof d.title === 'string' && d.title ? d.title : t('会话', 'Session')
    const where = `${remotePeers.find((p) => p.hostId === hostId)?.name || t('远程设备', 'Remote device')} · ${title}`
    const open = { label: t('查看', 'Open'), onClick: () => openSessionRef.current(hostId, sid) }
    const send = (kind: 'approval' | 'done' | 'error', heading: string, body: string) =>
      void dispatchDesktopNotification({
        title: heading,
        body,
        kind,
        settings: ns,
        onIsland: ns.dynamicIslandEnabled && islandScreen.notch && islandScreen.sole,
        onClick: open.onClick,
        onInAppNotify: (toastKind, tt, detail) => pushToast(kind === 'approval' ? 'attention' : toastKind, tt, detail, open),
      })
    if (ns.permissionNeeded) {
      for (const p of Array.isArray(d.pending) ? d.pending : []) {
        const id = `${hostId}:${p?.id}`
        if (!p?.id || notifiedPermissionsRef.current.has(id)) continue
        notifiedPermissionsRef.current.add(id)
        send('approval', t('Agent 需要你授权', 'Agent needs approval'), `${where} · ${String(p.command || '').slice(0, 100)}`)
      }
      if (questions > (before?.questions ?? 0)) send('approval', t('Agent 请你做选择', 'Agent is asking a question'), where)
    }
    if (!before?.running || d.running === true || d.parentSessionId) return
    if (d.failed === true) {
      if (ns.errors) send('error', t('会话执行出错', 'Session error'), where)
      return
    }
    announceRef.current({
      id: `done:${key}:${String(d.updatedAt || '')}`,
      sessionId: sid,
      hostId,
      agentId: typeof d.agentId === 'string' ? d.agentId : 'codex',
      title,
      projectName: typeof d.projectName === 'string' ? d.projectName : null,
      text: firstLine(typeof d.line === 'string' ? d.line : '') || t('任务已完成', 'Task completed'),
    })
    if (ns.turnCompleted) send('done', t('本轮任务已完成', 'Turn completed'), where)
  }

  // Persist user preferences
  useEffect(() => { localStorage.setItem('hsocial-acp-agent', selectedAgentId) }, [selectedAgentId])
  useEffect(() => { if (selectedModelId) localStorage.setItem('hsocial-acp-model', selectedModelId) }, [selectedModelId])
  useEffect(() => { if (selectedEffort) localStorage.setItem('hsocial-acp-effort', selectedEffort) }, [selectedEffort])
  useEffect(() => { localStorage.setItem('hsocial-acp-fast-mode', selectedFastMode ? '1' : '0') }, [selectedFastMode])
  useEffect(() => { localStorage.setItem('hsocial-acp-perm', permissionMode) }, [permissionMode])
  useEffect(() => {
    try { localStorage.setItem('hsocial-agent-perm-map', JSON.stringify(agentPermByAgent)) } catch {}
  }, [agentPermByAgent])
  useEffect(() => { localStorage.setItem('hsocial-sidepanel-open', dockedPanelOpen ? '1' : '0') }, [dockedPanelOpen])
  useEffect(() => { setDrawerOpen(false) }, [compactPanel, activeTab, activeSession?.id, selectedHostId])
  useEffect(() => {
    try {
      if (selectedProjectId) localStorage.setItem('hsocial-active-project-id', selectedProjectId)
      else localStorage.removeItem('hsocial-active-project-id')
    } catch {}
  }, [selectedProjectId])
  useEffect(() => {
    notifySettingsRef.current = notifySettings
    saveNotificationSettings(notifySettings)
  }, [notifySettings])

  // Theme application
  useEffect(() => {
    localStorage.setItem('hsocial-desktop-theme', themeMode)
    const apply = () => {
      const resolved = resolveTheme(themeMode)
      document.documentElement.dataset.theme = resolved
      syncWindowTheme(resolved)
    }
    apply()
    if (themeMode !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [themeMode])

  // Window badge for waiting permissions & questions
  const waitingPermissionCount = useMemo(() => {
    const entries = activeSession?.entries ?? []
    return entries.filter((e) =>
      (e.kind === 'permission' && e.status === 'pending' && (!e.localOnly || activeSessionHostId === 'local')) ||
      (e.kind === 'question' && e.status === 'pending'),
    ).length
  }, [activeSession?.entries, activeSessionHostId])
  useEffect(() => {
    syncWindowBadge(waitingPermissionCount, notifySettings.dockBadgeEnabled)
  }, [waitingPermissionCount, notifySettings.dockBadgeEnabled])

  // Notify once per new app update version
  useEffect(() => {
    const { latestVersion: latest, phase, supported } = updater.status ?? {}
    // With automatic downloads, speak up only when there is something to decide.
    const settled = phase === 'ready' || phase === 'error' || ((!updater.autoDownload || !isTauri() || !supported) && phase === 'available')
    if (!(updater.status?.updateAvailable || updater.status?.canResume) || !settled || !latest || notifiedUpdateVerRef.current === latest) return
    notifiedUpdateVerRef.current = latest
    if (!notifySettingsRef.current.appUpdates) return
    void dispatchDesktopNotification({
      title: phase === 'ready' ? t(`v${latest} 可以安装了`, `v${latest} is ready to install`) : t(`发现新版本 v${latest}`, `Update v${latest} available`),
      body: phase === 'ready'
        ? t('重启后会回到当前会话，进行中的任务会自动继续。', 'You return to this session and running tasks continue.')
        : t('点左下角的更新提示查看。', 'See the update notice at the bottom left.'),
      kind: 'info',
      settings: notifySettingsRef.current,
      onInAppNotify: pushToast,
      onClick: () => updater.setOpen(true),
    })
  }, [pushToast, t, updater])

  // Kept across the restart, and used to install once everything is done.
  updater.context.current = {
    view: activeTab === 'session' && activeSession ? { hostId: activeSessionHostId, sessionId: activeSession.id } : null,
    running: runningSessionIds.size,
  }
  const { waiting: updateWaiting, setWaiting: setUpdateWaiting, run: runUpdater } = updater
  const updatePhase = updater.status?.phase
  useEffect(() => {
    if (!updateWaiting) return
    if (updatePhase && updatePhase !== 'ready') { setUpdateWaiting(false); return }
    if (runningSessionIds.size) return
    let live = true
    // A queued prompt starts right after a turn ends: ask the bridge once things settle.
    const check = () => void rpc<{ activeSessionIds: string[] }>('acp.sessions').then((res) => {
      if (!live) return
      if (res.activeSessionIds?.length) timer = window.setTimeout(check, 3000)
      else void runUpdater('install')
    }).catch(() => { if (live) timer = window.setTimeout(check, 3000) })
    let timer = window.setTimeout(check, 3000)
    return () => { live = false; window.clearTimeout(timer) }
  }, [updateWaiting, updatePhase, runningSessionIds, setUpdateWaiting, runUpdater])

  const updatedRef = useRef(updated)
  const runningVersion = updater.status?.currentVersion
  useEffect(() => {
    const from = updatedRef.current
    if (!from || !runningVersion) return
    updatedRef.current = null
    const action = { label: t('查看更新内容', "What's new"), onClick: () => updater.setOpen(true) }
    if (from.fromVersion === runningVersion) {
      pushToast('error', t('更新没有完成', 'The update did not finish'), t(`仍在使用 v${runningVersion}，可以稍后再试。`, `Still on v${runningVersion}. Try again later.`), action)
    } else {
      pushToast('success', t(`已更新到 v${runningVersion}`, `Updated to v${runningVersion}`),
        from.tasks ? t('中断的任务正在自动继续', 'Interrupted tasks are continuing') : undefined, action)
    }
  }, [runningVersion, pushToast, t, updater])

  const handleTestNotification = useCallback(() => {
    void dispatchDesktopNotification({
      title: t('智能体需要授权', 'Approval needed'),
      body: t('工作台 · 等待你确认写入操作（测试通知）', 'Workspace · waiting for write confirmation (test)'),
      kind: 'approval',
      settings: notifySettingsRef.current,
      force: true,
      onInAppNotify: pushToast,
    })
  }, [pushToast, t])

  const handleTestDynamicIsland = useCallback(() => {
    if (!islandScreen.notch) {
      pushToast('info', t('没有检测到带刘海的屏幕', 'No screen with a notch found'), t('灵动岛只在 MacBook 的刘海屏上显示，其他屏幕会用系统通知提醒你。', 'The Dynamic Island only appears on a MacBook notch. Other screens use system notifications.'))
      return
    }
    if (!notifySettingsRef.current.dynamicIslandEnabled) {
      pushToast('info', t('请先启用灵动岛', 'Turn on the Dynamic Island first'))
      return
    }
    announceRef.current({
      id: `done:test:${Date.now()}`,
      sessionId: '',
      hostId: 'local',
      agentId: selectedAgentId,
      title: t('测试', 'Test'),
      text: t('灵动岛已就绪', 'The Dynamic Island is ready'),
    })
  }, [islandScreen.notch, pushToast, selectedAgentId, t])

  const handlePreviewSound = useCallback((kind: NotificationSoundKind) => {
    playNotificationSound(kind)
  }, [])

  const openFeedback = useCallback((opts?: { kind?: FeedbackKind; crash?: CrashLogEntry | null }) => {
    setSettingsModalOpen(false)
    setFeedbackModal({ open: true, kind: opts?.kind ?? (opts?.crash ? 'crash' : 'bug'), crash: opts?.crash ?? null })
  }, [])

  const handleAckCrashNotice = useCallback(() => {
    setUnackCrash(null)
    void rpc('diagnostics.ackCrashNotice', {}).catch(() => {})
  }, [])

  useEffect(() => {
    if (!catalog) return
    let live = true
    void rpc<CrashLogsPage>('diagnostics.list', { page: 1, pageSize: 5 })
      .then((res) => {
        if (live && res?.unacknowledgedCrash) setUnackCrash(res.unacknowledgedCrash)
      })
      .catch(() => {})
    return () => { live = false }
  }, [Boolean(catalog)])

  const onlineScheduleHostKey = useMemo(
    () => ['local', ...remotePeers.filter((p) => p.online && !p.revoked).map((p) => p.hostId)].join(','),
    [remotePeers],
  )
  useEffect(() => {
    let live = true
    const ids = onlineScheduleHostKey.split(',').filter(Boolean)
    for (const hid of ids) {
      void workspaceRpc<SchedulesSnapshot>(hid, 'schedules.list')
        .then((snap) => {
          if (live && snap && Array.isArray(snap.jobs)) {
            setSchedulesByHost((prev) => ({ ...prev, [hid]: snap }))
          }
        })
        .catch(() => {})
    }
    return () => { live = false }
  }, [onlineScheduleHostKey])

  const scheduleActiveCount = useMemo(
    () => Object.values(schedulesByHost).reduce((acc, s) => acc + (Number(s?.counts?.enabled) || 0), 0),
    [schedulesByHost],
  )
  const scheduleAttentionCount = useMemo(
    () => Object.values(schedulesByHost).reduce((acc, s) => acc + (Number(s?.counts?.attention) || 0), 0),
    [schedulesByHost],
  )

  // ==================== Projects ====================

  const projectsRequest = useRef(0)
  const deniedProjects = useRef(new Set<string>())
  const refreshWorkbenchProjects = useCallback(async () => {
    const seq = ++projectsRequest.current
    try {
      const res = await rpc<{ projects?: WorkbenchProject[] }>('projects.list')
      if (seq !== projectsRequest.current) return
      const list = Array.isArray(res?.projects) ? res.projects : []
      // A single Documents grant can restore several repositories. Rescan
      // their skills once, without rechecking a denied directory in a loop.
      const restored = list.some((p) => p.exists && !p.deniedFolder && deniedProjects.current.has(p.id))
      deniedProjects.current = new Set(list.filter((p) => p.deniedFolder).map((p) => p.id))
      setWorkbenchProjects(list)
      if (restored) void rpc('skills.list').catch(() => {})
    } catch {}
  }, [])

  useEffect(() => {
    const event = projectsEvent('local')
    const refresh = () => void refreshWorkbenchProjects()
    window.addEventListener(event, refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener(event, refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [refreshWorkbenchProjects])

  const [folderRequest, setFolderRequest] = useState<{ finish: (project: WorkbenchProject | null) => void } | null>(null)
  const addLocalProject = useCallback(async (path: string) => {
    const { project } = await rpc<{ project: WorkbenchProject }>('projects.add', {
      path, defaultPermission: 'confirm_writes',
    })
    if (!project?.id) throw new Error(t('未能打开项目目录', 'Could not open the project folder'))
    await refreshWorkbenchProjects()
    selectSessionSeqRef.current++
    setSelectedProjectId(project.id)
    // Selecting an already registered folder can also grant access on macOS.
    notifyProjectChange('local', project.id)
    pushToast('success', t(`已选择项目「${project.name}」`, `Selected "${project.name}"`), project.path)
    return project
  }, [pushToast, refreshWorkbenchProjects, t])

  const handlePickAndAddProject = useCallback(async (): Promise<WorkbenchProject | null> => {
    if (!isTauri()) return new Promise((finish) => setFolderRequest({ finish }))
    try {
      const picked = await pickLocalPath({
        mode: 'directory',
        title: t('选择本地项目文件夹', 'Choose a local project folder'),
      })
      const folderPath = typeof picked === 'string' ? picked.trim() : Array.isArray(picked) ? String(picked[0] || '').trim() : ''
      if (!folderPath) return null
      return await addLocalProject(folderPath)
    } catch (err) {
      pushToast('error', t('添加项目文件夹失败', 'Failed to add folder'), err instanceof Error ? err.message : String(err))
      return null
    }
  }, [addLocalProject, pushToast, t])

  const handleRemoveWorkbenchProject = useCallback(
    (projectId: string) => {
      void rpc('projects.remove', { id: projectId })
        .then(async () => {
          try { sessionStorage.removeItem(draftKey('local', 'project', projectId)) } catch {}
          await refreshWorkbenchProjects()
          setSelectedProjectId((cur) => (cur === projectId ? null : cur))
          pushToast('info', t('已从列表移除项目（本地文件未删除）', 'Project unlinked (local files untouched)'))
        })
        .catch((err) => {
          pushToast('error', t('移除项目失败', 'Failed to unlink project'), err instanceof Error ? err.message : String(err))
        })
    },
    [pushToast, refreshWorkbenchProjects, t],
  )

  const handlePreviewFile = useCallback((target: string, botSessionId?: string | null) => {
    // Bots work in the shared workspace, whatever project is selected in the sidebar.
    const sessProjId = activeTab === 'session' ? activeSession?.projectId ?? null : activeTab === 'bots' ? null : selectedProjectId
    const sessProjPath =
      (activeTab === 'session' ? activeSession?.projectPath : null) ||
      workbenchProjects.find((p) => p.id === sessProjId)?.path ||
      null
    const activeProj = sessProjId ? { id: sessProjId, path: sessProjPath } : null
    const resolved = resolveChatFileTarget(target, activeProj, activeTab === 'session' ? activeSession?.id : botSessionId)
    if (resolved.mode === 'project' && activeTab !== 'bots') {
      setInspectorFileRequest({
        projectId: resolved.projectId,
        sessionId: activeTab === 'session' ? activeSession?.id ?? null : null,
        relPath: resolved.relPath,
        seq: ++inspectorFileSeqRef.current,
      })
      openSidePanel('files')
      return
    }
    setPreviewTarget(resolved.mode === 'preview' ? resolved.target : target)
    openSidePanel('preview')
  }, [activeTab, activeSession?.id, activeSession?.projectId, activeSession?.projectPath, selectedProjectId, workbenchProjects, openSidePanel])

  // ==================== Peers & Sessions ====================

  const syncPeerSubscription = useCallback((next: { hostId: string; sessionId: string } | null) => {
    const prev = subscribedPeerRef.current
    if (prev && (!next || prev.hostId !== next.hostId || prev.sessionId !== next.sessionId)) {
      void rpc('peers.subscribe', { hostId: prev.hostId, sessionId: null }).catch(() => {})
    }
    subscribedPeerRef.current = next
    if (next && (!prev || prev.hostId !== next.hostId || prev.sessionId !== next.sessionId)) {
      void rpc('peers.subscribe', { hostId: next.hostId, sessionId: next.sessionId }).catch(() => {})
    }
  }, [])

  // One conversation per device can be live. The assistant page borrows the slot and gives it back.
  const beforeBotRef = useRef<{ hostId: string; sessionId: string } | null | undefined>(undefined)
  const watchBotSession = useCallback((next: { hostId: string; sessionId: string } | null) => {
    setBotSession(next)
    if (next && beforeBotRef.current === undefined) beforeBotRef.current = subscribedPeerRef.current
    syncPeerSubscription(next ? (next.hostId === 'local' ? null : next) : beforeBotRef.current ?? null)
    if (!next) beforeBotRef.current = undefined
  }, [syncPeerSubscription])
  const watchBotBrowser = useCallback(() => {
    setBotPreviewHostId('local')
    openSidePanel('browser')
  }, [openSidePanel])

  const refreshPeerSessions = useCallback(async (hostId: string) => {
    if (!hostId || hostId === 'local') return
    try {
      const res = await rpc<{ sessions?: Array<Record<string, unknown>> }>('peers.sessions', { hostId })
      const raw = Array.isArray(res?.sessions) ? res.sessions : []
      const mapped: AcpSessionSummary[] = raw
        .filter((s) => s && typeof s.id === 'string')
        .map((s) => ({
          id: String(s.id),
          title: typeof s.title === 'string' && s.title.trim() ? s.title : String(s.id),
          agentId: typeof s.agentId === 'string' ? s.agentId : 'codex',
          modelId: typeof s.modelId === 'string' ? s.modelId : '',
          effort: typeof s.effort === 'string' ? s.effort : null,
          permissionMode: (
            s.permissionMode === 'readonly' || s.permissionMode === 'confirm_writes' || s.permissionMode === 'full'
              ? s.permissionMode
              : 'readonly'
          ) as AcpPermissionMode,
          projectId: typeof s.projectId === 'string' ? s.projectId : null,
          projectName: typeof s.projectName === 'string' ? s.projectName : null,
          parentSessionId: typeof s.parentSessionId === 'string' ? s.parentSessionId : null,
          delegateRole: typeof s.delegateRole === 'string' ? s.delegateRole : null,
          ...(s.pinned === true ? { pinned: true } : {}),
          ...(s.archived === true ? { archived: true, archivedAt: typeof s.archivedAt === 'string' ? s.archivedAt : null } : {}),
          ...(s.recovered === true ? { recovered: true } : {}),
          createdAt: typeof s.createdAt === 'string' ? s.createdAt : new Date().toISOString(),
          updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : new Date().toISOString(),
          ...attentionFromDigest(s),
          entryCount: typeof s.entryCount === 'number' ? s.entryCount : 0,
          ...(s.plan && Array.isArray((s.plan as { entries?: unknown }).entries) ? { plan: s.plan as AcpSessionSummary['plan'] } : {}),
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const running = raw.filter((s) => s && typeof s.id === 'string' && s.running === true).map((s) => String(s.id))
      setPeerSessionsByHost((prev) => ({ ...prev, [hostId]: mapped }))
      setPeerRunningIdsByHost((prev) => ({ ...prev, [hostId]: running }))
    } catch {}
  }, [])

  const refreshPeerAgents = useCallback(async (hostId: string, forceRefresh = false, discoverModels = false) => {
    if (!hostId || hostId === 'local') return
    try {
      const res = await rpc<AcpAgentsResponse>('peers.agents', { hostId, refresh: forceRefresh, discoverModels })
      const list = Array.isArray(res?.agents) ? res.agents : []
      setPeerAgentsByHost((prev) => ({ ...prev, [hostId]: list }))
      setPeerAgentPrefByHost((prev) => {
        const cur = prev[hostId]
        if (cur && list.some((a) => a.id === cur.agentId && a.installed)) return prev
        const fallback =
          list.find((a) => a.id === res?.defaultAgent && a.installed) ??
          list.find((a) => a.installed) ??
          list[0]
        if (!fallback) return prev
        const modelId = fallback.defaultModel || fallback.models[0]?.id || ''
        const effInfo = getModelEffortInfo(fallback, modelId)
        return {
          ...prev,
          [hostId]: { agentId: fallback.id, modelId, effort: effInfo.defaultEffort },
        }
      })
    } catch {}
  }, [])

  const openNewSessionStage = useCallback((targetHostId?: unknown) => {
    selectSessionSeqRef.current++
    const safeHostId = typeof targetHostId === 'string' && targetHostId.trim() ? targetHostId.trim() : undefined
    syncPeerSubscription(null)
    setActiveSession(null)
    activeSessionIdRef.current = null
    setActiveSessionHostId('local')
    activeSessionHostIdRef.current = 'local'
    if (safeHostId) {
      setSelectedHostId(safeHostId)
      if (safeHostId !== 'local') {
        void refreshPeerAgents(safeHostId, false)
        void refreshPeerSessions(safeHostId)
      }
    }
    navigate('new-session')
  }, [navigate, refreshPeerAgents, refreshPeerSessions, syncPeerSubscription])

  const localTools = (composingNew && selectedHostId === 'local') || (activeTab === 'session' && !!activeSession && activeSessionHostId === 'local')
  const [botSession, setBotSession] = useState<{ hostId: string; sessionId: string } | null>(null)
  const toolSession = activeTab === 'session' ? activeSession?.id ?? null
    : activeTab === 'bots' && botSession?.hostId === 'local' ? botSession.sessionId : null
  const showTerminal = useCallback((id: string) => {
    setFocusTerminal((prev) => ({ id, seq: (prev?.seq ?? 0) + 1, sessionId: activeSessionIdRef.current }))
    openSidePanel('terminal')
  }, [openSidePanel])
  // Keyboard shortcuts
  useEffect(() => {
    if (!catalog || bootError || updater.open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat || confirmReq || deepLinkQueue.length > 0) return
      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()
      if (localTools && !settingsModalOpen && !paletteOpen && mod && e.code === 'Backquote') {
        e.preventDefault()
        if (sidePanelOpen && sidePanelTab === 'terminal') {
          setSidePanelOpen(false)
        } else {
          setSidePanelTab('terminal')
          setSidePanelOpen(true)
        }
      } else if (mod && key === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      } else if (!paletteOpen && mod && key === ',') {
        e.preventDefault()
        setSettingsModalOpen((v) => !v)
      } else if (!paletteOpen && mod && key === 'n') {
        e.preventDefault()
        openNewSessionStage()
      } else if (!paletteOpen && mod && key === 'j') {
        e.preventDefault()
        setSidePanelOpen((v) => !v)
      } else if (!paletteOpen && mod && (e.key === '\\' || key === 'b')) {
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
      } else if (!paletteOpen && e.key === 'Escape') {
        if (transferModalOpen) setTransferModalOpen(false)
        else if (!sidebarPinned && !sidebarCollapsed) setSidebarCollapsed(true)
        else if (accountsModal.open) setAccountsModal({ open: false, platformId: null })
        else if (settingsModalOpen) setSettingsModalOpen(false)
        else if (window.innerWidth < 940 && !sidebarCollapsed) setSidebarCollapsed(true)
        else if (compactPanel) setDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [localTools, accountsModal.open, confirmReq, deepLinkQueue.length, paletteOpen, settingsModalOpen, openNewSessionStage, catalog, bootError, updater.open, compactPanel, sidebarCollapsed, sidePanelOpen, sidePanelTab, setSidePanelOpen, sidebarPinned, transferModalOpen])

  // ==================== Agents ====================

  const refreshAcpAgents = useCallback(async (forceRefresh = false, discoverModels = false) => {
    try {
      const res = await rpc<AcpAgentsResponse>('acp.agents', { refresh: forceRefresh, discoverModels })
      const list = res.agents ?? []
      setAcpAgents(list)
      if (res.agentSettings) setAgentSettings(res.agentSettings)
      setSelectedAgentId((prev) => {
        const found = list.find((a) => a.id === prev && a.installed)
        if (found) return found.id
        return res.defaultAgent || list[0]?.id || 'codex'
      })
    } catch {}
  }, [])

  const applyAgentsCatalog = useCallback((res?: AcpAgentsResponse | null) => {
    if (!res) return
    if (Array.isArray(res.agents)) {
      setAcpAgents(res.agents)
      setSelectedAgentId((prev) => {
        const found = res.agents.find((a) => a.id === prev && a.installed)
        if (found) return found.id
        return res.defaultAgent || res.agents[0]?.id || 'codex'
      })
    }
    if (res.agentSettings) setAgentSettings(res.agentSettings)
  }, [])

  const handleCheckAgentUpdates = useCallback(async () => {
    setCheckingAgentUpdates(true)
    try {
      const res = await rpc<AcpAgentsResponse & { checked?: boolean; updatesAvailableCount?: number }>(
        'acp.checkAgentUpdates',
        { force: true },
      )
      applyAgentsCatalog(res)
      if (res.checked === false) {
        pushToast(
          'error',
          t('暂时无法连接版本更新服务', 'Unable to reach update service'),
          t('请检查网络连接或代理配置后重试', 'Please check your network or proxy settings and try again'),
        )
        return
      }
      const count = res.updatesAvailableCount ?? 0
      pushToast(
        count > 0 ? 'info' : 'success',
        count > 0
          ? t(`发现 ${count} 个智能体有新版本可更新`, `${count} agent update(s) available`)
          : t('所有已安装智能体均为最新版本', 'All installed agents are up to date'),
      )
    } catch (err) {
      pushToast('error', t('检查智能体更新失败', 'Failed to check agent updates'), err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingAgentUpdates(false)
    }
  }, [applyAgentsCatalog, pushToast, t])

  const handleInstallAgent = useCallback(async (agentId: string) => {
    try {
      const res = await rpc<{ ok: boolean; installedVersion?: string | null; catalog?: AcpAgentsResponse }>(
        'acp.installAgent',
        { agentId },
      )
      applyAgentsCatalog(res.catalog)
      const installedAg = res.catalog?.agents?.find((a) => a.id === agentId)
      pushToast(
        'success',
        t(
          `${installedAg?.name || agentId} 安装完成${res.installedVersion ? ` (v${res.installedVersion})` : ''}`,
          `${installedAg?.name || agentId} installed${res.installedVersion ? ` (v${res.installedVersion})` : ''}`,
        ),
      )
    } catch (err) {
      pushToast('error', t('安装智能体失败', 'Agent installation failed'), err instanceof Error ? err.message : String(err))
    }
  }, [applyAgentsCatalog, pushToast, t])

  const handleOneClickSetupAgents = useCallback(async (agentIds?: string[]) => {
    try {
      const res = await rpc<AgentOneClickSetupResponse>('acp.oneClickSetup', {
        ...(agentIds && agentIds.length > 0 ? { agentIds } : {}),
        enableAutoUpdate: true,
      })
      applyAgentsCatalog(res.catalog)
      if (res.recommendedSelection?.agentId) {
        setSelectedAgentId(res.recommendedSelection.agentId)
        if (res.recommendedSelection.modelId) setSelectedModelId(res.recommendedSelection.modelId)
        setSelectedEffort(res.recommendedSelection.effort ?? null)
      }
      const pendingCount = (res.pendingIds ?? []).length
      pushToast(
        'success',
        pendingCount > 0
          ? t(`已启动后台一键安装 ${pendingCount} 个推荐智能体，进度将实时更新`, `Started background setup for ${pendingCount} recommended agent(s)`)
          : t('推荐智能体已全部就绪，并已切换为默认最佳引擎', 'Recommended agents are ready and selected as default'),
      )
    } catch (err) {
      pushToast('error', t('一键配置智能体失败', 'One-click agent setup failed'), err instanceof Error ? err.message : String(err))
    }
  }, [applyAgentsCatalog, pushToast, t])

  const handleUpdateAgent = useCallback(async (agentId: string) => {
    try {
      const res = await rpc<{
        ok: boolean
        installedVersion?: string | null
        results?: Array<{ agentId: string; ok: boolean; error?: string }>
        catalog?: AcpAgentsResponse
      }>('acp.updateAgent', { agentId })
      applyAgentsCatalog(res.catalog)
      if (agentId === 'all') {
        const okCount = (res.results ?? []).filter((r) => r.ok).length
        const failCount = (res.results ?? []).filter((r) => !r.ok).length
        pushToast(
          failCount > 0 ? 'info' : 'success',
          t(
            `批量更新完成：成功 ${okCount} 个${failCount > 0 ? `，失败 ${failCount} 个` : ''}`,
            `Batch update finished: ${okCount} succeeded${failCount > 0 ? `, ${failCount} failed` : ''}`,
          ),
        )
      } else {
        const ag = res.catalog?.agents?.find((a) => a.id === agentId)
        pushToast(
          'success',
          t(
            `${ag?.name || agentId} 已更新${res.installedVersion ? `至 v${res.installedVersion}` : '至最新版本'}`,
            `${ag?.name || agentId} updated${res.installedVersion ? ` to v${res.installedVersion}` : ''}`,
          ),
        )
      }
    } catch (err) {
      pushToast('error', t('更新智能体失败', 'Agent update failed'), err instanceof Error ? err.message : String(err))
    }
  }, [applyAgentsCatalog, pushToast, t])

  const handleCancelAgentJob = useCallback(async (agentId: string) => {
    try {
      await rpc('acp.cancelAgentJob', { agentId })
      pushToast('info', t('正在取消安装/更新任务…', 'Cancelling agent task…'))
    } catch {}
  }, [pushToast, t])

  const handleUpdateAgentSettings = useCallback(
    async (patch: Partial<Pick<AgentLifecycleSettings, 'autoUpdateEnabled' | 'checkIntervalHours'>>) => {
      try {
        const res = await rpc<{ settings: AgentLifecycleSettings }>('acp.updateAgentSettings', patch)
        if (res?.settings) setAgentSettings(res.settings)
        pushToast('success', t('智能体自动更新设置已保存', 'Agent auto-update settings saved'))
      } catch (err) {
        pushToast('error', t('保存设置失败', 'Failed to save settings'), err instanceof Error ? err.message : String(err))
      }
    },
    [pushToast, t],
  )

  const handleCloseOnboarding = useCallback((opts?: { completed?: boolean; dismissed?: boolean }) => {
    setOnboardingOpen(false)
    if (opts?.completed || opts?.dismissed) {
      try { localStorage.setItem('hsocial-onboarding-done', '1') } catch {}
      void rpc<{ onboarding: OnboardingState }>('onboarding.save', {
        ...(opts.completed ? { completed: true } : {}),
        ...(opts.dismissed ? { dismissed: true } : {}),
      })
        .then((res) => { if (res?.onboarding) setOnboardingState(res.onboarding) })
        .catch(() => {})
    }
  }, [])

  const handleSaveOnboardingStep = useCallback((step: number) => {
    void rpc<{ onboarding: OnboardingState }>('onboarding.save', { lastStep: step })
      .then((res) => { if (res?.onboarding) setOnboardingState(res.onboarding) })
      .catch(() => {})
  }, [])

  const refreshAcpSessionsList = useCallback(async () => {
    try {
      const res = await rpc<{ sessions: AcpSessionSummary[]; activeSessionIds: string[]; botSessionIds?: string[] }>('acp.sessions')
      setAcpSessions(res.sessions ?? [])
      setRunningSessionIds(new Set(res.activeSessionIds ?? []))
      if (Array.isArray(res.botSessionIds)) {
        setBotSessionIds(new Set(res.botSessionIds))
      }
    } catch {}
  }, [])

  const visibleAcpSessions = useMemo(
    () =>
      acpSessions.filter(
        (s) =>
          !botSessionIds.has(s.id) &&
          !s.title.trimStart().startsWith('[个人 Agent 身份]') &&
          !s.title.trimStart().startsWith('[数字员工身份]'),
      ),
    [acpSessions, botSessionIds],
  )
  const openKey = activeTab === 'session' && activeSession ? `${activeSessionHostId}:${activeSession.id}` : null
  // Behind another app the open session is not being read.
  const viewingKey = windowFocused ? openKey : null
  const needsYouItems = useMemo(
    () =>
      collectNeeds(
        [
          {
            hostId: 'local',
            name: t('本机', 'This device'),
            online: true,
            sessions: visibleAcpSessions.filter((s) => !s.archived || (s.pendingCount ?? 0) > 0),
            running: runningSessionIds,
          },
          ...remotePeers
            .filter((p) => !p.revoked)
            .map((p) => ({
              hostId: p.hostId,
              name: p.name,
              online: p.online,
              sessions: (peerSessionsByHost[p.hostId] ?? []).filter((s) => !s.archived || (s.pendingCount ?? 0) > 0),
              running: new Set(peerRunningIdsByHost[p.hostId] ?? []),
            })),
        ],
        seenErrors,
        awaitingReplies,
      ).filter((n) => n.key !== viewingKey || (n.kind !== 'error' && n.kind !== 'reply')),
    [awaitingReplies, peerRunningIdsByHost, peerSessionsByHost, remotePeers, runningSessionIds, seenErrors, t, viewingKey, visibleAcpSessions],
  )
  const viewedFailedAt = useMemo(() => {
    if (!viewingKey) return null
    const list = activeSessionHostId === 'local' ? acpSessions : peerSessionsByHost[activeSessionHostId] ?? []
    const row = list.find((x) => `${activeSessionHostId}:${x.id}` === viewingKey)
    return row?.failed ? row.updatedAt : null
  }, [acpSessions, activeSessionHostId, peerSessionsByHost, viewingKey])
  useEffect(() => {
    if (!viewingKey || !viewedFailedAt) return
    setSeenErrors((prev) => {
      if ((prev[viewingKey] ?? '') >= viewedFailedAt) return prev
      const { [viewingKey]: _old, ...rest } = prev
      return Object.fromEntries([...Object.entries(rest).slice(-199), [viewingKey, viewedFailedAt]])
    })
  }, [viewingKey, viewedFailedAt])
  useEffect(() => {
    try {
      localStorage.setItem('hsocial-seen-errors', JSON.stringify(seenErrors))
    } catch {}
  }, [seenErrors])
  useEffect(() => {
    if (!viewingKey) return
    setAwaitingReplies((prev) => {
      if (!(viewingKey in prev)) return prev
      const { [viewingKey]: _read, ...rest } = prev
      return rest
    })
  }, [viewingKey])

  // ==================== macOS Dynamic Island (notch screens only) ====================
  const islandAgentName = useCallback(
    (hostId: string, agentId: string) =>
      (hostId === 'local' ? acpAgents : peerAgentsByHost[hostId] ?? []).find((a) => a.id === agentId)?.name
      || acpAgents.find((a) => a.id === agentId)?.name
      || agentId,
    [acpAgents, peerAgentsByHost],
  )
  const islandHostName = useCallback(
    (hostId: string) => (hostId === 'local' ? t('本机', 'This device') : remotePeers.find((p) => p.hostId === hostId)?.name || t('远程设备', 'Remote device')),
    [remotePeers, t],
  )
  const islandRuns = useMemo<IslandRun[]>(() => {
    const row = (hostId: string, x: AcpSessionSummary): IslandRun => ({
      key: `${hostId}:${x.id}`,
      sessionId: x.id,
      hostId,
      agentId: x.agentId,
      title: x.title,
      where: [islandHostName(hostId), x.projectName].filter(Boolean).join(' · '),
      startedAt: runStartsRef.current[`${hostId}:${x.id}`] ?? null,
      plan: summarizePlan(x.plan),
      ...(x.origin === 'schedule' || x.scheduleId ? { isSchedule: true } : {}),
    })
    const activeSessionRuns: IslandRun[] = [
      ...visibleAcpSessions.filter((x) => runningSessionIds.has(x.id)).map((x) => row('local', x)),
      ...remotePeers
        .filter((p) => p.online && !p.revoked)
        .flatMap((p) => (peerSessionsByHost[p.hostId] ?? []).filter((x) => peerRunningIdsByHost[p.hostId]?.includes(x.id)).map((x) => row(p.hostId, x))),
    ]
    const activeSessionKeys = new Set(activeSessionRuns.map((r) => r.key))
    const activeHostIds = new Set(['local', ...remotePeers.filter((p) => p.online && !p.revoked).map((p) => p.hostId)])
    const shellScheduleRuns: IslandRun[] = []
    for (const [hid, snap] of Object.entries(schedulesByHost)) {
      if (!activeHostIds.has(hid) || !Array.isArray(snap?.jobs)) continue
      for (const job of snap.jobs) {
        if (!job.running || job.executor?.kind !== 'shell_command') continue
        const sid = job.state?.activeSessionId || ''
        if (sid && activeSessionKeys.has(`${hid}:${sid}`)) continue
        const startedAt = job.state?.lastRunAt ? Date.parse(job.state.lastRunAt) : NaN
        shellScheduleRuns.push({
          key: `schedule:${hid}:${job.id}`,
          sessionId: sid,
          hostId: hid,
          agentId: 'schedule',
          title: job.name,
          where: [islandHostName(hid), isEn ? job.scheduleTextEn : job.scheduleText].filter(Boolean).join(' · '),
          startedAt: Number.isFinite(startedAt) ? startedAt : null,
          isSchedule: true,
          tab: 'schedules',
          scheduleKey: `${hid}:${job.id}`,
        })
      }
    }
    return [...activeSessionRuns, ...shellScheduleRuns]
  }, [isEn, islandHostName, peerRunningIdsByHost, peerSessionsByHost, remotePeers, runningSessionIds, schedulesByHost, visibleAcpSessions])
  const lease = computer?.active
  const computerPrefs = computer?.prefs
  const computerNotifyMode = computerPrefs?.notifyMode ?? 'once_silent'
  const leaseSession = lease?.session ? acpSessions.find((x) => x.id === lease.session) : undefined
  const islandOn = notifySettings.dynamicIslandEnabled && (!notifySettings.dynamicIslandBackgroundOnly || !windowFocused)
  // Only keep the quiet notch pill visible when the user picked island_pill mode; once_silent stays out of the way.
  const showDriveOnIsland = Boolean(lease && leaseSession && computerNotifyMode === 'island_pill')
  const driveVisible = Boolean(showDriveOnIsland && !windowFocused)
  const pillWillShow = Boolean(showDriveOnIsland && islandScreen.notch && islandScreen.sole && (islandOn || driveVisible))

  const notifiedDriveLeasesRef = useRef<Set<string> | null>(null)
  if (!notifiedDriveLeasesRef.current) {
    let initial: string[] = []
    try {
      const raw = sessionStorage.getItem('hsocial-notified-drive-leases-v1')
      const parsed = raw ? JSON.parse(raw) : null
      if (Array.isArray(parsed)) initial = parsed.filter((x): x is string => typeof x === 'string').slice(-100)
    } catch {}
    notifiedDriveLeasesRef.current = new Set(initial)
  }

  useEffect(() => {
    if (!lease || lease.held) return
    const key = lease.leaseId || `${lease.session || 'standalone'}:${lease.whole ? 'whole' : lease.name}`
    const notified = notifiedDriveLeasesRef.current!
    if (notified.has(key)) return
    // Only skip the one-shot notification if the notch pill will genuinely render on the sole display.
    if (pillWillShow) return
    const viewingThisSession = Boolean(lease.session) && activeSessionIdRef.current === lease.session && activeSessionHostIdRef.current === 'local' && document.hasFocus()
    notified.add(key)
    if (notified.size > 100) {
      const oldest = notified.values().next().value
      if (oldest) notified.delete(oldest)
    }
    try { sessionStorage.setItem('hsocial-notified-drive-leases-v1', JSON.stringify([...notified])) } catch {}
    if (viewingThisSession) return
    const targetLabel = lease.app || lease.name || t('这台电脑', 'this computer')
    const hasSession = Boolean(lease.session)
    const title = hasSession
      ? (lease.silent !== false
          ? t('Agent 已开始后台控制电脑', 'Agent is controlling this computer in the background')
          : t('Agent 已开始控制电脑', 'Agent started controlling this computer'))
      : t('已开启窗口控制', 'Window control active')
    const body = t(
      `当前对象：${targetLabel}（全程仅提示这一次，可在 hsocial 随时停止）`,
      `Target: ${targetLabel} (notified once per lease; stop anytime in hsocial)`,
    )
    const openAction = hasSession
      ? { label: t('查看', 'Open'), onClick: () => openSessionRef.current('local', lease.session) }
      : undefined
    void dispatchDesktopNotification({
      title,
      body,
      kind: 'info',
      settings: notifySettingsRef.current,
      silent: true,
      onIsland: false,
      onClick: openAction?.onClick,
      onInAppNotify: (toastKind, tt, detail) => pushToast(toastKind, tt, detail, openAction),
    })
  }, [lease, pillWillShow, pushToast, t])

  const { announce } = useIsland({
    enabled: islandOn || driveVisible,
    driveOnly: !islandOn && driveVisible,
    inlineApprovals: notifySettings.dynamicIslandApprovals,
    needs: needsYouItems,
    replies: awaitingReplies,
    viewingKey,
    drive: useMemo(
      () =>
        showDriveOnIsland && lease && leaseSession
          ? {
              leaseId: lease.leaseId,
              sessionId: lease.session,
              projectId: leaseSession.projectId ?? null,
              agentId: leaseSession.agentId,
              title: leaseSession.title,
              window: lease.name,
              whole: lease.whole,
              held: lease.held,
              silent: true,
            }
          : null,
      [lease?.held, lease?.leaseId, lease?.name, lease?.session, lease?.whole, leaseSession?.agentId, leaseSession?.projectId, leaseSession?.title, showDriveOnIsland],
    ),
    runs: islandRuns,
    runningCount: islandRuns.length,
    agentName: islandAgentName,
    hostName: islandHostName,
    onOpen: (hostId, sessionId) => openSessionRef.current(hostId, sessionId),
    onOpenSchedules: (_hostId, scheduleKey) => {
      if (scheduleKey) setRecentScheduleKey(scheduleKey)
      navigate('schedules')
    },
  })
  announceRef.current = announce

  const lastEventSeqRef = useRef<Map<string, number>>(new Map())
  const gapSyncInFlightRef = useRef<Set<string>>(new Set())
  const pendingGapTargetSeqRef = useRef<Map<string, number>>(new Map())
  const gapRetryTimersRef = useRef<Map<string, number>>(new Map())
  const gapRetryCountRef = useRef<Map<string, number>>(new Map())

  useEffect(() => { activeSessionIdRef.current = activeSession?.id ?? null }, [activeSession?.id])
  useEffect(() => { activeSessionHostIdRef.current = activeSessionHostId }, [activeSessionHostId])
  useEffect(() => () => {
    if (subscribedPeerRef.current) {
      void rpc('peers.subscribe', { hostId: subscribedPeerRef.current.hostId, sessionId: null }).catch(() => {})
      subscribedPeerRef.current = null
    }
  }, [])

  const applyPeersList = useCallback(
    (peers: RemotePeerSummary[]) => {
      const visible = peers.filter((p) => !p.revoked)
      setRemotePeers(visible)
      setOnlinePeerCount(visible.filter((p) => p.online).length)
      for (const p of visible) {
        if (p.online && !peerHydratedRef.current.has(p.hostId)) {
          peerHydratedRef.current.add(p.hostId)
          void refreshPeerSessions(p.hostId)
          void refreshPeerAgents(p.hostId, false)
          const sub = subscribedPeerRef.current
          if (sub?.hostId === p.hostId) {
            void rpc('peers.subscribe', sub).then(() => rpc<{ session: AcpSessionDetail }>('peers.sessionDetail', sub))
              .then(({ session }) => {
                if (subscribedPeerRef.current === sub && session) setActiveSession(session)
              }).catch(() => {})
          }
        } else if (!p.online) {
          peerHydratedRef.current.delete(p.hostId)
        }
      }

    },
    [refreshPeerAgents, refreshPeerSessions],
  )

  // Live Bridge event subscription
  useEffect(() => {
    void rpc<{ peers?: RemotePeerSummary[] }>('peers.status')
      .then((res) => applyPeersList(Array.isArray(res?.peers) ? res.peers : []))
      .catch(() => {})
    void refreshWorkbenchProjects()
    void rpc<{ today?: { totalTokens?: number } }>('usage.summary')
      .then((res) => {
        if (typeof res?.today?.totalTokens === 'number') setTodayTokens(res.today.totalTokens)
      })
      .catch(() => {})

    const retryTimers = gapRetryTimersRef.current
    const applyLifecycleEvent = (sid: string, rec: { type?: string; payload?: Record<string, unknown> }) => {
      if (rec.type === 'turn.start') {
        setRunningSessionIds((prev) => new Set(prev).add(sid))
      } else if (rec.type === 'turn.end') {
        if (Number(rec.payload?.queuedRemaining ?? 0) === 0) {
          setRunningSessionIds((prev) => {
            const next = new Set(prev)
            next.delete(sid)
            return next
          })
        }
      } else if (rec.type === 'queue.updated' && Array.isArray(rec.payload?.items)) {
        if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === sid) {
          const items = rec.payload.items as AcpQueuedPrompt[]
          setActiveSession((cur) => (cur && cur.id === sid ? { ...cur, queuedPrompts: items } : cur))
        }
      }
    }

    const startGapCatchUp = (sid: string, targetSeq: number) => {
      const pending = pendingGapTargetSeqRef.current
      const committed = lastEventSeqRef.current
      targetSeq = Math.max(targetSeq, pending.get(sid) ?? 0)
      pending.set(sid, targetSeq)
      if (gapSyncInFlightRef.current.has(sid)) return
      gapSyncInFlightRef.current.add(sid)
      const prevTimer = retryTimers.get(sid)
      if (prevTimer != null) {
        window.clearTimeout(prevTimer)
        retryTimers.delete(sid)
      }
      type Snapshot = { session: AcpSessionDetail | null; running: boolean; latestEventSeq?: number }
      const commitCursor = (seq: number) => {
        const cursor = Math.max(committed.get(sid) ?? 0, seq)
        committed.set(sid, cursor)
        if (cursor >= (pending.get(sid) ?? 0)) pending.delete(sid)
        return cursor
      }
      const recoverSnapshot = async () => {
        const res = await rpc<Snapshot>('acp.getSession', { sessionId: sid })
        const watermark = res.latestEventSeq
        if (!Number.isSafeInteger(watermark) || watermark == null || watermark < (committed.get(sid) ?? 0)) return false
        if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === sid) setActiveSession(res.session)
        setRunningSessionIds((prev) => {
          const next = new Set(prev)
          if (res.running) next.add(sid)
          else next.delete(sid)
          return next
        })
        return commitCursor(watermark) >= targetSeq
      }
      void (async () => {
        let succeeded = false
        try {
          let cursor = committed.get(sid) ?? 0
          let needsSnapshot = cursor === 0 && targetSeq > 1
          for (let page = 0; page < 20; page++) {
            const batch = await rpc<{
              events: Array<{ seq: number; type: string; payload?: Record<string, unknown> }>
              hasMore?: boolean
              truncatedBeforeSeq?: number | null
              corrupted?: boolean
              readError?: string | null
            }>('acp.events', { sessionId: sid, afterSeq: cursor, limit: 200 })
            if (batch.corrupted || batch.readError) { needsSnapshot = true; break }
            if (batch.truncatedBeforeSeq != null) needsSnapshot = true
            const list = Array.isArray(batch.events) ? batch.events : []
            let internalGap = false
            for (const item of list) {
              if (typeof item.seq !== 'number') continue
              if ((cursor === 0 && batch.truncatedBeforeSeq != null) || item.seq === cursor + 1) {
                applyLifecycleEvent(sid, item)
                cursor = item.seq
              } else if (item.seq > cursor + 1) {
                internalGap = true
                needsSnapshot = true
                break
              }
            }
            if (internalGap || !batch.hasMore || list.length === 0) break
          }
          if (cursor < targetSeq) needsSnapshot = true
          succeeded = needsSnapshot || activeSessionIdRef.current === sid
            ? await recoverSnapshot()
            : commitCursor(cursor) >= targetSeq
        } catch {}
        if (!succeeded) {
          const attempt = (gapRetryCountRef.current.get(sid) ?? 0) + 1
          gapRetryCountRef.current.set(sid, attempt)
          if (attempt <= 3) {
            const timer = window.setTimeout(() => {
              retryTimers.delete(sid)
              const next = pending.get(sid) ?? 0
              if (next > (committed.get(sid) ?? 0)) startGapCatchUp(sid, next)
            }, 1200 * attempt)
            retryTimers.set(sid, timer)
          } else {
            succeeded = await recoverSnapshot().catch(() => false)
            gapRetryCountRef.current.delete(sid)
          }
        }
        gapSyncInFlightRef.current.delete(sid)
        if (succeeded) {
          gapRetryCountRef.current.delete(sid)
          const next = pending.get(sid)
          if (next) startGapCatchUp(sid, next)
        }
      })()
    }

    const unsubscribe = subscribeEvents(
      (ev) => {
        if (ev.channel === 'acp:event') {
          const seq = typeof ev.event?.seq === 'number' ? ev.event.seq : 0
          if (seq <= 0) return
          const prevSeq = lastEventSeqRef.current.get(ev.sessionId) ?? 0
          if (seq <= prevSeq) return
          if (gapSyncInFlightRef.current.has(ev.sessionId)) {
            pendingGapTargetSeqRef.current.set(ev.sessionId, Math.max(pendingGapTargetSeqRef.current.get(ev.sessionId) ?? 0, seq))
            return
          }
          if (seq === prevSeq + 1) {
            applyLifecycleEvent(ev.sessionId, ev.event)
            lastEventSeqRef.current.set(ev.sessionId, seq)
          } else {
            startGapCatchUp(ev.sessionId, seq)
          }
        } else if (ev.channel === 'desktop:viewers') {
          setViewers(ev.viewers)
        } else if (ev.channel === 'providers:changed') {
          window.dispatchEvent(new CustomEvent('workbench:providers-changed', { detail: ev }))
        } else if (ev.channel === 'acp:session') {
          const wasRunning = prevRunningLocalRef.current.has(ev.sessionId)
          if (ev.running) prevRunningLocalRef.current.add(ev.sessionId)
          else prevRunningLocalRef.current.delete(ev.sessionId)

          const sDetail = ev.session
          if (wasRunning && !ev.running && sDetail?.projectId) notifyProjectChange('local', sDetail.projectId)
          if (sDetail && Array.isArray(sDetail.entries)) {
            notifySessionChangeRef.current('local', sDetail, wasRunning, Boolean(ev.running))
          }

          setRunningSessionIds((prev) => {
            const next = new Set(prev)
            if (ev.running) next.add(ev.sessionId)
            else next.delete(ev.sessionId)
            return next
          })
          if (ev.session && ev.session.id) {
            const s = ev.session
            const summary: AcpSessionSummary = {
              id: s.id,
              title: s.title,
              agentId: s.agentId,
              modelId: s.modelId,
              effort: s.effort ?? null,
              permissionMode: s.permissionMode,
              projectId: s.projectId ?? null,
              projectName: s.projectName,
              parentSessionId: s.parentSessionId ?? null,
              delegateRole: s.delegateRole ?? null,
              ...(s.pinned === true ? { pinned: true } : {}),
              ...(s.archived === true ? { archived: true, archivedAt: s.archivedAt ?? null } : {}),
              ...(s.recovered === true ? { recovered: true } : {}),
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              ...attentionFromEntries(s.entries),
              entryCount: Array.isArray(s.entries) ? s.entries.length : 0,
              ...(s.plan ? { plan: s.plan } : {}),
            }
            setAcpSessions((prev) => [summary, ...prev.filter((item) => item.id !== summary.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
          }
          if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === ev.sessionId) {
            setActiveSession(ev.session)
          }
          if (!ev.running) {
            void refreshAcpSessionsList()
            void rpc<{ today?: { totalTokens?: number } }>('usage.summary')
              .then((r) => { if (typeof r?.today?.totalTokens === 'number') setTodayTokens(r.today.totalTokens) })
              .catch(() => {})
          }
        } else if (ev.channel === 'acp:session:deleted') {
          setRunningSessionIds((prev) => {
            if (!prev.has(ev.sessionId)) return prev
            const next = new Set(prev)
            next.delete(ev.sessionId)
            return next
          })
          setAcpSessions((prev) => prev.filter((item) => item.id !== ev.sessionId))
          if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === ev.sessionId) {
            setActiveSession(null)
            activeSessionIdRef.current = null
          }
        } else if (ev.channel === 'peers:status') {
          applyPeersList(Array.isArray(ev.status?.peers) ? ev.status.peers : [])
        } else if (ev.channel === 'peer:event') {
          const hostId = ev.hostId
          const inner = ev.event
          if (!hostId || !inner || typeof inner !== 'object') return
          const ch = inner.channel
          if (ch === 'projects:changed' && typeof inner.projectId === 'string' && /^[\w-]{1,64}$/.test(inner.projectId)) {
            notifyProjectChange(hostId, inner.projectId)
          } else if (ch === 'schedules:updated' && Array.isArray(inner.jobs)) {
            const snap = inner as unknown as SchedulesSnapshot & { lastChange?: { action?: string; job?: ScheduleJob } }
            setSchedulesByHost((prev) => ({ ...prev, [hostId]: snap }))
            if (snap.lastChange?.action === 'created' && snap.lastChange.job) {
              const j = snap.lastChange.job
              setRecentScheduleKey(`${hostId}:${j.id}`)
              if (j.origin === 'mcp' || j.origin === 'bot_tag') {
                pushToast(
                  'success',
                  t(`智能体已创建定时任务「${j.name}」`, `Agent created schedule "${j.name}"`),
                  `${isEn ? j.scheduleTextEn : j.scheduleText} · ${t('已同步到「定时」面板', 'Synced to Schedules')}`,
                )
              }
            }
          } else if (ch === 'schedule:attention') {
            const ns = notifySettingsRef.current
            const jobName = String(inner.jobName || '定时任务')
            const jobId = String(inner.jobId || '')
            const kind = inner.kind === 'circuit_breaker' ? 'error' : 'approval'
            const reason = String(inner.reason || t('点击前往定时任务查看详情', 'Open Schedules to review'))
            const scheduleKey = jobId ? `${hostId}:${jobId}` : undefined
            const onIsland = ns.dynamicIslandEnabled && islandScreenRef.current.notch && islandScreenRef.current.sole
            if (kind === 'error' && ns.errors) {
              announceRef.current({
                id: `sched:attn:${hostId}:${jobId || jobName}:${Date.now()}`,
                sessionId: typeof inner.sessionId === 'string' ? inner.sessionId : '',
                hostId,
                agentId: 'schedule',
                title: jobName,
                text: t(`定时已熔断：${reason}`, `Schedule circuit open: ${reason}`),
                kind: 'error',
                isSchedule: true,
                tab: 'schedules',
                scheduleKey,
              })
            }
            if ((kind === 'error' && ns.errors) || (kind === 'approval' && ns.permissionNeeded)) {
              void dispatchDesktopNotification({
                title: kind === 'error' ? t(`定时任务已熔断：${jobName}`, `Schedule circuit open: ${jobName}`) : t(`定时任务等待审批：${jobName}`, `Schedule needs approval: ${jobName}`),
                body: reason,
                kind,
                settings: ns,
                onIsland: kind === 'error' ? onIsland : false,
                onInAppNotify: pushToast,
                onClick: () => { if (scheduleKey) setRecentScheduleKey(scheduleKey); navigate('schedules') },
              })
            }
          } else if (ch === 'schedule:runFinished') {
            const ns = notifySettingsRef.current
            const jobName = String(inner.jobName || '定时任务')
            const run = inner.run as { id?: string; jobId?: string; sessionId?: string; status?: string; summary?: string; error?: string; escalated?: boolean } | undefined
            const failed = run?.status === 'failed' || run?.status === 'timed_out'
            const scheduleKey = run?.jobId ? `${hostId}:${run.jobId}` : undefined
            const onIsland = ns.dynamicIslandEnabled && islandScreenRef.current.notch && islandScreenRef.current.sole
            if ((failed && ns.errors) || (!failed && ns.turnCompleted)) {
              announceRef.current({
                id: `sched:run:${hostId}:${run?.id || jobName}:${Date.now()}`,
                sessionId: run?.sessionId || '',
                hostId,
                agentId: 'schedule',
                title: jobName,
                text: String(run?.error || run?.summary || (failed ? t('定时任务执行失败', 'Schedule run failed') : t('定时任务已完成', 'Schedule finished'))).slice(0, 120),
                kind: failed ? 'error' : 'done',
                isSchedule: true,
                tab: 'schedules',
                scheduleKey,
              })
              void dispatchDesktopNotification({
                title: failed ? t(`定时任务失败：${jobName}`, `Schedule failed: ${jobName}`) : t(`定时任务完成：${jobName}`, `Schedule finished: ${jobName}`),
                body: String(run?.error || run?.summary || '').slice(0, 100),
                kind: failed ? 'error' : 'done',
                settings: ns,
                onIsland,
                onInAppNotify: pushToast,
                onClick: () => {
                  if (run?.sessionId) void handleSelectPeerSession(hostId, run.sessionId)
                  else { if (scheduleKey) setRecentScheduleKey(scheduleKey); navigate('schedules') }
                },
              })
            }
          } else if (ch === 'bots:updated' && Array.isArray(inner.bots)) {
            const ns = notifySettingsRef.current
            for (const bot of inner.bots as BotSummary[]) {
              for (const item of bot.workLedger || []) {
                const key = `${hostId}:${item.id}`
                const prevStatus = notifiedBotJobsRef.current.get(key)
                notifiedBotJobsRef.current.set(key, item.status)
                if (prevStatus && prevStatus !== item.status && (item.status === 'done' || item.status === 'failed') && ns.botSessions) {
                  void dispatchDesktopNotification({
                    title: item.status === 'failed' ? t(`个人助理出错：${bot.name || bot.id}`, `Assistant failed: ${bot.name || bot.id}`) : t(`个人助理已完成：${bot.name || bot.id}`, `Assistant finished: ${bot.name || bot.id}`),
                    body: String(item.summary || '').slice(0, 80) || t('点击查看工作台账', 'Open Assistants to inspect'),
                    kind: item.status === 'failed' ? 'error' : 'bot',
                    settings: ns,
                    onInAppNotify: pushToast,
                  })
                }
              }
            }
          } else if (ch === 'acp:session') {
            const sid = typeof inner.sessionId === 'string' ? inner.sessionId : ''
            const isRun = Boolean(inner.running)
            const s = inner.session as AcpSessionDetail | undefined
            if (sid) {
              setPeerRunningIdsByHost((prev) => {
                const cur = new Set(prev[hostId] ?? [])
                if (isRun) cur.add(sid)
                else cur.delete(sid)
                return { ...prev, [hostId]: [...cur] }
              })
            }
            if (!isRun && s?.projectId) notifyProjectChange(hostId, s.projectId)
            if (sid) {
              const key = `${hostId}:${sid}`
              const wasRun = prevRunningPeerRef.current.has(key)
              if (isRun) prevRunningPeerRef.current.add(key)
              else prevRunningPeerRef.current.delete(key)
              if (s && Array.isArray(s.entries)) notifySessionChangeRef.current(hostId, s, wasRun, isRun)
            }
            if (s && s.id) {
              const summary: AcpSessionSummary = {
                id: s.id,
                title: s.title,
                agentId: s.agentId,
                modelId: s.modelId,
                effort: s.effort ?? null,
                permissionMode: s.permissionMode,
                projectId: s.projectId,
                projectName: s.projectName,
                parentSessionId: s.parentSessionId ?? null,
                delegateRole: s.delegateRole ?? null,
                ...(s.pinned === true ? { pinned: true } : {}),
                ...(s.archived === true ? { archived: true, archivedAt: s.archivedAt ?? null } : {}),
                ...(s.recovered === true ? { recovered: true } : {}),
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
                ...attentionFromEntries(s.entries, true),
                entryCount: Array.isArray(s.entries) ? s.entries.length : 0,
              }
              setPeerSessionsByHost((prev) => ({
                ...prev,
                [hostId]: [summary, ...(prev[hostId] ?? []).filter((item) => item.id !== summary.id)].sort((a, b) =>
                  b.updatedAt.localeCompare(a.updatedAt),
                ),
              }))
            }
            if (sid && activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sid && s) {
              setActiveSession(s)
            }
          } else if (ch === 'acp:session:digest') {
            const d = inner.session as Record<string, unknown> | undefined
            if (d && typeof d.id === 'string') {
              const sid = d.id
              const isRun = Boolean(d.running)
              notifyDigestRef.current(hostId, d)
              const summary: AcpSessionSummary = {
                id: sid,
                title: typeof d.title === 'string' && d.title.trim() ? d.title : sid,
                agentId: typeof d.agentId === 'string' ? d.agentId : 'codex',
                modelId: typeof d.modelId === 'string' ? d.modelId : '',
                effort: typeof d.effort === 'string' ? d.effort : null,
                permissionMode: (
                  d.permissionMode === 'readonly' || d.permissionMode === 'confirm_writes' || d.permissionMode === 'full'
                    ? d.permissionMode
                    : 'readonly'
                ) as AcpPermissionMode,
                projectId: typeof d.projectId === 'string' ? d.projectId : null,
                projectName: typeof d.projectName === 'string' ? d.projectName : null,
                parentSessionId: typeof d.parentSessionId === 'string' ? d.parentSessionId : null,
                delegateRole: typeof d.delegateRole === 'string' ? d.delegateRole : null,
                ...(d.pinned === true ? { pinned: true } : {}),
                ...(d.archived === true ? { archived: true, archivedAt: typeof d.archivedAt === 'string' ? d.archivedAt : null } : {}),
                ...(d.recovered === true ? { recovered: true } : {}),
                createdAt: typeof d.createdAt === 'string' ? d.createdAt : new Date().toISOString(),
                updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : new Date().toISOString(),
                ...attentionFromDigest(d),
                entryCount: typeof d.entryCount === 'number' ? d.entryCount : 0,
              }
              setPeerSessionsByHost((prev) => ({
                ...prev,
                [hostId]: [summary, ...(prev[hostId] ?? []).filter((item) => item.id !== summary.id)].sort((a, b) =>
                  b.updatedAt.localeCompare(a.updatedAt),
                ),
              }))
              setPeerRunningIdsByHost((prev) => {
                const cur = new Set(prev[hostId] ?? [])
                if (isRun) cur.add(sid)
                else cur.delete(sid)
                return { ...prev, [hostId]: [...cur] }
              })
            }
          } else if (ch === 'acp:session:deleted') {
            const sid = typeof inner.sessionId === 'string' ? inner.sessionId : ''
            if (sid) {
              setPeerSessionsByHost((prev) => ({ ...prev, [hostId]: (prev[hostId] ?? []).filter((item) => item.id !== sid) }))
              setPeerRunningIdsByHost((prev) => ({ ...prev, [hostId]: (prev[hostId] ?? []).filter((id) => id !== sid) }))
              if (activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sid) {
                syncPeerSubscription(null)
                setActiveSession(null)
                activeSessionIdRef.current = null
                setActiveSessionHostId('local')
                activeSessionHostIdRef.current = 'local'
              }
            }
          }
        } else if (ev.channel === 'schedules:updated') {
          if (Array.isArray(ev.jobs)) {
            setSchedulesByHost((prev) => ({ ...prev, local: ev }))
            if (ev.lastChange?.action === 'created' && ev.lastChange.job) {
              const j = ev.lastChange.job
              setRecentScheduleKey(`local:${j.id}`)
              if (j.origin === 'mcp' || j.origin === 'bot_tag') {
                pushToast(
                  'success',
                  t(`智能体已创建定时任务「${j.name}」`, `Agent created schedule "${j.name}"`),
                  `${isEn ? j.scheduleTextEn : j.scheduleText} · ${t('已同步到「定时」面板', 'Synced to Schedules')}`,
                )
              }
            }
          }
        } else if (ev.channel === 'schedule:attention') {
          const ns = notifySettingsRef.current
          const kind = ev.kind === 'circuit_breaker' ? 'error' : 'approval'
          const reason = String(ev.reason || t('点击前往定时任务查看详情', 'Open Schedules to review'))
          const scheduleKey = ev.jobId ? `local:${ev.jobId}` : undefined
          const onIsland = ns.dynamicIslandEnabled && islandScreenRef.current.notch && islandScreenRef.current.sole
          if (kind === 'error' && ns.errors) {
            announceRef.current({
              id: `sched:attn:local:${ev.jobId || ev.jobName}:${Date.now()}`,
              sessionId: typeof ev.sessionId === 'string' ? ev.sessionId : '',
              hostId: 'local',
              agentId: 'schedule',
              title: ev.jobName,
              text: t(`定时已熔断：${reason}`, `Schedule circuit open: ${reason}`),
              kind: 'error',
              isSchedule: true,
              tab: 'schedules',
              scheduleKey,
            })
          }
          if ((kind === 'error' && ns.errors) || (kind === 'approval' && ns.permissionNeeded)) {
            void dispatchDesktopNotification({
              title: kind === 'error' ? t(`定时任务已熔断：${ev.jobName}`, `Schedule circuit open: ${ev.jobName}`) : t(`定时任务等待审批：${ev.jobName}`, `Schedule needs approval: ${ev.jobName}`),
              body: reason,
              kind,
              settings: ns,
              onIsland: kind === 'error' ? onIsland : false,
              onInAppNotify: pushToast,
              onClick: () => { if (scheduleKey) setRecentScheduleKey(scheduleKey); navigate('schedules') },
            })
          }
        } else if (ev.channel === 'schedule:runFinished') {
          const ns = notifySettingsRef.current
          const failed = ev.run?.status === 'failed' || ev.run?.status === 'timed_out'
          const scheduleKey = ev.run?.jobId ? `local:${ev.run.jobId}` : undefined
          const onIsland = ns.dynamicIslandEnabled && islandScreenRef.current.notch && islandScreenRef.current.sole
          if ((failed && ns.errors) || (!failed && ns.turnCompleted)) {
            announceRef.current({
              id: `sched:run:local:${ev.run?.id || ev.jobName}:${Date.now()}`,
              sessionId: ev.run?.sessionId || '',
              hostId: 'local',
              agentId: 'schedule',
              title: ev.jobName,
              text: String(ev.run?.error || ev.run?.summary || (failed ? t('定时任务执行失败', 'Schedule run failed') : t('定时任务已完成', 'Schedule finished'))).slice(0, 120),
              kind: failed ? 'error' : 'done',
              isSchedule: true,
              tab: 'schedules',
              scheduleKey,
            })
            void dispatchDesktopNotification({
              title: failed ? t(`定时任务失败：${ev.jobName}`, `Schedule failed: ${ev.jobName}`) : t(`定时任务完成：${ev.jobName}`, `Schedule finished: ${ev.jobName}`),
              body: String(ev.run?.error || ev.run?.summary || '').slice(0, 100),
              kind: failed ? 'error' : 'done',
              settings: ns,
              onIsland,
              onInAppNotify: pushToast,
              onClick: () => {
                if (ev.run?.sessionId) void handleSelectAcpSession(ev.run.sessionId)
                else { if (scheduleKey) setRecentScheduleKey(scheduleKey); navigate('schedules') }
              },
            })
          }
        } else if (ev.channel === 'bots:updated') {
          if (!Array.isArray(ev.bots)) return
          applyBots(ev)
        } else if (ev.channel === 'phone:screen') {
          // Started on the phone, for this computer: show it right away, anew when the phone reconnects.
          const hostId = `phone:${ev.deviceId}`
          if (ev.active) setDesktopHost({ hostId, name: ev.name, platform: 'ios', share: Date.now() })
          else setDesktopHost((cur) => (cur?.hostId === hostId ? null : cur))
        } else if (ev.channel === 'transfers:changed') {
          window.dispatchEvent(new Event(inboxChanged))
          if (ev.incoming && ev.added) pushToast('info', t('收到新文件', 'File received'), t('在左侧「文件互传」的本机收件箱中查看', 'Open the local inbox in Transfers'))
        } else if (ev.channel === 'workbench:updated') {
          if (ev.changedProjectId) {
            if (ev.projects && !ev.projects.some((p) => p.id === ev.changedProjectId)) {
              setSelectedProjectId((id) => id === ev.changedProjectId ? null : id)
            }
            notifyProjectChange('local', ev.changedProjectId)
          }
          else void refreshWorkbenchProjects()
        } else if ((ev as { channel?: string }).channel === 'catalog:updated') {
          const nextCat = (ev as unknown as { catalog?: CatalogResponse }).catalog
          if (nextCat && Array.isArray(nextCat.platforms)) setCatalog(nextCat)
        } else if ((ev as { channel?: string }).channel === 'marketplace:updated') {
          void rpc<CatalogResponse>('meta.catalog')
            .then((cat) => { if (Array.isArray(cat?.platforms)) setCatalog(cat) })
            .catch(() => {})
        } else if ((ev as { channel?: string }).channel === 'marketplace:autoUpdated') {
          const payload = ev as unknown as { updated?: Array<{ id: string; name?: string; enName?: string; version?: string }> }
          const updated = Array.isArray(payload.updated) ? payload.updated : []
          if (updated.length === 1) {
            const u = updated[0]
            pushToast(
              'success',
              t(
                `插件「${u.name || u.id}」已在后台自动更新${u.version ? `至 v${u.version}` : ''}`,
                `Plugin "${u.enName || u.name || u.id}" auto-updated${u.version ? ` to v${u.version}` : ''}`,
              ),
            )
          } else if (updated.length > 1) {
            const names = updated.map((u) => (isEn ? u.enName || u.name || u.id : u.name || u.id)).join(isEn ? ', ' : '、')
            pushToast(
              'success',
              t(`已在后台自动更新 ${updated.length} 个插件`, `Auto-updated ${updated.length} plugins`),
              names,
            )
          }
        } else if (ev.channel === 'agent:lifecycle') {
          if (ev.settings) setAgentSettings(ev.settings)
          if (ev.agentId && ev.job !== undefined) {
            setAcpAgents((prev) => prev.map((a) => (a.id === ev.agentId ? { ...a, job: ev.job ?? null } : a)))
          }
          if (ev.reason === 'auto_updated') {
            void refreshAcpAgents(true)
            pushToast(
              'success',
              t(
                `智能体 ${ev.agentId || ''} 已在后台自动更新${ev.installedVersion ? `至 v${ev.installedVersion}` : ''}`,
                `Agent ${ev.agentId || ''} auto-updated${ev.installedVersion ? ` to v${ev.installedVersion}` : ''}`,
              ),
            )
          } else if (ev.reason === 'one_click_setup_completed') {
            void refreshAcpAgents(true)
          } else if (ev.reason === 'job_completed' || ev.reason === 'updates_checked') {
            void refreshAcpAgents(false)
          }
        }
      },
      () => {
        setRunningSessionIds(new Set())
        syncBrowserProfile()
      },
    )

    return () => {
      for (const timerId of retryTimers.values()) window.clearTimeout(timerId)
      retryTimers.clear()
      unsubscribe()
    }
  }, [applyBots, applyPeersList, pushToast, refreshAcpAgents, refreshAcpSessionsList, refreshWorkbenchProjects, syncPeerSubscription, t])

  // Boot load
  const loadWorkspaceData = useCallback(() => {
    void rpc<AuthHealthResponse>('auth.health', { verifyOnline: false })
      .then((res) => setHealth(res))
      .catch(() => {})
    void rpc<{ checks: DoctorCheck[] }>('doctor.run')
      .then((res) => setDoctorChecks(res.checks ?? []))
      .catch(() => {})
    void refreshAcpAgents(false)
    void refreshAcpSessionsList()
    void refreshBots()
    void rpc<{ onboarding: OnboardingState }>('onboarding.get')
      .then((res) => {
        const ob = res?.onboarding
        if (!ob) return
        setOnboardingState(ob)
        const localDone = (() => {
          try { return localStorage.getItem('hsocial-onboarding-done') === '1' } catch { return false }
        })()
        if (!ob.completed && !ob.dismissed && !localDone && !onboardingAutoPromptedRef.current) {
          onboardingAutoPromptedRef.current = true
          setOnboardingOpen(true)
        }
      })
      .catch(() => {})
  }, [refreshAcpAgents, refreshAcpSessionsList, refreshBots])

  const loadBoot = useCallback(async () => {
    setBootError(null)
    try {
      const cat = await rpc<CatalogResponse>('meta.catalog')
      if (!Array.isArray(cat?.platforms)) throw new Error('平台注册表格式异常')
      setCatalog(cat)
      loadWorkspaceData()
    } catch (err) {
      setBootError(err instanceof Error ? err.message : String(err))
    }
  }, [loadWorkspaceData])

  useEffect(() => { void loadBoot() }, [loadBoot])
  useEffect(() => { syncBrowserProfile() }, [])

  // Keep model & effort aligned with selected agent
  useEffect(() => {
    if (acpAgents.length === 0) return
    const ag = acpAgents.find((a) => a.id === selectedAgentId) ?? acpAgents[0]
    if (!ag) return
    let activeModel = selectedModelId
    if (!activeModel || !ag.models.some((m) => m.id === activeModel)) {
      activeModel = ag.defaultModel || ag.models[0]?.id || ''
      setSelectedModelId(activeModel)
    }
    const effInfo = getModelEffortInfo(ag, activeModel)
    if (effInfo.efforts.length === 0) {
      if (selectedEffort !== null) setSelectedEffort(null)
    } else if (!selectedEffort || !effInfo.efforts.includes(selectedEffort)) {
      setSelectedEffort(effInfo.defaultEffort)
    }
  }, [acpAgents, selectedAgentId, selectedModelId, selectedEffort])

  // ==================== Session Actions ====================

  const handleSelectComposerHost = useCallback(
    (hostId: string) => {
      selectSessionSeqRef.current++
      const nextHost = hostId || 'local'
      setSelectedHostId(nextHost)
      if (nextHost !== 'local') {
        void refreshPeerAgents(nextHost, false)
        void refreshPeerSessions(nextHost)
      }
    },
    [refreshPeerAgents, refreshPeerSessions],
  )

  const handleSelectPeerSession = useCallback(
    async (hostId: string, sessionId: string) => {
      const reqSeq = ++selectSessionSeqRef.current
      try {
        if (!peerAgentsByHost[hostId]) void refreshPeerAgents(hostId, false)
        const res = await rpc<{ session: AcpSessionDetail | null; running: boolean }>('peers.sessionDetail', { hostId, sessionId })
        if (reqSeq !== selectSessionSeqRef.current) return
        if (!res?.session) {
          pushToast('error', t('打开远端会话失败', 'Failed to open remote session'), t('远端会话不存在或已被删除', 'Session not found'))
          void refreshPeerSessions(hostId)
          return
        }
        syncPeerSubscription({ hostId, sessionId })
        setActiveSession(res.session)
        activeSessionIdRef.current = res.session.id
        setActiveSessionHostId(hostId)
        activeSessionHostIdRef.current = hostId
        setSelectedHostId(hostId)
        setPeerRunningIdsByHost((prev) => {
          const cur = new Set(prev[hostId] ?? [])
          if (res.running) cur.add(sessionId)
          else cur.delete(sessionId)
          return { ...prev, [hostId]: [...cur] }
        })
        setPeerAgentPrefByHost((prev) => ({
          ...prev,
          [hostId]: {
            agentId: res.session!.agentId,
            modelId: res.session!.modelId || prev[hostId]?.modelId || '',
            effort: res.session!.effort ?? null,
          },
        }))
        navigate('session')
      } catch (err) {
        if (reqSeq !== selectSessionSeqRef.current) return
        pushToast('error', t('打开远端会话失败', 'Failed to open remote session'), err instanceof Error ? err.message : String(err))
      }
    },
    [navigate, peerAgentsByHost, pushToast, refreshPeerAgents, refreshPeerSessions, syncPeerSubscription, t],
  )

  const handleDeletePeerSession = useCallback(
    async (hostId: string, sessionId: string) => {
      try {
        await rpc('peers.deleteSession', { hostId, sessionId })
        try { sessionStorage.removeItem(draftKey(hostId, 'session', sessionId)) } catch {}
        setPeerSessionsByHost((prev) => ({ ...prev, [hostId]: (prev[hostId] ?? []).filter((item) => item.id !== sessionId) }))
        setPeerRunningIdsByHost((prev) => ({ ...prev, [hostId]: (prev[hostId] ?? []).filter((id) => id !== sessionId) }))
        if (activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sessionId) {
          syncPeerSubscription(null)
          openNewSessionStage(hostId)
        }
        pushToast('info', t('已移除远端会话', 'Remote session deleted'))
      } catch (err) {
        pushToast('error', t('删除远端会话失败', 'Failed to delete remote session'), err instanceof Error ? err.message : String(err))
      }
    },
    [openNewSessionStage, pushToast, syncPeerSubscription, t],
  )

  const handleSendAcpPrompt = useCallback(
    async (
      text: string,
      { localStarter = false, overridePermissionMode, attachments, clientRequestId = crypto.randomUUID() }: {
        localStarter?: boolean
        overridePermissionMode?: AcpPermissionMode
        attachments?: PromptAttachment[]
        clientRequestId?: string
      },
    ): Promise<boolean> => {
      const creatingNew = localStarter || composingNew
      const hostId = localStarter ? 'local' : creatingNew ? selectedHostId : activeSessionHostId
      const sessionId = creatingNew ? undefined : activeSession?.id
      if ((!text.trim() && !attachments?.length) || (!creatingNew && !sessionId)) return false
      const remote = hostId !== 'local'
      const peer = remotePeers.find((p) => p.hostId === hostId)
      const chosen = remote ? peerAgentPrefByHost[hostId] : undefined
      const agentId = !creatingNew ? activeSession?.agentId : remote ? chosen?.agentId : selectedAgentId
      const projectId = creatingNew && !localStarter ? executionProjectId : undefined
      const mode = limitPermission(overridePermissionMode ?? (localStarter ? permissionMode : draftMode), remote ? peer?.grant ?? 'readonly' : 'full')
      const seq = ++selectSessionSeqRef.current
      let accepted = false
      try {
        if (remote && !peer?.online) throw new Error(t('所选设备离线，请重新连接或选择其他设备。', 'The selected device is offline.'))
        if (attachments?.some((file) => file.hostId !== hostId)) throw new Error(t('请重新选择目标设备的附件', 'Select attachments for this device'))
        if (!agentId) throw new Error(t('请选择 Agent', 'Select an agent'))
        const res = await rpc<{ sessionId: string; running: boolean }>(remote ? 'peers.prompt' : 'acp.prompt', {
          clientRequestId, sessionId, text,
          ...(remote && { hostId }),
          attachmentIds: attachments?.map((file) => file.id),
          // An existing conversation owns its settings. Replaying a stale picker value
          // here would undo changes made by another device between turns.
          ...(creatingNew ? {
            projectId, agentId, permissionMode: mode,
            modelId: remote ? chosen?.modelId : selectedModelId,
            effort: remote ? chosen?.effort ?? null : selectedEffort,
            fastMode: selectedFastMode,
            ...(!remote && { agentPermissionMode: resolveAgentPermissionOption(agentId, overridePermissionMode ? null : agentPermByAgent[agentId], mode).id }),
          } : {}),
        })
        if (!res.sessionId) throw new Error(t('设备未返回会话，请检查最近会话。', 'Check recent sessions on the device.'))
        accepted = true
        if (remote) void refreshPeerSessions(hostId)
        else void refreshAcpSessionsList()
        if (seq !== selectSessionSeqRef.current) return true
        const sub = remote ? { hostId, sessionId: res.sessionId } : null
        syncPeerSubscription(sub)
        const detail = await rpc<{ session: AcpSessionDetail | null; running: boolean }>(remote ? 'peers.sessionDetail' : 'acp.getSession', sub ?? { sessionId: res.sessionId })
        if (seq !== selectSessionSeqRef.current) return true
        if (!detail.session) throw new Error(t('设备已接收任务，请从最近会话打开。', 'Task accepted. Open it from recent sessions.'))
        activeSessionHostIdRef.current = hostId
        activeSessionIdRef.current = res.sessionId
        setActiveSessionHostId(hostId)
        if (remote) setPeerRunningIdsByHost((prev) => {
          const next = new Set(prev[hostId] ?? [])
          if (detail.running) next.add(res.sessionId)
          else next.delete(res.sessionId)
          return { ...prev, [hostId]: [...next] }
        })
        setActiveSession(detail.session)
        navigate('session')
        return true
      } catch (err) {
        if (!remote && err instanceof Error && 'code' in err && err.code === 'PROJECT_ACCESS') {
          void refreshWorkbenchProjects()
        }
        pushToast('error', accepted ? t('任务已发送，暂时无法打开会话', 'Task sent, session unavailable') : t('无法发送任务', 'Unable to send task'), err instanceof Error ? err.message : String(err))
        return accepted
      }
    },
    [composingNew, activeSession, activeSessionHostId, selectedHostId, remotePeers, peerAgentPrefByHost,
      selectedAgentId, selectedModelId, selectedEffort, selectedFastMode, draftMode, permissionMode, agentPermByAgent, executionProjectId,
      navigate, refreshAcpSessionsList, refreshPeerSessions, refreshWorkbenchProjects, syncPeerSubscription, pushToast, t],
  )

  const activeSessionRunning = activeSession
    ? activeSessionHostId === 'local'
      ? runningSessionIds.has(activeSession.id)
      : (peerRunningIdsByHost[activeSessionHostId] ?? []).includes(activeSession.id)
    : false

  const toolActivity = useToolActivity(localTools || activeTab === 'bots' ? toolSession : null, activeTab === 'bots' ? !!toolSession && runningSessionIds.has(toolSession) : activeSessionRunning)
  // The agent is stuck on something only the user can do there.
  useEffect(() => {
    if (toolActivity.ask) openSidePanel('browser')
  }, [toolActivity.ask, toolSession])

  // Live 350ms ticker ONLY while an active session is streaming so tok/s and elapsed time stay fluid at zero idle cost
  const [telemetryNow, setTelemetryNow] = useState(() => Date.now())
  useEffect(() => {
    if (!activeSessionRunning || activeTab !== 'session') return
    setTelemetryNow(Date.now())
    const timer = window.setInterval(() => setTelemetryNow(Date.now()), 350)
    return () => window.clearInterval(timer)
  }, [activeSessionRunning, activeTab, activeSession?.id])

  const sessionTelemetry = useMemo(
    () => (activeTab === 'session' ? computeSessionTelemetry(activeSession, activeSessionRunning, telemetryNow) : null),
    [activeTab, activeSession, activeSessionRunning, telemetryNow],
  )

  const handleSelectAcpSession = useCallback(
    async (sessionId: string) => {
      const reqSeq = ++selectSessionSeqRef.current
      try {
        const res = await rpc<{ session: AcpSessionDetail | null; running: boolean }>('acp.getSession', { sessionId })
        if (reqSeq !== selectSessionSeqRef.current) return
        if (res.session) {
          syncPeerSubscription(null)
          setActiveSession(res.session)
          activeSessionIdRef.current = res.session.id
          setActiveSessionHostId('local')
          activeSessionHostIdRef.current = 'local'
          setSelectedHostId('local')
          setRunningSessionIds((prev) => {
            const next = new Set(prev)
            if (res.running) next.add(sessionId)
            else next.delete(sessionId)
            return next
          })
          setSelectedAgentId(res.session.agentId)
          if (res.session.modelId) setSelectedModelId(res.session.modelId)
          setSelectedEffort(res.session.effort)
          setPermissionMode(res.session.permissionMode || 'confirm_writes')
          if (res.session.agentPermissionMode) {
            setAgentPermByAgent((prev) => ({ ...prev, [res.session!.agentId]: res.session!.agentPermissionMode! }))
          }
          if (res.session.projectId) setSelectedProjectId(res.session.projectId)
          navigate('session')
        }
      } catch (err) {
        if (reqSeq !== selectSessionSeqRef.current) return
        pushToast('error', t('打开会话失败', 'Failed to open session'), err instanceof Error ? err.message : String(err))
      }
    },
    [navigate, pushToast, syncPeerSubscription, t],
  )
  openSessionRef.current = (hostId: string, sessionId: string) => {
    try { window.focus() } catch {}
    if (hostId === 'local') void handleSelectAcpSession(sessionId)
    else void handleSelectPeerSession(hostId, sessionId)
  }

  // When hsocial edits its own UI, a Vite reload can interrupt a live view.
  // Restore only the thread identifier. Read current access and progress from
  // the host, and never re-submit a prompt or restore control of a window.
  const restoreView = useRef(true)
  useEffect(() => {
    if (!catalog) return
    const key = 'hsocial:resume-view'
    if (restoreView.current) {
      restoreView.current = false
      try {
        const raw = sessionStorage.getItem(key)
        sessionStorage.removeItem(key)
        const target = raw && JSON.parse(raw)
        if (target && typeof target.hostId === 'string' && typeof target.sessionId === 'string' &&
            !selectSessionSeqRef.current && activeTab === 'new-session') {
          if (target.hostId === 'local') void handleSelectAcpSession(target.sessionId)
          else void handleSelectPeerSession(target.hostId, target.sessionId)
        }
      } catch {}
    }
    const remember = () => {
      try {
        if (activeTab === 'session' && activeSessionIdRef.current) {
          sessionStorage.setItem(key, JSON.stringify({ hostId: activeSessionHostIdRef.current, sessionId: activeSessionIdRef.current }))
        } else sessionStorage.removeItem(key)
      } catch {}
    }
    window.addEventListener('pagehide', remember)
    return () => window.removeEventListener('pagehide', remember)
  }, [activeTab, catalog, handleSelectAcpSession, handleSelectPeerSession])

  const handleDeleteAcpSession = useCallback(
    async (sessionId: string) => {
      try {
        await rpc('acp.deleteSession', { sessionId })
        try { sessionStorage.removeItem(draftKey('local', 'session', sessionId)) } catch {}
        const listRes = await rpc<{ sessions: AcpSessionSummary[]; activeSessionIds: string[] }>('acp.sessions')
        const nextList = listRes.sessions ?? []
        setAcpSessions(nextList)
        setRunningSessionIds(new Set(listRes.activeSessionIds ?? []))
        if (activeSession?.id === sessionId) {
          const fallback = nextList.find((s) => !s.archived && !botSessionIds.has(s.id))
          if (fallback) await handleSelectAcpSession(fallback.id)
          else openNewSessionStage()
        }
      } catch (err) {
        pushToast('error', t('删除会话失败', 'Failed to delete session'), err instanceof Error ? err.message : String(err))
        await refreshAcpSessionsList()
      }
    },
    [activeSession?.id, botSessionIds, handleSelectAcpSession, openNewSessionStage, pushToast, refreshAcpSessionsList, t],
  )

  // One-time migration of legacy localStorage pins into backend session storage.
  const migratedPinsRef = useRef(false)
  useEffect(() => {
    if (migratedPinsRef.current || acpSessions.length === 0) return
    if (localStorage.getItem('hsocial-pins-migrated-v1') === '1') {
      migratedPinsRef.current = true
      return
    }
    migratedPinsRef.current = true
    try {
      const saved = JSON.parse(localStorage.getItem('hsocial-pins') || '[]')
      const localPinIds = Array.isArray(saved)
        ? saved
            .filter((k): k is string => typeof k === 'string' && k.startsWith('local:'))
            .map((k) => k.slice('local:'.length))
        : []
      const toMigrate = localPinIds.filter((id) => {
        const match = acpSessions.find((s) => s.id === id)
        return Boolean(match && !match.pinned && !match.archived)
      })
      localStorage.setItem('hsocial-pins-migrated-v1', '1')
      if (toMigrate.length > 0) {
        void Promise.allSettled(toMigrate.map((sessionId) => rpc('acp.updateSession', { sessionId, pinned: true }))).then(() => {
          void refreshAcpSessionsList()
        })
      }
    } catch {}
  }, [acpSessions, refreshAcpSessionsList])

  const handleRenameSession = useCallback(
    (sessionId: string, title: string, hostOverride?: string) => {
      const hostId = hostOverride ?? activeSessionHostIdRef.current
      if (hostId !== 'local') {
        void rpc<{ session: AcpSessionDetail }>('peers.updateSession', { hostId, sessionId, title })
          .then((r) => {
            if (activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sessionId && r?.session) {
              setActiveSession(r.session)
            }
            void refreshPeerSessions(hostId)
          })
          .catch(() => {})
        return
      }
      void rpc<{ session: AcpSessionDetail }>('acp.updateSession', { sessionId, title })
        .then((r) => {
          if (activeSession?.id === sessionId) setActiveSession(r.session)
          void refreshAcpSessionsList()
        })
        .catch(() => {})
    },
    [activeSession?.id, refreshAcpSessionsList, refreshPeerSessions],
  )

  const handleTogglePinSession = useCallback(
    (hostId: string, sessionId: string, pinned: boolean) => {
      const patchSummary = (list: AcpSessionSummary[]) =>
        list.map((item) =>
          item.id === sessionId
            ? { ...item, pinned, ...(pinned ? { archived: false, archivedAt: null } : {}) }
            : item,
        )
      if (hostId !== 'local') {
        setPeerSessionsByHost((prev) => ({ ...prev, [hostId]: patchSummary(prev[hostId] ?? []) }))
        void rpc<{ session: AcpSessionDetail }>('peers.updateSession', { hostId, sessionId, pinned })
          .then((r) => {
            if (activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sessionId && r?.session) {
              setActiveSession(r.session)
            }
            void refreshPeerSessions(hostId)
          })
          .catch((err) => {
            pushToast('error', t('更新置顶状态失败', 'Failed to update pin'), err instanceof Error ? err.message : String(err))
            void refreshPeerSessions(hostId)
          })
        return
      }
      setAcpSessions(patchSummary)
      void rpc<{ session: AcpSessionDetail }>('acp.updateSession', { sessionId, pinned })
        .then((r) => {
          if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === sessionId && r?.session) {
            setActiveSession(r.session)
          }
          void refreshAcpSessionsList()
        })
        .catch((err) => {
          pushToast('error', t('更新置顶状态失败', 'Failed to update pin'), err instanceof Error ? err.message : String(err))
          void refreshAcpSessionsList()
        })
    },
    [pushToast, refreshAcpSessionsList, refreshPeerSessions, t],
  )

  const handleToggleArchiveSession = useCallback(
    (hostId: string, sessionId: string, archived: boolean) => {
      const nowIso = new Date().toISOString()
      const patchSummary = (list: AcpSessionSummary[]) =>
        list.map((item) =>
          item.id === sessionId
            ? {
                ...item,
                archived,
                archivedAt: archived ? nowIso : null,
                ...(archived ? { pinned: false } : {}),
              }
            : item,
        )
      if (hostId !== 'local') {
        setPeerSessionsByHost((prev) => ({ ...prev, [hostId]: patchSummary(prev[hostId] ?? []) }))
        void rpc<{ session: AcpSessionDetail }>('peers.updateSession', { hostId, sessionId, archived })
          .then((r) => {
            if (activeSessionHostIdRef.current === hostId && activeSessionIdRef.current === sessionId && r?.session) {
              setActiveSession(r.session)
            }
            void refreshPeerSessions(hostId)
            pushToast(
              'success',
              archived ? t('已归档会话', 'Session archived') : t('已移回活跃列表', 'Session restored'),
              archived ? t('随时可切到「归档」标签找回', 'Find it anytime under Archived') : undefined,
            )
          })
          .catch((err) => {
            pushToast('error', t('更新归档状态失败', 'Failed to update archive'), err instanceof Error ? err.message : String(err))
            void refreshPeerSessions(hostId)
          })
        return
      }
      setAcpSessions(patchSummary)
      void rpc<{ session: AcpSessionDetail }>('acp.updateSession', { sessionId, archived })
        .then((r) => {
          if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === sessionId && r?.session) {
            setActiveSession(r.session)
          }
          void refreshAcpSessionsList()
          pushToast(
            'success',
            archived ? t('已归档会话', 'Session archived') : t('已移回活跃列表', 'Session restored'),
            archived ? t('随时可切到「归档」标签找回', 'Find it anytime under Archived') : undefined,
          )
        })
        .catch((err) => {
          pushToast('error', t('更新归档状态失败', 'Failed to update archive'), err instanceof Error ? err.message : String(err))
          void refreshAcpSessionsList()
        })
    },
    [pushToast, refreshAcpSessionsList, refreshPeerSessions, t],
  )

  const handleArchiveSessions = useCallback(
    (
      hostId: string,
      opts: { olderThanDays?: number; projectId?: string | null; keepRecent?: number; keepRecentPerProject?: number },
    ) => {
      const call: Promise<{ count: number; sessions?: AcpSessionSummary[] }> =
        hostId === 'local'
          ? rpc<{ count: number; sessions?: AcpSessionSummary[] }>('acp.archiveSessions', opts)
          : rpc<{ count: number }>('peers.archiveSessions', { hostId, ...opts })
      void call
        .then((res) => {
          const count = Number(res?.count || 0)
          if (hostId === 'local') {
            if (Array.isArray(res?.sessions)) {
              setAcpSessions(res.sessions)
            } else {
              void refreshAcpSessionsList()
            }
          } else {
            void refreshPeerSessions(hostId)
          }
          if (count > 0) {
            pushToast(
              'success',
              t(`已收纳 ${count} 个旧会话到归档`, `Archived ${count} older session(s)`),
              t('已自动保留置顶、运行中与待确认会话，随时可在「归档」查阅', 'Pinned, running & pending sessions were kept; view archived anytime'),
            )
          } else {
            pushToast('info', t('没有可收纳的空闲旧会话', 'No older idle sessions to archive'))
          }
        })
        .catch((err) => {
          pushToast('error', t('批量归档失败', 'Batch archive failed'), err instanceof Error ? err.message : String(err))
        })
    },
    [pushToast, refreshAcpSessionsList, refreshPeerSessions, t],
  )

  // "为这个会话选择文件夹" in the right panel: link a local project to an existing general session.
  const handleBindSessionProject = useCallback(
    (sessionId: string, projectId: string) => {
      void rpc<{ session: AcpSessionDetail }>('acp.updateSession', { sessionId, projectId })
        .then((r) => {
          if (activeSessionHostIdRef.current === 'local' && activeSessionIdRef.current === sessionId && r?.session) {
            setActiveSession(r.session)
          }
          if (r?.session?.projectId) setSelectedProjectId(r.session.projectId)
          void refreshAcpSessionsList()
          pushToast('success', t('已为会话绑定项目', 'Project linked to session'), r?.session?.projectName || undefined)
        })
        .catch((err) => {
          pushToast('error', t('绑定项目失败', 'Could not link project'), err instanceof Error ? err.message : String(err))
        })
    },
    [refreshAcpSessionsList, pushToast, t],
  )

  const applySessionUpdate = useCallback((host: string, session: AcpSessionDetail | null) => {
    if (session && activeSessionHostIdRef.current === host && activeSessionIdRef.current === session.id) setActiveSession(session)
  }, [])

  const handleSelectAgentModel = useCallback(
    (agentId: string, modelId: string, effort?: string | null) => {
      const hostId = activeTab === 'session' && activeSession ? activeSessionHostId : selectedHostId
      if (hostId !== 'local') {
        const list = peerAgentsByHost[hostId] ?? []
        const ag = list.find((a) => a.id === agentId)
        const resolvedModel = modelId || ag?.defaultModel || ag?.models[0]?.id || ''
        const effInfo = getModelEffortInfo(ag, resolvedModel)
        const curEffort = peerAgentPrefByHost[hostId]?.effort ?? null
        const resolvedEffort =
          effInfo.efforts.length === 0
            ? null
            : effort !== undefined && effort !== null && effInfo.efforts.includes(effort)
              ? effort
              : curEffort && effInfo.efforts.includes(curEffort)
                ? curEffort
                : effInfo.defaultEffort
        setPeerAgentPrefByHost((prev) => ({ ...prev, [hostId]: { agentId, modelId: resolvedModel, effort: resolvedEffort } }))
        if (activeTab === 'session' && activeSession) {
          void rpc<{ session: AcpSessionDetail }>('peers.updateSession', {
            hostId,
            sessionId: activeSession.id,
            agentId,
            modelId: resolvedModel,
            effort: resolvedEffort,
          }).then((r) => { applySessionUpdate(hostId, r.session) })
            .catch((e) => pushToast('error', t('无法切换智能体', 'Cannot switch agent'), e.message))
        }
        return
      }

      const ag = acpAgents.find((a) => a.id === agentId)
      const resolvedModel = modelId || ag?.defaultModel || ag?.models[0]?.id || ''
      const effInfo = getModelEffortInfo(ag, resolvedModel)
      const resolvedEffort =
        effInfo.efforts.length === 0
          ? null
          : effort !== undefined && effort !== null && effInfo.efforts.includes(effort)
            ? effort
            : selectedEffort && effInfo.efforts.includes(selectedEffort)
              ? selectedEffort
              : effInfo.defaultEffort

      setSelectedAgentId(agentId)
      setSelectedModelId(resolvedModel)
      setSelectedEffort(resolvedEffort)
      const mappedPerm = resolveAgentPermissionOption(agentId, agentPermByAgent[agentId], activeSession?.permissionMode ?? permissionMode)
      setPermissionMode(mappedPerm.tier)
      setAgentPermByAgent((prev) => (prev[agentId] === mappedPerm.id ? prev : { ...prev, [agentId]: mappedPerm.id }))

      if (activeTab === 'session' && activeSession) {
        const switchingAgentWithContext = activeSession.agentId !== agentId && (activeSession.entries?.length ?? 0) > 0
        // Single-frame optimistic update prevents two-step re-render flicker on Agent switch
        setActiveSession((prev) =>
          prev && prev.id === activeSession.id
            ? {
                ...prev,
                agentId,
                modelId: resolvedModel,
                effort: resolvedEffort,
                permissionMode: mappedPerm.tier,
                agentPermissionMode: mappedPerm.id,
              }
            : prev,
        )
        void rpc<{ session: AcpSessionDetail }>('acp.updateSession', {
          sessionId: activeSession.id,
          agentId,
          modelId: resolvedModel,
          effort: resolvedEffort,
          permissionMode: mappedPerm.tier,
          agentPermissionMode: mappedPerm.id,
        })
          .then((r) => {
            applySessionUpdate('local', r.session)
            if (switchingAgentWithContext) {
              pushToast('info', t(`已切换至 ${ag?.name || agentId}（已继承上下文）`, `Switched to ${ag?.name || agentId} (context linked)`))
            }
          })
          .catch((e) => pushToast('error', t('无法切换智能体', 'Cannot switch agent'), e.message))
      }
    },
    [acpAgents, selectedEffort, permissionMode, agentPermByAgent, activeTab, activeSession, activeSessionHostId, selectedHostId, peerAgentsByHost, peerAgentPrefByHost, pushToast, t],
  )

  const handleChangeEffort = useCallback(
    (effort: string | null) => {
      const hostId = activeTab === 'session' && activeSession ? activeSessionHostId : selectedHostId
      if (hostId !== 'local') {
        setPeerAgentPrefByHost((prev) => ({
          ...prev,
          [hostId]: {
            agentId: prev[hostId]?.agentId || activeSession?.agentId || 'codex',
            modelId: prev[hostId]?.modelId || activeSession?.modelId || '',
            effort,
          },
        }))
        if (activeTab === 'session' && activeSession) {
          void rpc<{ session: AcpSessionDetail }>('peers.updateSession', { hostId, sessionId: activeSession.id, effort })
            .then((r) => { applySessionUpdate(hostId, r.session) })
            .catch(() => {})
        }
        return
      }
      setSelectedEffort(effort)
      if (activeTab === 'session' && activeSession) {
        void rpc<{ session: AcpSessionDetail }>('acp.updateSession', { sessionId: activeSession.id, effort })
          .then((r) => applySessionUpdate('local', r.session))
          .catch(() => {})
      }
    },
    [activeTab, activeSession, activeSessionHostId, selectedHostId],
  )

  const handleChangeFastMode = useCallback(
    (fastMode: boolean) => {
      const hostId = activeTab === 'session' && activeSession ? activeSessionHostId : selectedHostId
      setSelectedFastMode(fastMode)
      if (activeTab === 'session' && activeSession) {
        if (hostId !== 'local') {
          void rpc<{ session: AcpSessionDetail }>('peers.updateSession', { hostId, sessionId: activeSession.id, fastMode })
            .then((r) => applySessionUpdate(hostId, r.session))
            .catch(() => {})
        } else {
          void rpc<{ session: AcpSessionDetail }>('acp.updateSession', { sessionId: activeSession.id, fastMode })
            .then((r) => applySessionUpdate('local', r.session))
            .catch(() => {})
        }
      }
    },
    [activeTab, activeSession, activeSessionHostId, selectedHostId],
  )

  const handleChangePermissionMode = useCallback(
    (mode: AcpPermissionMode, nativeModeId?: string) => {
      const remoteHost = activeTab === 'session' && activeSession ? activeSessionHostId : selectedHostId
      if (remoteHost !== 'local') {
        const ceiling = remotePeers.find((p) => p.hostId === remoteHost)?.grant ?? 'readonly'
        const tier = limitPermission(mode, ceiling)
        if (activeTab === 'session' && activeSession) {
          void rpc<{ session: AcpSessionDetail }>('peers.updateSession', {
            hostId: remoteHost, sessionId: activeSession.id, permissionMode: tier,
          }).then((r) => {
            if (activeSessionHostIdRef.current === remoteHost && activeSessionIdRef.current === activeSession.id) {
              applySessionUpdate(remoteHost, r.session)
            }
          }).catch((e) => pushToast('error', t('无法更改权限', 'Cannot change permission'), e.message))
        } else setPeerPermissions((prev) => ({ ...prev, [remoteHost]: tier }))
        return
      }
      const effectiveAgentId = activeTab === 'session' && activeSession ? activeSession.agentId : selectedAgentId
      const resolvedNative = resolveAgentPermissionOption(effectiveAgentId, nativeModeId, mode)
      setPermissionMode(resolvedNative.tier)
      setAgentPermByAgent((prev) => ({ ...prev, [effectiveAgentId]: resolvedNative.id }))
      if (activeTab === 'session' && activeSession) {
        void rpc<{ session: AcpSessionDetail }>('acp.updateSession', {
          sessionId: activeSession.id,
          permissionMode: resolvedNative.tier,
          agentPermissionMode: resolvedNative.id,
        }).then((r) => applySessionUpdate('local', r.session))
          .catch((e) => pushToast('error', t('无法更改权限', 'Cannot change permission'), e.message))
      }
    },
    [activeTab, activeSession, selectedAgentId, activeSessionHostId, selectedHostId, remotePeers, pushToast, t],
  )

  const handleCancelPrompt = useCallback(() => {
    if (!activeSession) return
    const hostId = activeSessionHostIdRef.current
    if (hostId !== 'local') {
      void rpc('peers.cancel', { hostId, sessionId: activeSession.id })
        .then(() => {
          setPeerRunningIdsByHost((prev) => ({ ...prev, [hostId]: (prev[hostId] ?? []).filter((id) => id !== activeSession.id) }))
        })
        .catch(() => {})
      return
    }
    void rpc('acp.cancel', { sessionId: activeSession.id })
      .then(() => {
        setRunningSessionIds((prev) => {
          const next = new Set(prev)
          next.delete(activeSession.id)
          return next
        })
      })
      .catch(() => {})
  }, [activeSession])

  const handleCompactContext = useCallback(async () => {
    if (!activeSession || activeSessionHostId !== 'local' || compactingContext) return
    setCompactingContext(true)
    try {
      const res = await rpc<{ session: AcpSessionDetail; compacted: boolean; removedCount: number }>('acp.compactSession', {
        sessionId: activeSession.id,
      })
      if (res.session) applySessionUpdate('local', res.session)
      if (res.compacted) {
        pushToast(
          'success',
          t(`已归档压缩 ${res.removedCount} 条历史上下文`, `Compacted ${res.removedCount} older entries`),
          t('前序原文保留在顶部折叠区可随时查阅，新对话将从精简摘要继续', 'Original turns stay expandable in the archive fold; next turn uses the compact summary'),
        )
      } else {
        pushToast('info', t('当前对话轮次较少，暂无需压缩', 'Context is already compact'))
      }
    } catch (err) {
      pushToast('error', t('压缩上下文失败', 'Failed to compact context'), err instanceof Error ? err.message : String(err))
    } finally {
      setCompactingContext(false)
    }
  }, [activeSession, activeSessionHostId, compactingContext, pushToast, t])

  const handleRespondPermission = useCallback(
    (permissionId: string, decision: 'allow_once' | 'allow_always' | 'reject') => {
      const hostId = activeSessionHostIdRef.current
      const sid = activeSessionIdRef.current
      if (!sid) return
      const remote = hostId !== 'local'
      void rpc<{ ok: boolean }>(remote ? 'peers.permission' : 'acp.permission', {
        ...(remote && { hostId }), sessionId: sid, permissionId, decision,
      }).then(({ ok }) => {
        if (!ok) pushToast('info', t('审批已处理或已过期', 'Approval already handled or expired'))
      }).catch((err) => {
        pushToast('error', t('审批失败', 'Approval failed'), err instanceof Error ? err.message : String(err))
      })
    },
    [pushToast, t],
  )

  const handleAnswerQuestion = useCallback(
    (questionId: string, action: 'accept' | 'decline' | 'cancel', answers?: Record<string, unknown>) => {
      const hostId = activeSessionHostIdRef.current
      const sid = activeSessionIdRef.current
      if (!sid) return
      const remote = hostId !== 'local'
      void rpc<{ ok: boolean }>(remote ? 'peers.answerQuestion' : 'acp.answerQuestion', {
        ...(remote && { hostId }),
        sessionId: sid,
        questionId,
        action,
        answers: answers || {},
      }).then(({ ok }) => {
        if (!ok) pushToast('info', t('该选择已处理或已过期', 'Question already handled or expired'))
      }).catch((err) => {
        pushToast('error', t('提交选择失败', 'Failed to submit choice'), err instanceof Error ? err.message : String(err))
      })
    },
    [pushToast, t],
  )

  const handleDelegateSubAgent = useCallback(
    async (payload: DelegateSubAgentPayload) => {
      const copies = Math.max(1, Math.min(3, Math.floor(payload.copies || 1)))
      let firstCreated: AcpSessionDetail | null = null
      for (let i = 0; i < copies; i++) {
        const suffix = copies > 1 ? ` #${i + 1}` : ''
        const res = await rpc<{ session: AcpSessionDetail; sessions?: AcpSessionSummary[] }>('acp.delegateSession', {
          parentSessionId: payload.parentSessionId,
          agentId: payload.agentId,
          modelId: payload.modelId,
          effort: payload.effort,
          delegateRole: payload.delegateRole ? `${payload.delegateRole}${suffix}` : copies > 1 ? `副本${suffix}` : undefined,
          title: `${payload.title || '子 Agent 协作'}${suffix}`,
          prompt: payload.prompt,
        })
        if (!firstCreated && res.session) firstCreated = res.session
        if (res.sessions) setAcpSessions(res.sessions)
        if (res.session?.id) setRunningSessionIds((prev) => new Set(prev).add(res.session.id))
      }
      if (copies === 1 && firstCreated) {
        setActiveSession(firstCreated)
        navigate('session')
        pushToast('success', t('已派生子 Agent 会话并开始执行', 'Sub-agent session started'), firstCreated.title)
      } else {
        pushToast('success', t(`已并行派生 ${copies} 个子 Agent 会话`, `Spawned ${copies} parallel sub-agent sessions`))
      }
    },
    [navigate, pushToast, t],
  )

  const handleReportToParentSession = useCallback(
    async (parentSessionId: string, summaryText: string) => {
      await handleSelectAcpSession(parentSessionId)
      await rpc('acp.prompt', { sessionId: parentSessionId, text: summaryText })
      setRunningSessionIds((prev) => new Set(prev).add(parentSessionId))
      pushToast('success', t('已将子 Agent 结论汇入父会话', 'Reported summary back to parent session'))
    },
    [handleSelectAcpSession, pushToast, t],
  )

  async function handleConfirmAccept() {
    if (!confirmReq || confirmBusy) return
    const acceptedRequest = confirmReq
    setConfirmBusy(true)
    try {
      await acceptedRequest.onConfirm()
      setConfirmReq((current) => (current === acceptedRequest ? null : current))
    } catch (err) {
      pushToast('error', t('操作失败', 'Action failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setConfirmBusy(false)
    }
  }

  const platforms = catalog?.platforms ?? []
  const isCompactSidebar = viewportWidth < 940
  const showRightToolRail = activeTab === 'session' || activeTab === 'new-session' || activeTab === 'bots'
  const showSidePanel = sidePanelOpen && (activeTab === 'session' || activeTab === 'new-session' || (activeTab === 'bots' && (sidePanelTab === 'preview' || (sidePanelTab === 'browser' && !!toolSession))) || (activeTab === 'schedules' && sidePanelTab === 'preview'))
  const panelHostId = composingNew ? selectedHostId : activeTab === 'session' ? activeSessionHostId
    : (activeTab === 'bots' || activeTab === 'schedules') ? botPreviewHostId : 'local'
  const panelPeer = remotePeers.find((p) => p.hostId === panelHostId)
  const panelCeiling = panelHostId === 'local' ? 'full' : panelPeer?.grant ?? 'readonly'
  const activeProjectIdForPanel = composingNew ? executionProjectId : activeTab === 'session' ? activeSession?.projectId ?? null : null
  // Fixed tool slots: availability depends on the host the session runs on, never on hiding icons.
  const panelAvailability = railToolAvailability({
    hostId: panelHostId,
    hostName: panelPeer?.name,
    headless: panelPeer?.headless,
    platform: panelHostId === 'local' ? catalog?.platform : panelPeer?.platform,
    canInspect: panelCeiling === 'full',
  }, t)
  const panelAgentName = activeTab === 'session' && activeSession
    ? acpAgents.find((a) => a.id === activeSession.agentId)?.name
    : undefined
  const effectivePanelTab: SidePanelTab = panelAvailability[railToolForTab(sidePanelTab)].available
    ? sidePanelTab
    : panelAvailability.code.available ? 'files' : 'preview'
  // The Code badge describes the project the panel follows, even while the panel is closed:
  // reset on switch, read the Git status once (and after branch switches). An open Code view
  // keeps it live through onGitChangedCount.
  const badgeProjectId = showRightToolRail && panelCeiling === 'full' ? activeProjectIdForPanel : null
  useEffect(() => {
    setSideChangedCount(0)
    if (!badgeProjectId) return
    let live = true
    const load = () =>
      void workspaceRpc<{ isGit?: boolean; changedFiles?: unknown[] }>(panelHostId, 'projects.gitStatus', { projectId: badgeProjectId })
        .then((st) => {
          if (live) setSideChangedCount(st?.isGit ? st.changedFiles?.length ?? 0 : 0)
        })
        .catch(() => {})
    load()
    const event = branchChangeEvent(panelHostId, badgeProjectId)
    window.addEventListener(event, load)
    return () => {
      live = false
      window.removeEventListener(event, load)
    }
  }, [panelHostId, badgeProjectId])
  const bindPanelProject = composingNew
    ? (pid: string) => selectExecutionProject(pid)
    : activeTab === 'session' && activeSession && activeSessionHostId === 'local'
      ? (pid: string) => handleBindSessionProject(activeSession.id, pid)
      : undefined
  const previewKey = activeTab === 'bots' ? `bot:${selectedBotId ?? ''}` : activeTab === 'schedules' ? `schedule:${botPreviewHostId}` : `${panelHostId}:${toolSession ?? 'new'}:${activeProjectIdForPanel ?? ''}`
  previewKeyRef.current = previewKey
  // A streaming session is replaced many times a second: keep the list's identity until it changes.
  const sessionArtifacts = activeTab === 'session' ? activeSession?.artifacts : undefined
  const artifactsStamp = toolSession && sessionArtifacts?.length
    ? `${toolSession}:${sessionArtifacts.length}:${sessionArtifacts[0].id}:${sessionArtifacts[0].updatedAt}` : ''
  const panelArtifacts = useMemo<PanelArtifact[]>(() => (artifactsStamp ? sessionArtifacts ?? [] : []).flatMap((a) => {
    const target = artifactTarget(a, toolSession!, panelCeiling === 'full')
    return target ? [{ ...a, target }] : []
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [artifactsStamp, panelCeiling])
  // New publications appear in the conversation. Leave the user's panel and file selection alone.
  const previewTarget = previewTargets[previewKey] ?? panelArtifacts[0]?.target ?? null
  useEffect(() => {
    if (activeTab !== 'bots') setBotPreviewHostId('local')
  }, [activeTab])
  useEffect(() => {
    if (activeTab === 'bots') {
      setPreviewTarget(null)
      setBotPreviewHostId('local')
      if (sidePanelTab === 'preview') setSidePanelOpen(false)
    }
  }, [activeTab, selectedBotId])

  if (bootError) {
    return (
      <div className="flex h-full w-full items-center justify-center p-6" style={{ background: 'var(--bg-sidebar)' }}>
        <div className="hs-sheet max-w-md space-y-3 p-6 text-center">
          <div className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('无法连接本地工作台引擎', 'Unable to connect to local workbench engine')}
          </div>
          <div className="font-mono-code text-[12px]" style={{ color: 'var(--danger)' }}>
            {bootError}
          </div>
          <button type="button" onClick={() => void loadBoot()} className="hs-btn-primary h-8.5 px-4 text-[12.5px]">
            {t('重新连接', 'Retry')}
          </button>
        </div>
      </div>
    )
  }

  if (!catalog) {
    return (
      <div className="flex h-full w-full items-center justify-center" style={{ background: 'var(--bg-sidebar)' }}>
        <div className="flex items-center gap-2.5 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
          <span
            className="flex h-6 w-6 items-center justify-center rounded-[7px] text-[12px] font-bold text-white"
            style={{ background: 'linear-gradient(180deg, #3b4552, #181e26)' }}
          >
            h
          </span>
          <span>{t('正在启动工作台…', 'Starting workbench…')}</span>
        </div>
      </div>
    )
  }

  const settingsProps = {
    updater,
    platforms,
    agents: acpAgents,
    onRefreshAgents: () => refreshAcpAgents(true),
    onRefreshPeerAgents: (hostId: string) => void refreshPeerAgents(hostId, true),
    agentSettings,
    checkingAgentUpdates,
    onCheckAgentUpdates: handleCheckAgentUpdates,
    onInstallAgent: handleInstallAgent,
    onOneClickSetupAgents: handleOneClickSetupAgents,
    onUpdateAgent: handleUpdateAgent,
    onCancelAgentJob: handleCancelAgentJob,
    onUpdateAgentSettings: handleUpdateAgentSettings,
    onOpenOnboarding: () => setOnboardingOpen(true),
    onOpenDevices: () => {
      setSettingsModalOpen(false)
      navigate('mobile')
    },
    onOpenUsage: () => {
      setSettingsModalOpen(false)
      navigate('usage')
    },
    onOpenMobileBots: () => {
      setSettingsModalOpen(false)
      navigate('bots')
    },
    onOpenAccounts: () => {
      setSettingsModalOpen(false)
      setAccountsModal({ open: true, platformId: null })
    },
    onOpenFeedback: openFeedback,
    sidebarAutoHide: !sidebarPinned,
    onToggleSidebarAutoHide: (autoHide: boolean) => {
      setSidebarPinned(!autoHide)
      if (autoHide) setSidebarCollapsed(true)
    },
    onTestDynamicIsland: handleTestDynamicIsland,
    doctorChecks,
    homePath: '',
    onDoctorUpdated: setDoctorChecks,
    onRequestConfirm: setConfirmReq,
    onToast: pushToast,
    themeMode,
    onChangeThemeMode: setThemeMode,
    localPlatform: catalog.platform,
    remotePeers,
    version: catalog.version || '0.5.0',
    notifySettings,
    onChangeNotifySettings: setNotifySettings,
    onTestNotification: handleTestNotification,
    onPreviewSound: handlePreviewSound,
  }

  return (
    <>
      <div
        className="relative flex h-full w-full overflow-hidden"
        style={{ background: 'var(--bg-sidebar)' }}
      >
        {!sidebarCollapsed && (!sidebarPinned || isCompactSidebar) && (
          <div
            className="fixed inset-0 z-25"
            style={{ background: isCompactSidebar ? 'var(--scrim)' : 'transparent' }}
            onClick={() => setSidebarCollapsed(true)}
          />
        )}

        <Sidebar
          updaterStatus={updater.status}
          updateNotice={<UpdateNotice updater={updater} running={runningSessionIds.size} />}
          onOpenUpdates={openUpdates}
          collapsed={sidebarCollapsed}
          pinned={sidebarPinned}
          onTogglePin={() => setSidebarPinned((v) => !v)}
          isOverlay={isCompactSidebar}
          onCloseOverlay={() => setSidebarCollapsed(true)}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          activePanel={activeSidebarPanel}
          onSelectPanel={setActiveSidebarPanel}
          canBack={navigation.index > 0}
          canForward={navigation.index < navigation.stack.length - 1}
          onBack={() => moveHistory(-1)}
          onForward={() => moveHistory(1)}
          activeTab={activeTab}
          onSelectTab={navigate}
          localPlatform={catalog.platform}
          acpSessions={visibleAcpSessions}
          activeSessionId={activeSession?.id ?? null}
          activeSessionHostId={activeSessionHostId}
          selectedHostId={selectedHostId}
          onSelectHost={handleSelectComposerHost}
          runningSessionIds={runningSessionIds}
          remotePeers={remotePeers}
          needsYouItems={needsYouItems}
          peerSessionsByHost={peerSessionsByHost}
          peerRunningIdsByHost={peerRunningIdsByHost}
          onSelectAcpSession={(sid) => void handleSelectAcpSession(sid)}
          onSelectPeerSession={(hid, sid) => void handleSelectPeerSession(hid, sid)}
          onNewAcpSession={(targetHostId, agent) => {
            openNewSessionStage(targetHostId)
            if (!targetHostId || !agent) return
            const modelId = agent.defaultModel || agent.models[0]?.id || ''
            const effort = getModelEffortInfo(agent, modelId).defaultEffort
            if (targetHostId === 'local') {
              setSelectedAgentId(agent.id)
              setSelectedModelId(modelId)
              setSelectedEffort(effort)
            } else setPeerAgentPrefByHost((prev) => ({ ...prev, [targetHostId]: { agentId: agent.id, modelId, effort } }))
          }}
          onDeleteAcpSession={(sid) => void handleDeleteAcpSession(sid)}
          onDeletePeerSession={(hid, sid) => void handleDeletePeerSession(hid, sid)}
          onRequestConfirm={setConfirmReq}
          onRenameSession={(hid, sid, title) => handleRenameSession(sid, title, hid)}
          onTogglePinSession={handleTogglePinSession}
          onToggleArchiveSession={handleToggleArchiveSession}
          onArchiveSessions={handleArchiveSessions}
          onExpandPeerHost={(hid) => {
            void refreshPeerSessions(hid)
            void refreshPeerAgents(hid, false)
          }}
          doctorChecks={doctorChecks}
          version={catalog.version || '0.5.0'}
          themeMode={themeMode}
          onCycleTheme={() => setThemeMode((c) => (c === 'light' ? 'dark' : c === 'dark' ? 'system' : 'light'))}
          onOpenSettings={() => setSettingsModalOpen(true)}
          onOpenFeedback={() => openFeedback({ kind: 'bug' })}
          onOpenOnboarding={() => setOnboardingOpen(true)}
          agentUpdatesCount={acpAgents.filter((a) => a.installed && a.supportsAutoUpdate && a.updateAvailable).length}
          scheduleActiveCount={scheduleActiveCount}
          scheduleAttentionCount={scheduleAttentionCount}
          todayTokens={todayTokens}
          onlinePeerCount={onlinePeerCount}
          projects={workbenchProjects}
          selectedProjectId={activeProjectIdForPanel}
          onStartProject={(hostId, pid) => {
            openNewSessionStage(hostId)
            if (hostId === 'local') setSelectedProjectId(pid)
            else setPeerProjects((prev) => ({ ...prev, [hostId]: pid }))
          }}
          onPickProjectFolder={async () => {
            if (await handlePickAndAddProject()) {
              openNewSessionStage('local')
              if (!sidebarPinned || isCompactSidebar) setSidebarCollapsed(true)
            }
          }}
        />

        {/* Inset Sheet Area */}
        <main
          ref={observeWorkspace}
          className={`relative @container/workspace flex min-w-0 flex-1 overflow-hidden py-2 pr-2 ${
            sidebarCollapsed || !sidebarPinned || isCompactSidebar ? 'pl-2' : 'pl-0'
          }`}
        >
          <section inert={compactPanel && showSidePanel} className="hs-sheet @container flex min-w-0 flex-1 flex-col overflow-hidden">
            <TopBar
              sidebarCollapsed={sidebarCollapsed || !sidebarPinned || isCompactSidebar}
              onExpandSidebar={() => {
                setActiveSidebarPanel('sessions')
                setSidebarCollapsed((v) => !v)
              }}
              canBack={navigation.index > 0}
              canForward={navigation.index < navigation.stack.length - 1}
              onBack={() => moveHistory(-1)}
              onForward={() => moveHistory(1)}
              activeTab={activeTab}
              activeSession={activeSession}
              activeSessionHost={
                activeSessionHostId !== 'local'
                  ? remotePeers.find((p) => p.hostId === activeSessionHostId) ?? null
                  : null
              }
              remotePeers={remotePeers}
              running={activeSessionRunning}
              telemetry={sessionTelemetry}
              memoryOpenSignal={memoryPopoverSeq}
              onOpenUsage={() => navigate('usage')}
              onOpenDiagnostics={() => {
                setSettingsStart({ hostId: 'local', section: 'updates' })
                setSettingsModalOpen(true)
              }}
              onCopyText={(txt, label) => void copyText(txt, label, pushToast)}
              onCompactContext={activeSessionHostId === 'local' ? handleCompactContext : undefined}
              compacting={compactingContext}
              onOpenTransfers={() => {
                setTransferModalHost(activeTab === 'session' ? activeSessionHostId : selectedHostId)
                setTransferModalOpen(true)
              }}
              activeTransferCount={activeTransferCount}
              agents={
                activeSessionHostId !== 'local'
                  ? peerAgentsByHost[activeSessionHostId] ?? []
                  : acpAgents
              }
              boardOpen={sidePanelOpen}
              onToggleBoard={showRightToolRail ? undefined : () => setSidePanelOpen((v) => !v)}
              onOpenProjectFiles={() => openSidePanel('files')}
              onRenameSession={handleRenameSession}
              onNewSession={() => openNewSessionStage()}
              onOpenOnboarding={() => setOnboardingOpen(true)}
            />

            {computer?.active && !(activeTab === 'session' && activeSession?.id === computer.active.session) && <div className="flex items-center justify-center gap-2 bg-[var(--fox-soft)] p-1.5 text-xs text-[var(--fox-ink)]">
              <span className="truncate">{computer.active.held ? t('已接管', 'Paused') : computer.active.whole ? t('正在控制这台电脑', 'Controlling this computer') : t('正在共享窗口', 'Sharing window')} · {computer.active.name}</span>
              <button
                className="shrink-0 font-semibold underline"
                onClick={() => {
                  const sid = computer.active?.session
                  if (sid) void handleSelectAcpSession(sid)
                  openSidePanel('computer')
                }}
              >
                {t('观看', 'Watch')}
              </button>
              <button className="shrink-0 font-semibold underline" onClick={() => void stopComputer().catch((err) => pushToast('error', String(err)))}>{t('停止控制', 'Stop')}</button>
            </div>}
            {viewers.length > 0 && <div role="status" className="flex items-center justify-center gap-2 bg-[var(--fox-soft)] p-1.5 text-xs text-[var(--fox-ink)]">
              <span className="truncate">{t(`「${viewers.map((v) => v.name).join('」「')}」正在远程操作这台电脑`, `${viewers.map((v) => v.name).join(', ')} is using this computer remotely`)}</span>
              <button className="shrink-0 font-semibold underline" onClick={() => void rpc('workspace.desktop', { action: 'end' }).catch(() => {})}>{t('断开', 'Disconnect')}</button>
            </div>}
            {unackCrash && (
              <div
                role="status"
                className="flex items-center justify-center gap-2.5 border-b px-3 py-1.5 text-[12px]"
                style={{ background: 'var(--bg-muted)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--danger)' }} />
                <span className="truncate">
                  {t(
                    `检测到上次运行发生异常（${unackCrash.layer} · ${unackCrash.title}），日志仅保存在本机`,
                    `Recovered from a previous error (${unackCrash.layer} · ${unackCrash.title}). Logs stay local.`,
                  )}
                </span>
                <button
                  type="button"
                  className="shrink-0 font-medium underline"
                  style={{ color: 'var(--fox-ink)' }}
                  onClick={() => {
                    const target = unackCrash
                    handleAckCrashNotice()
                    openFeedback({ kind: 'crash', crash: target })
                  }}
                >
                  {t('附带日志反馈', 'Report with log')}
                </button>
                <button
                  type="button"
                  className="shrink-0 opacity-70 hover:opacity-100"
                  onClick={handleAckCrashNotice}
                >
                  {t('知道了', 'Dismiss')}
                </button>
              </div>
            )}
            <div
              key={activeTab}
              className={`min-h-0 flex-1 ${
                activeTab === 'session' || activeTab === 'settings' || activeTab === 'bots'
                  ? 'overflow-hidden'
                  : 'overflow-y-auto'
              }`}
            >
              {composingNew && (() => {
                const isRemote = selectedHostId !== 'local'
                const effectiveAgents = isRemote ? peerAgentsByHost[selectedHostId] ?? [] : acpAgents
                const peerPref = isRemote ? peerAgentPrefByHost[selectedHostId] : undefined
                const recentList = (isRemote ? peerSessionsByHost[selectedHostId] ?? [] : visibleAcpSessions).filter((s) => !s.archived)
                const recentRunning = isRemote ? new Set(peerRunningIdsByHost[selectedHostId] ?? []) : runningSessionIds
                return (
                  <NewSessionView
                    agents={effectiveAgents}
                    selectedAgentId={isRemote ? peerPref?.agentId || effectiveAgents[0]?.id || 'codex' : selectedAgentId}
                    selectedModelId={isRemote ? peerPref?.modelId || effectiveAgents[0]?.defaultModel || '' : selectedModelId}
                    selectedEffort={isRemote ? (peerPref?.effort ?? null) : selectedEffort}
                    fastMode={selectedFastMode}
                    permissionMode={limitPermission(draftMode, selectedCeiling)}
                    agentPermissionMode={isRemote ? undefined : agentPermByAgent[selectedAgentId] ?? null}
                    running={activeSessionRunning}
                    draftPrompt={draftAcpPrompt}
                    onConsumeDraftPrompt={() => setDraftAcpPrompt(undefined)}
                    onSelectAgentModel={handleSelectAgentModel}
                    onChangeEffort={handleChangeEffort}
                    onChangeFastMode={handleChangeFastMode}
                    onOpenUsage={() => navigate('usage')}
                    onOpenAgentSettings={(hid, aid) => {
                      setSettingsStart({ hostId: hid, agentId: aid })
                      setSettingsModalOpen(true)
                    }}
                    onChangePermissionMode={handleChangePermissionMode}
                    onSendPrompt={(txt, attachments, clientRequestId) => handleSendAcpPrompt(txt, { attachments, clientRequestId })}
                    onCancelPrompt={handleCancelPrompt}
                    onRefreshAgents={(discover) =>
                      isRemote ? refreshPeerAgents(selectedHostId, true, discover) : refreshAcpAgents(true, discover)
                    }
                    onInstallAgent={isRemote ? undefined : (aid) => void handleInstallAgent(aid)}
                    onUpdateAgent={isRemote ? undefined : (aid) => void handleUpdateAgent(aid)}
                    onCancelAgentJob={isRemote ? undefined : (aid) => void handleCancelAgentJob(aid)}
                    onCopyInstallCmd={(cmd) => void copyText(cmd, t('已复制代理安装命令', 'Copied install command'), pushToast)}
                    onNavigate={navigate}
                    onOpenOnboarding={() => setOnboardingOpen(true)}
                    localPlatform={catalog.platform}
                    selectedHostId={selectedHostId}
                    onSelectHostId={handleSelectComposerHost}
                    remotePeers={remotePeers}
                    recentSessions={recentList}
                    recentRunningIds={recentRunning}
                    onOpenSession={(sid) =>
                      isRemote ? void handleSelectPeerSession(selectedHostId, sid) : void handleSelectAcpSession(sid)
                    }
                    projects={workbenchProjects}
                    selectedProjectId={executionProjectId}
                    onSelectProjectId={selectExecutionProject}
                    onPickProjectFolder={isRemote ? undefined : handlePickAndAddProject}
                    onDeleteProject={isRemote ? undefined : handleRemoveWorkbenchProject}
                    onPreviewFile={handlePreviewFile}
                  />
                )
              })()}

              {activeTab === 'session' && activeSession && (() => {
                const isRemote = activeSessionHostId !== 'local'
                const sessAgents = isRemote ? peerAgentsByHost[activeSessionHostId] ?? [] : acpAgents
                const sessList = isRemote ? peerSessionsByHost[activeSessionHostId] ?? [] : acpSessions
                const sessRunningSet = isRemote
                  ? new Set(peerRunningIdsByHost[activeSessionHostId] ?? [])
                  : runningSessionIds
                return (
                  <SessionView
                    key={activeSessionHostId}
                    session={activeSession}
                    artifacts={panelArtifacts}
                    onOpenPanel={openSidePanel}
                    allSessions={sessList}
                    runningSessionIds={sessRunningSet}
                    agents={sessAgents}
                    selectedAgentId={activeSession.agentId}
                    selectedModelId={activeSession.modelId}
                    selectedEffort={activeSession.effort ?? null}
                    permissionMode={limitPermission(activeSession.permissionMode, panelCeiling)}
                    permissionCeiling={panelCeiling}
                    executionHostId={activeSessionHostId}
                    deniedFolder={isRemote ? undefined : workbenchProjects.find((p) => p.id === activeSession.projectId)?.deniedFolder}
                    executionHostName={isRemote ? panelPeer?.name ?? t('设备不可用', 'Unavailable device') : t('本机', 'This device')}
                    executionOffline={isRemote && !panelPeer?.online}
                    agentPermissionMode={
                      isRemote
                        ? null
                        : activeSession.agentPermissionMode ?? agentPermByAgent[activeSession.agentId] ?? null
                    }
                    running={activeSessionRunning}
                    draftPrompt={draftAcpPrompt}
                    onConsumeDraftPrompt={() => setDraftAcpPrompt(undefined)}
                    snapshot={null}
                    onSelectSession={(sid) =>
                      isRemote ? void handleSelectPeerSession(activeSessionHostId, sid) : void handleSelectAcpSession(sid)
                    }
                    onDelegateSubAgent={isRemote ? undefined : handleDelegateSubAgent}
                    onReportToParentSession={isRemote ? undefined : handleReportToParentSession}
                    onSelectAgentModel={handleSelectAgentModel}
                    onChangeEffort={handleChangeEffort}
                    onChangeFastMode={handleChangeFastMode}
                    onOpenUsage={() => navigate('usage')}
                    onOpenAgentSettings={(hid, aid) => {
                      setSettingsStart({ hostId: hid, agentId: aid })
                      setSettingsModalOpen(true)
                    }}
                    onChangePermissionMode={handleChangePermissionMode}
                    onSendPrompt={(txt, attachments, clientRequestId) => handleSendAcpPrompt(txt, { attachments, clientRequestId })}
                    onCancelPrompt={handleCancelPrompt}
                    onRemoveQueuedPrompt={(queueId) => {
                      if (!activeSession) return
                      if (isRemote) {
                        void rpc('peers.dequeue', { hostId: activeSessionHostId, sessionId: activeSession.id, queueId }).catch(() => {})
                      } else {
                        void rpc('acp.dequeue', { sessionId: activeSession.id, queueId }).catch(() => {})
                      }
                    }}
                    onRespondPermission={handleRespondPermission}
                    onAnswerQuestion={handleAnswerQuestion}
                    onInspectDatasetInBoard={() => {}}
                    onOpenTerminal={localTools ? showTerminal : undefined}
                    onRunCommand={localTools ? async (command) => {
                      try {
                        const { id } = await rpc<{ id: string }>('workspace.terminal', {
                          action: 'run', projectId: activeProjectIdForPanel, sessionId: toolSession, command,
                        })
                        showTerminal(id)
                        return true
                      } catch (err) {
                        pushToast('error', t('无法运行命令', 'Cannot run command'), err instanceof Error ? err.message : String(err))
                        return false
                      }
                    } : undefined}
                    onPreviewFile={handlePreviewFile}
                    onRefreshAgents={(discover) =>
                      isRemote ? refreshPeerAgents(activeSessionHostId, true, discover) : refreshAcpAgents(true, discover)
                    }
                    onInstallAgent={isRemote ? undefined : (aid) => void handleInstallAgent(aid)}
                    onUpdateAgent={isRemote ? undefined : (aid) => void handleUpdateAgent(aid)}
                    onCancelAgentJob={isRemote ? undefined : (aid) => void handleCancelAgentJob(aid)}
                    onCopyInstallCmd={(cmd) => void copyText(cmd, t('已复制代理安装命令', 'Copied install command'), pushToast)}
                    onCopyText={(txt, label) => void copyText(txt, label, pushToast)}
                    onCompactContext={isRemote ? undefined : handleCompactContext}
                    compacting={compactingContext}
                    telemetry={sessionTelemetry}
                  />
                )
              })()}

              {activeTab === 'projects' && (
                <ProjectsView
                  agents={acpAgents}
                  onStartProjectSession={(proj) => {
                    openNewSessionStage('local')
                    setSelectedProjectId(proj.id)
                    const agentId = proj.defaultAgentId || selectedAgentId
                    if (agentId !== selectedAgentId) {
                      const agent = acpAgents.find((a) => a.id === agentId)
                      const model = agent?.defaultModel || agent?.models[0]?.id || ''
                      setSelectedAgentId(agentId)
                      setSelectedModelId(model)
                      setSelectedEffort(getModelEffortInfo(agent, model).defaultEffort)
                    }
                    const mode = resolveAgentPermissionOption(agentId, agentPermByAgent[agentId], proj.defaultPermission || 'confirm_writes')
                    setPermissionMode(mode.tier)
                    setAgentPermByAgent((prev) => ({ ...prev, [agentId]: mode.id }))
                  }}
                  onRequestConfirm={setConfirmReq}
                  onToast={pushToast}
                />
              )}

              {activeTab === 'artifacts' && (
                <ArtifactsView onOpenSession={(sid) => void handleSelectAcpSession(sid)} onToast={pushToast} />
              )}

              {activeTab === 'schedules' && (
                <SchedulesView
                  agents={acpAgents}
                  projects={workbenchProjects}
                  peers={remotePeers}
                  snapshots={schedulesByHost}
                  onSnapshotsChange={setSchedulesByHost}
                  initialSelectedKey={recentScheduleKey}
                  onOpenSession={(hid, sid) => {
                    if (hid === 'local') void handleSelectAcpSession(sid)
                    else void handleSelectPeerSession(hid, sid)
                  }}
                  onOpenFilePreview={(path, hostId = 'local', sessionId) => {
                    setBotPreviewHostId(hostId)
                    handlePreviewFile(path, sessionId)
                  }}
                  onRequestConfirm={setConfirmReq}
                  onToast={pushToast}
                />
              )}

              {activeTab === 'marketplace' && (
                <MarketplaceView
                  agents={acpAgents}
                  projects={workbenchProjects}
                  onOpenAccounts={(pid) => setAccountsModal({ open: true, platformId: pid ?? null })}
                  onToast={pushToast}
                />
              )}

              {activeTab === 'usage' && (
                <UsageView
                  agents={acpAgents}
                  peers={remotePeers}
                  onToast={pushToast}
                  onUsageLoaded={(snap) => setTodayTokens(snap.today?.totalTokens ?? 0)}
                  onOpenAgentSettings={(hostId, agentId) => {
                    setSettingsStart({ hostId, agentId })
                    setSettingsModalOpen(true)
                  }}
                  onProviderSwitched={(hostId) => {
                    if (hostId === 'local') void refreshAcpAgents(true)
                    else void refreshPeerAgents(hostId, true)
                  }}
                />
              )}

              {activeTab === 'bots' && (
                <BotsView
                  onSelectBot={setSelectedBotId}
                  onWatchSession={watchBotSession}
                  onWatchBrowser={watchBotBrowser}
                  browserInUse={!!toolActivity.browser}
                  peers={remotePeers}
                  onOpenAgentAccounts={(hostId, agentId) => {
                    setSettingsStart({ hostId, agentId })
                    setSettingsModalOpen(true)
                  }}
                  platforms={platforms}
                  onOpenRemoteSession={(hid, sid) => void handleSelectPeerSession(hid, sid)}
                  onOpenFilePreview={(path, hostId = 'local', sessionId) => {
                    setBotPreviewHostId(hostId)
                    handlePreviewFile(path, sessionId)
                  }}
                  onRequestConfirm={setConfirmReq}
                  onToast={pushToast}
                />
              )}

              {activeTab === 'mobile' && (
                <MobileView
                  onToast={pushToast}
                  onOpenDesktop={(hostId, name, platform) => setDesktopHost({ hostId, name, platform })}
                  onOpenAgentSettings={() => setSettingsModalOpen(true)}
                  onOpenRemoteSession={(hid, sid) => void handleSelectPeerSession(hid, sid)}
                  onNewRemoteSession={(hid) => openNewSessionStage(hid)}
                  onRequestConfirm={setConfirmReq}
                  onStartRemoteHealthCheck={(hostId) => {
                    const safeHostId = String(hostId || '').trim()
                    if (!/^[a-z2-7]{26}$/.test(safeHostId)) return
                    const prompt = isEn
                      ? `Inspect remote host_id=${safeHostId} in read-only mode: call list_agents(host="${safeHostId}") and list_sessions(host="${safeHostId}") and report a brief status summary.`
                      : `请以只读模式巡检远端节点 host_id=${safeHostId}：仅调用 list_agents(host="${safeHostId}") 与 list_sessions(host="${safeHostId}") 并汇总该节点状态。`
                    void handleSendAcpPrompt(prompt, { localStarter: true, overridePermissionMode: 'readonly' })
                  }}
                />
              )}

              {activeTab === 'settings' && <SettingsView {...settingsProps} />}
            </div>
          </section>

          {showSidePanel && compactPanel && (
            <div className="absolute inset-2 z-20 rounded-[12px] bg-[var(--scrim)]" onClick={() => setDrawerOpen(false)} />
          )}
          {showSidePanel && (
            <SidePanel
              key={`${panelHostId}:${activeProjectIdForPanel ?? ''}`}
              localProjects={workbenchProjects}
              availability={panelAvailability}
              overlay={compactPanel}
              hostId={panelHostId}
              hostName={panelPeer?.name}
              hostHeadless={panelPeer?.headless}
              canInspect={panelCeiling === 'full'}
              open={showSidePanel}
              sessionId={toolSession}
              agentSession={activeTab === 'session' ? activeSession : null}
              agentRunning={activeTab === 'session' && activeSessionRunning}
              focusTerminal={focusTerminal?.sessionId === toolSession ? focusTerminal : null}
              terminalFocusSeq={terminalFocus && terminalFocus.sessionId === toolSession ? terminalFocus.seq : 0}
              activeTab={effectivePanelTab}
              onChangeTab={setSidePanelTab}
              previewOnly={activeTab === 'bots' || activeTab === 'schedules'}
              onClose={() => setSidePanelOpen(false)}
              activeProjectId={activeProjectIdForPanel}
              inspectorFileRequest={inspectorFileRequest}
              onBindProject={bindPanelProject}
              bindProjectBlockedReason={
                !composingNew && activeSessionRunning
                  ? t('Agent 正在运行，本轮结束后才能绑定项目。', 'Wait for the current turn to finish before linking a project.')
                  : undefined
              }
              onPickFolder={panelHostId === 'local' ? handlePickAndAddProject : undefined}
              previewTarget={previewTarget}
              artifacts={panelArtifacts}
              onSelectPreviewTarget={setPreviewTarget}
              onPreviewProjectFile={handlePreviewFile}
              onGitChangedCount={setSideChangedCount}
              onTerminalCountChange={setSideTerminalCount}
              agentName={panelAgentName}
              onSuggestTask={setDraftAcpPrompt}
              activity={toolActivity}
              terminalSplit={terminalSplit}
              onUnpinTerminal={() => setTerminalSplit(false)}
              onToast={pushToast}
            />
          )}
          {showRightToolRail && (
            <RightToolRail
              open={showSidePanel}
              attached={showSidePanel && !compactPanel}
              activeTab={effectivePanelTab}
              availability={panelAvailability}
              activity={toolActivity}
              terminalSplit={terminalSplit}
              onToggleTerminalSplit={() => handleToggleTerminalSplit(effectivePanelTab)}
              previewOnly={activeTab === 'bots'}
              previewBrowser={Boolean(toolSession)}
              changedCount={activeProjectIdForPanel && panelAvailability.code.available ? sideChangedCount : 0}
              terminalCount={sideTerminalCount}
              hasPreviewTarget={Boolean(previewTarget)}
              onSelectTool={(tool) => toggleRightTool(tool, effectivePanelTab)}
            />
          )}
        </main>
      </div>

      {/* Centered Settings Modal (⌘,) */}
      {settingsModalOpen && !confirmReq && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          style={{ background: 'rgba(0, 0, 0, 0.28)' }}
          onClick={() => setSettingsModalOpen(false)}
        >
          <div
            className="h-[680px] max-h-[90vh] w-[960px] max-w-[95vw] overflow-hidden rounded-[18px] border"
            style={{ background: 'var(--bg-app)', borderColor: 'var(--border-default)', boxShadow: 'var(--shadow-modal)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <SettingsView {...settingsProps} isModal start={settingsStart} onClose={() => setSettingsModalOpen(false)} />
          </div>
        </div>
      )}

      <AccountsModal
        open={accountsModal.open}
        platformId={accountsModal.platformId}
        onClose={() => setAccountsModal({ open: false, platformId: null })}
        onToast={pushToast}
      />

      <BugFeedbackModal
        open={feedbackModal.open}
        initialKind={feedbackModal.kind}
        initialCrash={feedbackModal.crash}
        activeSession={activeSession}
        doctorChecks={doctorChecks}
        onClose={() => setFeedbackModal({ open: false, kind: undefined, crash: null })}
        onToast={pushToast}
      />

      <TransferModal
        open={transferModalOpen}
        initialHost={transferModalHost}
        peers={remotePeers}
        localPlatform={catalog.platform}
        onClose={() => setTransferModalOpen(false)}
        onAttachToChat={(file) => {
          setDraftAcpPrompt((prev) =>
            [prev, t(`请处理我刚通过跨设备互传收到的文件「${file.name}」。`, `Please inspect the transferred file "${file.name}".`)]
              .filter(Boolean)
              .join('\n'),
          )
          pushToast('info', t(`已在输入框引用「${file.name}」`, `Referenced "${file.name}" in composer`))
        }}
      />

      {paletteOpen && !confirmReq && (
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          agents={acpAgents}
          onTerminal={
            localTools
              ? () => {
                  openSidePanel('terminal')
                }
              : undefined
          }
          onBrowser={localTools ? () => openSidePanel('browser') : undefined}
          onComputer={localTools && catalog?.platform === 'darwin' ? () => openSidePanel('computer') : undefined}
          onSimulator={localTools && catalog?.platform === 'darwin' ? () => openSidePanel('simulator') : undefined}
          desktops={remotePeers.filter((p) => p.online && !p.revoked && hasDesktop(p)).map((p) => ({ name: p.name, onRun: () => setDesktopHost({ hostId: p.hostId, name: p.name, platform: p.platform }) }))}
          onSelectTab={navigate}
          onNewSession={openNewSessionStage}
          onOpenMemory={() => setMemoryPopoverSeq((n) => n + 1)}
          onOpenSettings={() => setSettingsModalOpen(true)}
          onOpenOnboarding={() => setOnboardingOpen(true)}
          onSelectAgentModel={(agentId, modelId) => {
            handleSelectAgentModel(agentId, modelId)
            pushToast('success', t('已切换 AI 代理与模型', 'Switched AI agent & model'), `${agentId} · ${modelId}`)
          }}
        />
      )}

      {desktopHost && <RemoteDesktop key={`${desktopHost.hostId}:${desktopHost.share ?? 0}`} hostId={desktopHost.hostId} name={desktopHost.name} platform={desktopHost.platform} onClose={() => setDesktopHost(null)} />}
      {updateModal}
      <OnboardingModal
        open={onboardingOpen && !confirmReq && !settingsModalOpen && !updater.open}
        initialStep={onboardingState?.lastStep ?? 0}
        agents={acpAgents}
        agentSettings={agentSettings}
        onClose={handleCloseOnboarding}
        onSaveStep={handleSaveOnboardingStep}
        onInstallAgent={handleInstallAgent}
        onOneClickSetupAgents={handleOneClickSetupAgents}
        onUpdateAgent={handleUpdateAgent}
        onCancelAgentJob={handleCancelAgentJob}
        onToggleAutoUpdate={(enabled) => handleUpdateAgentSettings({ autoUpdateEnabled: enabled })}
        onRefreshAgents={() => refreshAcpAgents(true)}
        onOpenExtensions={() => navigate('marketplace')}
        onOpenDevices={() => navigate('mobile')}
        onInsertPrompt={(prompt) => {
          if (!composingNew && activeTab !== 'session') openNewSessionStage(selectedHostId)
          setDraftAcpPrompt(prompt)
        }}
      />
      <ConfirmModal
        request={confirmReq}
        busy={confirmBusy}
        onClose={() => setConfirmReq(null)}
        onAccept={() => void handleConfirmAccept()}
      />

      <ProviderDeepLinkModal
        preview={deepLinkQueue[0]?.preview ?? null}
        initialHostId={deepLinkQueue[0]?.initialHostId ?? 'local'}
        queueCount={deepLinkQueue.length}
        peers={remotePeers}
        onClose={() => setDeepLinkQueue((prev) => prev.slice(1))}
        onCommitted={({ agentId, hostId, hostName, name, applied }) => {
          setDeepLinkQueue((prev) => prev.slice(1))
          if (applied) {
            if (hostId === 'local') void refreshAcpAgents(true)
            else void refreshPeerAgents(hostId, true)
          }
          const agentLabel = acpAgents.find((a) => a.id === agentId)?.name || agentId
          const prefix = hostId === 'local' ? '' : `${hostName} · `
          pushToast(
            'success',
            applied
              ? t(`${prefix}${agentLabel} 已导入并切换到 ${name}`, `${prefix}${agentLabel} imported and switched to ${name}`)
              : t(`${prefix}已保存 ${agentLabel} 供应商「${name}」`, `${prefix}Saved ${agentLabel} provider "${name}"`),
          )
        }}
        onToast={pushToast}
      />

      <MobilePairingPrompt onToast={pushToast} />
      {folderRequest && <ProjectFolderDialog onAdd={addLocalProject} onFinish={(project) => {
        setFolderRequest(null)
        folderRequest.finish(project)
      }} />}
      <ToastStack toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((item) => item.id !== id))} />
      <SelectionQuotePopover
        onQuoteAdded={(src) => {
          if (activeTab !== 'session' && activeTab !== 'new-session') {
            pushToast('info', t(`已引用「${src}」`, `Quoted "${src}"`), t('回到对话窗口即可直接补充回复', 'Return to chat to reply with this quote'))
          }
        }}
      />
    </>
  )
}
