import {
  ArrowUpCircle, Bell, Brain, Bug, ChevronDown, ChevronRight, Download, ExternalLink, Globe, LayoutGrid, Loader2, MousePointerClick, Plus,
  RefreshCw, Search, SlidersHorizontal, Store, Trash2, X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AgentMark } from '../components/AgentMark'
import type { FeedbackKind } from '../components/BugFeedbackModal'
import type { ConfirmRequest } from '../components/ConfirmModal'
import { SystemMemorySection } from '../components/SystemMemoryPopover'
import { UpdatePanel, type useUpdater } from '../components/UpdateModal'
import { formatAgentJobMessage } from '../lib/agent-job-label'
import { openExternalUrl, rpc } from '../lib/api'
import { workspaceRpc } from '../lib/execution'
import { ComputerSettings } from '../components/ComputerSettings'
import { Block, Card, Good, PageHead, Row, Segmented, Toggle, ToggleRow } from '../components/settings/kit'
import { AgentBehaviour, MemoryPage } from '../components/settings/AgentSettings'
import { ProvidersPage, providerModels, type ProvidersState } from '../components/settings/ProvidersPage'
import { useDesktopI18n } from '../lib/i18n'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationSettings,
  type NotificationSoundKind,
} from '../lib/notifications'
import { displayValue } from '../lib/platform-meta'
import { useImeForm } from '../lib/useSearchForm'
import type {
  AccountUpdatePrefs,
  AcpAgentInfo,
  AcpAgentsResponse,
  AgentLifecycleSettings,
  CrashLogEntry,
  CrashLogLayer,
  CrashLogsPage,
  DoctorCheck,
  MarketplaceSnapshot,
  PlatformMeta,
  RelayListResponse,
  RemotePeerSummary,
  ThemeMode,
} from '../types'

export type SettingsSection = 'general' | 'notifications' | 'computer' | 'agents' | 'memory' | 'network' | 'extensions' | 'updates' | `provider:${string}`
/** Pages that can also configure a paired computer. */
const REMOTE_SECTIONS: SettingsSection[] = ['agents', 'memory', 'network', 'extensions', 'updates']

interface SettingsViewProps {
  updater: ReturnType<typeof useUpdater>
  platforms: PlatformMeta[]
  agents: AcpAgentInfo[]
  onRefreshAgents: () => Promise<void> | void
  onRefreshPeerAgents?: (hostId: string) => void
  agentSettings: AgentLifecycleSettings
  checkingAgentUpdates?: boolean
  onCheckAgentUpdates: () => Promise<void> | void
  onInstallAgent: (agentId: string) => Promise<void> | void
  onOneClickSetupAgents?: (agentIds?: string[]) => Promise<void> | void
  onUpdateAgent: (agentId: string) => Promise<void> | void
  onCancelAgentJob: (agentId: string) => Promise<void> | void
  onUpdateAgentSettings: (patch: Partial<Pick<AgentLifecycleSettings, 'autoUpdateEnabled' | 'checkIntervalHours'>>) => Promise<void> | void
  onOpenOnboarding?: () => void
  onOpenDevices?: () => void
  onOpenUsage?: () => void
  onOpenMobileBots?: () => void
  onOpenAccounts?: () => void
  onOpenFeedback?: (opts?: { kind?: FeedbackKind; crash?: CrashLogEntry | null }) => void
  sidebarAutoHide?: boolean
  onToggleSidebarAutoHide?: (enabled: boolean) => void
  onTestDynamicIsland?: () => void
  doctorChecks: DoctorCheck[]
  homePath: string
  onDoctorUpdated: (checks: DoctorCheck[]) => void
  onRequestConfirm: (req: ConfirmRequest) => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  themeMode?: ThemeMode
  onChangeThemeMode?: (mode: ThemeMode) => void
  localPlatform?: string
  remotePeers?: RemotePeerSummary[]
  version?: string
  notifySettings?: NotificationSettings
  onChangeNotifySettings?: (next: NotificationSettings) => void
  onTestNotification?: () => void
  onPreviewSound?: (kind: NotificationSoundKind) => void
  isModal?: boolean
  /** Open at a specific section or agent provider page (local or paired computer). */
  start?: { hostId?: string; agentId?: string; section?: SettingsSection } | null
  onClose?: () => void
}

function flattenConfig(obj: Record<string, unknown>, prefix = ''): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...flattenConfig(v as Record<string, unknown>, full))
    } else {
      out.push({ key: full, value: displayValue(String(v ?? ''), full) })
    }
  }
  return out
}

