import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  Activity,
  AlertCircle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  Database,
  Edit3,
  Eye,
  EyeOff,
  HardDrive,
  Link2,
  Loader2,
  MessageSquare,
  Monitor,
  Play,
  Plus,
  QrCode,
  Radar,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Users,
  Wifi,
  WifiOff,
  Wrench,
  X,
} from 'lucide-react'
import { AgentMark } from '../components/AgentMark'
import type { ConfirmRequest } from '../components/ConfirmModal'
import { RelayManagerPanel } from '../components/DeviceRelayAndAccountHub'
import { BridgeError, rpc, subscribeEvents } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { displayValue, getPlatformVisual } from '../lib/platform-meta'
import type {
  AcpEntry,
  AcpSessionDetail,
  LinuxDeploySpecResponse,
  MeshDiscoverySnapshot,
  MobileDiagnosticsResponse,
  MobileLinkStatus,
  PeerGrantMode,
  PeerMeshStatus,
  RelayListResponse,
  RemotePeerSummary,
  RemoteSessionDigest,
} from '../types'

interface Props {
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onOpenAgentSettings?: () => void
  onStartRemoteHealthCheck?: (hostId: string) => void
  onOpenDesktop?: (hostId: string, name: string) => void
  onOpenRemoteSession?: (hostId: string, sessionId: string) => void
  onNewRemoteSession?: (hostId: string) => void
  onRequestConfirm?: (req: ConfirmRequest) => void
}

type RemoteLoadState = 'idle' | 'loading' | 'ready' | 'empty' | 'offline' | 'forbidden' | 'error'
type DevicesHubTab = 'remote' | 'inbound' | 'relays' | 'guide'

interface RemoteSectionState<T> {
  status: RemoteLoadState
  data: T
  error: string | null
  updatedAt: string | null
}

interface RemoteHostPanelState {
  loading: boolean
  sessions: RemoteSectionState<RemoteSessionDigest[]>
  overview: RemoteSectionState<Record<string, unknown> | null>
}

function createEmptyPanelState(): RemoteHostPanelState {
  return {
    loading: false,
    sessions: { status: 'idle', data: [], error: null, updatedAt: null },
    overview: { status: 'idle', data: null, error: null, updatedAt: null },
  }
}

function sanitizeRemoteText(value: unknown, maxLen = 240, fallback = ''): string {
  if (typeof value !== 'string') return fallback
  const cleaned = displayValue(value).replace(/[\r\n\t]+/g, ' ').trim()
  if (!cleaned) return fallback
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function normalizeRemoteSessions(raw: unknown): RemoteSessionDigest[] {
  if (!Array.isArray(raw)) return []
  const out: RemoteSessionDigest[] = []
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = sanitizeRemoteText(obj.id, 96)
    if (!id) continue
    const rawPending = Array.isArray(obj.pending) ? obj.pending : []
    const pending = rawPending
      .slice(0, 12)
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
      .map((p) => ({
        id: sanitizeRemoteText(p.id, 96),
        command: sanitizeRemoteText(p.command, 240, '（未提供操作摘要）'),
        at: typeof p.at === 'string' ? p.at : '',
        destructive: Boolean(p.destructive),
      }))
      .filter((p) => Boolean(p.id))
    const toneRaw = typeof obj.tone === 'string' ? obj.tone : 'idle'
    const tone: RemoteSessionDigest['tone'] =
      toneRaw === 'waiting' || toneRaw === 'running' || toneRaw === 'failed' || toneRaw === 'idle' ? toneRaw : 'idle'
    const permRaw = typeof obj.permissionMode === 'string' ? obj.permissionMode : 'confirm_writes'
    const permissionMode: PeerGrantMode =
      permRaw === 'readonly' || permRaw === 'confirm_writes' || permRaw === 'full' ? permRaw : 'confirm_writes'
    out.push({
      id,
      title: sanitizeRemoteText(obj.title, 120, id),
      agentId: sanitizeRemoteText(obj.agentId, 48, 'agent'),
      modelId: sanitizeRemoteText(obj.modelId, 80, ''),
      permissionMode,
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
      entryCount: Number.isFinite(obj.entryCount) ? Math.max(0, Number(obj.entryCount)) : 0,
      running: Boolean(obj.running),
      tone,
      line: sanitizeRemoteText(obj.line, 240, ''),
      pending,
    })
  }
  return out
}

function normalizeRemoteStats(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (typeof obj.datasetCount === 'number' && Number.isFinite(obj.datasetCount)) out.datasetCount = obj.datasetCount
  if (typeof obj.totalCollectedItems === 'number' && Number.isFinite(obj.totalCollectedItems)) {
    out.totalCollectedItems = obj.totalCollectedItems
  }
  return Object.keys(out).length > 0 ? out : null
}

function classifyRemoteError(err: unknown, isEn: boolean): { status: 'offline' | 'forbidden' | 'error'; message: string } {
  const code = err instanceof BridgeError ? err.code.toLowerCase() : ''
  const rawMsg = err instanceof Error ? err.message : String(err || '')
  const msg = sanitizeRemoteText(rawMsg, 200, isEn ? 'Remote request failed' : '远端请求失败')
  if (code === 'offline' || code === 'timeout' || code === 'network' || /离线|offline|超时|timeout|disconnect/i.test(msg)) {
    return { status: 'offline', message: msg }
  }
  if (code === 'restricted' || code === 'forbidden' || code === 'unauthorized' || /只读|无权|permission|restricted|forbidden/i.test(msg)) {
    return { status: 'forbidden', message: msg }
  }
  return { status: 'error', message: msg }
}

function summarizeStatus(status: MobileLinkStatus | null, isEn: boolean): { text: string; color: string; isOnline: boolean } {
  if (!status || !status.enabled) {
    return { text: isEn ? 'Off' : '未开启', color: 'var(--text-tertiary)', isOnline: false }
  }
  const lan = Boolean(status.lanListening)
  const hasRelay = Boolean(status.relayUrl)
  const relayConn = status.relayConnection ?? (hasRelay ? status.connection : 'off')

  if (!hasRelay) {
    if (lan) {
      return {
        text: isEn ? 'LAN / Tailscale Direct Ready' : '局域网 / Tailscale 直连就绪',
        color: 'var(--success)',
        isOnline: true,
      }
    }
    return {
      text: isEn ? 'LAN listener error' : '局域网直连监听异常',
      color: 'var(--danger)',
      isOnline: false,
    }
  }
  if (relayConn === 'online') {
    return {
      text: lan
        ? isEn
          ? 'LAN Direct + Private Relay Online'
          : '局域网直连 + 私有中继在线'
        : isEn
          ? 'Private Relay Online'
          : '私有中继在线',
      color: 'var(--success)',
      isOnline: true,
    }
  }
  if (relayConn === 'connecting') {
    return {
      text: lan
        ? isEn
          ? 'LAN Ready · Connecting Relay…'
          : '局域网就绪 · 正在连接中继…'
        : isEn
          ? 'Connecting to relay…'
          : '正在连接中继…',
      color: 'var(--warning)',
      isOnline: lan,
    }
  }
  return {
    text: lan
      ? isEn
        ? 'LAN Ready · Relay Retrying…'
        : '局域网就绪 · 中继重试中'
      : isEn
        ? 'Relay error, retrying…'
        : '中继异常，自动重试中',
    color: lan ? 'var(--warning)' : 'var(--danger)',
    isOnline: lan,
  }
}

function formatTime(iso: string | null, neverText: string): string {
  if (!iso) return neverText
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

function formatDurationShort(sec: number | null | undefined, isEn: boolean): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—'
  const total = Math.floor(sec)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const mins = Math.floor((total % 3600) / 60)
  if (days > 0) return isEn ? `${days}d ${hours}h` : `${days}天 ${hours}小时`
  if (hours > 0) return isEn ? `${hours}h ${mins}m` : `${hours}小时 ${mins}分`
  return isEn ? `${Math.max(1, mins)}m` : `${Math.max(1, mins)}分钟`
}

function formatMemoryGB(mb: number | null | undefined): string {
  if (mb == null || !Number.isFinite(mb) || mb <= 0) return '—'
  return `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`
}

function summarizeSessionDetailToDigest(detail: AcpSessionDetail, running: boolean): RemoteSessionDigest {
  const entries = Array.isArray(detail.entries) ? detail.entries : []
  const pending = entries
    .filter((e): e is Extract<AcpEntry, { kind: 'permission' }> => e.kind === 'permission' && e.status === 'pending')
    .map((p) => ({
      id: p.id,
      command: sanitizeRemoteText(p.command || '待确认操作', 240),
      at: p.at || '',
      destructive: false,
    }))
  let line = ''
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'assistant' || e.kind === 'user' || e.kind === 'error') {
      const txt = sanitizeRemoteText(e.text, 240)
      if (txt) {
        line = txt
        break
      }
    }
  }
  const hasErr = entries.length > 0 && entries[entries.length - 1]?.kind === 'error'
  const tone: RemoteSessionDigest['tone'] =
    pending.length > 0 ? 'waiting' : running ? 'running' : hasErr ? 'failed' : 'idle'
  return {
    id: detail.id,
    title: sanitizeRemoteText(detail.title, 120, detail.id),
    agentId: sanitizeRemoteText(detail.agentId, 48, 'agent'),
    modelId: sanitizeRemoteText(detail.modelId, 80, ''),
    permissionMode:
      detail.permissionMode === 'readonly' || detail.permissionMode === 'full' ? detail.permissionMode : 'confirm_writes',
    updatedAt: detail.updatedAt || new Date().toISOString(),
    entryCount: entries.length,
    running,
    tone,
    line,
    pending,
  }
}

function platformLabel(platform: string | undefined, headless: boolean | undefined, isEn: boolean): string {
  const p = typeof platform === 'string' ? platform.toLowerCase() : ''
  if (p === 'linux' || headless) return isEn ? 'Linux Server' : 'Linux 无头节点'
  if (p === 'darwin') return 'macOS'
  if (p === 'win32') return 'Windows'
  if (p === 'ios') return 'iOS'
  return typeof platform === 'string' && platform ? platform : isEn ? 'Node' : '节点'
}

function grantLabel(grant: PeerGrantMode | undefined, isEn: boolean): string {
  if (grant === 'readonly') return isEn ? 'Read-only' : '只读'
  if (grant === 'full') return isEn ? 'Full Access' : '完全访问'
  return isEn ? 'Confirm Writes' : '写入确认'
}

export function MobileView({
  onToast,
  onOpenAgentSettings: _onOpenAgentSettings,
  onStartRemoteHealthCheck,
  onOpenDesktop,
  onOpenRemoteSession,
  onNewRemoteSession: _onNewRemoteSession,
  onRequestConfirm,
}: Props) {
  const { t, isEn } = useDesktopI18n()
  const [status, setStatus] = useState<MobileLinkStatus | null>(null)
  const [mesh, setMesh] = useState<PeerMeshStatus>({ peers: [], pairing: null })
  const [discovery, setDiscovery] = useState<MeshDiscoverySnapshot | null>(null)
  const [relayData, setRelayData] = useState<RelayListResponse | null>(null)
  const [scanningMesh, setScanningMesh] = useState(false)
  const [invitingHostId, setInvitingHostId] = useState<string | null>(null)
  const [meshInviteGrant, setMeshInviteGrant] = useState<PeerGrantMode>('confirm_writes')
  const [pendingCancelHosts, setPendingCancelHosts] = useState<Record<string, boolean>>({})
  const [editingHostName, setEditingHostName] = useState(false)
  const [hostNameDraft, setHostNameDraft] = useState('')
  const [savingHostName, setSavingHostName] = useState(false)
  const [hubTab, setHubTab] = useState<DevicesHubTab>('remote')
  // Linking is two actions; relay/Linux/diagnostics tooling stays behind "Advanced".
  const [advanced, setAdvanced] = useState<boolean>(() => {
    try { return localStorage.getItem('hsocial.devices.advanced') === '1' } catch { return false }
  })
  const [quickInput, setQuickInput] = useState('')
  const [quickConnecting, setQuickConnecting] = useState(false)
  const [connectMode, setConnectMode] = useState<'lan' | 'relay'>('lan')
  const [relayDraft, setRelayDraft] = useState('')
  const [showRelayConfig, setShowRelayConfig] = useState(false)
  const [customRelayMode, setCustomRelayMode] = useState(false)
  const [showRelaySecret, setShowRelaySecret] = useState(false)
  const [draftSynced, setDraftSynced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [generatingPairing, setGeneratingPairing] = useState(false)
  const [pairing, setPairing] = useState<{ pairingId?: string; link: string; shortCode: string | null; expiresAt: number; qr: string } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  // 一键诊断状态
  const [diag, setDiag] = useState<MobileDiagnosticsResponse | null>(null)
  const [diagLoading, setDiagLoading] = useState(false)

  // 添加远端电脑 / Linux 服务器表单
  const [showAddPeer, setShowAddPeer] = useState(false)
  const [peerAddMode, setPeerAddMode] = useState<'link' | 'code'>('link')
  const [peerLinkInput, setPeerLinkInput] = useState('')
  const [peerCodeInput, setPeerCodeInput] = useState('')
  const [peerRelayInput, setPeerRelayInput] = useState('')
  const [peerBidirectional, setPeerBidirectional] = useState(true)
  const [peerReciprocalGrant, setPeerReciprocalGrant] = useState<PeerGrantMode>('confirm_writes')
  const [connectingPeer, setConnectingPeer] = useState(false)

  // Linux 节点一键部署配置生成器
  const [showLinuxWizard, setShowLinuxWizard] = useState(false)
  const [linuxMode, setLinuxMode] = useState<'docker' | 'systemd'>('docker')
  const [linuxName, setLinuxName] = useState('linux-prod')
  const [linuxWithRelay, setLinuxWithRelay] = useState(true)
  const [linuxOrigin, setLinuxOrigin] = useState('')
  const [linuxLanHost, setLinuxLanHost] = useState('')
  const [linuxSpec, setLinuxSpec] = useState<LinuxDeploySpecResponse | null>(null)
  const [linuxGenerating, setLinuxGenerating] = useState(false)

  // 入站设备重命名
  const [renamingDeviceId, setRenamingDeviceId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

  // 远端节点操控面板（按 hostId 严格隔离数据、草稿与异步代际，P1-14 / P1-15）
  const [inspectHostId, setInspectHostId] = useState<string | null>(null)
  const [inspectTab, setInspectTab] = useState<'sessions' | 'overview'>('sessions')
  const [remotePanels, setRemotePanels] = useState<Record<string, RemoteHostPanelState>>({})
  const [remotePromptDrafts, setRemotePromptDrafts] = useState<Record<string, string>>({})
  const [remoteAgentByHost, setRemoteAgentByHost] = useState<Record<string, string>>({})
  const [remotePromptBusyByHost, setRemotePromptBusyByHost] = useState<Record<string, boolean>>({})
  const [remoteActionBusy, setRemoteActionBusy] = useState<Record<string, boolean>>({})

  // 远端会话实时详情与交互式对话抽屉（按 hostId:sessionId 隔离草稿与操作代际，P1-11）
  const [openRemoteSession, setOpenRemoteSession] = useState<{
    hostId: string
    sessionId: string
    loading: boolean
    running: boolean
    detail: AcpSessionDetail | null
    error: string | null
  } | null>(null)
  const [remoteFollowUpDrafts, setRemoteFollowUpDrafts] = useState<Record<string, string>>({})
  const [remoteFollowUpBusy, setRemoteFollowUpBusy] = useState<Record<string, boolean>>({})
  const openRemoteSessionRef = useRef<{ hostId: string; sessionId: string } | null>(null)
  const drawerOpGenRef = useRef(0)
  const detailReqGenRef = useRef(0)
  const detailLiveEventGenRef = useRef<Map<string, number>>(new Map())
  const hostEpochRef = useRef<Map<string, string>>(new Map())
  const hostSnapshotFloorRef = useRef<Map<string, number>>(new Map())
  const hostSessionSeqRef = useRef<Map<string, Map<string, number>>>(new Map())
  const hostSeqWatermarkRef = useRef<Map<string, number>>(new Map())
  const hostLiveDigestsRef = useRef<Map<string, Map<string, { seq: number; digest: RemoteSessionDigest }>>>(new Map())
  const hostDeletedTombstonesRef = useRef<Map<string, Map<string, number>>>(new Map())
  const followUpDraftRevRef = useRef<Map<string, number>>(new Map())
  const promptDraftRevRef = useRef<Map<string, number>>(new Map())
  const loadRemoteNodeDataRef = useRef<(hostId: string) => Promise<void>>(async () => {})
  useEffect(() => {
    openRemoteSessionRef.current = openRemoteSession ? { hostId: openRemoteSession.hostId, sessionId: openRemoteSession.sessionId } : null
  }, [openRemoteSession])

  const activeInspectHostRef = useRef<string | null>(null)
  const inspectAbortRef = useRef<AbortController | null>(null)
  const inspectGenRef = useRef(0)
  const pairingGenRef = useRef(0)
  const statusEventSeqRef = useRef(0)
  const latestStatusPairingIdRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pairingGenRef.current += 1
    }
  }, [])

  const refresh = useCallback(async () => {
    const seqAtStart = statusEventSeqRef.current
    const [statusRes, meshRes, discRes, relayRes] = await Promise.allSettled([
      rpc<MobileLinkStatus>('mobile.status'),
      rpc<PeerMeshStatus>('peers.status'),
      rpc<MeshDiscoverySnapshot>('peers.discovery'),
      rpc<RelayListResponse>('relay.list'),
    ])
    if (statusRes.status === 'fulfilled') {
      const next = statusRes.value
      // 若初始查询期间已有更新的 SSE 状态事件到达，不以旧快照倒覆状态与草稿（P1-N05）
      if (statusEventSeqRef.current === seqAtStart) {
        latestStatusPairingIdRef.current = next.pairing?.pairingId ?? null
        setStatus(next)
        setDraftSynced((already) => {
          if (!already) {
            setRelayDraft(next.relayUrl || '')
            setConnectMode(next.relayUrl ? 'relay' : 'lan')
            if (next.relayUrl) setPeerRelayInput((prev) => prev || next.relayUrl)
          }
          return true
        })
      }
    } else {
      onToast(
        'error',
        t('读取本机互联状态失败', 'Failed to read host link status'),
        statusRes.reason instanceof Error ? statusRes.reason.message : String(statusRes.reason),
      )
    }
    if (meshRes.status === 'fulfilled') {
      setMesh(meshRes.value)
    } else {
      onToast(
        'error',
        t('读取远端节点列表失败', 'Failed to read remote nodes'),
        meshRes.reason instanceof Error ? meshRes.reason.message : String(meshRes.reason),
      )
    }
    if (discRes.status === 'fulfilled') {
      setDiscovery(discRes.value)
    }
    if (relayRes.status === 'fulfilled') {
      setRelayData(relayRes.value)
    }
  }, [onToast, t])

  const scanMeshDiscovery = useCallback(async () => {
    setScanningMesh(true)
    try {
      const next = await rpc<MeshDiscoverySnapshot>('peers.scan')
      setDiscovery(next)
    } catch (err) {
      onToast('error', t('刷新在线设备失败', 'Failed to scan devices'), err instanceof Error ? err.message : String(err))
    } finally {
      setScanningMesh(false)
    }
  }, [onToast, t])

  const autoScannedRef = useRef(false)
  useEffect(() => {
    if (autoScannedRef.current) return
    autoScannedRef.current = true
    void scanMeshDiscovery()
  }, [scanMeshDiscovery])

  const sendMeshInvite = async (toHostId: string, name: string) => {
    setInvitingHostId(toHostId)
    try {
      const res = await rpc<{ inviteId: string; sasCode: string }>('peers.invite', {
        toHostId,
        grant: meshInviteGrant,
      })
      setPendingCancelHosts((prev) => {
        if (!prev[toHostId]) return prev
        const next = { ...prev }
        delete next[toHostId]
        return next
      })
      onToast(
        'success',
        t(`已向「${name}」发送一键双向互联邀请`, `Sent 1-click bidirectional invite to "${name}"`),
        t(`请在对方弹窗核对安全码 ${res.sasCode.slice(0, 3)} ${res.sasCode.slice(3)} 并点击确认`, `Verify code ${res.sasCode.slice(0, 3)} ${res.sasCode.slice(3)} on the remote screen`),
      )
    } catch (err) {
      onToast('error', t('发起一键互联失败', 'Failed to send invite'), err instanceof Error ? err.message : String(err))
    } finally {
      setInvitingHostId(null)
    }
  }

  const cancelMeshInvite = async (inviteId: string, hostId?: string) => {
    try {
      const res = await rpc<{ ok?: boolean; pendingCancel?: boolean; error?: string }>('peers.cancelInvite', { inviteId })
      if (res?.pendingCancel || res?.ok === false) {
        if (hostId) setPendingCancelHosts((prev) => ({ ...prev, [hostId]: true }))
        onToast(
          'info',
          t('本地已中止邀请，待联网同步取消服务器记录', 'Cancelled locally — waiting for server acknowledgement'),
          res?.error,
        )
      } else {
        if (hostId) {
          setPendingCancelHosts((prev) => {
            if (!prev[hostId]) return prev
            const next = { ...prev }
            delete next[hostId]
            return next
          })
        }
        onToast('info', t('已取消互联邀请', 'Invite cancelled'))
      }
    } catch (err) {
      onToast('error', t('取消邀请失败', 'Failed to cancel invite'), err instanceof Error ? err.message : String(err))
    }
  }

  const saveLocalHostName = async () => {
    const trimmed = hostNameDraft.trim()
    if (!trimmed || trimmed === status?.hostName) {
      setEditingHostName(false)
      return
    }
    setSavingHostName(true)
    try {
      const next = await rpc<MobileLinkStatus>('mobile.setHostName', { name: trimmed })
      setStatus(next)
      setEditingHostName(false)
      onToast('success', t('已更新本机名称', 'Computer name updated'), next.hostName)
    } catch (err) {
      onToast('error', t('修改本机名称失败', 'Failed to rename computer'), err instanceof Error ? err.message : String(err))
    } finally {
      setSavingHostName(false)
    }
  }

  const runDiagnostics = useCallback(async () => {
    setDiagLoading(true)
    try {
      const res = await rpc<MobileDiagnosticsResponse>('mobile.diagnose')
      setDiag(res)
    } catch (err) {
      onToast('error', t('连通性诊断失败', 'Diagnostics failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setDiagLoading(false)
    }
  }, [onToast, t])

  useEffect(() => {
    void refresh()
    return subscribeEvents(
      (ev) => {
        if (ev.channel === 'mobile:status') {
          statusEventSeqRef.current += 1
          const nextPid = ev.status.pairing?.pairingId ?? null
          if (nextPid !== latestStatusPairingIdRef.current) {
            latestStatusPairingIdRef.current = nextPid
            pairingGenRef.current += 1
          }
          setStatus(ev.status)
          setDraftSynced((already) => {
            if (!already) {
              setRelayDraft(ev.status.relayUrl || '')
              setConnectMode(ev.status.relayUrl ? 'relay' : 'lan')
              if (ev.status.relayUrl) setPeerRelayInput((prev) => prev || ev.status.relayUrl)
            }
            return true
          })
        } else if (ev.channel === 'peers:status') {
          setMesh(ev.status)
        } else if (ev.channel === 'peers:discovery') {
          setDiscovery(ev.discovery)
        } else if (ev.channel === 'peer:event') {
          const hostId = ev.hostId
          const inner = ev.event
          const innerCh = typeof inner?.channel === 'string' ? inner.channel : ''
          const evEpoch = typeof inner?.epoch === 'string' && inner.epoch ? inner.epoch : null
          const isSessionEvent =
            innerCh === 'acp:session:digest' || innerCh === 'acp:session' || innerCh === 'acp:session:deleted'
          if (isSessionEvent && evEpoch) {
            const knownEpoch = hostEpochRef.current.get(hostId)
            if (knownEpoch && knownEpoch !== evEpoch) {
              hostEpochRef.current.set(hostId, evEpoch)
              hostSnapshotFloorRef.current.delete(hostId)
              hostSessionSeqRef.current.delete(hostId)
              hostSeqWatermarkRef.current.delete(hostId)
              hostLiveDigestsRef.current.delete(hostId)
              hostDeletedTombstonesRef.current.delete(hostId)
              if (activeInspectHostRef.current === hostId) {
                void loadRemoteNodeDataRef.current(hostId)
              }
            } else if (!knownEpoch) {
              hostEpochRef.current.set(hostId, evEpoch)
            }
          }
          const rawSeq = typeof inner?.seq === 'number' && Number.isFinite(inner.seq) ? inner.seq : null
          const hostFloor = hostSnapshotFloorRef.current.get(hostId) ?? -1
          const nextEffectiveSeq = () => {
            const curMax = hostSeqWatermarkRef.current.get(hostId) || 0
            const seq = rawSeq !== null ? rawSeq : curMax + 1
            if (seq > curMax) hostSeqWatermarkRef.current.set(hostId, seq)
            return seq
          }
          const getSessionSeqMap = () => {
            let m = hostSessionSeqRef.current.get(hostId)
            if (!m) {
              m = new Map()
              hostSessionSeqRef.current.set(hostId, m)
            }
            return m
          }
          if (innerCh === 'acp:session:digest' && inner.session && typeof inner.session === 'object') {
            const normalized = normalizeRemoteSessions([inner.session])
            if (normalized.length > 0) {
              const digest = normalized[0]
              if (rawSeq !== null && rawSeq < hostFloor) return
              const evSeq = nextEffectiveSeq()
              const delSeq = hostDeletedTombstonesRef.current.get(hostId)?.get(digest.id) ?? -1
              if (delSeq >= evSeq) return
              const sessSeqMap = getSessionSeqMap()
              const prevSessSeq = sessSeqMap.get(digest.id) ?? -1
              if (rawSeq !== null && evSeq < prevSessSeq) return
              sessSeqMap.set(digest.id, Math.max(prevSessSeq, evSeq))
              let liveMap = hostLiveDigestsRef.current.get(hostId)
              if (!liveMap) {
                liveMap = new Map()
                hostLiveDigestsRef.current.set(hostId, liveMap)
              }
              liveMap.set(digest.id, { seq: evSeq, digest })
              setRemotePanels((prev) => {
                const cur = prev[hostId]
                if (!cur) return prev
                const nextList = [digest, ...cur.sessions.data.filter((s) => s.id !== digest.id)]
                  .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                return {
                  ...prev,
                  [hostId]: {
                    ...cur,
                    sessions: { status: 'ready', data: nextList, error: null, updatedAt: new Date().toISOString() },
                  },
                }
              })
            }
          } else if (innerCh === 'acp:session' && inner.session && typeof inner.session === 'object') {
            const detail = inner.session as AcpSessionDetail
            const running = Boolean(inner.running)
            if (rawSeq !== null && rawSeq < hostFloor) return
            const evSeq = nextEffectiveSeq()
            const delSeq = hostDeletedTombstonesRef.current.get(hostId)?.get(detail.id) ?? -1
            if (delSeq >= evSeq) return
            const sessSeqMap = getSessionSeqMap()
            const prevSessSeq = sessSeqMap.get(detail.id) ?? -1
            if (rawSeq !== null && evSeq < prevSessSeq) return
            sessSeqMap.set(detail.id, Math.max(prevSessSeq, evSeq))
            const digest = summarizeSessionDetailToDigest(detail, running)
            let liveMap = hostLiveDigestsRef.current.get(hostId)
            if (!liveMap) {
              liveMap = new Map()
              hostLiveDigestsRef.current.set(hostId, liveMap)
            }
            liveMap.set(digest.id, { seq: evSeq, digest })
            detailLiveEventGenRef.current.set(`${hostId}:${detail.id}`, ++detailReqGenRef.current)
            if (openRemoteSessionRef.current?.hostId === hostId && openRemoteSessionRef.current?.sessionId === detail.id) {
              setOpenRemoteSession((cur) =>
                cur && cur.hostId === hostId && cur.sessionId === detail.id
                  ? { ...cur, loading: false, running, detail, error: null }
                  : cur,
              )
            }
            setRemotePanels((prev) => {
              const cur = prev[hostId]
              if (!cur) return prev
              const nextList = [digest, ...cur.sessions.data.filter((s) => s.id !== digest.id)]
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              return {
                ...prev,
                [hostId]: {
                  ...cur,
                  sessions: { status: 'ready', data: nextList, error: null, updatedAt: new Date().toISOString() },
                },
              }
            })
          } else if (innerCh === 'acp:session:deleted' && typeof inner.sessionId === 'string') {
            const delId = inner.sessionId
            if (rawSeq !== null && rawSeq < hostFloor) return
            const evSeq = nextEffectiveSeq()
            const sessSeqMap = getSessionSeqMap()
            const prevSessSeq = sessSeqMap.get(delId) ?? -1
            if (rawSeq !== null && evSeq < prevSessSeq) return
            sessSeqMap.set(delId, Math.max(prevSessSeq, evSeq))
            let tombMap = hostDeletedTombstonesRef.current.get(hostId)
            if (!tombMap) {
              tombMap = new Map()
              hostDeletedTombstonesRef.current.set(hostId, tombMap)
            }
            tombMap.set(delId, Math.max(tombMap.get(delId) || 0, evSeq))
            hostLiveDigestsRef.current.get(hostId)?.delete(delId)
            detailLiveEventGenRef.current.set(`${hostId}:${delId}`, ++detailReqGenRef.current)
            if (openRemoteSessionRef.current?.hostId === hostId && openRemoteSessionRef.current?.sessionId === delId) {
              drawerOpGenRef.current += 1
              setOpenRemoteSession(null)
            }
            setRemotePanels((prev) => {
              const cur = prev[hostId]
              if (!cur) return prev
              const nextList = cur.sessions.data.filter((s) => s.id !== delId)
              return {
                ...prev,
                [hostId]: {
                  ...cur,
                  sessions: {
                    ...cur.sessions,
                    status: nextList.length > 0 ? 'ready' : 'empty',
                    data: nextList,
                    updatedAt: new Date().toISOString(),
                  },
                },
              }
            })
          }
        }
      },
      () => {},
    )
  }, [refresh])

  useEffect(() => {
    if (!pairing && !mesh.pairing) return
    const timer = window.setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (pairing && current >= pairing.expiresAt) setPairing(null)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [pairing, mesh.pairing])

  useEffect(() => {
    if (!pairing || !status) return
    if (!status.pairing || (pairing.pairingId && status.pairing.pairingId && status.pairing.pairingId !== pairing.pairingId)) {
      setPairing(null)
    }
  }, [pairing, status])

  const loadRemoteNodeData = useCallback(
    async (hostId: string) => {
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller
      const gen = ++inspectGenRef.current

      setRemotePanels((prev) => {
        const cur = prev[hostId] || createEmptyPanelState()
        return {
          ...prev,
          [hostId]: {
            loading: true,
            sessions: cur.sessions.status === 'idle' ? { ...cur.sessions, status: 'loading', error: null } : { ...cur.sessions, error: null },
            overview: cur.overview.status === 'idle' ? { ...cur.overview, status: 'loading', error: null } : { ...cur.overview, error: null },
          },
        }
      })

      const [sessRes] = await Promise.allSettled([
        rpc<{ epoch?: unknown; seq?: unknown; sessions?: unknown }>('peers.sessions', { hostId }, controller.signal),
      ])

      if (controller.signal.aborted || inspectGenRef.current !== gen || activeInspectHostRef.current !== hostId) {
        return
      }

      const nowIso = new Date().toISOString()
      setRemotePanels((prev) => {
        const cur = prev[hostId] || createEmptyPanelState()

        let sessions: RemoteSectionState<RemoteSessionDigest[]>
        if (sessRes.status === 'fulfilled') {
          const snapEpoch =
            typeof sessRes.value?.epoch === 'string' && sessRes.value.epoch ? sessRes.value.epoch : null
          if (snapEpoch) {
            const prevEpoch = hostEpochRef.current.get(hostId)
            if (prevEpoch && prevEpoch !== snapEpoch) {
              hostSnapshotFloorRef.current.delete(hostId)
              hostSessionSeqRef.current.delete(hostId)
              hostSeqWatermarkRef.current.delete(hostId)
              hostLiveDigestsRef.current.delete(hostId)
              hostDeletedTombstonesRef.current.delete(hostId)
            }
            hostEpochRef.current.set(hostId, snapEpoch)
          }
          const snapSeq =
            typeof sessRes.value?.seq === 'number' && Number.isFinite(sessRes.value.seq) ? sessRes.value.seq : 0
          const prevWatermark = hostSeqWatermarkRef.current.get(hostId) || 0
          if (snapSeq > prevWatermark) hostSeqWatermarkRef.current.set(hostId, snapSeq)
          const prevFloor = hostSnapshotFloorRef.current.get(hostId) ?? -1
          if (snapSeq > prevFloor) hostSnapshotFloorRef.current.set(hostId, snapSeq)

          let sessSeqMap = hostSessionSeqRef.current.get(hostId)
          if (!sessSeqMap) {
            sessSeqMap = new Map()
            hostSessionSeqRef.current.set(hostId, sessSeqMap)
          }

          const rawList = normalizeRemoteSessions(sessRes.value?.sessions)
          const rawIds = new Set(rawList.map((s) => s.id))
          const tombMap = hostDeletedTombstonesRef.current.get(hostId)
          if (tombMap) {
            for (const [delId, delSeq] of [...tombMap.entries()]) {
              if (snapSeq >= delSeq && !rawIds.has(delId)) tombMap.delete(delId)
            }
          }
          const mergedById = new Map<string, RemoteSessionDigest>()
          for (const item of rawList) {
            const delSeq = tombMap?.get(item.id) ?? -1
            if (delSeq > snapSeq) continue
            mergedById.set(item.id, item)
            const prevS = sessSeqMap.get(item.id) ?? -1
            if (snapSeq > prevS) sessSeqMap.set(item.id, snapSeq)
          }
          const liveMap = hostLiveDigestsRef.current.get(hostId)
          if (liveMap) {
            for (const [sid, entry] of [...liveMap.entries()]) {
              if (entry.seq <= snapSeq) {
                liveMap.delete(sid)
                continue
              }
              const delSeq = tombMap?.get(sid) ?? -1
              if (delSeq >= entry.seq) {
                liveMap.delete(sid)
                continue
              }
              mergedById.set(sid, entry.digest)
              const prevS = sessSeqMap.get(sid) ?? -1
              if (entry.seq > prevS) sessSeqMap.set(sid, entry.seq)
            }
          }
          const list = [...mergedById.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          sessions = { status: list.length > 0 ? 'ready' : 'empty', data: list, error: null, updatedAt: nowIso }
        } else {
          const err = classifyRemoteError(sessRes.reason, isEn)
          sessions = { status: err.status, data: cur.sessions.data, error: err.message, updatedAt: cur.sessions.updatedAt }
        }

        const overview: RemoteSectionState<Record<string, unknown> | null> = {
          status: 'ready',
          data: normalizeRemoteStats(null),
          error: null,
          updatedAt: nowIso,
        }

        return {
          ...prev,
          [hostId]: { loading: false, sessions, overview },
        }
      })
    },
    [isEn],
  )

  loadRemoteNodeDataRef.current = loadRemoteNodeData

  useEffect(() => {
    activeInspectHostRef.current = inspectHostId
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    if (openRemoteSessionRef.current && openRemoteSessionRef.current.hostId !== inspectHostId) {
      drawerOpGenRef.current += 1
      setOpenRemoteSession(null)
    }
    if (inspectHostId) {
      void loadRemoteNodeData(inspectHostId)
    }
    return () => {
      inspectAbortRef.current?.abort()
      inspectAbortRef.current = null
    }
  }, [inspectHostId, loadRemoteNodeData])

  // 单一权威订阅生命周期（严格绑定实际抽屉可见性，覆盖标签切换、主机切换、收起、删除、断线重连与卸载，P2-04）
  const drawerVisible = Boolean(
    hubTab === 'remote' &&
    inspectTab === 'sessions' &&
    openRemoteSession &&
    inspectHostId === openRemoteSession.hostId,
  )
  const activeSubHostId = drawerVisible && openRemoteSession ? openRemoteSession.hostId : null
  const activeSubSessionId = drawerVisible && openRemoteSession ? openRemoteSession.sessionId : null
  const activeSubPeerOnline = Boolean(
    activeSubHostId && mesh.peers.some((p) => p.hostId === activeSubHostId && p.online && !p.revoked),
  )
  useEffect(() => {
    if (!activeSubHostId || !activeSubSessionId || !activeSubPeerOnline) return
    void rpc('peers.subscribe', { hostId: activeSubHostId, sessionId: activeSubSessionId }).catch(() => {})
    return () => {
      void rpc('peers.subscribe', { hostId: activeSubHostId, sessionId: null }).catch(() => {})
    }
  }, [activeSubHostId, activeSubSessionId, activeSubPeerOnline])

  const remaining = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0

  const toggle = async (enabled: boolean, overrideRelay?: string) => {
    setBusy(true)
    try {
      const relayUrl = overrideRelay !== undefined ? overrideRelay : connectMode === 'lan' ? '' : relayDraft.trim()
      const next = await rpc<MobileLinkStatus>('mobile.setEnabled', { enabled, relayUrl })
      setStatus(next)
      setRelayDraft(next.relayUrl || '')
      setConnectMode(next.relayUrl ? 'relay' : 'lan')
      setCustomRelayMode(Boolean(next.relayUrl))
      if (next.relayUrl) setPeerRelayInput((prev) => prev || next.relayUrl)
      if (!enabled) setPairing(null)
      if (!enabled) {
        onToast('info', t('已关闭设备互联', 'Device link turned off'))
      } else if (!next.relayUrl) {
        onToast('success', t('已切换为纯局域网直连', 'Switched to LAN Direct'), t('同一 Wi-Fi / Tailscale 下自动加密直连', 'Direct E2E over LAN or Tailscale'))
      } else {
        onToast('success', t('自建中继已保存并生效', 'Private relay saved & active'), next.relayUrl)
      }
    } catch (err) {
      onToast(
        'error',
        enabled ? t('开启设备互联失败', 'Failed to enable device link') : t('关闭失败', 'Failed to turn off'),
        err instanceof Error ? err.message : String(err),
      )
    } finally {
      setBusy(false)
    }
  }

  /** 一键开启互联并立刻生成配对二维码与链接 */
  const oneClickEnableAndPair = async () => {
    if (busy || generatingPairing) return
    const gen = ++pairingGenRef.current
    const seqBefore = statusEventSeqRef.current
    setBusy(true)
    setGeneratingPairing(true)
    try {
      const useRelay = connectMode === 'relay' && relayDraft.trim().length > 0
      const res = await rpc<{
        status: MobileLinkStatus
        pairing: { pairingId?: string; link: string; shortCode: string | null; expiresAt: number } | null
      }>('mobile.quickSetup', {
        mode: useRelay ? 'relay' : 'lan',
        relayUrl: useRelay ? relayDraft.trim() : '',
        createPairing: true,
      })
      if (!mountedRef.current) return
      const returnedPid = res.pairing?.pairingId ?? res.status.pairing?.pairingId ?? null
      const staleBeforeQr =
        (returnedPid && latestStatusPairingIdRef.current !== null && latestStatusPairingIdRef.current !== returnedPid) ||
        (!returnedPid && pairingGenRef.current !== gen) ||
        (returnedPid && latestStatusPairingIdRef.current === null && pairingGenRef.current !== gen)
      if (staleBeforeQr) return

      // 仅在 RPC 返回期间没有更新的 SSE 状态事件时提交快照，绝不在 QR 编码完成后覆盖新状态（P1-N05）
      if (statusEventSeqRef.current === seqBefore) {
        setStatus(res.status)
        latestStatusPairingIdRef.current = returnedPid
      }
      setRelayDraft(res.status.relayUrl || '')

      const nextPairing = res.pairing
        ? {
            ...res.pairing,
            qr: await QRCode.toDataURL(res.pairing.link, { margin: 1, width: 360, errorCorrectionLevel: 'M' }),
          }
        : null
      if (!mountedRef.current) return
      if (nextPairing) {
        const livePid = latestStatusPairingIdRef.current
        if (
          Date.now() >= nextPairing.expiresAt ||
          (livePid !== null && nextPairing.pairingId && livePid !== nextPairing.pairingId) ||
          (livePid === null && pairingGenRef.current !== gen)
        ) {
          return
        }
        latestStatusPairingIdRef.current = nextPairing.pairingId ?? null
        setPairing(nextPairing)
        setNow(Date.now())
      }
      onToast(
        'success',
        t('一键配置完成，已生成配对二维码', 'One-click setup complete — QR code ready'),
        res.status.lanAddresses?.[0] ? `${t('局域网直连', 'LAN')}: ${res.status.lanAddresses[0]}` : undefined,
      )
    } catch (err) {
      if (!mountedRef.current) return
      onToast('error', t('一键配置失败', 'One-click setup failed'), err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) {
        setBusy(false)
        setGeneratingPairing(false)
      }
    }
  }

  const startPairing = async () => {
    if (generatingPairing) return
    const gen = ++pairingGenRef.current
    setGeneratingPairing(true)
    try {
      const res = await rpc<{ pairingId?: string; link: string; shortCode: string | null; expiresAt: number }>('mobile.createPairing')
      if (!mountedRef.current) return
      const qr = await QRCode.toDataURL(res.link, { margin: 1, width: 360, errorCorrectionLevel: 'M' })
      if (!mountedRef.current) return
      const livePid = latestStatusPairingIdRef.current
      if (
        Date.now() >= res.expiresAt ||
        (livePid !== null && res.pairingId && livePid !== res.pairingId) ||
        (livePid === null && pairingGenRef.current !== gen)
      ) {
        return
      }
      latestStatusPairingIdRef.current = res.pairingId ?? null
      setPairing({ ...res, qr })
      setNow(Date.now())
    } catch (err) {
      if (!mountedRef.current) return
      onToast('error', t('生成配对码失败', 'Failed to generate pairing code'), err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) setGeneratingPairing(false)
    }
  }

  const cancelPairing = async () => {
    pairingGenRef.current += 1
    latestStatusPairingIdRef.current = null
    setPairing(null)
    try {
      await rpc('mobile.cancelPairing')
    } catch (err) {
      onToast('error', t('取消配对失败', 'Failed to cancel pairing'), err instanceof Error ? err.message : String(err))
    }
  }

  const generateLinuxConfig = async () => {
    setLinuxGenerating(true)
    try {
      const spec = await rpc<LinuxDeploySpecResponse>('mobile.linuxDeploySpec', {
        mode: linuxMode,
        hostName: linuxName.trim() || 'linux-prod',
        withRelay: linuxWithRelay,
        publicOrigin: linuxOrigin.trim(),
        lanAdvertiseHost: linuxLanHost.trim(),
      })
      setLinuxSpec(spec)
    } catch (err) {
      onToast('error', t('生成 Linux 部署配置失败', 'Failed to build Linux deploy config'), err instanceof Error ? err.message : String(err))
    } finally {
      setLinuxGenerating(false)
    }
  }

  const copyText = async (text: string, title: string, detail?: string) => {
    try {
      await navigator.clipboard.writeText(text)
      onToast('success', title, detail)
    } catch {
      onToast('error', t('复制失败', 'Copy failed'), text)
    }
  }

  const executeRevokeInbound = async (deviceId: string, name: string) => {
    try {
      await rpc('mobile.revokeDevice', { deviceId })
      onToast('info', t('已移除设备', 'Device removed'), name)
    } catch (err) {
      onToast('error', t('移除失败', 'Failed to remove device'), err instanceof Error ? err.message : String(err))
    }
  }

  const revokeInbound = (deviceId: string, name: string) => {
    const confirmMsg = isEn
      ? `Removing "${name}" will disconnect it immediately and require re-pairing. Continue?`
      : `移除「${name}」后，该设备需要重新配对才能连接。确定移除？`
    if (onRequestConfirm) {
      onRequestConfirm({
        title: t(`移除设备「${name}」`, `Remove device "${name}"`),
        description: confirmMsg,
        confirmLabel: t('确认移除', 'Remove'),
        danger: true,
        onConfirm: () => executeRevokeInbound(deviceId, name),
      })
      return
    }
    void executeRevokeInbound(deviceId, name)
  }

  const saveDeviceRename = async (deviceId: string) => {
    const nextName = renameDraft.trim()
    if (!nextName) {
      setRenamingDeviceId(null)
      return
    }
    try {
      await rpc('mobile.renameDevice', { deviceId, name: nextName })
      setRenamingDeviceId(null)
      onToast('success', t('已重命名设备', 'Device renamed'), nextName)
    } catch (err) {
      onToast('error', t('重命名失败', 'Rename failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const updateInboundGrant = (deviceId: string, name: string, grant: PeerGrantMode) => {
    const apply = async () => {
      try {
        await rpc('mobile.setGrant', { deviceId, grant })
        onToast('success', t('已更新设备权限', 'Updated device permission'), grantLabel(grant, isEn))
      } catch (err) {
        onToast('error', t('更新权限失败', 'Failed to update permission'), err instanceof Error ? err.message : String(err))
      }
    }
    if (grant !== 'full') return void apply()
    const title = t(`给「${name}」完全访问权限？`, `Give "${name}" full access?`)
    const description = t(
      '它发起的任务可以不经确认就修改文件和运行命令，也能读取项目源码，管理插件、MCP、智能体和平台账号。只给你自己的设备开启，可随时改回。',
      'Its tasks can edit files and run commands without asking. It can also read project source and manage plugins, MCP servers, agents and platform accounts. Only enable this for your own devices. You can change it back at any time.',
    )
    if (onRequestConfirm) {
      onRequestConfirm({ title, description, confirmLabel: t('完全访问', 'Full Access'), danger: true, onConfirm: apply })
    } else if (window.confirm(`${title}\n\n${description}`)) void apply()
  }

  const setRemoteControl = (deviceId: string, name: string, enabled: boolean) => {
    const apply = async () => {
      try {
        const res = await rpc<{ ok: boolean }>('mobile.setRemote', { deviceId, enabled })
        if (!res.ok) throw new Error(t('设备已移除', 'Device was removed'))
        onToast('success', enabled ? t('已允许遥控', 'Remote control on') : t('已关闭遥控', 'Remote control off'), name)
      } catch (err) {
        onToast('error', t('更新遥控权限失败', 'Failed to update remote control'), err instanceof Error ? err.message : String(err))
      }
    }
    if (!enabled) return void apply()
    const title = t(`允许「${name}」遥控这台电脑？`, `Let "${name}" control this computer?`)
    const description = t(
      '该设备可以看到并操作整个桌面，包括所有软件和 hsocial 自己的确认按钮，也能打开终端运行任意命令，不再逐条确认。只给你自己的设备开启，可随时关闭。',
      'It can see and use the whole desktop, including every app and the approval buttons in hsocial, and run any command in a terminal, without confirming each step. Only enable this for your own devices. You can turn it off at any time.',
    )
    if (onRequestConfirm) {
      onRequestConfirm({ title, description, confirmLabel: t('允许遥控', 'Allow'), danger: true, onConfirm: apply })
    } else if (window.confirm(`${title}\n\n${description}`)) void apply()
  }

  const connectRemotePeer = async () => {
    setConnectingPeer(true)
    try {
      const pairOpts = {
        bidirectional: peerBidirectional,
        reciprocalGrant: peerReciprocalGrant,
      }
      if (peerAddMode === 'link') {
        const link = peerLinkInput.trim()
        if (!link) throw new Error(t('请粘贴目标主机生成的配对链接', 'Please paste a pairing link'))
        const next = await rpc<PeerMeshStatus>('peers.pairLink', { link, ...pairOpts })
        setMesh(next)
        setPeerLinkInput('')
      } else {
        const code = peerCodeInput.trim()
        const relayUrl = (peerRelayInput || status?.relayUrl || '').trim()
        if (!code || !relayUrl) throw new Error(t('请输入 8 位短码与中继地址', 'Please enter both short code and relay URL'))
        const next = await rpc<PeerMeshStatus>('peers.pairCode', { code, relayUrl, ...pairOpts })
        setMesh(next)
        setPeerCodeInput('')
      }
      setShowAddPeer(false)
      setHubTab('remote')
    } catch (err) {
      onToast('error', t('发起节点配对失败', 'Failed to start node pairing'), err instanceof Error ? err.message : String(err))
    } finally {
      setConnectingPeer(false)
    }
  }

  /** One field for both a pairing link and an 8-character short code. */
  const quickConnect = async () => {
    const raw = quickInput.trim()
    if (!raw || quickConnecting) return
    setQuickConnecting(true)
    try {
      const pairOpts = { bidirectional: true, reciprocalGrant: meshInviteGrant }
      const compact = raw.replace(/[\s-]/g, '')
      let next: PeerMeshStatus
      if (raw.includes('://') || raw.length > 20) {
        next = await rpc<PeerMeshStatus>('peers.pairLink', { link: raw, ...pairOpts })
      } else if (/^[A-Za-z0-9]{6,10}$/.test(compact)) {
        const relayUrl = (status?.relayUrl || peerRelayInput || '').trim()
        if (!relayUrl) {
          throw new Error(t('短码需要经过中继。请在对方设备复制「配对链接」粘贴到这里，或在高级设置中配置中继。', 'Short codes need a relay. Paste the pairing link instead, or configure a relay under Advanced.'))
        }
        next = await rpc<PeerMeshStatus>('peers.pairCode', { code: compact, relayUrl, ...pairOpts })
      } else {
        throw new Error(t('无法识别：请粘贴对方的配对链接，或输入 8 位短码', 'Not recognised: paste a pairing link or an 8-character code'))
      }
      setMesh(next)
      setQuickInput('')
      setHubTab('remote')
    } catch (err) {
      onToast('error', t('连接失败', 'Could not connect'), err instanceof Error ? err.message : String(err))
    } finally {
      setQuickConnecting(false)
    }
  }

  const cancelOutgoingPairing = async () => {
    try {
      const next = await rpc<PeerMeshStatus>('peers.cancelPairing')
      setMesh(next)
    } catch (err) {
      onToast('error', t('取消节点配对失败', 'Failed to cancel peer pairing'), err instanceof Error ? err.message : String(err))
    }
  }

  const executeRemoveRemotePeer = async (peer: RemotePeerSummary) => {
    try {
      await rpc('peers.remove', { hostId: peer.hostId })
      if (inspectHostId === peer.hostId) setInspectHostId(null)
      if (openRemoteSessionRef.current?.hostId === peer.hostId) {
        drawerOpGenRef.current += 1
        setOpenRemoteSession(null)
      }
      hostEpochRef.current.delete(peer.hostId)
      hostSnapshotFloorRef.current.delete(peer.hostId)
      hostSessionSeqRef.current.delete(peer.hostId)
      hostSeqWatermarkRef.current.delete(peer.hostId)
      hostLiveDigestsRef.current.delete(peer.hostId)
      hostDeletedTombstonesRef.current.delete(peer.hostId)
      setRemotePanels((prev) => {
        const next = { ...prev }
        delete next[peer.hostId]
        return next
      })
      setRemotePromptDrafts((prev) => {
        const next = { ...prev }
        delete next[peer.hostId]
        return next
      })
      setRemoteFollowUpDrafts((prev) => {
        const prefix = `${peer.hostId}:`
        const next: Record<string, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (!k.startsWith(prefix)) next[k] = v
        }
        return next
      })
      onToast('info', t('已移除远端节点', 'Remote node removed'), peer.name)
    } catch (err) {
      onToast('error', t('移除远端节点失败', 'Failed to remove remote node'), err instanceof Error ? err.message : String(err))
    }
  }

  const removeRemotePeer = (peer: RemotePeerSummary) => {
    const confirmMsg = isEn
      ? `Disconnect and remove remote node "${peer.name}"?`
      : `确定移除远端节点「${peer.name}」？`
    if (onRequestConfirm) {
      onRequestConfirm({
        title: t(`移除远端节点「${peer.name}」`, `Remove remote node "${peer.name}"`),
        description: confirmMsg,
        confirmLabel: t('确认移除', 'Remove'),
        danger: true,
        onConfirm: () => executeRemoveRemotePeer(peer),
      })
      return
    }
    void executeRemoveRemotePeer(peer)
  }

  const reconnectRemotePeer = async (peer: RemotePeerSummary) => {
    if (peer.revoked) {
      onToast('info', t('节点已被撤销', 'Node was revoked'), t('请先移除该节点后重新配对', 'Remove this node and pair again'))
      return
    }
    try {
      await rpc('peers.reconnect', { hostId: peer.hostId })
      onToast('info', t('正在重连远端节点', 'Reconnecting remote node'))
    } catch (err) {
      onToast('error', t('重连失败', 'Reconnect failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const fetchRemoteSessionDetail = useCallback(
    async (hostId: string, sessionId: string, expectedDrawerGen: number, showLoading: boolean) => {
      const reqGen = ++detailReqGenRef.current
      if (showLoading) {
        setOpenRemoteSession({ hostId, sessionId, loading: true, running: false, detail: null, error: null })
      }
      try {
        const res = await rpc<{ session?: AcpSessionDetail | null; running?: boolean }>('peers.sessionDetail', {
          hostId,
          sessionId,
        })
        if (
          !mountedRef.current ||
          drawerOpGenRef.current !== expectedDrawerGen ||
          openRemoteSessionRef.current?.hostId !== hostId ||
          openRemoteSessionRef.current?.sessionId !== sessionId
        ) {
          return
        }
        // P1-12: 若请求在途期间已收到更新的实时事件或删除事件，绝不以旧详情响应覆盖最新状态
        if ((detailLiveEventGenRef.current.get(`${hostId}:${sessionId}`) || 0) > reqGen) return
        if (hostDeletedTombstonesRef.current.get(hostId)?.has(sessionId)) return
        setOpenRemoteSession({
          hostId,
          sessionId,
          loading: false,
          running: Boolean(res?.running),
          detail: res?.session ?? null,
          error: res?.session ? null : t('远端会话不存在或已删除', 'Remote session not found'),
        })
      } catch (err) {
        if (
          !mountedRef.current ||
          drawerOpGenRef.current !== expectedDrawerGen ||
          openRemoteSessionRef.current?.hostId !== hostId ||
          openRemoteSessionRef.current?.sessionId !== sessionId
        ) {
          return
        }
        if ((detailLiveEventGenRef.current.get(`${hostId}:${sessionId}`) || 0) > reqGen) return
        setOpenRemoteSession((cur) =>
          cur && cur.hostId === hostId && cur.sessionId === sessionId
            ? { ...cur, loading: false, error: err instanceof Error ? err.message : String(err) }
            : cur,
        )
      }
    },
    [t],
  )

  const openRemoteSessionDetail = useCallback(
    async (hostId: string, sessionId: string) => {
      const nextGen = ++drawerOpGenRef.current
      await fetchRemoteSessionDetail(hostId, sessionId, nextGen, true)
    },
    [fetchRemoteSessionDetail],
  )

  const closeRemoteSessionDetail = useCallback(() => {
    drawerOpGenRef.current += 1
    setOpenRemoteSession(null)
  }, [])

  const sendRemoteFollowUp = async () => {
    const cur = openRemoteSession
    if (!cur) return
    const { hostId, sessionId, detail } = cur
    const key = `${hostId}:${sessionId}`
    const text = (remoteFollowUpDrafts[key] || '').trim()
    if (!text || remoteFollowUpBusy[key]) return
    const opGen = drawerOpGenRef.current
    const submittedRev = followUpDraftRevRef.current.get(key) || 0
    setRemoteFollowUpBusy((prev) => ({ ...prev, [key]: true }))
    try {
      await rpc('peers.prompt', {
        hostId,
        sessionId,
        text,
        agentId: detail?.agentId,
      })
      if (!mountedRef.current) return
      if ((followUpDraftRevRef.current.get(key) || 0) === submittedRev) {
        setRemoteFollowUpDrafts((prev) => ({ ...prev, [key]: '' }))
      }
      if (
        drawerOpGenRef.current === opGen &&
        openRemoteSessionRef.current?.hostId === hostId &&
        openRemoteSessionRef.current?.sessionId === sessionId
      ) {
        setOpenRemoteSession((prev) =>
          prev && prev.hostId === hostId && prev.sessionId === sessionId ? { ...prev, running: true } : prev,
        )
        void fetchRemoteSessionDetail(hostId, sessionId, opGen, false)
      }
    } catch (err) {
      onToast('error', t('发送远端追问失败', 'Failed to send follow-up'), err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) {
        setRemoteFollowUpBusy((prev) => ({ ...prev, [key]: false }))
      }
    }
  }

  const cancelRemoteSessionRun = async (hostId: string, sessionId: string) => {
    try {
      await rpc('peers.cancel', { hostId, sessionId })
      onToast('info', t('已请求停止远端任务', 'Requested stop on remote session'))
    } catch (err) {
      onToast('error', t('停止远端任务失败', 'Failed to stop remote session'), err instanceof Error ? err.message : String(err))
    }
  }

  const dispatchRemotePrompt = async (hostId: string, preferredAgentId?: string) => {
    const text = (remotePromptDrafts[hostId] || '').trim()
    if (!text || remotePromptBusyByHost[hostId]) return
    const submittedRev = promptDraftRevRef.current.get(hostId) || 0
    const startDrawerGen = drawerOpGenRef.current
    setRemotePromptBusyByHost((prev) => ({ ...prev, [hostId]: true }))
    try {
      const agentId = preferredAgentId || remoteAgentByHost[hostId] || undefined
      const created = await rpc<{ session?: { id?: string } }>('peers.createSession', {
        hostId,
        title: text.slice(0, 28),
        ...(agentId ? { agentId } : {}),
      })
      const sid = created?.session?.id
      if (!sid) throw new Error(t('远端创建会话失败', 'Failed to create remote session'))
      await rpc('peers.prompt', { hostId, sessionId: sid, text, ...(agentId ? { agentId } : {}) })
      if (!mountedRef.current) return
      if ((promptDraftRevRef.current.get(hostId) || 0) === submittedRev) {
        setRemotePromptDrafts((prev) => ({ ...prev, [hostId]: '' }))
      }
      onToast('success', t('已派发指令到远端节点', 'Dispatched prompt to remote node'))
      if (activeInspectHostRef.current === hostId) {
        void loadRemoteNodeData(hostId)
        if (drawerOpGenRef.current === startDrawerGen) {
          void openRemoteSessionDetail(hostId, sid)
        }
      }
    } catch (err) {
      onToast('error', t('远端派发失败', 'Remote dispatch failed'), err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current) {
        setRemotePromptBusyByHost((prev) => ({ ...prev, [hostId]: false }))
      }
    }
  }

  const answerRemotePermission = async (hostId: string, sessionId: string, permissionId: string, decision: 'allow_once' | 'reject') => {
    const busyKey = `perm:${hostId}:${sessionId}:${permissionId}`
    if (remoteActionBusy[busyKey]) return
    setRemoteActionBusy((prev) => ({ ...prev, [busyKey]: true }))
    try {
      await rpc('peers.permission', { hostId, sessionId, permissionId, decision })
      onToast('success', decision === 'reject' ? t('已拒绝远端写入', 'Rejected remote write') : t('已放行远端写入', 'Approved remote write'))
      if (activeInspectHostRef.current === hostId) void loadRemoteNodeData(hostId)
    } catch (err) {
      onToast('error', t('处理远端审批失败', 'Failed to resolve remote approval'), err instanceof Error ? err.message : String(err))
    } finally {
      setRemoteActionBusy((prev) => ({ ...prev, [busyKey]: false }))
    }
  }

  const conn = summarizeStatus(status, isEn)
  const lanPort = status?.lanPort ?? 18642
  const firewallCmd =
    diag?.firewallCommand ||
    `netsh advfirewall firewall add rule name="Desktop Mobile LAN" dir=in action=allow protocol=TCP localport=${lanPort} profile=any`
  const activeRelayUrl = status?.relayUrl || ''
  const relayNeedsAttention = Boolean(status?.enabled && activeRelayUrl && status.relayConnection === 'error')
  const relayPanelOpen = showRelayConfig || relayNeedsAttention || customRelayMode
  const selectedPreset: 'lan' | 'custom' =
    customRelayMode || connectMode === 'relay' || Boolean(activeRelayUrl) ? 'custom' : 'lan'
  const draftHasSecret = relayDraft.includes('#') || relayDraft.includes('hrk_')
  const relayChanged = useMemo(
    () =>
      Boolean(
        draftSynced &&
          status &&
          (connectMode === 'lan' ? '' : relayDraft.trim()) !== (status.relayUrl || ''),
      ),
    [draftSynced, status, connectMode, relayDraft],
  )
  const canPair = Boolean(status?.enabled && (status.lanListening || status.relayConnection === 'online' || status.connection === 'online'))
  const neverText = t('从未连接', 'Never connected')
  const onlinePeerCount = mesh.peers.filter((p) => p.online && !p.revoked).length
  const onlineInboundCount = (status?.devices || []).filter((d) => d.online).length

  return (
    <div className="mx-auto w-full max-w-[1160px] space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      {/* Header: clean studio heading + quick actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-[21px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {t('设备互联', 'Device Mesh')}
            </h1>
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
              style={{
                background: conn.isOnline ? 'var(--success-tint)' : 'var(--bg-subtle)',
                color: conn.color,
              }}
            >
              {conn.isOnline ? <Wifi size={11} /> : <WifiOff size={11} />}
              <span>{conn.text}</span>
            </span>
          </div>
          <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('把另一台电脑、Linux 服务器或手机连到这台电脑，支持纯局域网直连与自建私有中继，全程端到端加密。', 'Link Macs, Windows, Linux servers or phones over LAN direct or your own self-hosted relay with E2EE.')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setHubTab('relays')}
            className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
            style={hubTab === 'relays' ? { background: 'var(--bg-selected)', color: 'var(--text-primary)' } : undefined}
          >
            <Server size={12.5} style={{ color: 'var(--accent)' }} />
            <span>{t('中继服务器', 'Relays')}</span>
            {relayData && relayData.relays.length > 0 && (
              <span className="tabular rounded-full px-1.5 py-0.2 text-[10px] font-semibold" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                {relayData.relays.length}
              </span>
            )}
          </button>
          <button type="button" disabled={diagLoading} onClick={() => void runDiagnostics()} className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]">
            <Activity size={12.5} className={diagLoading ? 'animate-pulse' : ''} />
            <span>{diagLoading ? t('诊断中…', 'Checking…') : t('诊断', 'Diagnose')}</span>
          </button>
          <button type="button" onClick={() => void refresh()} className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]">
            <RefreshCw size={12.5} />
            <span>{t('刷新', 'Refresh')}</span>
          </button>
          <button
            type="button"
            aria-pressed={advanced}
            onClick={() => setAdvanced((v) => {
              try { localStorage.setItem('hsocial.devices.advanced', v ? '0' : '1') } catch {}
              return !v
            })}
            className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
            style={advanced ? { background: 'var(--bg-selected)' } : undefined}
          >
            <Wrench size={12.5} />
            <span>{advanced ? t('收起高级', 'Less') : t('高级', 'Advanced')}</span>
          </button>
        </div>
      </div>

      {/* Always-visible Active Transport & Custom Relay Quick Strip */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-[13px] border px-4 py-2.5 text-[12px]"
        style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <div className="flex items-center gap-1.5">
            <Monitor size={13.5} style={{ color: 'var(--text-secondary)' }} />
            {editingHostName ? (
              <div className="flex items-center gap-1">
                <input
                  value={hostNameDraft}
                  onChange={(e) => setHostNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveLocalHostName()
                    if (e.key === 'Escape') setEditingHostName(false)
                  }}
                  autoFocus
                  maxLength={64}
                  className="hs-input h-6.5 w-40 px-2 text-[12px]"
                />
                <button type="button" disabled={savingHostName} onClick={() => void saveLocalHostName()} className="hs-btn-primary h-6.5 px-2 text-[11px]">
                  {t('保存', 'Save')}
                </button>
                <button type="button" onClick={() => setEditingHostName(false)} className="hs-icon-btn !h-6 !w-6">
                  <X size={11} />
                </button>
              </div>
            ) : (
              <>
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>{status?.hostName || t('本机', 'This computer')}</span>
                <button
                  type="button"
                  onClick={() => {
                    setHostNameDraft(status?.hostName || '')
                    setEditingHostName(true)
                  }}
                  title={t('修改本机显示名称', 'Rename this computer')}
                  className="hs-icon-btn !h-5.5 !w-5.5 opacity-60 hover:opacity-100"
                >
                  <Edit3 size={11} />
                </button>
              </>
            )}
          </div>
          <span style={{ color: 'var(--border-strong)' }}>|</span>
          <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
            {t('当前中继：', 'Active relay: ')}
            <strong className="font-mono-code font-medium" style={{ color: 'var(--text-primary)' }}>
              {!status?.enabled
                ? t('未开启', 'Off')
                : !activeRelayUrl
                  ? t('纯局域网直连', 'LAN Direct Only')
                  : activeRelayUrl}
            </strong>
          </span>
        </div>
        <button
          type="button"
          onClick={() => setHubTab('relays')}
          className="inline-flex shrink-0 items-center gap-1 font-medium hover:underline"
          style={{ color: 'var(--accent)' }}
        >
          <Plus size={12} />
          <span>{t('添加 / 切换自建中继', 'Add / Switch Custom Relay')}</span>
        </button>
      </div>

      {/* Live Diagnostics Strip (shown whenever user runs diagnostics) */}
      {diag && !advanced && (
        <div className="hs-card space-y-2 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <Activity size={13.5} style={{ color: 'var(--accent)' }} />
              <span>{t('实时连通性诊断', 'Connectivity Diagnostics')}</span>
            </div>
            <button type="button" onClick={() => setDiag(null)} className="hs-icon-btn !h-6 !w-6">
              <X size={12} />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {diag.checks.map((c) => (
              <div key={c.id} className="flex items-start gap-2 rounded-[9px] border px-2.5 py-2 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                {c.status === 'ok' ? (
                  <CheckCircle2 size={13.5} className="mt-0.5 shrink-0" style={{ color: 'var(--success)' }} />
                ) : (
                  <AlertCircle size={13.5} className="mt-0.5 shrink-0" style={{ color: c.status === 'warn' ? 'var(--warning)' : 'var(--danger)' }} />
                )}
                <div className="min-w-0 flex-1">
                  <div className="font-medium" style={{ color: 'var(--text-primary)' }}>{c.label}</div>
                  <div className="mt-0.5" style={{ color: 'var(--text-tertiary)' }}>{c.detail}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        {/* A. Let another device connect to this one */}
        <div className="hs-card flex flex-col gap-3 p-4">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-[8px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
              <QrCode size={14} />
            </span>
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('让其他设备连接这台电脑', 'Let another device connect here')}</div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>{status?.hostName || t('本机', 'This computer')}</div>
            </div>
          </div>
          {pairing ? (
            <div className="flex flex-wrap items-center gap-3">
              <img src={pairing.qr} alt={t('配对二维码', 'Pairing QR code')} className="h-[112px] w-[112px] rounded-[10px] border bg-white p-1.5" style={{ borderColor: 'var(--border-subtle)' }} />
              <div className="min-w-[160px] flex-1 space-y-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                <div>{t('在对方设备点「连接到另一台设备」，粘贴链接；手机扫码即可。', 'On the other device choose "Connect to another device" and paste the link; phones scan the code.')}</div>
                {pairing.shortCode && (
                  <div className="font-mono-code inline-block rounded-[7px] px-2.5 py-0.5 text-[17px] font-semibold tracking-[0.14em]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)' }}>
                    {pairing.shortCode}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void copyText(pairing.link, t('已复制配对链接', 'Pairing link copied'), t('粘贴到另一台设备的「连接到另一台设备」', 'Paste it under "Connect to another device"'))}
                    className="hs-btn-primary flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]"
                  >
                    <Copy size={11} />
                    <span>{t('复制配对链接', 'Copy link')}</span>
                  </button>
                  <button type="button" onClick={() => void cancelPairing()} className="hs-btn-ghost flex h-7.5 items-center gap-1 px-2 text-[11.5px]">
                    <X size={11} />
                    <span>{t('取消', 'Cancel')}</span>
                  </button>
                </div>
                <div className="text-[11px]" style={{ color: remaining < 30 ? 'var(--danger)' : 'var(--text-tertiary)' }}>
                  {remaining > 0
                    ? t(`${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后失效 · 对方连接后需在此核对确认码`, `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} · confirm the code here when they connect`)
                    : t('已失效，请重新生成', 'Expired, generate a new one')}
                </div>
              </div>
            </div>
          ) : (
            <>
              <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {t('生成一次性配对链接（含二维码），发给另一台设备即可。', 'Generate a one-time pairing link (with QR code) and open it on the other device.')}
              </p>
              <button
                type="button"
                disabled={busy || generatingPairing}
                onClick={() => void (status?.enabled ? startPairing() : oneClickEnableAndPair())}
                className="hs-btn-primary flex h-9 items-center justify-center gap-1.5 px-3 text-[12.5px]"
              >
                {generatingPairing ? <Loader2 size={13} className="animate-spin" /> : <QrCode size={13} />}
                <span>{t('生成配对链接', 'Generate pairing link')}</span>
              </button>
            </>
          )}
        </div>

        {/* B. Connect this computer to another device */}
        <div className="hs-card flex flex-col gap-3 p-4">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-[8px]" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
              <Link2 size={14} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('连接到另一台设备', 'Connect to another device')}</div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('粘贴对方的配对链接或短码，或直接选附近的设备', "Paste the other device's link or code, or pick a nearby device")}</div>
            </div>
            <button type="button" disabled={scanningMesh} onClick={() => void scanMeshDiscovery()} title={t('重新扫描附近设备', 'Rescan nearby devices')} className="hs-btn-ghost flex h-7 w-7 items-center justify-center">
              <RefreshCw size={12} className={scanningMesh ? 'animate-spin' : ''} />
            </button>
          </div>
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              void quickConnect()
            }}
          >
            <input
              value={quickInput}
              onChange={(e) => setQuickInput(e.target.value)}
              placeholder={t('粘贴配对链接 或 输入 8 位短码', 'Paste pairing link or 8-char code')}
              className="hs-input h-9 min-w-0 flex-1 px-3 text-[12.5px]"
              spellCheck={false}
              autoComplete="off"
            />
            <button type="submit" disabled={!quickInput.trim() || quickConnecting} className="hs-btn-primary flex h-9 shrink-0 items-center gap-1.5 px-3 text-[12.5px]">
              {quickConnecting ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
              <span>{t('连接', 'Connect')}</span>
            </button>
          </form>
          {mesh.pairing && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-[12px]" style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}>
              <span className="flex items-center gap-1.5">
                <Loader2 size={12} className="animate-spin" />
                {t(`正在连接「${mesh.pairing.hostName || mesh.pairing.hostId}」`, `Connecting to "${mesh.pairing.hostName || mesh.pairing.hostId}"`)}
                {mesh.pairing.code && <b className="font-mono-code tracking-[0.12em]" style={{ color: 'var(--text-primary)' }}>{mesh.pairing.code}</b>}
                {mesh.pairing.code && <span>{t('· 请在对方确认相同的码', '· confirm the same code there')}</span>}
              </span>
              <button type="button" onClick={() => void cancelOutgoingPairing()} className="hs-btn-ghost h-6.5 px-2 text-[11px]">{t('取消', 'Cancel')}</button>
            </div>
          )}
          {(() => {
            const nearby = [
              ...(discovery?.sameCardPeers ?? []).map((p) => ({ hostId: p.hostId, name: p.name, platform: p.platform, headless: p.headless, online: p.online, paired: p.paired, pending: p.outgoingStatus === 'pending' ? p.outgoingInviteId ?? null : null, invitable: true })),
              ...(discovery?.lanOnlyPeers ?? []).map((p) => ({ hostId: p.hostId, name: p.name, platform: p.platform, headless: false, online: true, paired: p.paired, pending: null as string | null, invitable: false })),
            ]
            if (nearby.length === 0) {
              return (
                <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  {scanningMesh ? t('正在查找附近的设备…', 'Looking for nearby devices…') : t('附近暂未发现其他设备。对方打开 hsocial 后会自动出现在这里。', 'No nearby devices yet. They appear here once hsocial is open on them.')}
                </div>
              )
            }
            return (
              <div className="divide-y rounded-[9px] border" style={{ borderColor: 'var(--border-subtle)' }}>
                {nearby.map((d) => (
                  <div key={d.hostId} className="flex items-center justify-between gap-2 px-2.5 py-2 text-[12.5px]">
                    <span className="flex min-w-0 items-center gap-2">
                      {d.platform === 'linux' || d.headless ? <Server size={13} /> : <Monitor size={13} />}
                      <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>{d.name}</span>
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: d.online ? 'var(--success)' : 'var(--text-disabled)' }} />
                    </span>
                    {d.paired ? (
                      <span className="flex items-center gap-1 text-[11.5px]" style={{ color: 'var(--success)' }}><CheckCircle2 size={12} />{t('已连接', 'Linked')}</span>
                    ) : d.pending ? (
                      <button type="button" onClick={() => void cancelMeshInvite(d.pending!, d.hostId)} className="hs-btn-ghost h-7 px-2 text-[11.5px]">{t('等待对方确认 · 取消', 'Waiting · Cancel')}</button>
                    ) : d.invitable ? (
                      <button type="button" disabled={invitingHostId === d.hostId || !d.online} onClick={() => void sendMeshInvite(d.hostId, d.name)} className="hs-btn-surface flex h-7 items-center gap-1 px-2.5 text-[11.5px]">
                        {invitingHostId === d.hostId ? <Loader2 size={11} className="animate-spin" /> : <Link2 size={11} />}
                        {t('连接', 'Connect')}
                      </button>
                    ) : (
                      <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{t('请粘贴对方的配对链接', 'Paste its pairing link')}</span>
                    )}
                  </div>
                ))}
              </div>
            )
          })()}
        </div>
      </div>

      {/* 1. This-computer link settings (LAN / relay); the pairing link itself lives in card A above */}
      {advanced && <div className="hs-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-[12px]"
              style={{ background: 'var(--bg-subtle)' }}
            >
              <Monitor size={20} style={{ color: 'var(--text-primary)' }} />
              <span
                className="absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2"
                style={{
                  borderColor: 'var(--bg-card)',
                  background: conn.isOnline ? 'var(--success)' : 'var(--text-disabled)',
                }}
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                {editingHostName ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      value={hostNameDraft}
                      onChange={(e) => setHostNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveLocalHostName()
                        if (e.key === 'Escape') setEditingHostName(false)
                      }}
                      autoFocus
                      maxLength={64}
                      placeholder={t('输入本机显示名称', 'Enter computer name')}
                      className="hs-input h-7 w-44 px-2 text-[13px]"
                    />
                    <button
                      type="button"
                      disabled={savingHostName}
                      onClick={() => void saveLocalHostName()}
                      className="hs-btn-primary h-7 px-2 text-[11px]"
                    >
                      {savingHostName ? <Loader2 size={11} className="animate-spin" /> : t('保存', 'Save')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingHostName(false)}
                      className="hs-icon-btn !h-7 !w-7"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1">
                    <span className="truncate text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {status?.hostName || t('这台电脑', 'This Computer')}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setHostNameDraft(status?.hostName || '')
                        setEditingHostName(true)
                      }}
                      title={t('修改本机显示名称', 'Rename this computer')}
                      className="hs-icon-btn !h-6 !w-6 opacity-65 hover:opacity-100"
                    >
                      <Edit3 size={11.5} />
                    </button>
                  </div>
                )}
                <span
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    background: conn.isOnline ? 'var(--success-tint)' : 'var(--bg-subtle)',
                    color: conn.color,
                  }}
                >
                  {conn.isOnline ? <Wifi size={10.5} /> : <WifiOff size={10.5} />}
                  <span>{conn.text}</span>
                </span>
                {status?.hostId && (
                  <span
                    className="font-mono-code rounded px-1.5 py-0.5 text-[10.5px]"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                  >
                    {status.hostId.slice(0, 10)}
                  </span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {status?.lanListening && status.lanAddresses && status.lanAddresses.length > 0 ? (
                  <span>
                    {t('局域网直连', 'LAN')}{' '}
                    <span className="font-mono-code" style={{ color: 'var(--text-secondary)' }}>
                      {status.lanAddresses[0]}
                    </span>
                    {status.lanAddresses.length > 1 ? ` (+${status.lanAddresses.length - 1})` : ''}
                  </span>
                ) : (
                  <span>{t('开启后即可让 iPhone、Mac、Windows 或 Linux 节点端到端加密连接', 'Enable to accept encrypted connections from iPhone, desktop, or Linux nodes')}</span>
                )}
                {status?.error && <span style={{ color: 'var(--danger)' }}>· {status.error}</span>}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {!status?.enabled ? (
              <button
                type="button"
                disabled={busy || generatingPairing || !status}
                onClick={() => void oneClickEnableAndPair()}
                className="hs-btn-primary flex h-8.5 items-center gap-1.5 px-3.5 text-[12.5px]"
              >
                {busy || generatingPairing ? <Loader2 size={13} className="animate-spin" /> : <QrCode size={13} />}
                <span>{t('一键开启并生成配对码', '1-Click Enable & Pair')}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={generatingPairing || !canPair}
                  onClick={() => void startPairing()}
                  className="hs-btn-primary flex h-8.5 items-center gap-1.5 px-3.5 text-[12.5px]"
                >
                  {generatingPairing ? <Loader2 size={13} className="animate-spin" /> : <QrCode size={13} />}
                  <span>{t('配对手机 / 其他电脑', 'Pair Device')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowRelayConfig((v) => !v)}
                  className="hs-btn-surface flex h-8.5 items-center gap-1.5 px-3 text-[12px]"
                  style={
                    relayPanelOpen
                      ? { background: 'var(--bg-selected)', color: 'var(--text-primary)' }
                      : undefined
                  }
                >
                  <Wrench size={12.5} />
                  <span>{t('中继设置', 'Relay')}</span>
                  {relayNeedsAttention && (
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--danger)' }} />
                  )}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void toggle(false)}
                  className="hs-btn-surface flex h-8.5 items-center gap-1 px-3 text-[12px]"
                >
                  {busy && <Loader2 size={12} className="animate-spin" />}
                  <span>{t('关闭', 'Turn Off')}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Collapsible Relay & Transport Settings (quiet by default once healthy) */}
        {relayPanelOpen && (
          <>
            <div
              className="flex flex-col gap-2.5 border-t px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {t('互联模式', 'Connection Mode')}
                </span>
                <div className="hs-seg inline-flex">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setCustomRelayMode(false)
                      setConnectMode('lan')
                      setRelayDraft('')
                      if (!status?.enabled || activeRelayUrl) {
                        void toggle(true, '')
                      }
                    }}
                    className={`hs-seg-btn !px-2.5 !py-1 !text-[11.5px] ${selectedPreset === 'lan' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('纯局域网直连', 'LAN Direct')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setCustomRelayMode(true)
                      setConnectMode('relay')
                    }}
                    className={`hs-seg-btn !px-2.5 !py-1 !text-[11.5px] ${selectedPreset === 'custom' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('自建私有中继', 'Custom Relay')}
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                {selectedPreset === 'lan' && status?.enabled && !activeRelayUrl && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium"
                    style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
                  >
                    <Check size={11} />
                    <span>{t('已生效', 'Active')}</span>
                  </span>
                )}
                <span>
                  {t('远端节点', 'Remote')} <strong style={{ color: 'var(--text-primary)' }}>{onlinePeerCount}/{mesh.peers.length}</strong>
                </span>
                <span>·</span>
                <span>
                  {t('连入设备', 'Inbound')} <strong style={{ color: 'var(--text-primary)' }}>{onlineInboundCount}/{status?.devices.length ?? 0}</strong>
                </span>
              </div>
            </div>

            {selectedPreset === 'custom' && (
              <div
                className="flex flex-col gap-2 border-t px-4 py-3 sm:flex-row sm:items-center"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="relative flex min-w-0 flex-1 items-center">
                  <input
                    type={draftHasSecret && !showRelaySecret ? 'password' : 'text'}
                    autoComplete="off"
                    value={relayDraft}
                    onChange={(e) => setRelayDraft(e.target.value)}
                    placeholder={t('填写自建中继地址：https://域名#key=hrk_…', 'Enter private relay URL: https://domain#key=hrk_…')}
                    className="hs-input font-mono-code h-8.5 w-full min-w-0 pr-8 pl-2.5 text-[12px]"
                    spellCheck={false}
                  />
                  {draftHasSecret && (
                    <button
                      type="button"
                      onClick={() => setShowRelaySecret((v) => !v)}
                      className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded-[5px] transition hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-tertiary)' }}
                      title={showRelaySecret ? t('隐藏密钥', 'Hide key') : t('显示密钥', 'Show key')}
                    >
                      {showRelaySecret ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {relayChanged || !status?.enabled ? (
                    <button
                      type="button"
                      disabled={busy || !relayDraft.trim()}
                      onClick={() => void toggle(true, relayDraft.trim())}
                      className="hs-btn-primary flex h-8.5 items-center gap-1 px-3 text-[12px] disabled:opacity-45"
                    >
                      {busy && <Loader2 size={12} className="animate-spin" />}
                      <span>{t('保存并应用', 'Save & Apply')}</span>
                    </button>
                  ) : (
                    <span
                      className="inline-flex h-8.5 items-center gap-1 rounded-[8px] px-2.5 text-[12px] font-medium"
                      style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
                    >
                      <Check size={12} />
                      <span>{t('已保存并生效', 'Saved & Active')}</span>
                    </span>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* Live Diagnostics Strip */}
        {diag && (
          <div className="space-y-2 border-t px-4 py-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                <Activity size={13} />
                <span>{t('实时连通性诊断结果', 'Live Connectivity Diagnostics')}</span>
                <span className="text-[11px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                  ({formatTime(diag.checkedAt, '—')})
                </span>
              </div>
              <button type="button" onClick={() => setDiag(null)} className="hs-icon-btn !h-6 !w-6">
                <X size={12} />
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {diag.checks.map((c) => (
                <div
                  key={c.id}
                  className="flex items-start gap-2 rounded-[9px] border px-2.5 py-2 text-[11.5px]"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                >
                  {c.status === 'ok' ? (
                    <CheckCircle2 size={13.5} className="mt-0.5 shrink-0" style={{ color: 'var(--success)' }} />
                  ) : c.status === 'warn' ? (
                    <AlertCircle size={13.5} className="mt-0.5 shrink-0" style={{ color: 'var(--warning)' }} />
                  ) : (
                    <AlertCircle size={13.5} className="mt-0.5 shrink-0" style={{ color: 'var(--danger)' }} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium" style={{ color: 'var(--text-primary)' }}>{c.label}</div>
                    <div className="mt-0.5" style={{ color: 'var(--text-tertiary)' }}>{c.detail}</div>
                  </div>
                </div>
              ))}
            </div>
            {diag.firewallStatus === 'warn' && diag.firewallCommand && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5"
                style={{ borderColor: 'var(--border-default)', background: 'var(--bg-surface)' }}
              >
                <code className="font-mono-code min-w-0 flex-1 break-all text-[11px]" style={{ color: 'var(--text-primary)' }}>
                  {diag.firewallCommand}
                </code>
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      diag.firewallCommand!,
                      t('已复制防火墙放行命令', 'Firewall command copied'),
                      t('请以管理员身份打开 PowerShell 或命令提示符粘贴执行', 'Run in an elevated terminal'),
                    )
                  }
                  className="hs-btn-primary flex h-6.5 shrink-0 items-center gap-1 px-2.5 text-[11px]"
                >
                  <Copy size={10.5} />
                  <span>{t('复制一键放行命令', 'Copy Rule')}</span>
                </button>
              </div>
            )}
            {diag.recentInboundEvents && diag.recentInboundEvents.length > 0 && (
              <div className="rounded-[9px] border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                <div className="mb-1.5 text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {t('最近入站连接轨迹（便于排查手机 / Mac 连入异常）', 'Recent Inbound Connection Trace')}
                </div>
                <div className="max-h-32 space-y-1 overflow-y-auto font-mono-code text-[10.5px]">
                  {diag.recentInboundEvents.slice(0, 8).map((ev, idx) => (
                    <div key={`${ev.at}-${idx}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5" style={{ color: 'var(--text-tertiary)' }}>
                      <span>{new Date(ev.at).toLocaleTimeString()}</span>
                      <span className="rounded px-1" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                        {ev.transport}
                      </span>
                      <span style={{ color: 'var(--text-primary)' }}>{ev.remote}</span>
                      <span
                        style={{
                          color:
                            ev.stage === 'open' || ev.stage === 'approved'
                              ? 'var(--success)'
                              : ev.stage.includes('fail') || ev.stage.includes('error') || ev.stage === 'timeout'
                                ? 'var(--danger)'
                                : 'var(--text-secondary)',
                        }}
                      >
                        [{ev.stage}]
                      </span>
                      {ev.detail && <span className="truncate">{ev.detail}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Active Pairing QR Drawer */}
        {pairing && (
          <div className="flex flex-wrap items-center gap-5 border-t p-4" style={{ borderColor: 'var(--border-subtle)' }}>
            <img
              src={pairing.qr}
              alt={t('配对二维码', 'Pairing QR code')}
              className="h-[176px] w-[176px] rounded-[12px] border bg-white p-2"
              style={{ borderColor: 'var(--border-subtle)' }}
            />
            <div className="min-w-[240px] flex-1 space-y-2 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              <div className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('用 iPhone 扫码，或复制配对链接到另一台电脑 / Linux 节点', 'Scan on iPhone, or copy link to another computer / Linux node')}
              </div>
              <ol className="list-decimal space-y-1 pl-4 text-[12px]">
                <li>{t('iPhone 打开配套客户端点击「扫码添加电脑」；另一台电脑在「设备管理 → 添加电脑」粘贴链接', 'Scan in iPhone companion app, or paste the pairing link on another computer')}</li>
                <li>
                  {pairing.shortCode
                    ? t('扫描左侧二维码，或通过你的私有中继输入下方 8 位短码', 'Scan the QR code on the left, or enter the 8-char code below via your relay')
                    : t('保持与本机处于同一 Wi-Fi / Tailscale，扫描左侧二维码即可秒连', 'Stay on the same Wi-Fi / Tailscale and scan the QR code to connect instantly')}
                </li>
                <li>{t('核对双方显示的 6 位确认码一致后点击「允许」', 'Verify the matching 6-digit code and approve')}</li>
              </ol>
              {pairing.shortCode && (
                <div className="font-mono-code inline-block rounded-[8px] px-3 py-1 text-[19px] font-semibold tracking-[0.14em]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)' }}>
                  {pairing.shortCode}
                </div>
              )}
              <div className="text-[11.5px]" style={{ color: remaining < 30 ? 'var(--danger)' : 'var(--text-tertiary)' }}>
                {remaining > 0
                  ? isEn
                    ? `One-time code expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
                    : `一次性配对码 ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后失效`
                  : t('配对码已失效，请重新生成', 'Code expired — regenerate')}
              </div>
              <div className="flex flex-wrap gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      pairing.link,
                      t('已复制配对链接', 'Pairing link copied'),
                      t('可粘贴到手机端或另一台电脑的「添加电脑」中', 'Paste in companion app or another computer'),
                    )
                  }
                  className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]"
                >
                  <Copy size={11} />
                  <span>{t('复制配对链接', 'Copy Link')}</span>
                </button>
                <button type="button" disabled={generatingPairing} onClick={() => void startPairing()} className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]">
                  <RefreshCw size={11} className={generatingPairing ? 'animate-spin' : ''} />
                  <span>{t('重新生成', 'Regenerate')}</span>
                </button>
                <button type="button" onClick={() => void cancelPairing()} className="hs-btn-ghost flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]">
                  <X size={11} />
                  <span>{t('取消', 'Cancel')}</span>
                </button>
              </div>
              {status?.recentInboundEvents && status.recentInboundEvents.length > 0 && (
                <div
                  className="mt-2 rounded-[9px] border px-2.5 py-2"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
                >
                  <div className="mb-1 text-[10.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('实时入站信号（扫码后立刻可见是否抵达本机）', 'Live inbound trace')}
                  </div>
                  <div className="font-mono-code max-h-20 space-y-0.5 overflow-y-auto text-[10px]">
                    {status.recentInboundEvents.slice(0, 4).map((ev, idx) => (
                      <div key={`${ev.at}-${idx}`} className="flex flex-wrap items-center gap-x-1.5" style={{ color: 'var(--text-tertiary)' }}>
                        <span>{new Date(ev.at).toLocaleTimeString()}</span>
                        <span style={{ color: 'var(--text-primary)' }}>{ev.remote}</span>
                        <span
                          style={{
                            color:
                              ev.stage === 'open' || ev.stage === 'approval'
                                ? 'var(--success)'
                                : ev.detail.includes('fail') || ev.detail.includes('error')
                                  ? 'var(--danger)'
                                  : 'var(--text-secondary)',
                          }}
                        >
                          [{ev.stage}]
                        </span>
                        <span className="truncate">{ev.detail}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {(!status?.recentInboundEvents || status.recentInboundEvents.length === 0) && (
                <div className="mt-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t(
                    '提示：若扫码后仍停在「正在连接…」，请检查 iPhone「设置 → 隐私与安全性 → 本地网络」、关闭手机代理/TUN，或确认路由器未开启 AP 隔离（也可在下方配置私有中继跨网直连）。',
                    'Tip: If pairing stays on Connecting, check iOS Local Network permission, disable mobile VPN/TUN, or configure a private relay.',
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>}

      {/* 2. Segmented Hub Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="hs-seg inline-flex flex-wrap">
          <button
            type="button"
            onClick={() => setHubTab('remote')}
            className={`hs-seg-btn flex items-center gap-1.5 !px-3 !py-1.5 !text-[12px] ${hubTab === 'remote' ? 'hs-seg-btn-active' : ''}`}
          >
            <Server size={12.5} />
            <span>{t(`我连接的设备 (${mesh.peers.length})`, `Devices I use (${mesh.peers.length})`)}</span>
          </button>
          <button
            type="button"
            onClick={() => setHubTab('inbound')}
            className={`hs-seg-btn flex items-center gap-1.5 !px-3 !py-1.5 !text-[12px] ${hubTab === 'inbound' ? 'hs-seg-btn-active' : ''}`}
          >
            <Smartphone size={12.5} />
            <span>{t(`连接到我的设备 (${status?.devices.length ?? 0})`, `Devices using me (${status?.devices.length ?? 0})`)}</span>
          </button>
          <button
            type="button"
            onClick={() => setHubTab('relays')}
            className={`hs-seg-btn flex items-center gap-1.5 !px-3 !py-1.5 !text-[12px] ${hubTab === 'relays' ? 'hs-seg-btn-active' : ''}`}
          >
            <Wifi size={12.5} />
            <span>{t(`中继服务器 (${relayData?.relays.length ?? 0})`, `Relays (${relayData?.relays.length ?? 0})`)}</span>
          </button>
          <button
            type="button"
            onClick={() => setHubTab('guide')}
            className={`hs-seg-btn flex items-center gap-1.5 !px-3 !py-1.5 !text-[12px] ${hubTab === 'guide' ? 'hs-seg-btn-active' : ''}`}
          >
            <Wrench size={12.5} />
            <span>{t('部署引导与排查', 'Setup Guide')}</span>
          </button>
        </div>

        {hubTab === 'remote' && advanced && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                const next = !showLinuxWizard
                setShowLinuxWizard(next)
                if (next && !linuxSpec) void generateLinuxConfig()
              }}
              className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
            >
              <Server size={12.5} />
              <span>{t('Linux 一键配置向导', 'Linux Setup Wizard')}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowAddPeer((v) => !v)}
              className="hs-btn-primary flex h-8 items-center gap-1.5 px-3 text-[12px]"
            >
              <Plus size={12.5} />
              <span>{t('添加电脑 / Linux', 'Add Host')}</span>
            </button>
          </div>
        )}
      </div>

      {/* Tab 1: Remote Computers & Linux Servers */}
      {hubTab === 'remote' && (
        <div className="space-y-3">
          {/* Local LAN & Peer Auto Discovery (1-Click Bidirectional Mesh) */}
          {advanced && (
          <div className="hs-card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div className="flex items-center gap-2">
                  <Radar size={14.5} style={{ color: 'var(--accent)' }} />
                  <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {t('局域网与互联设备自动发现', 'LAN & Peer Auto-Discovery')}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1" title={t('发起一键互联时授予对方的本机访问权限上限', 'Inbound permission ceiling offered to invited peer')}>
                    <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t('对方权限', 'Peer Grant')}:
                    </span>
                    <div className="hs-seg inline-flex">
                      {(['readonly', 'confirm_writes', 'full'] as PeerGrantMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setMeshInviteGrant(mode)}
                          className={`hs-seg-btn !px-2 !py-0.5 !text-[10.5px] ${meshInviteGrant === mode ? 'hs-seg-btn-active' : ''}`}
                        >
                          {grantLabel(mode, isEn)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={scanningMesh}
                    onClick={() => void scanMeshDiscovery()}
                    className="hs-btn-surface flex h-7 items-center gap-1 px-2.5 text-[11px]"
                  >
                    <RefreshCw size={11} className={scanningMesh ? 'animate-spin' : ''} />
                    <span>{scanningMesh ? t('扫描中…', 'Scanning…') : t('扫描局域网设备', 'Scan LAN')}</span>
                  </button>
                </div>
              </div>

              {discovery && (discovery.sameCardPeers.length > 0 || discovery.lanOnlyPeers.length > 0) ? (
                <div className="divide-y border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                  {discovery.sameCardPeers.map((dp) => {
                    const isLinux = dp.platform === 'linux' || dp.headless
                    const isInviting = invitingHostId === dp.hostId
                    const isPending = dp.outgoingStatus === 'pending' && Boolean(dp.outgoingInviteId)
                    return (
                      <div key={dp.hostId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div
                            className="relative flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-[9px]"
                            style={{ background: 'var(--bg-subtle)' }}
                          >
                            {isLinux ? <Server size={15} style={{ color: 'var(--text-primary)' }} /> : <Monitor size={15} style={{ color: 'var(--text-primary)' }} />}
                            <span
                              className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full border"
                              style={{
                                borderColor: 'var(--bg-card)',
                                background: dp.online ? 'var(--success)' : 'var(--text-disabled)',
                              }}
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                              <span className="truncate">{dp.name}</span>
                              <span className="rounded px-1.5 py-0.5 text-[10px] font-normal" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                                {dp.osLabel || platformLabel(dp.platform, dp.headless, isEn)}
                              </span>
                              {dp.lanReachable && (
                                <span className="rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                                  {t('同局域网', 'Same LAN')}
                                </span>
                              )}
                              {dp.cardMask && (
                                <span className="font-mono-code text-[10px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                                  {dp.cardMask}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                              <span>
                                {dp.lanReachable
                                  ? t('局域网在线', 'LAN Online')
                                  : dp.online
                                    ? t('在线', 'Online')
                                    : t('近期在线', 'Recently seen')}
                              </span>
                              {dp.lanAddresses[0] && <span className="font-mono-code">· {dp.lanAddresses[0]}</span>}
                              {isPending && dp.outgoingSasCode && (
                                <span className="font-mono-code font-semibold" style={{ color: 'var(--accent)' }}>
                                  · {t('待对方确认安全码', 'Verify code')}: {dp.outgoingSasCode.slice(0, 3)} {dp.outgoingSasCode.slice(3)}
                                </span>
                              )}
                              {dp.outgoingStatus === 'rejected' && (
                                <span style={{ color: 'var(--danger)' }}>· {t('对方已拒绝上次邀请', 'Last invite declined')}</span>
                              )}
                              {!isPending && pendingCancelHosts[dp.hostId] && (
                                <span style={{ color: 'var(--warning)' }}>· {t('取消同步待确认（本地已阻止生效）', 'Cancel sync pending (blocked locally)')}</span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {dp.paired ? (() => {
                            const matchedPeer = mesh.peers.find((p) => p.hostId === dp.hostId && !p.revoked)
                            const hasInboundRec = Boolean(
                              matchedPeer?.deviceId && status?.devices?.some((d) => d.role === 'peer' && d.deviceId === matchedPeer.deviceId),
                            )
                            const isTwoWayActive = Boolean(status?.enabled && hasInboundRec)
                            return (
                              <span
                                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                                style={{
                                  background: dp.pairedOnline ? 'var(--success-tint)' : 'var(--bg-subtle)',
                                  color: dp.pairedOnline ? 'var(--success)' : 'var(--text-secondary)',
                                }}
                              >
                                <CheckCircle2 size={11.5} />
                                <span>
                                  {dp.pairedOnline
                                    ? isTwoWayActive
                                      ? t('已双向在线', '2-Way Online')
                                      : hasInboundRec
                                        ? t('单向在线（本机连入已关）', '1-Way Online (Inbound Off)')
                                        : t('已配对在线', 'Paired & Online')
                                    : t('已配对', 'Paired')}
                                </span>
                              </span>
                            )
                          })() : isPending && dp.outgoingInviteId ? (
                            <button
                              type="button"
                              onClick={() => void cancelMeshInvite(dp.outgoingInviteId!, dp.hostId)}
                              className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11px]"
                            >
                              <X size={11} />
                              <span>{t('取消邀请', 'Cancel')}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isInviting}
                              onClick={() => void sendMeshInvite(dp.hostId, dp.name)}
                              className="hs-btn-primary flex h-7.5 items-center gap-1.5 px-3 text-[11.5px] disabled:opacity-50"
                            >
                              {isInviting ? <Loader2 size={11.5} className="animate-spin" /> : <ArrowLeftRight size={11.5} />}
                              <span>{t('一键双向互联', '1-Click Pair')}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}

                  {discovery.lanOnlyPeers.map((lp) => (
                    <div key={lp.hostId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-[9px]" style={{ background: 'var(--bg-subtle)' }}>
                          <Wifi size={15} style={{ color: 'var(--text-secondary)' }} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                            <span className="truncate">{lp.name}</span>
                            <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                              {t('局域网附近设备', 'Nearby LAN')}
                            </span>
                          </div>
                          <div className="font-mono-code mt-0.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                            {lp.addresses[0] || lp.hostId.slice(0, 10)}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowAddPeer(true)}
                        className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11px]"
                      >
                        <Link2 size={11} />
                        <span>{t('通过配对链接添加', 'Pair via Link')}</span>
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div
                  className="border-t px-4 py-2.5 text-[11.5px]"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
                >
                  {discovery?.lastSyncError
                    ? t(`目录同步提示：${discovery.lastSyncError}`, `Sync note: ${discovery.lastSyncError}`)
                    : t(
                        '在同一局域网或私有中继网络下打开客户端，或通过右上角「添加远端设备」粘贴配对链接，即可安全加密互联其他 Mac、Windows 与 Linux 主机。',
                        'Open the app on another Mac, Windows, or Linux host on the same LAN or private relay, or pair via link for encrypted bidirectional control.',
                      )}
                </div>
              )}
            </div>
          )}

          {/* Interactive Linux One-Click Deployment Config Generator */}
          {showLinuxWizard && (
            <div className="hs-card space-y-3 p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {t('Linux 7×24 无头服务器与私有中继 · 一键配置生成器', 'Linux 24/7 Headless Node & Private Relay Generator')}
                  </div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t(
                      '填写节点名称与可选域名，自动生成开箱即用的 Docker Compose 或 systemd 一键部署配置。',
                      'Enter your node name and optional relay domain to generate ready-to-paste Docker Compose or systemd commands.',
                    )}
                  </div>
                </div>
                <button type="button" onClick={() => setShowLinuxWizard(false)} className="hs-icon-btn !h-7 !w-7">
                  <X size={13} />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('部署方式', 'Deploy Mode')}
                  </label>
                  <div className="hs-seg flex w-full">
                    <button
                      type="button"
                      onClick={() => setLinuxMode('docker')}
                      className={`hs-seg-btn flex-1 justify-center !py-1 !text-[11.5px] ${linuxMode === 'docker' ? 'hs-seg-btn-active' : ''}`}
                    >
                      Docker Compose
                    </button>
                    <button
                      type="button"
                      onClick={() => setLinuxMode('systemd')}
                      className={`hs-seg-btn flex-1 justify-center !py-1 !text-[11.5px] ${linuxMode === 'systemd' ? 'hs-seg-btn-active' : ''}`}
                    >
                      systemd
                    </button>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('节点名称', 'Node Name')}
                  </label>
                  <input
                    value={linuxName}
                    onChange={(e) => setLinuxName(e.target.value)}
                    placeholder="linux-prod"
                    className="hs-input h-8 w-full px-2.5 text-[12px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('宿主机局域网 / Tailscale IP（可选）', 'Host LAN / Tailscale IP (Optional)')}
                  </label>
                  <input
                    value={linuxLanHost}
                    onChange={(e) => setLinuxLanHost(e.target.value)}
                    placeholder="192.168.1.50 / 100.x.x.x"
                    className="hs-input font-mono-code h-8 w-full px-2.5 text-[12px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('公开中继域名（可选）', 'Public Relay Origin (Optional)')}
                  </label>
                  <input
                    value={linuxOrigin}
                    onChange={(e) => setLinuxOrigin(e.target.value)}
                    disabled={!linuxWithRelay}
                    placeholder="https://relay.example.com"
                    className="hs-input font-mono-code h-8 w-full px-2.5 text-[12px] disabled:opacity-45"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={linuxWithRelay}
                    onChange={(e) => setLinuxWithRelay(e.target.checked)}
                    className="accent-[var(--control-on)]"
                  />
                  <span>{t('同时开启内置私有零知识中继（一台 VPS 兼任 24/7 工作节点与私有中继）', 'Enable built-in private zero-knowledge relay (single VPS = worker + private relay)')}</span>
                </label>
                <button
                  type="button"
                  disabled={linuxGenerating}
                  onClick={() => void generateLinuxConfig()}
                  className="hs-btn-primary flex h-8 items-center gap-1.5 px-3 text-[12px]"
                >
                  {linuxGenerating ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                  <span>{t('生成部署配置', 'Generate Config')}</span>
                </button>
              </div>

              {linuxSpec && (
                <div className="space-y-2.5 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
                  {linuxSpec.envConfig && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                        <span>{t('1. 保存为部署目录中的 .env 配置文件', '1. Save as .env inside the Linux deploy folder')}</span>
                        <button
                          type="button"
                          onClick={() => void copyText(linuxSpec.envConfig || '', t('已复制 .env 配置', 'Copied .env config'))}
                          className="hs-btn-surface flex h-6 items-center gap-1 px-2 text-[10.5px]"
                        >
                          <Copy size={10} />
                          <span>{t('复制 .env', 'Copy .env')}</span>
                        </button>
                      </div>
                      <pre
                        className="font-mono-code overflow-x-auto rounded-[8px] border p-2.5 text-[11px] leading-relaxed"
                        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-code-block)', color: 'var(--text-primary)' }}
                      >
                        {linuxSpec.envConfig}
                      </pre>
                    </div>
                  )}

                  <div className="space-y-1">
                    <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      {linuxSpec.envConfig
                        ? t('2. 在部署目录内启动容器服务', '2. Start service in the deploy directory')
                        : t('1. 在部署目录内直接运行 systemd 安装脚本（自动写入服务环境配置）', '1. Run systemd installer in the deploy directory (manages service env automatically)')}
                    </div>
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                    >
                      <code className="font-mono-code min-w-0 flex-1 break-all text-[11px]" style={{ color: 'var(--text-primary)' }}>
                        {linuxSpec.launchCmd}
                      </code>
                      <button
                        type="button"
                        onClick={() => void copyText(linuxSpec.launchCmd, t('已复制启动命令', 'Copied launch command'))}
                        className="hs-btn-surface flex h-6 shrink-0 items-center gap-1 px-2 text-[10.5px]"
                      >
                        <Copy size={10} />
                        <span>{t('复制', 'Copy')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="rounded-[8px] border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}>
                    {linuxSpec.envConfig ? t('3. 下一步配对：', '3. Next step: ') : t('2. 下一步配对：', '2. Next step: ')}
                    {linuxSpec.pairGuide}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Add Remote Peer Inline Drawer */}
          {showAddPeer && (
            <div className="hs-card space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="hs-seg inline-flex">
                  <button
                    type="button"
                    onClick={() => setPeerAddMode('link')}
                    className={`hs-seg-btn !px-3 !py-1 !text-[11.5px] ${peerAddMode === 'link' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('粘贴配对链接', 'Paste Pairing Link')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPeerAddMode('code')}
                    className={`hs-seg-btn !px-3 !py-1 !text-[11.5px] ${peerAddMode === 'code' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('8 位短码（经中继）', '8-Char Code (Relay)')}
                  </button>
                </div>
                <button type="button" onClick={() => setShowAddPeer(false)} className="hs-icon-btn !h-7 !w-7">
                  <X size={13} />
                </button>
              </div>
              {peerAddMode === 'link' ? (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    value={peerLinkInput}
                    onChange={(e) => setPeerLinkInput(e.target.value)}
                    placeholder={t('粘贴目标电脑或 Linux 终端输出的配对链接（...://pair#...）', 'Paste pairing link from remote desktop or Linux node')}
                    className="hs-input font-mono-code h-8.5 min-w-0 flex-1 px-2.5 text-[12px]"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    disabled={connectingPeer}
                    onClick={() => void connectRemotePeer()}
                    className="hs-btn-primary flex h-8.5 shrink-0 items-center justify-center gap-1.5 px-3.5 text-[12px]"
                  >
                    {connectingPeer ? <Loader2 size={12.5} className="animate-spin" /> : <Link2 size={12.5} />}
                    <span>{t('发起配对', 'Connect')}</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[160px_1fr_auto]">
                  <input
                    value={peerCodeInput}
                    onChange={(e) => setPeerCodeInput(e.target.value)}
                    placeholder="XXXX-XXXX"
                    className="hs-input font-mono-code h-8.5 px-2.5 text-[12px] uppercase"
                    spellCheck={false}
                  />
                  <input
                    value={peerRelayInput}
                    onChange={(e) => setPeerRelayInput(e.target.value)}
                    placeholder={t('中继地址，如 https://relay.你的域名', 'Relay URL, e.g. https://relay.example.com')}
                    className="hs-input font-mono-code h-8.5 px-2.5 text-[12px]"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    disabled={connectingPeer}
                    onClick={() => void connectRemotePeer()}
                    className="hs-btn-primary flex h-8.5 items-center justify-center gap-1.5 px-3.5 text-[12px]"
                  >
                    {connectingPeer ? <Loader2 size={12.5} className="animate-spin" /> : <Link2 size={12.5} />}
                    <span>{t('兑换并配对', 'Redeem & Pair')}</span>
                  </button>
                </div>
              )}
              <div
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[9px] border px-3 py-2"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
              >
                <label className="flex cursor-pointer items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-primary)' }}>
                  <input
                    type="checkbox"
                    checked={peerBidirectional}
                    onChange={(e) => setPeerBidirectional(e.target.checked)}
                  />
                  <span>{t('同时允许对方访问本机（双向互联）', 'Also allow this remote host to access this computer (2-way)')}</span>
                </label>
                {peerBidirectional && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t('授予对方本机权限：', 'Local grant ceiling:')}
                    </span>
                    <div className="hs-seg inline-flex">
                      {(['readonly', 'confirm_writes', 'full'] as PeerGrantMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setPeerReciprocalGrant(mode)}
                          className={`hs-seg-btn !px-2 !py-0.5 !text-[10.5px] ${peerReciprocalGrant === mode ? 'hs-seg-btn-active' : ''}`}
                        >
                          {grantLabel(mode, isEn)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Outgoing Pairing Confirmation Banner */}
          {mesh.pairing && (
            <div className="hs-card flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="space-y-1">
                <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {mesh.pairing.state === 'confirming'
                    ? t(`正在等待「${mesh.pairing.hostName}」核对 6 位确认码`, `Waiting for "${mesh.pairing.hostName}" to approve 6-digit code`)
                    : mesh.pairing.state === 'closing'
                      ? t(`配对「${mesh.pairing.hostName}」未完成`, `Pairing with "${mesh.pairing.hostName}" failed`)
                      : t(`正在连接「${mesh.pairing.hostName}」…`, `Connecting to "${mesh.pairing.hostName}"…`)}
                </div>
                {mesh.pairing.code && (
                  <div className="font-mono-code text-[28px] font-semibold tracking-[0.14em]" style={{ color: 'var(--text-primary)' }}>
                    {mesh.pairing.code.slice(0, 3)} {mesh.pairing.code.slice(3)}
                  </div>
                )}
                {mesh.pairing.error ? (
                  <div className="text-[11.5px]" style={{ color: 'var(--danger)' }}>
                    {mesh.pairing.error}
                  </div>
                ) : (
                  <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {mesh.pairing.code
                      ? t('在目标桌面端点击「允许」，或在 Linux 终端执行配对放行命令。', 'Click Allow on the remote desktop or approve the 6-digit code on Linux.')
                      : mesh.pairing.routeLabel || t('正在尝试局域网与中继连接…', 'Trying LAN and relay routes…')}
                  </div>
                )}
              </div>
              <button type="button" onClick={() => void cancelOutgoingPairing()} className="hs-btn-surface flex h-8 items-center gap-1 px-3 text-[12px]">
                <X size={12} />
                <span>{t('取消', 'Dismiss')}</span>
              </button>
            </div>
          )}

          {/* Empty Remote Nodes State */}
          {mesh.peers.length === 0 && !mesh.pairing && (
            <div className="hs-card flex flex-col items-center justify-center px-4 py-6 text-center">
              <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('还没有连接的设备', 'No linked devices yet')}
              </div>
              <p className="mt-1 max-w-[460px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                {t(
                  '在另一台设备上点「生成配对链接」，把链接粘贴到上方「连接到另一台设备」。连接后可在这里打开它的会话，本机 Agent 也能把任务派给它。',
                  'On the other device click "Generate pairing link", then paste it above under "Connect to another device". Once linked you can open its sessions here and local agents can hand tasks to it.',
                )}
              </p>
              {advanced && (
                <button
                  type="button"
                  onClick={() => {
                    setShowLinuxWizard(true)
                    if (!linuxSpec) void generateLinuxConfig()
                  }}
                  className="hs-btn-surface mt-3 flex h-8 items-center gap-1.5 px-3 text-[12px]"
                >
                  <Server size={12.5} />
                  <span>{t('生成 Linux 无头节点部署配置', 'Linux headless node config')}</span>
                </button>
              )}
            </div>
          )}

          {/* Remote Host Cards */}
          <div className="space-y-2.5">
            {mesh.peers.map((peer) => {
              const isLinux = peer.platform === 'linux' || peer.headless
              const isRevoked = Boolean(peer.revoked)
              const isInspecting = inspectHostId === peer.hostId && !isRevoked
              const panel = remotePanels[peer.hostId] || createEmptyPanelState()
              const promptDraft = remotePromptDrafts[peer.hostId] || ''
              const promptBusy = Boolean(remotePromptBusyByHost[peer.hostId])
              const selectedRemoteAgent = remoteAgentByHost[peer.hostId] || peer.agents[0]?.id || ''
              const canAct = peer.online && !isRevoked && !panel.loading
              const hasInboundRec = Boolean(
                peer.deviceId && status?.devices?.some((d) => d.role === 'peer' && d.deviceId === peer.deviceId),
              )
              const isBidirectional = Boolean(status?.enabled && hasInboundRec)
              const activeDrawerForPeer = openRemoteSession?.hostId === peer.hostId ? openRemoteSession : null
              const activeDrawerKey = activeDrawerForPeer ? `${activeDrawerForPeer.hostId}:${activeDrawerForPeer.sessionId}` : ''
              const activeFollowUpDraft = activeDrawerKey ? remoteFollowUpDrafts[activeDrawerKey] || '' : ''
              const activeFollowUpBusy = activeDrawerKey ? Boolean(remoteFollowUpBusy[activeDrawerKey]) : false
              return (
                <div key={peer.hostId} className="hs-card overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px]"
                        style={{ background: 'var(--bg-subtle)' }}
                      >
                        {isLinux ? <Server size={18} style={{ color: 'var(--text-primary)' }} /> : <Monitor size={18} style={{ color: 'var(--text-primary)' }} />}
                        <span
                          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full border-2"
                          style={{
                            borderColor: 'var(--bg-card)',
                            background: isRevoked ? 'var(--danger)' : peer.online ? 'var(--success)' : 'var(--text-disabled)',
                          }}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          <span className="truncate">{peer.name}</span>
                          <span className="rounded px-1.5 py-0.5 text-[10px] font-medium" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                            {peer.system?.osLabel || platformLabel(peer.platform, peer.headless, isEn)}
                          </span>
                          {hasInboundRec && !isRevoked && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                              style={{
                                background: isBidirectional ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                                color: isBidirectional ? 'var(--accent)' : 'var(--text-tertiary)',
                              }}
                              title={
                                isBidirectional
                                  ? t('两端已互相授权，可双向查看和调度', 'Authorized in both directions')
                                  : t('已保存互相授权，但本机连入共享当前已关闭', 'Mutual authorization saved, but inbound sharing is currently disabled')
                              }
                            >
                              <ArrowLeftRight size={9.5} />
                              <span>{isBidirectional ? t('双向', '2-Way') : t('单向（连入已关）', '1-Way (Off)')}</span>
                            </span>
                          )}
                          {isRevoked ? (
                            <span className="rounded-full px-2 py-0.5 text-[10.5px] font-medium" style={{ background: 'var(--danger-tint)', color: 'var(--danger)' }}>
                              {t('已撤销', 'Revoked')}
                            </span>
                          ) : peer.online ? (
                            <span className="rounded-full px-2 py-0.5 text-[10.5px] font-medium" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                              {peer.viaReverseTunnel
                                ? t('双向隧道在线', 'Reverse Tunnel')
                                : peer.transport === 'lan'
                                  ? t('局域网直连', 'LAN')
                                  : t('中继在线', 'Relay')}
                              {peer.latencyMs ? ` · ${peer.latencyMs}ms` : ''}
                            </span>
                          ) : (
                            <span className="rounded-full px-2 py-0.5 text-[10.5px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}>
                              {peer.error || t('离线', 'Offline')}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                          <span>{t('授权', 'Grant')}: {grantLabel(peer.grant, isEn)}</span>
                          {peer.system?.cpuCores != null && peer.system?.totalMemMB != null && (
                            <span>· {peer.system.cpuCores}C / {formatMemoryGB(peer.system.totalMemMB)}</span>
                          )}
                          {peer.accounts != null && (
                            <span>· {t(`账号 ${peer.accounts.healthy}/${peer.accounts.total}`, `Accounts ${peer.accounts.healthy}/${peer.accounts.total}`)}</span>
                          )}
                          <span>· {t('最近在线', 'Last seen')} {formatTime(peer.lastConnectedAt, neverText)}</span>
                        </div>
                        {peer.agents.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {peer.agents.slice(0, 6).map((ag) => (
                              <span
                                key={ag.id}
                                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px]"
                                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
                              >
                                <AgentMark agentId={ag.id} size={11} />
                                <span>{ag.name}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {onStartRemoteHealthCheck && peer.online && !isRevoked && (
                        <button
                          type="button"
                          onClick={() => onStartRemoteHealthCheck(peer.hostId)}
                          className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]"
                        >
                          <Sparkles size={11.5} />
                          <span>{t('只读巡检', 'Inspect')}</span>
                        </button>
                      )}
                      {onOpenDesktop && peer.platform === 'darwin' && (
                        <button
                          type="button"
                          disabled={!peer.online || isRevoked}
                          onClick={() => onOpenDesktop(peer.hostId, peer.name)}
                          className="hs-btn-primary flex h-7.5 items-center gap-1 px-2.5 text-[11.5px] disabled:opacity-45"
                        >
                          <Monitor size={11.5} />
                          <span>{t('远程桌面', 'Desktop')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!peer.online || isRevoked}
                        onClick={() => setInspectHostId(isInspecting ? null : peer.hostId)}
                        className={`${isInspecting ? 'hs-btn-primary' : 'hs-btn-surface'} flex h-7.5 items-center gap-1 px-2.5 text-[11.5px] disabled:opacity-45`}
                      >
                        <Terminal size={11.5} />
                        <span>{isInspecting ? t('收起', 'Close') : t('会话与任务', 'Sessions')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isRevoked}
                        onClick={() => void reconnectRemotePeer(peer)}
                        className="hs-icon-btn disabled:opacity-35"
                        title={isRevoked ? t('节点已被撤销，请先移除并重新配对', 'Node revoked; remove and re-pair') : t('立即重连', 'Reconnect')}
                      >
                        <RefreshCw size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void removeRemotePeer(peer)}
                        className="hs-icon-btn"
                        title={t('移除此节点', 'Remove node')}
                      >
                        <Trash2 size={13.5} />
                      </button>
                    </div>
                  </div>

                  {isInspecting && (
                    <div className="space-y-3 border-t px-4 py-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="hs-seg inline-flex">
                          {(['sessions', 'overview'] as const).map((tab) => (
                            <button
                              key={tab}
                              type="button"
                              onClick={() => setInspectTab(tab)}
                              className={`hs-seg-btn !px-2.5 !py-1 !text-[11.5px] ${inspectTab === tab ? 'hs-seg-btn-active' : ''}`}
                            >
                              {tab === 'sessions'
                                ? t(`会话与审批 (${panel.sessions.data.length})`, `Sessions (${panel.sessions.data.length})`)
                                : t('节点概览', 'Overview')}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          disabled={panel.loading}
                          onClick={() => void loadRemoteNodeData(peer.hostId)}
                          className="hs-btn-surface flex h-7 items-center gap-1 px-2.5 text-[11px]"
                        >
                          <RefreshCw size={11} className={panel.loading ? 'animate-spin' : ''} />
                          <span>{t('刷新远端', 'Refresh')}</span>
                        </button>
                      </div>

                      {inspectTab === 'sessions' && (
                        <div className="space-y-2.5">
                          <div className="flex flex-wrap gap-2">
                            {peer.agents.length > 0 && (
                              <select
                                value={selectedRemoteAgent}
                                onChange={(e) => setRemoteAgentByHost((prev) => ({ ...prev, [peer.hostId]: e.target.value }))}
                                className="hs-input h-8.5 max-w-[165px] shrink-0 px-2 text-[11.5px]"
                                aria-label={t('选择远端智能体', 'Select remote agent')}
                              >
                                {peer.agents.map((ag) => (
                                  <option key={ag.id} value={ag.id}>
                                    {ag.name}
                                  </option>
                                ))}
                              </select>
                            )}
                            <input
                              value={promptDraft}
                              onChange={(e) => {
                                promptDraftRevRef.current.set(peer.hostId, (promptDraftRevRef.current.get(peer.hostId) || 0) + 1)
                                setRemotePromptDrafts((prev) => ({ ...prev, [peer.hostId]: e.target.value }))
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && canAct && !promptBusy && promptDraft.trim()) {
                                  void dispatchRemotePrompt(peer.hostId, selectedRemoteAgent)
                                }
                              }}
                              placeholder={t(`向「${peer.name}」派发一条新指令…`, `Send a new task to "${peer.name}"…`)}
                              className="hs-input h-8.5 min-w-[180px] flex-1 px-2.5 text-[12px]"
                            />
                            <button
                              type="button"
                              disabled={!canAct || promptBusy || !promptDraft.trim()}
                              onClick={() => void dispatchRemotePrompt(peer.hostId, selectedRemoteAgent)}
                              className="hs-btn-primary flex h-8.5 shrink-0 items-center gap-1 px-3 text-[11.5px] disabled:opacity-45"
                            >
                              {promptBusy ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                              <span>{t('远端执行', 'Run')}</span>
                            </button>
                          </div>

                          {/* Inline Live Remote Session Conversation Drawer */}
                          {activeDrawerForPeer && (
                            <div
                              className="space-y-2.5 rounded-[11px] border p-3"
                              style={{ borderColor: 'var(--border-default)', background: 'var(--bg-surface)' }}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2" style={{ borderColor: 'var(--border-subtle)' }}>
                                <div className="flex min-w-0 items-center gap-2">
                                  <MessageSquare size={13.5} style={{ color: 'var(--accent)' }} />
                                  <span className="truncate text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                    {activeDrawerForPeer.detail?.title || activeDrawerForPeer.sessionId}
                                  </span>
                                  {activeDrawerForPeer.detail?.agentId && (
                                    <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                                      {activeDrawerForPeer.detail.agentId}
                                    </span>
                                  )}
                                  {activeDrawerForPeer.running && (
                                    <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                                      <Loader2 size={10} className="animate-spin" />
                                      <span>{t('实时流式输出中', 'Streaming live')}</span>
                                    </span>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                  {activeDrawerForPeer.running && (
                                    <button
                                      type="button"
                                      onClick={() => void cancelRemoteSessionRun(peer.hostId, activeDrawerForPeer.sessionId)}
                                      className="hs-btn-surface flex h-6.5 items-center gap-1 px-2 text-[11px]"
                                      style={{ color: 'var(--danger)' }}
                                    >
                                      <Square size={10} />
                                      <span>{t('停止', 'Stop')}</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => void openRemoteSessionDetail(peer.hostId, activeDrawerForPeer.sessionId)}
                                    className="hs-icon-btn !h-6.5 !w-6.5"
                                    title={t('刷新会话内容', 'Refresh conversation')}
                                  >
                                    <RefreshCw size={11.5} className={activeDrawerForPeer.loading ? 'animate-spin' : ''} />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={closeRemoteSessionDetail}
                                    className="hs-icon-btn !h-6.5 !w-6.5"
                                    title={t('关闭详情', 'Close drawer')}
                                  >
                                    <X size={12} />
                                  </button>
                                </div>
                              </div>

                              {activeDrawerForPeer.loading && !activeDrawerForPeer.detail ? (
                                <div className="flex items-center gap-2 py-4 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                                  <Loader2 size={13} className="animate-spin" />
                                  <span>{t('正在加载远端会话详情…', 'Loading remote conversation…')}</span>
                                </div>
                              ) : activeDrawerForPeer.error && !activeDrawerForPeer.detail ? (
                                <div className="text-[12px]" style={{ color: 'var(--danger)' }}>
                                  {activeDrawerForPeer.error}
                                </div>
                              ) : (
                                <>
                                  <div className="max-h-[340px] space-y-2 overflow-y-auto pr-1 text-[12px]">
                                    {(activeDrawerForPeer.detail?.entries || []).length === 0 ? (
                                      <div className="py-3 text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                        {t('会话已建立，等待远端智能体响应…', 'Session created, waiting for remote agent output…')}
                                      </div>
                                    ) : (
                                      (activeDrawerForPeer.detail?.entries || []).map((entry) => {
                                        if (entry.kind === 'user') {
                                          return (
                                            <div key={entry.id} className="flex justify-end">
                                              <div
                                                className="max-w-[85%] rounded-[10px] px-3 py-2 text-[12px] whitespace-pre-wrap"
                                                style={{ background: 'var(--bg-selected)', color: 'var(--text-primary)' }}
                                              >
                                                {entry.text}
                                              </div>
                                            </div>
                                          )
                                        }
                                        if (entry.kind === 'thought') {
                                          return (
                                            <div
                                              key={entry.id}
                                              className="rounded-[8px] border px-2.5 py-1.5 text-[11px] whitespace-pre-wrap"
                                              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-tertiary)' }}
                                            >
                                              {entry.text}
                                            </div>
                                          )
                                        }
                                        if (entry.kind === 'assistant') {
                                          return (
                                            <div
                                              key={entry.id}
                                              className="rounded-[10px] border px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap"
                                              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)', color: 'var(--text-primary)' }}
                                            >
                                              {entry.text}
                                            </div>
                                          )
                                        }
                                        if (entry.kind === 'tool') {
                                          return (
                                            <div
                                              key={entry.id}
                                              className="flex items-center justify-between gap-2 rounded-[7px] px-2.5 py-1 text-[11px]"
                                              style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                                            >
                                              <span className="truncate font-medium">{entry.title || '工具调用'}</span>
                                              <span className="shrink-0 text-[10px]" style={{ color: entry.status === 'error' ? 'var(--danger)' : 'var(--text-tertiary)' }}>
                                                {entry.status}
                                              </span>
                                            </div>
                                          )
                                        }
                                        if (entry.kind === 'permission') {
                                          const busyKey = `perm:${peer.hostId}:${activeDrawerForPeer.sessionId}:${entry.id}`
                                          const permDisabled = !canAct || Boolean(remoteActionBusy[busyKey])
                                          return (
                                            <div
                                              key={entry.id}
                                              className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-2.5 py-2 text-[11.5px]"
                                              style={{ borderColor: 'var(--border-default)', background: 'var(--bg-card-soft)' }}
                                            >
                                              <div className="min-w-0 flex-1">
                                                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>{t('请求执行写入操作', 'Permission Request')}</div>
                                                {entry.command && (
                                                  <div className="font-mono-code mt-0.5 truncate text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                                    {entry.command}
                                                  </div>
                                                )}
                                              </div>
                                              {entry.status === 'pending' ? (
                                                <div className="flex shrink-0 items-center gap-1">
                                                  <button
                                                    type="button"
                                                    disabled={permDisabled}
                                                    onClick={() => void answerRemotePermission(peer.hostId, activeDrawerForPeer.sessionId, entry.id, 'allow_once')}
                                                    className="hs-btn-primary h-6.5 px-2.5 text-[11px]"
                                                  >
                                                    {t('允许', 'Allow')}
                                                  </button>
                                                  <button
                                                    type="button"
                                                    disabled={permDisabled}
                                                    onClick={() => void answerRemotePermission(peer.hostId, activeDrawerForPeer.sessionId, entry.id, 'reject')}
                                                    className="hs-btn-surface h-6.5 px-2.5 text-[11px]"
                                                  >
                                                    {t('拒绝', 'Reject')}
                                                  </button>
                                                </div>
                                              ) : (
                                                <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                                  {entry.status === 'approved' ? t('已允许', 'Approved') : t('已拒绝', 'Rejected')}
                                                </span>
                                              )}
                                            </div>
                                          )
                                        }
                                        if (entry.kind === 'error') {
                                          return (
                                            <div
                                              key={entry.id}
                                              className="rounded-[8px] border px-2.5 py-1.5 text-[11.5px]"
                                              style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
                                            >
                                              {entry.text}
                                            </div>
                                          )
                                        }
                                        return null
                                      })
                                    )}
                                  </div>

                                  <div className="flex gap-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                                    <input
                                      value={activeFollowUpDraft}
                                      onChange={(e) => {
                                        if (!activeDrawerKey) return
                                        const val = e.target.value
                                        followUpDraftRevRef.current.set(
                                          activeDrawerKey,
                                          (followUpDraftRevRef.current.get(activeDrawerKey) || 0) + 1,
                                        )
                                        setRemoteFollowUpDrafts((prev) => ({ ...prev, [activeDrawerKey]: val }))
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !activeFollowUpBusy && activeFollowUpDraft.trim()) {
                                          void sendRemoteFollowUp()
                                        }
                                      }}
                                      placeholder={t('在此会话继续追问远端智能体…', 'Send a follow-up message to this remote session…')}
                                      className="hs-input h-8 min-w-0 flex-1 px-2.5 text-[12px]"
                                    />
                                    <button
                                      type="button"
                                      disabled={!peer.online || activeFollowUpBusy || !activeFollowUpDraft.trim()}
                                      onClick={() => void sendRemoteFollowUp()}
                                      className="hs-btn-primary flex h-8 shrink-0 items-center gap-1 px-3 text-[11.5px] disabled:opacity-45"
                                    >
                                      {activeFollowUpBusy ? <Loader2 size={11.5} className="animate-spin" /> : <Send size={11.5} />}
                                      <span>{t('发送', 'Send')}</span>
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>
                          )}

                          {panel.sessions.error && (
                            <div
                              className="flex items-center gap-2 rounded-[8px] border px-2.5 py-2 text-[11.5px]"
                              style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
                            >
                              <AlertCircle size={13} className="shrink-0" />
                              <span className="min-w-0 flex-1">
                                {panel.sessions.status === 'forbidden'
                                  ? t(`权限不足：${panel.sessions.error}`, `Forbidden: ${panel.sessions.error}`)
                                  : panel.sessions.status === 'offline'
                                    ? t(`连接中断：${panel.sessions.error}`, `Disconnected: ${panel.sessions.error}`)
                                    : panel.sessions.error}
                                {panel.sessions.updatedAt
                                  ? ` · ${t('保留上次成功数据', 'Showing last synced')} (${formatTime(panel.sessions.updatedAt, '—')})`
                                  : ''}
                              </span>
                            </div>
                          )}

                          {panel.sessions.status === 'loading' && panel.sessions.data.length === 0 ? (
                            <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                              <Loader2 size={12} className="animate-spin" />
                              <span>{t('正在加载远端会话…', 'Loading remote sessions…')}</span>
                            </div>
                          ) : panel.sessions.data.length === 0 ? (
                            !panel.sessions.error && (
                              <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                {t('远端节点暂无会话记录。', 'No sessions on this remote node yet.')}
                              </div>
                            )
                          ) : (
                            <div className="space-y-1.5">
                              {panel.sessions.data.slice(0, 12).map((s) => {
                                const isSelectedSess = activeDrawerForPeer?.sessionId === s.id
                                return (
                                  <div
                                    key={s.id}
                                    onClick={() => {
                                      if (onOpenRemoteSession) onOpenRemoteSession(peer.hostId, s.id)
                                      else void openRemoteSessionDetail(peer.hostId, s.id)
                                    }}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault()
                                        if (onOpenRemoteSession) onOpenRemoteSession(peer.hostId, s.id)
                                        else void openRemoteSessionDetail(peer.hostId, s.id)
                                      }
                                    }}
                                    className="cursor-pointer rounded-[9px] border px-3 py-2 transition hover:border-[var(--border-strong)]"
                                    style={{
                                      borderColor: isSelectedSess ? 'var(--accent)' : 'var(--border-subtle)',
                                      background: isSelectedSess ? 'var(--bg-selected)' : 'var(--bg-surface)',
                                    }}
                                  >
                                    <div className="flex items-center justify-between gap-2 text-[12px]">
                                      <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                                        {s.title || s.id}
                                      </span>
                                      <span className="flex shrink-0 items-center gap-1.5 text-[10.5px]" style={{ color: s.running ? 'var(--attention)' : 'var(--text-tertiary)' }}>
                                        <span>{s.agentId} · {s.running ? t('运行中', 'Running') : s.tone}</span>
                                        <ChevronRight size={12} />
                                      </span>
                                    </div>
                                    {s.line && (
                                      <div className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                                        {s.line}
                                      </div>
                                    )}
                                    {s.pending && s.pending.length > 0 && (
                                      <div className="mt-2 space-y-1.5" onClick={(e) => e.stopPropagation()}>
                                        {s.pending.map((perm) => {
                                          const busyKey = `perm:${peer.hostId}:${s.id}:${perm.id}`
                                          const permDisabled = !canAct || Boolean(remoteActionBusy[busyKey])
                                          return (
                                            <div
                                              key={perm.id}
                                              className="flex flex-wrap items-center justify-between gap-2 rounded-[7px] border px-2.5 py-1.5 text-[11px]"
                                              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
                                            >
                                              <span className="font-mono-code min-w-0 flex-1 truncate" style={{ color: 'var(--text-primary)' }}>
                                                {perm.command}
                                              </span>
                                              <div className="flex shrink-0 items-center gap-1">
                                                <button
                                                  type="button"
                                                  disabled={permDisabled}
                                                  onClick={() => void answerRemotePermission(peer.hostId, s.id, perm.id, 'allow_once')}
                                                  className="hs-btn-primary flex h-6 items-center gap-1 px-2 text-[10.5px] disabled:opacity-45"
                                                >
                                                  <Check size={10.5} />
                                                  <span>{t('允许', 'Allow')}</span>
                                                </button>
                                                <button
                                                  type="button"
                                                  disabled={permDisabled}
                                                  onClick={() => void answerRemotePermission(peer.hostId, s.id, perm.id, 'reject')}
                                                  className="hs-btn-surface flex h-6 items-center px-2 text-[10.5px] disabled:opacity-45"
                                                >
                                                  {t('拒绝', 'Reject')}
                                                </button>
                                              </div>
                                            </div>
                                          )
                                        })}
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {inspectTab === 'overview' && (
                        <div className="space-y-3">
                          {panel.overview.error && (
                            <div
                              className="flex items-center gap-2 rounded-[8px] border px-2.5 py-2 text-[11.5px]"
                              style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
                            >
                              <AlertCircle size={13} className="shrink-0" />
                              <span className="min-w-0 flex-1">{panel.overview.error}</span>
                            </div>
                          )}

                          {/* Summary KPI Row */}
                          <div className={`grid grid-cols-2 gap-2 text-[11.5px] ${peer.accounts && peer.accounts.total > 0 ? 'sm:grid-cols-3' : ''}`}>
                            <div className="rounded-[8px] border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                              <div style={{ color: 'var(--text-tertiary)' }}>{t('远端会话', 'Sessions')}</div>
                              <div className="mt-0.5 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                {panel.sessions.data.length}
                              </div>
                            </div>
                            {peer.accounts && peer.accounts.total > 0 && (
                              <div className="rounded-[8px] border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                                <div style={{ color: 'var(--text-tertiary)' }}>{t('已绑平台账号', 'Accounts')}</div>
                                <div className="mt-0.5 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                  {`${peer.accounts.healthy}/${peer.accounts.total}`}
                                </div>
                              </div>
                            )}
                            <div className="rounded-[8px] border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                              <div style={{ color: 'var(--text-tertiary)' }}>{t('当前连接通道', 'Route')}</div>
                              <div className="font-mono-code mt-0.5 truncate text-[11.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                                {peer.routeLabel || '—'}
                              </div>
                            </div>
                          </div>

                          {/* Hardware & System Telemetry Card */}
                          <div className={`grid grid-cols-1 gap-2.5 ${(peer.accounts && peer.accounts.total > 0) || (peer.dashboard && peer.dashboard.recentDatasets.length > 0) ? 'md:grid-cols-2' : ''}`}>
                            <div className="space-y-2 rounded-[9px] border p-3 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                              <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text-primary)' }}>
                                <Cpu size={13} style={{ color: 'var(--accent)' }} />
                                <span>{t('主机系统与硬件信息', 'Host System & Hardware')}</span>
                              </div>
                              <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
                                <div>
                                  <div style={{ color: 'var(--text-tertiary)' }}>{t('操作系统', 'OS')}</div>
                                  <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                                    {peer.system?.osLabel || platformLabel(peer.platform, peer.headless, isEn)} {peer.arch ? `(${peer.arch})` : ''}
                                  </div>
                                </div>
                                <div>
                                  <div style={{ color: 'var(--text-tertiary)' }}>{t('客户端版本', 'Version')}</div>
                                  <div className="font-mono-code font-medium" style={{ color: 'var(--text-primary)' }}>
                                    {peer.version ? `v${peer.version}` : '—'}
                                  </div>
                                </div>
                                <div className="col-span-2">
                                  <div style={{ color: 'var(--text-tertiary)' }}>{t('处理器', 'Processor')}</div>
                                  <div className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                                    {peer.system?.cpuModel || '—'}{peer.system?.cpuCores ? ` · ${peer.system.cpuCores} ${t('核', 'cores')}` : ''}
                                  </div>
                                </div>
                                <div>
                                  <div style={{ color: 'var(--text-tertiary)' }}>{t('内存使用', 'Memory')}</div>
                                  <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                                    {peer.system?.totalMemMB
                                      ? `${formatMemoryGB(Math.max(0, peer.system.totalMemMB - (peer.system.freeMemMB ?? 0)))} / ${formatMemoryGB(peer.system.totalMemMB)}`
                                      : '—'}
                                  </div>
                                </div>
                                <div>
                                  <div style={{ color: 'var(--text-tertiary)' }}>{t('运行时长', 'Uptime')}</div>
                                  <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                                    {t('系统', 'OS')} {formatDurationShort(peer.system?.osUptimeSec, isEn)} · {t('服务', 'App')} {formatDurationShort(peer.system?.appUptimeSec, isEn)}
                                  </div>
                                </div>
                                <div className="col-span-2">
                                  <div style={{ color: 'var(--text-tertiary)' }}>{t('局域网地址 / 节点标识', 'LAN Addresses & Host ID')}</div>
                                  <div className="font-mono-code truncate text-[10.5px]" style={{ color: 'var(--text-secondary)' }}>
                                    {peer.addresses.length > 0 ? peer.addresses.join(', ') : '—'} · {peer.hostId.slice(0, 12)}
                                  </div>
                                </div>
                              </div>
                            </div>

                            {/* Accounts & Datasets Breakdown Card (only when remote host has bound plugin accounts or datasets) */}
                            {((peer.accounts && peer.accounts.total > 0) || (peer.dashboard && peer.dashboard.recentDatasets.length > 0)) && (
                            <div className="space-y-2.5 rounded-[9px] border p-3 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                              {peer.accounts && peer.accounts.platforms.length > 0 && (
                                <>
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text-primary)' }}>
                                      <Users size={13} style={{ color: 'var(--accent)' }} />
                                      <span>{t('远端插件账号状态', 'Remote Plugin Accounts')}</span>
                                    </div>
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    {peer.accounts.platforms.map((pf) => (
                                      <span
                                        key={pf.id}
                                        className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px]"
                                        style={{
                                          borderColor: 'var(--border-subtle)',
                                          background: pf.healthy === pf.count ? 'var(--success-tint)' : 'var(--bg-card-soft)',
                                          color: pf.healthy === pf.count ? 'var(--success)' : 'var(--text-secondary)',
                                        }}
                                      >
                                        <span>{getPlatformVisual(pf.id).short}</span>
                                        <span className="font-mono-code">{pf.healthy}/{pf.count}</span>
                                      </span>
                                    ))}
                                  </div>
                                </>
                              )}

                              {peer.dashboard && peer.dashboard.recentDatasets.length > 0 && (
                                <div className="space-y-1 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                                  <div className="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                                    <Database size={11.5} />
                                    <span>{t('近期采集数据集', 'Recent Datasets')}</span>
                                  </div>
                                  <div className="space-y-1">
                                    {peer.dashboard.recentDatasets.slice(0, 4).map((ds) => (
                                      <div key={ds.id} className="flex items-center justify-between gap-2 text-[11px]">
                                        <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                                          [{getPlatformVisual(ds.platformId).short}] {ds.title}
                                        </span>
                                        <span className="shrink-0 font-mono-code text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                          {ds.count} {t('条', 'items')}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                            )}
                          </div>

                          {panel.overview.updatedAt && (
                            <div className="flex items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                              <HardDrive size={11} />
                              <span>
                                {t('数据更新时间：', 'Last updated: ')}
                                {formatTime(panel.overview.updatedAt, '—')}
                              </span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Tab 2: Paired Inbound Devices (iPhone / Other Computers / Linux) */}
      {hubTab === 'inbound' && (
        <div className="hs-card overflow-hidden">
          {!status || status.devices.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-8 text-center">
              <div className="hs-empty-tile mb-2.5">
                <Smartphone size={18} />
              </div>
              <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('还没有配对的手机或远端节点', 'No paired inbound devices yet')}
              </div>
              <p className="mt-1 max-w-[420px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                {t(
                  '点击顶部「一键开启并生成配对码」或「配对手机 / 其他电脑」，即可让 iPhone、Mac 或 Linux 服务器端到端加密接入本机。',
                  'Click 1-Click Enable & Pair or Pair Device above to connect iPhone, Mac, Windows, or Linux nodes with E2E encryption.',
                )}
              </p>
              <button
                type="button"
                disabled={busy || generatingPairing}
                onClick={() => void (status?.enabled ? startPairing() : oneClickEnableAndPair())}
                className="hs-btn-primary mt-3.5 flex h-8 items-center gap-1.5 px-3.5 text-[12px]"
              >
                <QrCode size={12.5} />
                <span>{status?.enabled ? t('生成配对二维码', 'Generate QR Code') : t('一键开启并生成二维码', '1-Click Enable & Pair')}</span>
              </button>
            </div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
              {status.devices.map((d) => {
                const isPeer = d.role === 'peer'
                const isLinux = (d.platform || '').toLowerCase().includes('linux')
                const isEditingName = renamingDeviceId === d.deviceId
                return (
                  <div
                    key={d.deviceId}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="relative flex h-9.5 w-9.5 shrink-0 items-center justify-center rounded-[10px]"
                        style={{ background: 'var(--bg-subtle)' }}
                      >
                        {isPeer ? (
                          isLinux ? <Server size={17} style={{ color: 'var(--text-primary)' }} /> : <Monitor size={17} style={{ color: 'var(--text-primary)' }} />
                        ) : (
                          <Smartphone size={17} style={{ color: 'var(--text-primary)' }} />
                        )}
                        <span
                          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full border-2"
                          style={{
                            borderColor: 'var(--bg-card)',
                            background: d.online ? 'var(--success)' : 'var(--text-disabled)',
                          }}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                          {isEditingName ? (
                            <div className="flex items-center gap-1.5">
                              <input
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') void saveDeviceRename(d.deviceId)
                                  if (e.key === 'Escape') setRenamingDeviceId(null)
                                }}
                                autoFocus
                                className="hs-input h-7 w-40 px-2 text-[12px]"
                              />
                              <button type="button" onClick={() => void saveDeviceRename(d.deviceId)} className="hs-btn-primary h-7 px-2 text-[11px]">
                                {t('保存', 'Save')}
                              </button>
                            </div>
                          ) : (
                            <span className="truncate font-semibold">{d.name}</span>
                          )}
                          <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                            {isPeer ? platformLabel(d.platform, false, isEn) : t('手机端', 'Mobile')}
                          </span>
                          <span
                            className="rounded-full px-2 py-0.5 text-[10.5px]"
                            style={{
                              background: d.online ? 'var(--success-tint)' : 'var(--bg-subtle)',
                              color: d.online ? 'var(--success)' : 'var(--text-tertiary)',
                            }}
                          >
                            {d.online ? (d.transport === 'lan' ? t('局域网在线', 'LAN Online') : t('中继在线', 'Relay Online')) : t('离线', 'Offline')}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                          {d.model || 'iPhone'} · {t('配对于', 'Paired')} {formatTime(d.pairedAt, neverText)} · {t('最近在线', 'Last seen')} {formatTime(d.lastSeenAt, neverText)}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <select
                        value={d.grant || 'confirm_writes'}
                        onChange={(e) => updateInboundGrant(d.deviceId, d.name, e.target.value as PeerGrantMode)}
                        className="hs-input h-7.5 px-2 text-[11.5px]"
                        aria-label={t('设备权限', 'Device permission')}
                      >
                        <option value="readonly">{t('只读', 'Read-only')}</option>
                        <option value="confirm_writes">{t('写入确认', 'Confirm Writes')}</option>
                        <option value="full">{t('完全访问', 'Full Access')}</option>
                      </select>
                      <label
                        className="inline-flex cursor-pointer items-center gap-1.5 px-1 text-[11.5px]"
                        style={{ color: 'var(--text-secondary)' }}
                        title={d.grant === 'readonly'
                          ? t('只读设备不能遥控', 'Read-only devices cannot remote control')
                          : t('允许使用这台电脑的整个桌面、终端和浏览器', "Allow use of this computer's desktop, terminal and browser")}
                      >
                        <input
                          type="checkbox"
                          checked={d.remoteControl === true}
                          disabled={d.grant === 'readonly' && !d.remoteControl}
                          onChange={(e) => setRemoteControl(d.deviceId, d.name, e.target.checked)}
                        />
                        <span>{t('允许遥控', 'Remote control')}</span>
                      </label>
                      {!isEditingName && (
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingDeviceId(d.deviceId)
                            setRenameDraft(d.name)
                          }}
                          className="hs-icon-btn"
                          title={t('重命名设备', 'Rename device')}
                        >
                          <Edit3 size={13} />
                        </button>
                      )}
                      <button type="button" onClick={() => void revokeInbound(d.deviceId, d.name)} className="hs-icon-btn" title={t('移除这台设备', 'Remove this device')}>
                        <Trash2 size={13.5} />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: First-Class Custom Relay Server Manager */}
      {hubTab === 'relays' && (
        <RelayManagerPanel
          status={status}
          relayData={relayData}
          onRefreshAll={refresh}
          onOpenLinuxWizard={() => {
            setHubTab('remote')
            setShowLinuxWizard(true)
            if (!linuxSpec) void generateLinuxConfig()
          }}
          onToast={onToast}
        />
      )}

      {/* Tab 4: Setup Guide & LAN Troubleshooting */}
      {hubTab === 'guide' && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="hs-card space-y-2 p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Smartphone size={15} style={{ color: 'var(--control-on)' }} />
                <span>{t('1. iPhone 手机端秒连', '1. Pair iPhone App')}</span>
              </div>
              <ol className="list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                <li>{t('点击顶部「一键开启并生成配对码」', 'Click 1-Click Enable & Pair above')}</li>
                <li>{t('iPhone 打开配套客户端，点「扫码添加电脑」', 'Open the companion app on iPhone and scan')}</li>
                <li>{t('确认双方 6 位数字一致后点击「允许」', 'Confirm the matching 6-digit code and approve')}</li>
              </ol>
            </div>

            <div className="hs-card space-y-2 p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Monitor size={15} style={{ color: 'var(--success)' }} />
                <span>{t('2. 多台电脑双向互联', '2. Desktop-to-Desktop Mesh')}</span>
              </div>
              <ol className="list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                <li>{t('在目标 Mac / Windows 复制配对链接', 'Copy the pairing link on your other computer')}</li>
                <li>{t('在本机切到「远程电脑与 Linux」点「添加电脑」粘贴', 'Paste it under Remote Hosts → Add Host here')}</li>
                <li>{t('在目标电脑上授予「写入确认」或「完全访问」权限', 'Grant Confirm Writes or Full Access on the target host')}</li>
              </ol>
            </div>

            <div className="hs-card space-y-2 p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Server size={15} style={{ color: 'var(--send)' }} />
                <span>{t('3. Linux 7×24 服务器 + 私有中继', '3. Linux 24/7 + Private Relay')}</span>
              </div>
              <ol className="list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                <li>{t('切到「远程电脑与 Linux」打开「Linux 一键配置向导」', 'Open the Linux Setup Wizard under Remote Hosts')}</li>
                <li>{t('勾选内置零知识中继，一台 VPS 兼任工作节点与私有中继', 'Enable built-in zero-knowledge relay for worker + relay in one VPS')}</li>
                <li>{t('在所有设备上填写你的私有中继地址即可 4G/5G 跨网秒连', 'Enter your private relay URL for instant 4G/5G reachability')}</li>
              </ol>
            </div>
          </div>

          <div className="hs-card space-y-2.5 p-4 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <ShieldCheck size={15} style={{ color: 'var(--success)' }} />
              <span>{t('局域网直连排查与 Windows 防火墙放行', 'LAN Direct Troubleshooting & Windows Firewall')}</span>
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              <li>
                {t(
                  '确认手机与电脑连接在同一 Wi-Fi / Tailscale，路由器未开启 AP / 访客隔离，且 iPhone 已在「设置 → 隐私与安全性 → 本地网络」放行配套客户端。',
                  'Ensure both devices share the same Wi-Fi/Tailscale, router AP isolation is off, and iOS Local Network permission is granted.',
                )}
              </li>
              <li>
                {t(
                  '若开启了 Clash / Mihomo / Sing-box TUN 模式，请为局域网网段配置直连，避免 Fake-IP (198.18.0.0/15) 干扰。',
                  'If Clash / Mihomo / Sing-box TUN mode is enabled, bypass LAN subnets to avoid Fake-IP (198.18.0.0/15) interference.',
                )}
              </li>
              <li>
                {t(
                  `Windows 公用 Wi-Fi 默认会拦截局域网入站连接，可在管理员终端执行下方命令放行 TCP ${lanPort}：`,
                  `Windows Public Wi-Fi profiles block inbound LAN traffic by default. Run this command in an elevated terminal to allow TCP ${lanPort}:`,
                )}
              </li>
            </ul>
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border px-3 py-2"
              style={{ borderColor: 'var(--border-default)', background: 'var(--bg-surface)' }}
            >
              <code className="font-mono-code min-w-0 flex-1 break-all text-[11px]" style={{ color: 'var(--text-primary)' }}>
                {firewallCmd}
              </code>
              <button
                type="button"
                onClick={() =>
                  void copyText(
                    firewallCmd,
                    t('已复制防火墙放行命令', 'Firewall command copied'),
                    t('请以管理员身份打开 PowerShell 或命令提示符粘贴执行', 'Paste and run in an elevated PowerShell or Command Prompt'),
                  )
                }
                className="hs-btn-surface flex h-6.5 shrink-0 items-center gap-1 px-2.5 text-[11px]"
              >
                <Copy size={10.5} />
                <span>{t('复制命令', 'Copy')}</span>
              </button>
            </div>
          </div>

          <div
            className="rounded-[10px] border px-3.5 py-2.5 text-[11.5px] leading-relaxed"
            style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
          >
            {t(
              '零知识端到端安全：局域网直连、Linux 无头节点与私有中继均强制 Noise IK / IKpsk1 端到端加密，中继服务器仅转发分桶密文无法读取任何会话内容。手机和远程主机的权限都由这台电脑授予，可随时调整或撤销。',
              'Zero-knowledge E2E security: LAN direct, Linux nodes, and private relays all enforce Noise IK / IKpsk1 E2E encryption. Relays forward ciphertext only. Permissions for phones and remote hosts are granted by this computer and can be changed at any time.',
            )}
          </div>
        </div>
      )}
    </div>
  )
}