export function SettingsView({
  updater,
  platforms,
  agents,
  onRefreshAgents,
  onRefreshPeerAgents,
  agentSettings,
  checkingAgentUpdates = false,
  onCheckAgentUpdates,
  onInstallAgent,
  onOneClickSetupAgents,
  onUpdateAgent,
  onCancelAgentJob,
  onUpdateAgentSettings,
  onOpenOnboarding,
  onOpenDevices,
  onOpenUsage,
  onOpenMobileBots: _onOpenMobileBots,
  onOpenAccounts,
  onOpenFeedback,
  sidebarAutoHide = true,
  onToggleSidebarAutoHide,
  onTestDynamicIsland,
  doctorChecks,
  homePath,
  onDoctorUpdated,
  onRequestConfirm,
  onToast,
  themeMode = 'light',
  onChangeThemeMode,
  localPlatform = 'win32',
  remotePeers = [],
  version,
  notifySettings = DEFAULT_NOTIFICATION_SETTINGS,
  onChangeNotifySettings,
  onTestNotification,
  onPreviewSound,
  isModal = false,
  start = null,
  onClose,
}: SettingsViewProps) {
  const { lang, isEn, setLang, t } = useDesktopI18n()
  const [section, setSection] = useState<SettingsSection>(
    start?.section ? start.section : start?.agentId ? `provider:${start.agentId}` : start ? 'agents' : 'general',
  )
  const [providersByHost, setProvidersByHost] = useState<Record<string, ProvidersState>>({})
  const [providersError, setProvidersError] = useState('')
  const [found, setFound] = useState('')
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [updatePrefs, setUpdatePrefs] = useState<AccountUpdatePrefs | null>(null)
  const [relaySnap, setRelaySnap] = useState<RelayListResponse | null>(null)
  const [crashPage, setCrashPage] = useState<CrashLogsPage | null>(null)
  const [crashLayer, setCrashLayer] = useState<CrashLogLayer | 'all'>('all')
  const [crashPageNum, setCrashPageNum] = useState(1)
  const [loadingCrashes, setLoadingCrashes] = useState(false)
  const [expandedCrashId, setExpandedCrashId] = useState<string | null>(null)

  const loadCrashLogs = useCallback(async (layer: CrashLogLayer | 'all' = crashLayer, page = crashPageNum) => {
    setLoadingCrashes(true)
    try {
      const res = await rpc<CrashLogsPage>('diagnostics.list', { layer, page, pageSize: 10 })
      setCrashPage(res)
    } catch (err) {
      onToast('error', t('读取崩溃日志失败', 'Failed to load crash logs'), err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingCrashes(false)
    }
  }, [crashLayer, crashPageNum, onToast, t])

  const loadPrefsAndRelays = useCallback(async () => {
    const [prefsRes, relRes] = await Promise.allSettled([
      rpc<AccountUpdatePrefs>('updater.getPrefs'),
      rpc<RelayListResponse>('relay.list'),
    ])
    if (prefsRes.status === 'fulfilled') {
      setUpdatePrefs(prefsRes.value)
    }
    if (relRes.status === 'fulfilled') {
      setRelaySnap(relRes.value)
    }
  }, [])

  // Target Host ("Applies to": local OR any paired Mac/Windows/Linux node)
  const [targetHostId, setTargetHostId] = useState<string>(start?.hostId ?? 'local')
  const targetHostRef = useRef(targetHostId)
  targetHostRef.current = targetHostId
  const visiblePeers = useMemo(() => remotePeers.filter((p) => !p.revoked), [remotePeers])
  const activePeer = useMemo(
    () => (targetHostId !== 'local' ? visiblePeers.find((p) => p.hostId === targetHostId) ?? null : null),
    [targetHostId, visiblePeers],
  )
  const isRemoteTarget = Boolean(activePeer)
  const remoteOffline = Boolean(activePeer && !activePeer.online)
  const remoteReadOnly = Boolean(activePeer && activePeer.grant === 'readonly')

  // Host-scoped state (switches cleanly between local & remote peer)
  const [configObj, setConfigObj] = useState<Record<string, unknown>>({})
  const [loadingDoctor, setLoadingDoctor] = useState(false)
  const [refreshingAgents, setRefreshingAgents] = useState(false)
  const [autoSettingUpAgents, setAutoSettingUpAgents] = useState(false)
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [remoteError, setRemoteError] = useState<string | null>(null)
  const [remoteAgents, setRemoteAgents] = useState<AcpAgentInfo[]>([])
  const [remoteAgentSettings, setRemoteAgentSettings] = useState<AgentLifecycleSettings | null>(null)
  const [remoteCheckingUpdates, setRemoteCheckingUpdates] = useState(false)
  const [remoteDoctorChecks, setRemoteDoctorChecks] = useState<DoctorCheck[]>([])
  const [remotePeerInfo, setRemotePeerInfo] = useState<Record<string, unknown> | null>(null)

  const [cfgKey, setCfgKey] = useState('proxy')
  const [cfgValue, setCfgValue] = useState('')

  // Marketplace Registry Source state
  const [marketSnap, setMarketSnap] = useState<MarketplaceSnapshot | null>(null)
  const [customRegistryDraft, setCustomRegistryDraft] = useState('')
  const [savingRegistry, setSavingRegistry] = useState(false)

  const callHostRpc = useCallback(
    async <T = unknown,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (!activePeer) return rpc<T>(method, params)
      return rpc<T>('peers.rpc', { hostId: activePeer.hostId, method, params })
    },
    [activePeer],
  )

  const effectiveAgents = isRemoteTarget ? remoteAgents : agents
  const effectiveAgentSettings = isRemoteTarget ? (remoteAgentSettings ?? agentSettings) : agentSettings
  const effectiveDoctorChecks = isRemoteTarget ? remoteDoctorChecks : doctorChecks
  const effectiveCheckingUpdates = isRemoteTarget ? remoteCheckingUpdates : checkingAgentUpdates

  const updateReady = Boolean(updater.status?.updateAvailable || updater.status?.canResume)
  const outdatedAgentsCount = effectiveAgents.filter((a) => a.installed && a.supportsAutoUpdate && a.updateAvailable).length

  const pages: Array<{ id: SettingsSection; label: string; icon: typeof Bell; dot?: boolean }> = [
    { id: 'agents', label: t('智能体管理', 'Agents'), icon: LayoutGrid, dot: agents.some((a) => a.installed && a.supportsAutoUpdate && a.updateAvailable) },
    { id: 'memory', label: t('记忆', 'Memory'), icon: Brain },
    { id: 'general', label: t('通用', 'General'), icon: SlidersHorizontal },
    { id: 'notifications', label: t('通知', 'Notifications'), icon: Bell },
    { id: 'computer', label: t('电脑控制', 'Computer control'), icon: MousePointerClick },
    { id: 'network', label: t('网络', 'Network'), icon: Globe },
    { id: 'extensions', label: t('插件市场', 'Marketplace'), icon: Store },
    { id: 'updates', label: t('更新与诊断', 'Updates & checks'), icon: ArrowUpCircle, dot: updateReady },
  ]
  // Every installed agent has a page: its account, its behaviour and, where it can switch, its providers.
  const providerAgents = effectiveAgents.filter((a) => a.installed)
  const settingsIndex: Array<[SettingsSection, string]> = [
    ...providerAgents.map((a): [SettingsSection, string] => [`provider:${a.id}`, t(`${a.name} 供应商`, `${a.name} providers`)]),
    ...pages.map((x): [SettingsSection, string] => [x.id, x.label]),
    ['agents', t('空闲时自动升级', 'Update when idle')],
    ['general', t('主题', 'Theme')], ['general', t('界面语言', 'Language')], ['general', t('自动收起会话栏', 'Auto-hide sessions')],
    ['general', t('个人指令', 'Personal instructions')], ['general', t('Artifact 设计规范', 'Artifact design guide')], ['general', t('新手引导', 'Getting started')],
    ['notifications', t('显示灵动岛', 'Show Dynamic Island')], ['notifications', t('直接批准命令', 'Approve commands on the island')], ['notifications', t('需要授权', 'Approval needed')],
    ['notifications', t('对话完成', 'Turn completed')], ['notifications', t('提示音', 'Sounds')], ['notifications', t('任务栏角标', 'Badge')],
    ['computer', t('允许智能体控制这台电脑', 'Let agents control this computer')], ['computer', t('留在原处', 'Stay where they are')], ['computer', t('显示到最前', 'Come to the front')], ['computer', t('只提示一次', 'Notify once')], ['computer', t('远程桌面', 'Remote desktop')],
    ['network', t('跨设备中继', 'Device relay')], ['network', t('代理规则', 'Proxy rules')],
    ['extensions', t('市场来源', 'Marketplace source')],
    ...(platforms.length > 0 ? [['extensions', t('平台账号', 'Platform accounts')] as [SettingsSection, string]] : []),
    ['updates', t('本机内存与性能', 'System memory & performance')], ['updates', t('内存占用与进程分析', 'Memory usage & process breakdown')], ['updates', t('更新渠道', 'Release channel')], ['updates', t('启动时检查更新', 'Check on launch')], ['updates', t('崩溃日志与反馈', 'Crash logs & feedback')], ['updates', t('数据目录', 'Data folder')],
  ]
  const query = searchQuery.trim().toLowerCase()
  const hits = query ? settingsIndex.filter(([, label]) => label.toLowerCase().includes(query)) : []
  const pageLabel = (id: SettingsSection) => pages.find((x) => x.id === id)?.label ?? t('供应商', 'Providers')

  // Scroll to a setting picked from search and mark it briefly.
  useEffect(() => {
    if (!found) return
    const row = [...(contentRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].find((el) => el.dataset.row === found)
    row?.scrollIntoView({ block: 'center' })
    row?.classList.add('set-hit', 'relative')
    const timer = setTimeout(() => { row?.classList.remove('set-hit'); setFound('') }, 1800)
    return () => clearTimeout(timer)
  }, [found, section])

  // The CLI's own config can change outside this window, so read it again on focus.
  const [providersSeq, setProvidersSeq] = useState(0)
  const reloadProviders = useCallback(() => setProvidersSeq((n) => n + 1), [])
  useEffect(() => {
    setProvidersError('')
    if (remoteOffline) return
    let live = true
    let reqSeq = 0
    const load = () => {
      const seq = ++reqSeq
      void workspaceRpc<ProvidersState>(targetHostId, 'providers.list')
        .then((next) => {
          if (live && seq === reqSeq) {
            setProvidersByHost((all) => ({ ...all, [targetHostId]: next }))
            setProvidersError('')
          }
        })
        .catch((err) => {
          if (live && seq === reqSeq) setProvidersError(err instanceof Error ? err.message : String(err))
        })
    }
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ hostId?: string }>).detail
      if (detail?.hostId && detail.hostId !== targetHostId) return
      load()
    }
    load()
    window.addEventListener('focus', load)
    window.addEventListener('workbench:providers-changed', onChanged)
    return () => {
      live = false
      window.removeEventListener('focus', load)
      window.removeEventListener('workbench:providers-changed', onChanged)
    }
  }, [targetHostId, remoteOffline, providersSeq])

  useEffect(() => {
    if (targetHostId !== 'local' && !visiblePeers.some((p) => p.hostId === targetHostId)) {
      setTargetHostId('local')
    }
  }, [targetHostId, visiblePeers])

  // Lazy per-section & per-host RPC loader (zero blocking RPCs when opening Settings!)
  useEffect(() => {
    setRemoteError(null)
    if (remoteOffline) return
    if (section === 'updates') {
      void loadPrefsAndRelays()
    }
    if (section === 'network') {
      void loadConfig()
      void loadPrefsAndRelays()
    } else if (section === 'extensions') {
      void loadMarketplaceSource()
    } else if ((section === 'agents' || section.startsWith('provider:')) && isRemoteTarget) {
      void loadRemoteAgents(false)
    } else if (section === 'updates' && isRemoteTarget) {
      void refreshDoctor(true)
      void loadRemotePeerInfo()
    }
  }, [section, targetHostId, remoteOffline, loadPrefsAndRelays])

  useEffect(() => {
    if (section === 'updates' && !isRemoteTarget) {
      void loadCrashLogs(crashLayer, crashPageNum)
    }
  }, [section, isRemoteTarget, crashLayer, crashPageNum, loadCrashLogs])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const updateNotify = (patch: Partial<NotificationSettings>) => {
    onChangeNotifySettings?.({ ...notifySettings, ...patch })
  }

  async function loadConfig() {
    if (remoteOffline) return
    setRemoteLoading(isRemoteTarget)
    try {
      const res = await callHostRpc<Record<string, unknown>>('config.list', {})
      setConfigObj(res ?? {})
      setRemoteError(null)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isRemoteTarget) setRemoteError(msg)
      else onToast('error', t('读取配置失败', 'Failed to load config'), msg)
    } finally {
      setRemoteLoading(false)
    }
  }

  async function loadMarketplaceSource() {
    if (remoteOffline) return
    setRemoteLoading(isRemoteTarget)
    try {
      const res = await callHostRpc<MarketplaceSnapshot>('marketplace.status', {})
      if (res) {
        setMarketSnap(res)
        setCustomRegistryDraft(res.customRegistryUrl || '')
      }
      setRemoteError(null)
    } catch (err) {
      if (isRemoteTarget) setRemoteError(err instanceof Error ? err.message : String(err))
    } finally {
      setRemoteLoading(false)
    }
  }

  async function loadRemoteAgents(refresh = false) {
    if (!isRemoteTarget || remoteOffline) return
    const host = targetHostId
    setRemoteLoading(true)
    try {
      const res = await callHostRpc<AcpAgentsResponse>('acp.agents', { refresh })
      if (targetHostRef.current !== host) return
      setRemoteAgents(Array.isArray(res?.agents) ? res.agents : [])
      if (res?.agentSettings) setRemoteAgentSettings(res.agentSettings)
      setRemoteError(null)
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err))
    } finally {
      setRemoteLoading(false)
    }
  }

  async function loadRemotePeerInfo() {
    if (!isRemoteTarget || remoteOffline) return
    setRemoteLoading(true)
    try {
      const res = await callHostRpc<Record<string, unknown>>('peer.info', {})
      setRemotePeerInfo(res ?? null)
      setRemoteError(null)
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err))
    } finally {
      setRemoteLoading(false)
    }
  }

  async function handleSaveRegistry(url: string) {
    if (remoteOffline || remoteReadOnly) return
    setSavingRegistry(true)
    try {
      const res = await callHostRpc<MarketplaceSnapshot>('marketplace.setRegistry', { url: url.trim() })
      if (res) {
        setMarketSnap(res)
        setCustomRegistryDraft(res.customRegistryUrl || '')
      }
      onToast(
        'success',
        url.trim()
          ? t('已切换至自定义市场源并同步目录', 'Switched to custom marketplace source')
          : t('已恢复官方市场源', 'Restored official marketplace'),
      )
    } catch (err) {
      onToast(
        'error',
        t('保存市场源失败', 'Failed to update marketplace source'),
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      setSavingRegistry(false)
    }
  }

  async function refreshDoctor(silent = false) {
    if (remoteOffline) return
    setLoadingDoctor(true)
    try {
      const res = await callHostRpc<{ checks: DoctorCheck[] }>('doctor.run', {})
      if (isRemoteTarget) {
        setRemoteDoctorChecks(res.checks ?? [])
        setRemoteError(null)
      } else {
        onDoctorUpdated(res.checks ?? [])
      }
      if (!silent) onToast('success', t('环境诊断已完成', 'Diagnostics completed'))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isRemoteTarget) setRemoteError(msg)
      if (!silent) onToast('error', t('环境诊断失败', 'Diagnostics failed'), msg)
    } finally {
      setLoadingDoctor(false)
    }
  }

  async function handleRescanAgents() {
    setRefreshingAgents(true)
    try {
      if (isRemoteTarget) {
        await loadRemoteAgents(true)
      } else {
        await onRefreshAgents()
      }
      onToast(
        'success',
        t(
          isRemoteTarget ? `已重新检测「${activePeer?.name}」的智能体与模型` : '已重新检测本机代理、真实模型与思考强度',
          isRemoteTarget ? `Re-scanned agents on ${activePeer?.name}` : 'Re-scanned local AI agents, live models & reasoning efforts',
        ),
      )
    } finally {
      setRefreshingAgents(false)
    }
  }

  async function handleEffectiveCheckAgentUpdates() {
    if (!isRemoteTarget) {
      await onCheckAgentUpdates()
      return
    }
    setRemoteCheckingUpdates(true)
    try {
      const res = await callHostRpc<AcpAgentsResponse & { updatesAvailableCount?: number }>('acp.checkAgentUpdates', { force: true })
      if (Array.isArray(res?.agents)) setRemoteAgents(res.agents)
      if (res?.agentSettings) setRemoteAgentSettings(res.agentSettings)
      onToast('success', t(`远端智能体更新检查完成（${res?.updatesAvailableCount ?? 0} 项可更新）`, 'Checked remote agent updates'))
    } catch (err) {
      onToast('error', t('检查远端更新失败', 'Remote update check failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setRemoteCheckingUpdates(false)
    }
  }

  async function handleEffectiveInstallAgent(agentId: string) {
    if (!isRemoteTarget) {
      await onInstallAgent(agentId)
      return
    }
    try {
      const res = await callHostRpc<{ catalog?: AcpAgentsResponse }>('acp.installAgent', { agentId })
      if (res?.catalog?.agents) setRemoteAgents(res.catalog.agents)
      onToast('success', t(`已在远端安装 ${agentId}`, `Installed ${agentId} on ${activePeer?.name}`))
    } catch (err) {
      onToast('error', t('远端安装失败', 'Remote install failed'), err instanceof Error ? err.message : String(err))
    }
  }

  async function handleEffectiveUpdateAgent(agentId: string) {
    if (!isRemoteTarget) {
      await onUpdateAgent(agentId)
      return
    }
    try {
      const res = await callHostRpc<{ catalog?: AcpAgentsResponse }>('acp.updateAgent', { agentId })
      if (res?.catalog?.agents) setRemoteAgents(res.catalog.agents)
      onToast('success', t(`已在远端更新 ${agentId}`, `Updated ${agentId} on ${activePeer?.name}`))
    } catch (err) {
      onToast('error', t('远端更新失败', 'Remote update failed'), err instanceof Error ? err.message : String(err))
    }
  }

  async function handleEffectiveOneClickSetup() {
    if (!isRemoteTarget) {
      await onOneClickSetupAgents?.()
      return
    }
    try {
      const res = await callHostRpc<{ catalog?: AcpAgentsResponse }>('acp.oneClickSetup', {})
      if (res?.catalog?.agents) setRemoteAgents(res.catalog.agents)
      onToast('success', t(`已在「${activePeer?.name}」启动推荐智能体一键安装`, `Started 1-click setup on ${activePeer?.name}`))
    } catch (err) {
      onToast('error', t('远端一键配置失败', 'Remote 1-click setup failed'), err instanceof Error ? err.message : String(err))
    }
  }

  async function handleEffectiveCancelAgentJob(agentId: string) {
    if (!isRemoteTarget) {
      await onCancelAgentJob(agentId)
      return
    }
    await callHostRpc('acp.cancelAgentJob', { agentId }).catch(() => {})
    void loadRemoteAgents(false)
  }

  async function handleEffectiveUpdateAgentSettings(patch: Partial<Pick<AgentLifecycleSettings, 'autoUpdateEnabled' | 'checkIntervalHours'>>) {
    if (!isRemoteTarget) {
      await onUpdateAgentSettings(patch)
      return
    }
    try {
      const res = await callHostRpc<{ settings?: AgentLifecycleSettings }>('acp.updateAgentSettings', patch)
      if (res?.settings) setRemoteAgentSettings(res.settings)
      onToast('success', t(`已更新「${activePeer?.name}」自动更新设置`, `Saved auto-update settings on ${activePeer?.name}`))
    } catch (err) {
      onToast('error', t('保存远端设置失败', 'Failed to save remote settings'), err instanceof Error ? err.message : String(err))
    }
  }

  const configForm = useImeForm(handleSaveConfig)
  function handleSaveConfig() {
    if (remoteOffline || remoteReadOnly) return
    if (!cfgKey.trim() || !cfgValue.trim()) {
      onToast('error', t('请输入配置键名和配置值', 'Please enter both config key and value'))
      return
    }
    onRequestConfirm({
      title: t(
        `${isRemoteTarget ? `[${activePeer?.name}] ` : ''}写入配置：${cfgKey.trim()}`,
        `${isRemoteTarget ? `[${activePeer?.name}] ` : ''}Write config: ${cfgKey.trim()}`,
      ),
      description: t(
        isRemoteTarget
          ? `将立即更新远端节点「${activePeer?.name}」的代理/全局配置。`
          : '本地配置更新后，CLI 与桌面端将立即使用新设置。',
        isRemoteTarget
          ? `Applies immediately on remote device ${activePeer?.name}.`
          : 'CLI and the desktop app will use the new settings immediately.',
      ),
      detail: `${cfgKey.trim()} = ${displayValue(cfgValue.trim(), cfgKey.trim())}`,
      confirmLabel: t('保存配置', 'Save Config'),
      onConfirm: async () => {
        await callHostRpc('config.set', { key: cfgKey.trim(), value: cfgValue.trim(), confirm: true })
        onToast('success', t(`已保存配置 ${cfgKey.trim()}`, `Saved config ${cfgKey.trim()}`))
        setCfgValue('')
        await loadConfig()
      },
    })
  }

  function handleClearCrashLogs() {
    onRequestConfirm({
      title: t('清空本地崩溃与错误日志', 'Clear local crash & error logs'),
      description: t(
        '将删除本机 ~/.hsocial/state/crash-reports/ 中保存的全部前端 UI、Bridge 与 Tauri 原生错误记录。',
        'Removes all UI, Bridge, and Tauri native crash logs stored locally in ~/.hsocial/state/crash-reports/.',
      ),
      danger: true,
      confirmLabel: t('确认清空', 'Clear logs'),
      onConfirm: async () => {
        await rpc('diagnostics.clearLogs', { confirm: true })
        setCrashPageNum(1)
        setExpandedCrashId(null)
        await loadCrashLogs(crashLayer, 1)
        onToast('success', t('已清空本地崩溃日志', 'Cleared local crash logs'))
      },
    })
  }

  function handleDeleteConfig(key: string) {
    if (remoteOffline || remoteReadOnly) return
    onRequestConfirm({
      title: t(
        `${isRemoteTarget ? `[${activePeer?.name}] ` : ''}删除配置项：${key}`,
        `${isRemoteTarget ? `[${activePeer?.name}] ` : ''}Delete config key: ${key}`,
      ),
      description: t(
        '删除后该项将回退到上级配置或系统默认代理。',
        'Removing this entry falls back to parent config or system default proxy.',
      ),
      danger: true,
      confirmLabel: t('确认删除', 'Delete'),
      onConfirm: async () => {
        await callHostRpc('config.unset', { key, confirm: true })
        onToast('success', t(`已移除配置项 ${key}`, `Removed config ${key}`))
        await loadConfig()
      },
    })
  }

  const flatEntries = flattenConfig(configObj)
  const displayVersion = updater.status?.currentVersion || version || '0.5.0'

  const btn = 'hs-btn-surface inline-flex h-7.5 items-center gap-1.5 px-3 text-[12.5px]'
  const locked = remoteOffline || remoteReadOnly
  const leave = (open?: () => void) => () => { onClose?.(); open?.() }
  const closeButton = isModal && onClose && <button type="button" onClick={onClose} className="hs-icon-btn" aria-label={t('关闭设置', 'Close settings')} title={t('关闭 (Esc)', 'Close (Esc)')}><X size={16} /></button>
  const go = (id: SettingsSection, label = '') => { setSection(id); setSearchQuery(''); setFound(label) }
  const navButton = (id: SettingsSection, label: string, icon: ReactNode, dot?: boolean) => <button key={id} type="button" aria-current={section === id ? 'page' : undefined} onClick={() => go(id)}
    className={`flex h-[31px] w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13.5px] text-[var(--text-primary)] ${section === id ? 'bg-[var(--bg-selected)] font-medium' : 'hover:bg-[var(--bg-hover)]'}`}>
    {icon}<span className="truncate">{label}</span>{dot && <span role="img" aria-label={t('有更新', 'Update available')} className="ml-auto size-[7px] shrink-0 rounded-full bg-[var(--attention-dot)]" />}
  </button>

  const saveUpdatePref = async (patch: Record<string, unknown>) => {
    try { await rpc('updater.setPrefs', patch); await loadPrefsAndRelays() }
    catch (err) { onToast('error', t('保存失败', 'Save failed'), err instanceof Error ? err.message : String(err)) }
  }

  const agentsPage = () => {
    const missing = effectiveAgents.filter((a) => !a.installed && a.supportsAutoInstall)
    return <>
      {missing.length > 1 && (isRemoteTarget || onOneClickSetupAgents) && <div className="set-note"><span className="flex-1">{t(`还有 ${missing.length} 个智能体没有安装。`, `${missing.length} agents are not installed.`)}</span>
        <button type="button" className={btn} disabled={autoSettingUpAgents || locked || effectiveAgents.some((a) => a.job?.status === 'running')} onClick={async () => { setAutoSettingUpAgents(true); try { await handleEffectiveOneClickSetup() } finally { setAutoSettingUpAgents(false) } }}>
          {autoSettingUpAgents ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}{t('安装推荐的', 'Install recommended')}</button></div>}
      <Card>{effectiveAgents.map((ag) => {
        const job = ag.job?.status === 'running' ? ag.job : null
        const canUpdate = ag.installed && ag.supportsAutoUpdate && ag.updateAvailable
        return <Row key={ag.id} title={ag.name} icon={<AgentMark agentId={ag.id} size={24} />}
          detail={job ? `${formatAgentJobMessage(job, isEn)} · ${job.progress}%` : !ag.installed ? (ag.supportsAutoInstall ? t('未安装', 'Not installed') : (isEn ? ag.manualGuide?.en : ag.manualGuide?.zh) || t('未安装', 'Not installed'))
            : canUpdate ? t(`有新版本 ${ag.latestVersion ?? ''}`, `Version ${ag.latestVersion ?? ''} available`) : ag.vendor}>
          {ag.installedVersion && !job && <span className="font-mono-code text-[12.5px]">{ag.installedVersion}</span>}
          {job ? <button type="button" className={btn} onClick={() => void handleEffectiveCancelAgentJob(ag.id)}><Loader2 size={13} className="animate-spin" />{t('取消', 'Cancel')}</button>
            : canUpdate ? <button type="button" className={btn} disabled={locked} onClick={() => void handleEffectiveUpdateAgent(ag.id)}>{t('升级', 'Update')}</button>
            : !ag.installed && ag.supportsAutoInstall ? <button type="button" className={btn} disabled={locked} onClick={() => void handleEffectiveInstallAgent(ag.id)}>{t('安装', 'Install')}</button>
            : !ag.installed && ag.homepage ? <button type="button" className={btn} onClick={() => void openExternalUrl(ag.homepage!)}><ExternalLink size={13} />{t('官网', 'Website')}</button> : null}
        </Row>
      })}</Card>
      <div className="mt-3.5"><Card><Row wrap title={t('空闲时自动升级', 'Update when idle')} help={t('只在没有会话运行时升级，不会打断对话。', 'Only while no session is running.')}
        detail={effectiveAgentSettings.lastCheckAt ? `${t('上次检查 ', 'Last checked ')}${new Date(effectiveAgentSettings.lastCheckAt).toLocaleString()}` : undefined}>
        <select aria-label={t('检查间隔', 'Check interval')} disabled={locked || !effectiveAgentSettings.autoUpdateEnabled} value={effectiveAgentSettings.checkIntervalHours} className="hs-input h-7.5 px-2 text-[12.5px] disabled:opacity-50"
          onChange={(e) => void handleEffectiveUpdateAgentSettings({ checkIntervalHours: Number(e.target.value) })}>
          <option value={6}>{t('每 6 小时', 'Every 6 h')}</option><option value={12}>{t('每 12 小时', 'Every 12 h')}</option><option value={24}>{t('每 24 小时', 'Every 24 h')}</option><option value={72}>{t('每 3 天', 'Every 3 d')}</option></select>
        <Toggle checked={effectiveAgentSettings.autoUpdateEnabled} disabled={locked} label={t('空闲时自动升级', 'Update when idle')} onChange={(v) => void handleEffectiveUpdateAgentSettings({ autoUpdateEnabled: v })} /></Row></Card></div>
    </>
  }

  const generalPage = () => <>
    <Block title={t('外观', 'Appearance')}><Card>
      <Row wrap title={t('主题', 'Theme')}><Segmented<ThemeMode> label={t('主题', 'Theme')} value={themeMode} onChange={(v) => onChangeThemeMode?.(v)} options={[['system', t('跟随系统', 'System')], ['light', t('浅色', 'Light')], ['dark', t('深色', 'Dark')]]} /></Row>
      <Row wrap title={t('界面语言', 'Language')}><Segmented<'zh' | 'en'> label={t('界面语言', 'Language')} value={lang === 'en' ? 'en' : 'zh'} onChange={setLang} options={[['zh', '中文'], ['en', 'English']]} /></Row>
      {onToggleSidebarAutoHide && <ToggleRow title={t('自动收起会话栏', 'Auto-hide sessions')} detail={t('回到对话时收起左侧栏，留出更多空间。', 'Closes the left sidebar when you return to a chat.')} checked={sidebarAutoHide} onChange={onToggleSidebarAutoHide} />}
    </Card></Block>
    <Block title={t('给智能体的指令', 'Instructions for agents')}><Card>
      <InstructionsEditor method="workspace.instructions" limit={6000} title={t('个人指令', 'Personal instructions')} description={t('这台设备上的每个新会话都会带上这段话。不要写密钥。', 'Sent with every new session on this device. Keep secrets out.')}
        defaultsLabel={t('查看内置指令', 'Built-in instructions')} placeholder={t('例如，默认用中文回复。修改代码后列出测试结果。', 'For example, report the tests run after every code change.')} saved={t('已保存，新会话生效', 'Saved for new sessions')} />
      <InstructionsEditor method="workspace.artifactGuide" limit={12000} title={t('Artifact 设计规范', 'Artifact design guide')} description={t('制作网页、报告和图表时的补充要求，和内置规范冲突时以这里为准。', 'Extra rules for pages, reports and charts. They win over the built-in guide.')}
        defaultsLabel={t('查看内置规范', 'Built-in guide')} placeholder={t('例如，主色 #1F6FEB，圆角 8px，页脚写公司名。', 'For example, primary color #1F6FEB, 8px corners.')} saved={t('已保存，下次制作时生效', 'Saved. Used for the next artifact')} />
    </Card></Block>
    {onOpenOnboarding && <Block title={t('帮助', 'Help')}><Card><Row title={t('新手引导', 'Getting started')} detail={t('重新查看安装和设备互联步骤。', 'Review installation and device setup.')}><button type="button" className={btn} onClick={leave(onOpenOnboarding)}>{t('打开', 'Open')}</button></Row></Card></Block>}
  </>

  const notificationsPage = () => {
    const n = notifySettings, island = !n.dynamicIslandEnabled
    return <>
      <Block title={t('灵动岛', 'Dynamic Island')} actions={onTestDynamicIsland && <button type="button" className={btn} onClick={onTestDynamicIsland}>{t('预览', 'Preview')}</button>}><Card>
        <ToggleRow title={t('显示灵动岛', 'Show Dynamic Island')} help={t('只在带刘海的 MacBook 屏幕上显示。其他屏幕用系统通知。', 'Only on a MacBook screen with a notch. Other screens use system notifications.')} checked={n.dynamicIslandEnabled} onChange={(v) => updateNotify({ dynamicIslandEnabled: v })} />
        <ToggleRow title={t('直接批准命令', 'Approve commands on the island')} help={t('可以允许一次或拒绝。命令太长、显示不全时，需要打开会话查看。', 'Allow once or reject. Commands too long to show in full open in the session.')} disabled={island} checked={n.dynamicIslandApprovals} onChange={(v) => updateNotify({ dynamicIslandApprovals: v })} />
        <ToggleRow title={t('只在后台时显示', 'Only while in the background')} help={t('关闭后，你正在用 hsocial 时也会显示其他会话的状态。', 'When off, other sessions also show while you are using hsocial.')} disabled={island} checked={n.dynamicIslandBackgroundOnly} onChange={(v) => updateNotify({ dynamicIslandBackgroundOnly: v })} />
      </Card></Block>
      <Block title={t('什么时候提醒', 'Notify me about')} help={t('窗口在前台时只在窗口内轻提示，不在前台时才发系统通知。', 'System notifications appear only while no window is focused. Otherwise you get a quiet in-app notice.')} actions={<button type="button" className={btn} onClick={() => onTestNotification?.()}>{t('发送测试通知', 'Send a test')}</button>}><Card>
        <ToggleRow title={t('需要授权', 'Approval needed')} checked={n.permissionNeeded} onChange={(v) => updateNotify({ permissionNeeded: v })} />
        <ToggleRow title={t('对话完成', 'Turn completed')} checked={n.turnCompleted} onChange={(v) => updateNotify({ turnCompleted: v })} />
        <ToggleRow title={t('出错', 'Errors')} checked={n.errors} onChange={(v) => updateNotify({ errors: v })} />
        <ToggleRow title={t('助理后台任务', 'Assistant tasks')} checked={n.botSessions} onChange={(v) => updateNotify({ botSessions: v })} />
        <ToggleRow title={t('有新版本', 'App updates')} checked={n.appUpdates} onChange={(v) => updateNotify({ appUpdates: v })} />
      </Card></Block>
      <Block title={t('提醒方式', 'Alert style')}><Card>
        <Row wrap title={t('提示音', 'Sounds')}>
          {onPreviewSound && <select aria-label={t('试听提示音', 'Play a sound')} value="" className="hs-input h-7.5 px-2 text-[12.5px]" onChange={(e) => onPreviewSound(e.target.value as NotificationSoundKind)}>
            <option value="" disabled>{t('试听', 'Listen')}</option><option value="approval">{t('授权', 'Approval')}</option><option value="done">{t('完成', 'Done')}</option><option value="error">{t('出错', 'Error')}</option><option value="bot">{t('助理', 'Assistant')}</option></select>}
          <Toggle checked={n.soundEnabled} label={t('提示音', 'Sounds')} onChange={(v) => updateNotify({ soundEnabled: v })} /></Row>
        <ToggleRow title={t('任务栏角标', 'Badge')} detail={t('显示等你授权的会话数。', 'Counts sessions waiting for you.')} checked={n.dockBadgeEnabled} onChange={(v) => updateNotify({ dockBadgeEnabled: v })} />
      </Card></Block>
    </>
  }

  const relayMode = { lan: t('只走局域网直连', 'Local network only'), custom: t('自建中继', 'Custom relay') }[String(relaySnap?.activeMode)] ?? t('未开启', 'Off')
  const networkPage = () => <>
    {!isRemoteTarget && <Block title={t('中继', 'Relay')}><Card><Row title={t('跨设备中继', 'Device relay')} detail={[relayMode, relaySnap?.activeRelayUrl].filter(Boolean).join(' · ')}>{onOpenDevices && <button type="button" className={btn} onClick={leave(onOpenDevices)}>{t('管理', 'Manage')}</button>}</Row></Card></Block>}
    <Block title={t('代理规则', 'Proxy rules')} help={t('没有规则时跟随系统代理。优先级从高到低：账号、平台、全局。', 'Without rules the system proxy is used. Order: account, platform, global.')}><Card>
      {flatEntries.map((item) => <Row key={item.key} title={item.key} detail={item.value}><button type="button" className="hs-icon-btn" disabled={locked} onClick={() => handleDeleteConfig(item.key)} aria-label={t(`删除 ${item.key}`, `Remove ${item.key}`)}><Trash2 size={14} /></button></Row>)}
      <form {...configForm} data-row={t('代理规则', 'Proxy rules')} className="set-extra relative flex flex-wrap items-center gap-2">
        <input list="network-config-keys" aria-label={t('规则名', 'Rule')} value={cfgKey} onChange={(e) => setCfgKey(e.target.value)} placeholder="proxy" className="hs-input font-mono-code h-8 w-[170px] px-2.5 text-[12.5px]" />
        <datalist id="network-config-keys"><option value="proxy" /><option value="timeout" />{platforms.map((p) => <option key={p.id} value={`${p.id}.proxy`} />)}</datalist>
        <input aria-label={t('代理地址', 'Address')} value={cfgValue} onChange={(e) => setCfgValue(e.target.value)} placeholder="http://127.0.0.1:7897" className="hs-input font-mono-code h-8 min-w-[180px] flex-1 px-2.5 text-[12.5px]" />
        <button type="submit" disabled={locked} className={btn}><Plus size={13} />{t('添加', 'Add')}</button>
      </form>
    </Card></Block>
  </>

  const extensionsPage = () => <>
    <Block title={t('市场', 'Marketplace')}><Card>
      <Row title={t('市场来源', 'Marketplace source')} detail={marketSnap?.registryUrl || marketSnap?.officialRegistryUrl || t('官方市场', 'Official')}>{marketSnap?.registryStatus === 'connected' ? <Good>{t('已连接', 'Connected')}</Good> : marketSnap?.registryStatus === 'error' ? <span className="text-[var(--danger)]">{t('同步失败', 'Sync failed')}</span> : null}</Row>
      <div className="set-extra">
        <div className="flex flex-wrap items-center gap-2">
          <input type="url" aria-label={t('自建市场地址', 'Your own marketplace address')} value={customRegistryDraft} onChange={(e) => setCustomRegistryDraft(e.target.value)} placeholder={t('自建市场地址，留空使用官方市场', 'Your own address, or blank for the official one')} className="hs-input h-8 min-w-[200px] flex-1 px-2.5 text-[12.5px]" />
          <button type="button" className={btn} disabled={savingRegistry || locked} onClick={() => void handleSaveRegistry(customRegistryDraft)}>{savingRegistry && <Loader2 size={13} className="animate-spin" />}{t('保存并同步', 'Save and sync')}</button>
        </div>
        {marketSnap?.registryError && <p className="mt-1.5 text-[12.5px] text-[var(--danger)]">{marketSnap.registryError}</p>}
      </div>
    </Card></Block>
    {onOpenAccounts && !isRemoteTarget && platforms.length > 0 && <Block title={t('账号', 'Accounts')}><Card><Row title={t('平台账号', 'Platform accounts')} detail={t('登录状态只保存在这台电脑上。', 'Sign-ins are stored only on this computer.')}><button type="button" className={btn} onClick={leave(onOpenAccounts)}>{t('管理', 'Manage')}</button></Row></Card></Block>}
  </>

  const updatesPage = () => <>
    {!isRemoteTarget && <Block title={t('软件更新', 'Software update')}>
      <Card>
        <Row wrap title={t('更新渠道', 'Release channel')} help={t('稳定版适合日常使用。测试版更早用到新功能，可能不稳定。', 'Stable is for daily use. Beta gets features earlier and may be less reliable.')}><Segmented<'stable' | 'beta'> label={t('更新渠道', 'Release channel')} value={updatePrefs?.channel === 'beta' ? 'beta' : 'stable'} onChange={(channel) => void saveUpdatePref({ channel })} options={[['stable', t('稳定版', 'Stable')], ['beta', t('测试版', 'Beta')]]} /></Row>
        <ToggleRow title={t('启动时检查更新', 'Check on launch')} detail={t('下载和重启都会先问你。', 'Downloading and restarting always ask first.')} checked={updatePrefs?.autoCheck ?? true} onChange={(autoCheck) => void saveUpdatePref({ autoCheck })} />
      </Card>
      <div className="mt-3.5"><UpdatePanel updater={updater} /></div>
    </Block>}
    <Block
      title={isRemoteTarget ? t('远端内存与性能', 'Remote memory & performance') : t('本机内存与性能', 'System memory & performance')}
      help={t(
        '实时查看物理内存分布、交换空间与 hsocial 自身进程（Bridge V8 堆、Tauri、AI 智能体、终端、浏览器与 MCP）占用，方便日常排查与性能优化。',
        'Inspect physical RAM breakdown, swap, and hsocial process footprint (Bridge V8 heap, Tauri, AI agents, terminals, browser, and MCP) for troubleshooting and optimization.',
      )}
    >
      <SystemMemorySection
        hostId={targetHostId}
        hostLabel={isRemoteTarget ? activePeer?.name || targetHostId : t('本机', 'This device')}
        offline={remoteOffline}
        onToast={onToast}
      />
    </Block>
    <Block title={t('运行环境', 'Environment')} actions={<button type="button" className={btn} disabled={loadingDoctor || remoteOffline} onClick={() => void refreshDoctor(false)}><RefreshCw size={13} className={loadingDoctor ? 'animate-spin' : ''} />{t('重新检测', 'Check again')}</button>}>
      {effectiveDoctorChecks.length > 0 && <Card>{effectiveDoctorChecks.map((c) => <Row key={c.name} title={c.name} detail={c.message}>{c.ok ? <Good>{t('正常', 'OK')}</Good> : <span className="font-medium text-[var(--danger)]">{t('需要处理', 'Needs attention')}</span>}</Row>)}</Card>}
    </Block>
    {!isRemoteTarget && (() => {
      const counts = crashPage?.counts ?? { all: 0, ui: 0, bridge: 0, native: 0 }
      const items = crashPage?.items ?? []
      const totalPages = crashPage?.totalPages ?? 1
      const layerLabel = (l: CrashLogLayer) =>
        l === 'native' ? t('Tauri 原生', 'Tauri native') : l === 'bridge' ? 'Bridge' : t('前端 UI', 'Frontend UI')
      const layerTone = (l: CrashLogLayer) =>
        l === 'native'
          ? { background: 'var(--danger-tint)', color: 'var(--danger)' }
          : l === 'bridge'
            ? { background: 'var(--fox-soft)', color: 'var(--fox-ink)' }
            : { background: 'var(--bg-muted)', color: 'var(--text-secondary)' }
      return (
        <Block
          title={t('崩溃日志与问题反馈', 'Crash logs & feedback')}
          help={t(
            '前端 UI、Bridge 与 Tauri 原生异常均仅保存在本机 ~/.hsocial/state/crash-reports/，提交前自动脱敏，绝不后台静默上传。',
            'UI, Bridge, and Tauri native crash logs stay local in ~/.hsocial/state/crash-reports/, are redacted before preview, and are never uploaded silently.',
          )}
          actions={
            <div className="flex items-center gap-1.5">
              {onOpenFeedback && (
                <button
                  type="button"
                  className={btn}
                  onClick={leave(() => onOpenFeedback({ kind: 'bug' }))}
                >
                  <Bug size={13} />
                  {t('反馈问题', 'Report bug')}
                </button>
              )}
              <button
                type="button"
                className={btn}
                disabled={loadingCrashes}
                onClick={() => void loadCrashLogs(crashLayer, crashPageNum)}
                title={t('刷新日志列表', 'Refresh logs')}
              >
                <RefreshCw size={13} className={loadingCrashes ? 'animate-spin' : ''} />
              </button>
              {counts.all > 0 && (
                <button
                  type="button"
                  className={btn}
                  onClick={handleClearCrashLogs}
                >
                  <Trash2 size={13} />
                  {t('清空', 'Clear')}
                </button>
              )}
            </div>
          }
        >
          <Card>
            <div
              data-row={t('崩溃日志与反馈', 'Crash logs & feedback')}
              className="set-extra flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex flex-wrap items-center gap-1">
                {([
                  ['all', t('全部', 'All'), counts.all],
                  ['ui', t('前端 UI', 'UI'), counts.ui],
                  ['bridge', 'Bridge', counts.bridge],
                  ['native', t('Tauri 原生', 'Native'), counts.native],
                ] as const).map(([id, label, count]) => {
                  const active = crashLayer === id
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => {
                        setCrashLayer(id)
                        setCrashPageNum(1)
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border px-2.5 text-[12px] font-medium transition"
                      style={{
                        borderColor: active ? 'var(--border-strong)' : 'transparent',
                        background: active ? 'var(--bg-selected)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <span>{label}</span>
                      <span className="tabular text-[11px] opacity-75">{count}</span>
                    </button>
                  )
                })}
              </div>
              {totalPages > 1 && (
                <div className="flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  <button
                    type="button"
                    className="hs-btn-surface h-6.5 px-2 text-[11.5px] disabled:opacity-40"
                    disabled={crashPageNum <= 1 || loadingCrashes}
                    onClick={() => setCrashPageNum((p) => Math.max(1, p - 1))}
                  >
                    {t('上一页', 'Prev')}
                  </button>
                  <span className="tabular px-1">{crashPageNum} / {totalPages}</span>
                  <button
                    type="button"
                    className="hs-btn-surface h-6.5 px-2 text-[11.5px] disabled:opacity-40"
                    disabled={crashPageNum >= totalPages || loadingCrashes}
                    onClick={() => setCrashPageNum((p) => Math.min(totalPages, p + 1))}
                  >
                    {t('下一页', 'Next')}
                  </button>
                </div>
              )}
            </div>

            {items.length === 0 ? (
              <div className="set-extra py-5 text-center text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                {loadingCrashes
                  ? t('正在读取本地崩溃日志…', 'Loading local crash logs…')
                  : t('当前筛选下没有崩溃或异常记录，运行稳定。', 'No crash or error logs recorded under this filter.')}
              </div>
            ) : (
              items.map((item) => {
                const expanded = expandedCrashId === item.id
                return (
                  <div key={item.id} className="set-extra space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setExpandedCrashId(expanded ? null : item.id)}
                        className="flex min-w-0 flex-1 items-start gap-2 text-left"
                      >
                        <span className="mt-0.5 shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                          {expanded ? <ChevronDown size={13.5} /> : <ChevronRight size={13.5} />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                              style={layerTone(item.layer)}
                            >
                              {layerLabel(item.layer)}
                            </span>
                            <span className="truncate text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                              {item.title}
                            </span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                            <span>{new Date(item.at).toLocaleString()}</span>
                            <span>·</span>
                            <span className="font-mono-code">{item.kind}</span>
                          </div>
                        </div>
                      </button>
                      {onOpenFeedback && (
                        <button
                          type="button"
                          className="hs-btn-surface h-7 shrink-0 px-2.5 text-[11.5px]"
                          onClick={leave(() => onOpenFeedback({ kind: 'crash', crash: item }))}
                        >
                          {t('基于此日志提 Issue →', 'Report this log →')}
                        </button>
                      )}
                    </div>
                    {expanded && (
                      <pre
                        className="font-mono-code max-h-[200px] overflow-auto rounded-[8px] border p-2.5 text-[11.5px] leading-5 whitespace-pre-wrap break-all"
                        style={{
                          background: 'var(--bg-muted)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {item.stack || item.message || item.title}
                      </pre>
                    )}
                  </div>
                )
              })
            )}
          </Card>
        </Block>
      )
    })()}
    <Block title={t('关于', 'About')}><Card>
      <Row title={isRemoteTarget ? t('这台设备的版本', 'Version on this device') : 'hsocial'}><span className="font-mono-code">v{String((isRemoteTarget && (remotePeerInfo?.appVersion || activePeer?.version)) || displayVersion)}</span></Row>
      <Row title={t('数据目录', 'Data folder')} detail={isRemoteTarget ? String(remotePeerInfo?.osLabel || activePeer?.platform || '') : homePath ? displayValue(homePath) : '~/.hsocial/'} />
      <Row title={t('开源许可', 'License')} detail={t('AGPL-3.0，供应商预设来自 CC Switch（MIT）', 'AGPL-3.0. Provider presets come from CC Switch (MIT)')}><button type="button" className={btn} onClick={() => void openExternalUrl('https://github.com/honestTai/hsocial')}><ExternalLink size={13} />{t('打开仓库', 'Repository')}</button></Row>
    </Card></Block>
  </>

  const onProviders = section.startsWith('provider:')
  const remoteable = REMOTE_SECTIONS.includes(section) || onProviders
  const providerAgent = providerAgents.find((a) => `provider:${a.id}` === section)
  const hostSelect = remoteable && visiblePeers.length > 0 && <label className="flex items-center gap-1.5 text-[13px] text-[var(--text-secondary)]">{remoteLoading && <Loader2 size={13} className="animate-spin" />}{t('应用到', 'Applies to')}
              <select value={targetHostId} onChange={(e) => { setRemoteAgents([]); setTargetHostId(e.target.value) }} className="hs-input h-7.5 max-w-[170px] px-2 text-[13px]"><option value="local">{t('本机', 'This computer')}</option>
                {visiblePeers.map((p) => <option key={p.hostId} value={p.hostId}>{p.name}{p.online ? '' : t('（离线）', ' (offline)')}</option>)}</select></label>
  return (
    <div className={`flex h-full flex-col overflow-hidden sm:flex-row ${isModal ? '' : 'min-h-[600px]'}`}>
      <nav aria-label={t('设置', 'Settings')} className="flex max-h-[38%] w-full shrink-0 flex-col overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2 py-3 sm:max-h-none sm:w-[204px] sm:border-r sm:border-b-0">
        <div className="relative mb-2.5 shrink-0">
          <Search size={14} className="pointer-events-none absolute top-2 left-2.5 text-[var(--text-tertiary)]" />
          <input ref={searchInputRef} type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} aria-label={t('搜索设置', 'Search settings')} placeholder={t('搜索设置', 'Search settings')} className="hs-input h-[30px] w-full pr-2 pl-8 text-[13px]" />
        </div>
        {query ? <>
          {hits.map(([id, label]) => <button key={id + label} type="button" onClick={() => go(id, label)} className="rounded-[8px] px-2.5 py-1.5 text-left text-[13.5px] leading-5 hover:bg-[var(--bg-hover)]">{label}<small className="block text-[12px] text-[var(--text-secondary)]">{pageLabel(id)}</small></button>)}
          {!hits.length && <p className="px-2.5 py-4 text-[13px] text-[var(--text-secondary)]">{t('没有找到', 'Nothing found')}</p>}
        </> : <div className="space-y-px">
          {activePeer && providerAgents.length > 0 && <p className="truncate px-2.5 pb-1 text-[12px] text-[var(--text-secondary)]">{activePeer.name}</p>}
          {providerAgents.map((a) => navButton(`provider:${a.id}`, a.name, <AgentMark agentId={a.id} size={16} />))}
          {providerAgents.length > 0 && <hr className="!my-2 mx-2.5 border-[var(--border-default)]" />}
          {pages.map((x) => navButton(x.id, x.label, <x.icon size={16} strokeWidth={1.7} className="shrink-0 text-[var(--icon-default)]" />, x.dot))}
        </div>}
      </nav>

      <div ref={contentRef} className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg-app)]">
        {providerAgent ? (() => {
          const hostProviders = providersByHost[targetHostId]?.agents[providerAgent.id]
          const activeProv = hostProviders?.current && hostProviders.current !== 'official'
            ? hostProviders.items.find((x) => x.id === hostProviders.current) ?? null
            : null
          const mappingSummary = activeProv && providerAgent.id === 'claude-code' ? providerModels(activeProv.models) : ''
          return <ProvidersPage key={`${targetHostId}:${providerAgent.id}`} agent={providerAgent} hostId={targetHostId} hostName={activePeer?.name} hostSelect={hostSelect}
            locked={Boolean(activePeer && (remoteOffline || activePeer.grant !== 'full'))}
            error={!activePeer ? providersError : remoteOffline ? t(`${activePeer.name} 不在线，暂时不能设置。`, `${activePeer.name} is offline.`)
              : providersError && t(`读取失败：${providersError}。如果对方的 hsocial 版本较旧，请先更新。`, `Could not load: ${providersError}. If hsocial there is older, update it first.`)}
            notice={activePeer && !remoteOffline && activePeer.grant !== 'full' ? activePeer.headless
                ? t(`要更改供应商，先在「${activePeer.name}」上运行 daemon.mjs devices 查到这台电脑的 ID，再运行 daemon.mjs set-grant <ID> full。`, `To change providers, run "daemon.mjs devices" on ${activePeer.name} to find this computer's ID, then "daemon.mjs set-grant <ID> full".`)
                : t(`要更改供应商，先在「${activePeer.name}」的设备页把这台电脑的权限改成「完全访问」。`, `To change providers, give this computer full access on the Devices page of ${activePeer.name}.`) : undefined}
            devices={!activePeer ? visiblePeers.filter((p) => p.online && p.grant === 'full') : []}
            bottom={<AgentBehaviour
              agent={providerAgent}
              locked={Boolean(activePeer && (remoteOffline || activePeer.grant !== 'full'))}
              mappingNote={mappingSummary ? t(`当前使用「${activeProv!.name}」，三档模型将映射为：${mappingSummary}。`, `Using "${activeProv!.name}". Role aliases map to: ${mappingSummary}.`) : undefined}
              onSave={async (prefs) => {
                try {
                  await callHostRpc('acp.updateAgentSettings', { agentId: providerAgent.id, prefs })
                  if (activePeer) { await loadRemoteAgents(false); onRefreshPeerAgents?.(activePeer.hostId) } else await onRefreshAgents()
                } catch (err) { onToast('error', t('没有保存', 'Not saved'), err instanceof Error ? err.message : String(err)) }
              }}
            />}
            state={providersByHost[targetHostId] ?? null}
            onState={(next) => setProvidersByHost((all) => ({ ...all, [targetHostId]: next }))}
            onReloadProviders={reloadProviders}
            onToast={onToast}
            closeButton={closeButton}
            onSwitched={() => { if (activePeer) { void loadRemoteAgents(true); onRefreshPeerAgents?.(activePeer.hostId) } else void onRefreshAgents() }}
            onOpenUsage={!activePeer && onOpenUsage ? leave(onOpenUsage) : undefined} />
        })() : <>
          <PageHead title={pageLabel(section)}>
            {hostSelect}
            {section === 'agents' && <>
              {outdatedAgentsCount > 1 && <button type="button" className={btn} disabled={locked} onClick={() => void handleEffectiveUpdateAgent('all')}>{t(`全部升级（${outdatedAgentsCount}）`, `Update all (${outdatedAgentsCount})`)}</button>}
              <button type="button" className={btn} disabled={effectiveCheckingUpdates || refreshingAgents || remoteOffline} onClick={async () => { await handleRescanAgents(); await handleEffectiveCheckAgentUpdates() }}><RefreshCw size={13} className={effectiveCheckingUpdates || refreshingAgents ? 'animate-spin' : ''} />{t('检查更新', 'Check')}</button></>}
            {closeButton}
          </PageHead>
          <div key={section} className="set-scroll"><div className="set-body">
            {remoteable && activePeer && (remoteOffline || remoteReadOnly || remoteError) && <p role="alert" className="set-note-bad">{remoteOffline ? t(`${activePeer.name} 不在线，暂时不能配置。`, `${activePeer.name} is offline.`) : remoteError || t(`${activePeer.name} 只允许查看，不能修改。`, `${activePeer.name} only allows viewing.`)}</p>}
            {onProviders && !remoteOffline && <p className="set-row-detail">{remoteLoading || !effectiveAgents.length ? t('正在读取…', 'Loading…') : t('这台设备没有安装这个智能体，请在左侧选择其他的。', 'This agent is not installed there. Pick another on the left.')}</p>}
            {section === 'agents' && agentsPage()}
            {section === 'memory' && !remoteOffline && <MemoryPage key={targetHostId} hostId={targetHostId} locked={Boolean(activePeer && activePeer.grant !== 'full')} onToast={onToast} />}
            {section === 'general' && generalPage()}
            {section === 'notifications' && notificationsPage()}
            {section === 'computer' && <ComputerSettings onOpenDevices={onOpenDevices} />}
            {section === 'network' && networkPage()}
            {section === 'extensions' && extensionsPage()}
            {section === 'updates' && updatesPage()}
          </div></div>
        </>}
      </div>
    </div>
  )
}

function InstructionsEditor({ method, limit, title, description, defaultsLabel, placeholder, saved }: {
  method: string; limit: number; title: string; description: string; defaultsLabel: string; placeholder: string; saved: string
}) {
  const { t } = useDesktopI18n()
  const [draft, setDraft] = useState('')
  const [original, setOriginal] = useState('')
  const [defaults, setDefaults] = useState('')
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    let live = true
    void rpc<{ instructions: string; defaults: string }>(method).then((data) => {
      if (live) { setDraft(data.instructions); setOriginal(data.instructions); setDefaults(data.defaults) }
    }).catch((err) => { if (live) setFeedback(String(err)) })
    return () => { live = false }
  }, [method])
  async function save() {
    setSaving(true)
    try {
      const { instructions } = await rpc<{ instructions: string }>(method, { action: 'save', instructions: draft })
      setDraft(instructions); setOriginal(instructions); setFeedback(saved)
    } catch (err) { setFeedback(String(err)) }
    finally { setSaving(false) }
  }
  return <div data-row={title} className="set-extra relative text-[13px] text-[var(--text-secondary)]">
    <div className="set-row-title">{title}</div>
    <p className="set-row-detail">{description}</p>
    <textarea value={draft} aria-label={title} maxLength={limit} rows={3} disabled={saving || !defaults} className="hs-input mt-2.5 w-full resize-y p-3 text-[13px]" placeholder={placeholder}
      onChange={(e) => { setDraft(e.target.value); setFeedback('') }} />
    <div className="mt-1.5 flex flex-wrap items-center gap-2">
      <details className="mr-auto min-w-0 flex-1 text-[12.5px]"><summary className="cursor-pointer">{defaultsLabel}</summary><p className="mt-2 whitespace-pre-line">{defaults}</p></details>
      <span role="status" className="text-[12.5px]">{feedback}</span>
      {draft !== original && <button className="hs-btn-primary h-7.5 px-3 text-[12.5px]" onClick={save} disabled={!defaults || saving}>{t('保存', 'Save')}</button>}
    </div>
  </div>
}
