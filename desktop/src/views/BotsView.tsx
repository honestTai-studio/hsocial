import { uploadFile, useTransfers } from '../lib/transfers'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Bell,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  FileText,
  Flame,
  FolderOpen,
  Paperclip,
  Inbox,
  ListTodo,
  Loader2,
  Magnet,
  Monitor,
  PanelRightClose,
  PanelRightOpen,
  PenTool,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  ShieldAlert,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type Dispatch, type DragEvent, type SetStateAction } from 'react'
import { AttachmentActions } from '../components/AttachmentActions'
import { AgentModelPicker } from '../components/AgentModelPicker'
import type { ConfirmRequest } from '../components/ConfirmModal'
import { rpc, subscribeEvents } from '../lib/api'
import { stripBotActionTags, stripBotContextHeader } from '../lib/bot-text'
import { attachmentTarget, extractPreviewableFilesFromText } from '../lib/file-preview-utils'
import { useDesktopI18n } from '../lib/i18n'
import type {
  AcpAgentInfo,
  AcpAgentsResponse,
  AcpEntry,
  AcpSessionDetail,
  BotDraftApproval,
  BotMemoryCategory,
  BotSummary,
  BotsSnapshot,
  BotTemplate,
  PeerGrantMode,
  PeerMeshStatus,
  PlatformMeta,
  PromptAttachment,
} from '../types'
import { HsocialMarkdownProse } from './SessionView'

interface Props {
  snapshot: BotsSnapshot
  selectedBotId: string | null
  setSelectedBotId: Dispatch<SetStateAction<string | null>>
  peers: PeerMeshStatus['peers']
  loading: boolean
  refresh: () => Promise<void>
  agents: AcpAgentInfo[]
  platforms: PlatformMeta[]
  onOpenSession: (sessionId: string) => void
  onOpenTask: (hostId: string, text: string, agent: { id: string; model: string; effort: string | null }) => void
  onOpenRemoteSession?: (hostId: string, sessionId: string) => void
  onOpenFilePreview: (relPath: string, hostId?: string, sessionId?: string | null) => void
  onRequestConfirm?: (req: ConfirmRequest) => void
  onToast: (type: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

type DrawerTab = 'tasks' | 'config' | 'memory' | 'approvals'

function useTargetAgents(hostId: string, online: boolean, local: AcpAgentInfo[]) {
  const [catalog, setCatalog] = useState<{ hostId: string; agents: AcpAgentInfo[] }>()
  const remote = Boolean(hostId && hostId !== 'local' && hostId !== 'auto')
  useEffect(() => {
    if (!remote || !online) return
    let current = true
    void rpc<AcpAgentsResponse>('peers.agents', { hostId })
      .then((res) => { if (current) setCatalog({ hostId, agents: res.agents.filter((a) => a.installed) }) })
      .catch(() => { if (current) setCatalog({ hostId, agents: [] }) })
    return () => { current = false }
  }, [hostId, online, remote])
  if (!remote) return local
  return catalog?.hostId === hostId ? catalog.agents : []
}

function targetChoice(agents: AcpAgentInfo[], id: string, model: string, effort: string | null) {
  const agent = agents.find((a) => a.installed && a.id === id) ?? agents.find((a) => a.installed)
  if (!agent) return { id, model, effort }
  const keep = agent.id === id && agent.models.some((m) => m.id === model)
  return { id: agent.id, model: keep ? model : agent.defaultModel || agent.models[0]?.id || '', effort: keep ? effort : null }
}

function botAvatarIcon(avatar: string, size = 16) {
  switch (avatar) {
    case 'sparkles':
      return <Sparkles size={size} />
    case 'flame':
      return <Flame size={size} />
    case 'pen':
      return <PenTool size={size} />
    case 'magnet':
      return <Magnet size={size} />
    default:
      return <Bot size={size} />
  }
}

function grantText(grant: PeerGrantMode, isEn: boolean): string {
  if (grant === 'readonly') return isEn ? 'Read-only' : '只读'
  if (grant === 'full') return isEn ? 'Full Access' : '完全访问'
  return isEn ? 'Confirm Writes' : '写入确认'
}

function formatRelTime(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '—'
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (sec < 60) return isEn ? 'just now' : '刚刚'
  if (sec < 3600) return isEn ? `${Math.floor(sec / 60)}m ago` : `${Math.floor(sec / 60)} 分钟前`
  if (sec < 86400) return isEn ? `${Math.floor(sec / 3600)}h ago` : `${Math.floor(sec / 3600)} 小时前`
  return isEn ? `${Math.floor(sec / 86400)}d ago` : `${Math.floor(sec / 86400)} 天前`
}

function starterPromptsForBot(bot: BotSummary, isEn: boolean): string[] {
  if (bot.templateId === 'coder' || bot.handle === 'coder') {
    return isEn
      ? [
          'Review my current Git diff and flag potential edge-case bugs',
          'Refactor this module into clean typed helpers and run tests',
        ]
      : [
          '审查当前项目的 Git 改动，指出潜在边界 Bug 与性能问题',
          '帮我把当前模块拆分成清晰的 TypeScript 工具函数并补齐单测',
        ]
  }
  if (bot.templateId === 'office' || bot.handle === 'office') {
    return isEn
      ? [
          'Draft a 10-slide PPT outline for our Q1 product review',
          'Turn my rough meeting notes into a structured action list',
        ]
      : [
          '帮我搭一份 10 页季度汇报 PPT 大纲，重点突出进展与风险',
          '帮我把零散会议记录整理成结构化纪要与本周待办清单',
        ]
  }
  return isEn
    ? [
        'Review my Git changes and identify missing tests',
        'Use the connected social MCP to review my last 7 days of posts without publishing',
        'Build an editable presentation and save it to exports/brief.pptx',
        'Turn my meeting notes into decisions and action items',
      ]
    : [
        '审查项目的 Git 改动，列出风险和需补充的测试',
        '用已连接的自媒体 MCP 复盘近 7 天的内容表现，只读分析，不发布',
        '用工作区资料制作可编辑的汇报 PPT，保存为 exports/brief.pptx',
        '把会议记录整理成决议、负责人和截止时间',
      ]
}

export function BotsView({
  snapshot,
  selectedBotId,
  setSelectedBotId,
  peers,
  loading,
  refresh,
  agents,
  platforms,
  onOpenSession,
  onOpenTask,
  onOpenRemoteSession,
  onOpenFilePreview,
  onRequestConfirm,
  onToast,
}: Props) {
  const { t, isEn } = useDesktopI18n()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('config')
  const [showTemplatePicker, setShowTemplatePicker] = useState(false)

  // Live persistent main chat session state
  const [loadedSession, setMainSession] = useState<AcpSessionDetail | null>(null)
  const [loadedRunning, setMainRunning] = useState(false)
  const sessionRevision = useRef(0)
  const [loadingSession, setLoadingSession] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draftKey = selectedBotId ?? ''
  const chatInput = drafts[draftKey] ?? ''
  const setChatInput = (value: SetStateAction<string>) => setDrafts((prev) => ({
    ...prev, [draftKey]: typeof value === 'function' ? value(prev[draftKey] ?? '') : value,
  }))
  const chatEditor = useRef<HTMLTextAreaElement>(null)
  const currentBotId = useRef<string | null>(null)
  const [chatAttachments, setChatAttachments] = useState<PromptAttachment[]>([])
  const [uploadingFile, setUploadingFile] = useState(false)
  const uploadId = useRef('')
  const uploadingJob = useTransfers().find((job) => job.id === uploadId.current && job.state === 'running')
  const [attachmentMenu, setAttachmentMenu] = useState(false)
  const attachmentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!attachmentMenu) return
    const outside = (e: PointerEvent) => { if (!attachmentRef.current?.contains(e.target as Node)) setAttachmentMenu(false) }
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setAttachmentMenu(false) }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', close)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', close) }
  }, [attachmentMenu])
  const [dragActive, setDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  const compositionEndAtRef = useRef(0)
  const botFileInputRef = useRef<HTMLInputElement | null>(null)

  useLayoutEffect(() => {
    const el = chatEditor.current
    if (!el) return
    el.style.height = '46px'
    const nextH = Math.min(180, Math.max(46, el.scrollHeight))
    el.style.height = `${nextH}px`
    el.style.overflowY = el.scrollHeight > 180 ? 'auto' : 'hidden'
  }, [chatInput])
  const [sendTarget, setSendTarget] = useState<string>('') // '' = main chat, hostId = remote/background job
  const [backgroundMode, setBackgroundMode] = useState(false)
  const [sending, setSending] = useState(false)
  const [resettingChat, setResettingChat] = useState(false)
  const chatScrollRef = useRef<HTMLDivElement | null>(null)
  const activeMainSidRef = useRef<string | null>(null)

  // Composer model/agent override state synced to selected bot
  const [composerAgentId, setComposerAgentId] = useState('codex')
  const [composerModelId, setComposerModelId] = useState('')
  const [composerEffort, setComposerEffort] = useState<string | null>(null)

  // Handoff state (inside drawer)
  const [handoffTo, setHandoffTo] = useState('')
  const [handoffPrompt, setHandoffPrompt] = useState('')
  const [handingOff, setHandingOff] = useState(false)

  // Memory state
  const [memoryText, setMemoryText] = useState('')
  const [memoryCategory, setMemoryCategory] = useState<BotMemoryCategory>('style')
  const [savingMemory, setSavingMemory] = useState(false)

  // Config editor state
  const [cfgName, setCfgName] = useState('')
  const [cfgHandle, setCfgHandle] = useState('')
  const [cfgDesc, setCfgDesc] = useState('')
  const [cfgRole, setCfgRole] = useState('')
  const [cfgAgent, setCfgAgent] = useState('codex')
  const [cfgModel, setCfgModel] = useState('')
  const [cfgEffort, setCfgEffort] = useState<string | null>(null)
  const [cfgTarget, setCfgTarget] = useState('local')
  const [cfgGrant, setCfgGrant] = useState<PeerGrantMode>('confirm_writes')
  const [cfgApproveWrites, setCfgApproveWrites] = useState(true)
  const [cfgPlatforms, setCfgPlatforms] = useState<string[]>([])
  const [cfgMaxHour, setCfgMaxHour] = useState(30)
  const [cfgMaxDay, setCfgMaxDay] = useState(150)
  const [savingConfig, setSavingConfig] = useState(false)

  // Draft edit & resolution state
  const [resolvingDraftId, setResolvingDraftId] = useState<string | null>(null)
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null)
  const [editingDraftContent, setEditingDraftContent] = useState('')

  const [creatingTpl, setCreatingTpl] = useState<string | null>(null)

  const selectedBot: BotSummary | null = useMemo(
    () => snapshot.bots.find((b) => b.id === selectedBotId) || snapshot.bots[0] || null,
    [snapshot.bots, selectedBotId],
  )
  const mainSession = loadedSession && loadedSession.id === selectedBot?.mainSessionId ? loadedSession : null
  const mainRunning = !!mainSession && loadedRunning

  const activePeers = useMemo(() => peers.filter((p) => !p.revoked), [peers])
  const peer = activePeers.find((p) => p.hostId === sendTarget)
  const configPeer = activePeers.find((p) => p.hostId === cfgTarget)
  const sendAgents = useTargetAgents(sendTarget, !!peer?.online, agents)
  const configAgents = useTargetAgents(cfgTarget, !!configPeer?.online, agents)
  const choice = targetChoice(sendAgents, composerAgentId, composerModelId, composerEffort)
  const configChoice = targetChoice(configAgents, cfgAgent, cfgModel, cfgEffort)
  const unavailable = !!sendTarget && (!peer || (peer.online && !sendAgents.length))
  const allowAttachments = !sendTarget || (peer?.online && peer.grant !== 'readonly')
  const botPendingDrafts = useMemo(
    () => (selectedBot ? snapshot.drafts.filter((d) => d.botId === selectedBot.id && d.status === 'pending') : []),
    [snapshot.drafts, selectedBot?.id],
  )
  const botAllDrafts = useMemo(
    () => (selectedBot ? snapshot.drafts.filter((d) => d.botId === selectedBot.id) : []),
    [snapshot.drafts, selectedBot?.id],
  )
  const otherBots = useMemo(
    () => snapshot.bots.filter((b) => b.id !== selectedBot?.id && b.enabled),
    [snapshot.bots, selectedBot?.id],
  )

  const loadMainSession = useCallback(async (sid: string | null) => {
    const revision = ++sessionRevision.current
    if (activeMainSidRef.current !== sid) { setMainSession(null); setMainRunning(false) }
    activeMainSidRef.current = sid
    if (!sid) {
      setMainSession(null)
      setMainRunning(false)
      setLoadingSession(false)
      return
    }
    setLoadingSession(true)
    try {
      const res = await rpc<{ session: AcpSessionDetail; running?: boolean }>('acp.getSession', { sessionId: sid })
      if (activeMainSidRef.current === sid && sessionRevision.current === revision) {
        setMainSession(res.session || null)
        setMainRunning(Boolean(res.running))
      }
    } catch {
      if (activeMainSidRef.current === sid && sessionRevision.current === revision) {
        setMainSession(null)
        setMainRunning(false)
      }
    } finally {
      if (activeMainSidRef.current === sid && sessionRevision.current === revision) {
        setLoadingSession(false)
      }
    }
  }, [])

  useEffect(() => {
    void refresh()
    return subscribeEvents(
      (ev) => {
        if (ev.channel === 'acp:session') {
          const evObj = ev as { sessionId?: string; running?: boolean; session?: AcpSessionDetail }
          const sid = String(evObj.sessionId || evObj.session?.id || '')
          if (sid && sid === activeMainSidRef.current) {
            if (evObj.session?.id === sid) {
              sessionRevision.current++
              setMainSession(evObj.session)
              setLoadingSession(false)
            }
            if (typeof evObj.running === 'boolean') setMainRunning(evObj.running)
          }
        }
      },
      () => {},
    )
  }, [refresh])

  // Sync editor fields & main chat session when active bot changes
  useEffect(() => {
    if (!selectedBot) {
      setMainSession(null)
      activeMainSidRef.current = null
      return
    }
    setCfgName(selectedBot.name)
    setCfgHandle(selectedBot.handle)
    setCfgDesc(selectedBot.description)
    setCfgRole(selectedBot.roleMarkdown)
    setCfgAgent(selectedBot.agentId || 'codex')
    setCfgModel(selectedBot.modelId || '')
    setCfgEffort(selectedBot.effort ?? null)
    setCfgTarget(selectedBot.targetHostId || 'local')
    setCfgGrant(selectedBot.permissionCeiling || 'confirm_writes')
    setCfgApproveWrites(selectedBot.requireApprovalForWrites !== false)
    setCfgPlatforms(selectedBot.allowedPlatforms || [])
    setCfgMaxHour(selectedBot.rateLimits?.maxActionsPerHour || 30)
    setCfgMaxDay(selectedBot.rateLimits?.maxActionsPerDay || 150)

  }, [selectedBot?.id, selectedBot?.updatedAt])

  useEffect(() => {
    currentBotId.current = selectedBot?.id ?? null
    setEditingDraftId(null)
    setEditingDraftContent('')
    setMemoryText('')
    setHandoffPrompt('')
    setHandoffTo('')
    setChatAttachments([])
    setAttachmentMenu(false)
    if (!selectedBot) return
    setSendTarget('')
    setBackgroundMode(false)
    setComposerAgentId(selectedBot.agentId || 'codex')
    setComposerModelId(selectedBot.modelId || '')
    setComposerEffort(selectedBot.effort ?? null)
  }, [selectedBot?.id])

  useEffect(() => {
    void loadMainSession(selectedBot?.mainSessionId ?? null)
  }, [selectedBot?.id, selectedBot?.mainSessionId, loadMainSession])

  // Auto-scroll chat to bottom on new streaming messages
  useEffect(() => {
    const el = chatScrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: mainRunning ? 'auto' : 'smooth' })
  }, [mainSession?.entries?.length, mainRunning, botPendingDrafts.length])

  const targetLabel = (hostId: string) => {
    if (!hostId || hostId === 'local') return t('本机', 'Local')
    if (hostId === 'auto') return t('智能路由', 'Auto')
    const found = activePeers.find((p) => p.hostId === hostId)
    return found ? `${found.name}${found.online ? '' : t(' (离线)', ' (Offline)')}` : hostId.slice(0, 10)
  }

  const createFromTemplate = async (tpl: BotTemplate) => {
    setCreatingTpl(tpl.id)
    try {
      const preferredAgent = agents.find((a) => a.installed)?.id || 'codex'
      const res = await rpc<{ bot: BotSummary }>('bots.save', {
        templateId: tpl.id,
        agentId: preferredAgent,
      })
      setSelectedBotId(res.bot.id)
      setShowTemplatePicker(false)
      onToast('success', t(`已添加「${res.bot.name}」`, `Added "${res.bot.name}"`), `@${res.bot.handle}`)
    } catch (err) {
      onToast('error', t('创建失败', 'Failed to create'), err instanceof Error ? err.message : String(err))
    } finally {
      setCreatingTpl(null)
    }
  }

  const createCustomBot = async () => {
    setCreatingTpl('custom')
    try {
      const preferredAgent = agents.find((a) => a.installed)?.id || 'codex'
      const res = await rpc<{ bot: BotSummary }>('bots.save', {
        name: t('新助理', 'New Assistant'),
        handle: `bot-${Math.random().toString(36).slice(2, 6)}`,
        description: t('自定义个人 AI 助理', 'Custom personal AI assistant'),
        roleMarkdown: t('# 角色说明\n- 直接利落回复，记住用户偏好，产出较长报告时保存为 `.md` 文件。\n', '# Role\n- Concise, helpful, remembers preferences, saves long reports as `.md` files.\n'),
        agentId: preferredAgent,
        targetHostId: 'local',
        permissionCeiling: 'confirm_writes',
      })
      setSelectedBotId(res.bot.id)
      setShowTemplatePicker(false)
      setDrawerOpen(true)
      setDrawerTab('config')
      onToast('success', t('已创建自定义助理', 'Created custom assistant'))
    } catch (err) {
      onToast('error', t('创建失败', 'Create failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setCreatingTpl(null)
    }
  }

  const handleBotFiles = async (files: File[]) => {
    if (!allowAttachments || uploadingFile) return
    if (files.length + chatAttachments.length > 6) { onToast('info', t('每次最多添加 6 个文件', 'Up to six files')); return }
    setUploadingFile(true)
    try {
      for (const file of files) {
        const id = crypto.randomUUID()
        uploadId.current = id
        const saved = await uploadFile(sendTarget || 'local', file, undefined, id)
        if (currentBotId.current !== selectedBot?.id) return
        setChatAttachments((prev) => [...prev, saved])
      }
    } catch (err) {
      onToast('error', t('添加文件失败', 'Failed to attach file'), err instanceof Error ? err.message : String(err))
    } finally { setUploadingFile(false) }
  }

  const handleBotPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || [])
    const imgFiles: File[] = []
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) imgFiles.push(f)
      }
    }
    if (imgFiles.length > 0) {
      e.preventDefault()
      void handleBotFiles(imgFiles)
    }
  }

  const handleBotDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragActive(false)
    const files = Array.from(e.dataTransfer?.files || [])
    if (files.length > 0) {
      e.preventDefault()
      void handleBotFiles(files)
    }
  }

  const handleSendMessage = async () => {
    const text = chatInput.trim()
    const sendingAttachments = chatAttachments.map(({ previewUrl: _p, ...rest }) => rest)
    if (!selectedBot || (!text && sendingAttachments.length === 0) || sending || uploadingFile || unavailable) return
    if (sendingAttachments.some((a) => a.hostId !== (sendTarget || 'local'))) {
      onToast('error', t('请重新选择目标设备的附件', 'Select attachments for this device'))
      return
    }
    setSending(true)
    try {
      const res = await rpc<{
        mode?: string
        queued?: boolean
        sessionId?: string | null
        targetHostName?: string
      }>('bots.chat', {
        botId: selectedBot.id,
        text,
        ...(sendingAttachments.length > 0 ? { attachmentIds: sendingAttachments.map((f) => f.id) } : {}),
        agentId: choice.id,
        modelId: choice.model,
        effort: choice.effort,
        targetHostId: sendTarget || 'local',
        ...(backgroundMode ? { background: true } : {}),
      })
      setChatInput((draft) => draft === chatInput ? '' : draft)
      if (currentBotId.current !== selectedBot.id) return
      setChatAttachments((items) => items.filter((a) => !sendingAttachments.some((sent) => sent.id === a.id)))
      if (res.mode === 'main_chat' && res.sessionId) {
        void loadMainSession(res.sessionId)
      } else if (res.queued) {
        onToast(
          'info',
          t(`目标节点离线，已加入 @${selectedBot.handle} 待办队列`, `Queued for @${selectedBot.handle}`),
          t(`「${res.targetHostName || ''}」上线后自动执行`, `Runs once "${res.targetHostName || ''}" reconnects`),
        )
        setDrawerOpen(true)
        setDrawerTab('tasks')
      } else {
        onToast(
          'success',
          t(`已派往后台执行`, `Dispatched to background`),
          t(`执行节点：${res.targetHostName || '本机'}`, `Target: ${res.targetHostName || 'Local'}`),
        )
        setDrawerOpen(true)
        setDrawerTab('tasks')
      }
    } catch (err) {
      onToast('error', t('发送失败', 'Send failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const handleCancelMain = async () => {
    if (!selectedBot?.mainSessionId) return
    try {
      await rpc('acp.cancel', { sessionId: selectedBot.mainSessionId })
    } catch {}
  }

  const handleResetMainChat = async () => {
    if (!selectedBot || resettingChat) return
    setResettingChat(true)
    try {
      const res = await rpc<{ sessionId: string }>('bots.newChat', {
        botId: selectedBot.id,
        agentId: composerAgentId,
        modelId: composerModelId,
        effort: composerEffort,
      })
      if (currentBotId.current !== selectedBot.id) return
      setMainSession(null)
      await loadMainSession(res.sessionId)
      onToast('info', t('已开启新对话', 'Started fresh chat'), t('长期记忆与人设已完整保留', 'Memory and persona preserved'))
    } catch (err) {
      onToast('error', t('重置对话失败', 'Failed to reset chat'), err instanceof Error ? err.message : String(err))
    } finally {
      setResettingChat(false)
    }
  }

  const handleRespondPermission = async (permissionId: string, decision: 'allow_once' | 'allow_always' | 'reject') => {
    const sessionId = mainSession?.id
    if (!sessionId || sessionId !== selectedBot?.mainSessionId) return
    try {
      const result = await rpc<{ ok: boolean }>('acp.permission', { sessionId, permissionId, decision })
      if (!result.ok) {
        if (activeMainSidRef.current === sessionId) void loadMainSession(sessionId)
        onToast('info', t('该审批已处理或已过期', 'Already handled or expired'))
      }
    } catch (err) {
      onToast('error', t('审批失败', 'Approval failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const handleResolveDraft = async (draft: BotDraftApproval, decision: 'approve' | 'reject') => {
    setResolvingDraftId(draft.id)
    try {
      const editedContent = editingDraftId === draft.id ? editingDraftContent : undefined
      await rpc('bots.draft.resolve', { draftId: draft.id, decision, editedContent })
      setEditingDraftId(null)
      onToast(
        decision === 'approve' ? 'success' : 'info',
        decision === 'approve' ? t('已通过草稿审批', 'Draft approved') : t('已驳回草稿', 'Draft rejected'),
        draft.title,
      )
    } catch (err) {
      onToast('error', t('审批处理失败', 'Approval failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setResolvingDraftId(null)
    }
  }

  const handleSaveConfig = async () => {
    if (!selectedBot || savingConfig) return
    setSavingConfig(true)
    try {
      await rpc('bots.save', {
        id: selectedBot.id,
        name: cfgName.trim(),
        handle: cfgHandle.trim(),
        description: cfgDesc.trim(),
        roleMarkdown: cfgRole,
        agentId: configChoice.id,
        modelId: configChoice.model,
        effort: configChoice.effort,
        targetHostId: cfgTarget,
        permissionCeiling: cfgGrant,
        requireApprovalForWrites: cfgApproveWrites,
        allowedPlatforms: cfgPlatforms,
        rateLimits: {
          maxActionsPerHour: cfgMaxHour,
          maxActionsPerDay: cfgMaxDay,
          cooldownSec: selectedBot.rateLimits?.cooldownSec ?? 10,
        },
      })
      onToast('success', t('已保存助理配置', 'Assistant settings saved'))
    } catch (err) {
      onToast('error', t('保存失败', 'Save failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setSavingConfig(false)
    }
  }

  const handleAddMemory = async () => {
    if (!selectedBot || !memoryText.trim() || savingMemory) return
    setSavingMemory(true)
    try {
      await rpc('bots.memory.add', {
        botId: selectedBot.id,
        text: memoryText.trim(),
        category: memoryCategory,
      })
      setMemoryText('')
      onToast('success', t('已写入长期记忆', 'Saved to memory'))
    } catch (err) {
      onToast('error', t('写入失败', 'Failed to add memory'), err instanceof Error ? err.message : String(err))
    } finally {
      setSavingMemory(false)
    }
  }

  const handleHandoff = async () => {
    if (!selectedBot || !handoffTo || !handoffPrompt.trim() || handingOff) return
    setHandingOff(true)
    try {
      const res = await rpc<{ queued?: boolean; botHandle?: string; targetHostName?: string }>('bots.handoff', {
        fromBotId: selectedBot.id,
        toBotHandle: handoffTo,
        prompt: handoffPrompt.trim(),
      })
      setHandoffPrompt('')
      onToast(
        'success',
        t(`已委派给 @${res.botHandle || handoffTo}`, `Handed off to @${res.botHandle || handoffTo}`),
        res.queued ? t('目标节点离线，已入队等待', 'Target offline — queued') : res.targetHostName,
      )
    } catch (err) {
      onToast('error', t('委派失败', 'Handoff failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setHandingOff(false)
    }
  }

  const toggleBotEnabled = async (bot: BotSummary) => {
    try {
      await rpc('bots.toggle', { id: bot.id, enabled: !bot.enabled })
    } catch (err) {
      onToast('error', t('切换状态失败', 'Failed to toggle'), err instanceof Error ? err.message : String(err))
    }
  }

  const resetBreaker = async (bot: BotSummary) => {
    try {
      await rpc('bots.resetBreaker', { id: bot.id })
      onToast('success', t('已解除风控熔断', 'Circuit breaker cleared'), `@${bot.handle}`)
    } catch (err) {
      onToast('error', t('解除熔断失败', 'Failed to reset breaker'), err instanceof Error ? err.message : String(err))
    }
  }

  const deleteBot = (bot: BotSummary) => {
    const run = async () => {
      try {
        await rpc('bots.delete', { id: bot.id })
        const remaining = snapshot.bots.filter((b) => b.id !== bot.id)
        setSelectedBotId((cur) => (cur === bot.id ? (remaining[0]?.id ?? null) : cur))
        onToast('info', t('已移除助理', 'Removed'), `@${bot.handle}`)
      } catch (err) {
        onToast('error', t('移除失败', 'Delete failed'), err instanceof Error ? err.message : String(err))
      }
    }
    if (onRequestConfirm) {
      onRequestConfirm({
        title: t(`移除「${bot.name}」`, `Remove "${bot.name}"`),
        description: t(
          `确定移除 @${bot.handle}？其专属记忆与待审批草稿将一并清理，历史会话保留。`,
          `Remove @${bot.handle}? Memory and pending drafts are removed. Past sessions stay.`,
        ),
        confirmLabel: t('确认移除', 'Remove'),
        danger: true,
        onConfirm: run,
      })
    } else {
      void run()
    }
  }

  const openJobSession = (targetHostId: string, sessionId: string) => {
    if (!targetHostId || targetHostId === 'local') {
      onOpenSession(sessionId)
    } else if (onOpenRemoteSession) {
      onOpenRemoteSession(targetHostId, sessionId)
    } else {
      onToast('info', t('请前往「设备」查看远端会话', 'Open the Devices view to inspect remote sessions'))
    }
  }

  const renderChatEntries = (entries: AcpEntry[]) => {
    const visible = entries.filter((e) => e.kind !== 'thought' && e.kind !== 'tool')
    const runningTools = entries.filter(
      (e): e is Extract<AcpEntry, { kind: 'tool' }> => e.kind === 'tool' && e.status === 'running',
    )
    return (
      <>
        {visible.map((entry) => {
          if (entry.kind === 'user') {
            if (entry.auto) return (
              <div key={entry.id} data-select-none className="text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {entry.auto === 'background' ? t('后台任务有新消息，自动继续', 'Continued by a background task') : t('版本已更新，自动继续之前的任务', 'Updated. Continuing the previous task')}
              </div>
            )
            const cleanUser = stripBotContextHeader(entry.text)
            const userAttachments = entry.attachments || []
            return (
              <div key={entry.id} className="flex flex-col items-end gap-1">
                {userAttachments.length > 0 && (
                  <div className="flex max-w-[78%] flex-wrap justify-end gap-1.5">
                    {userAttachments.map((att) => (
                      <button
                        key={att.id}
                        type="button"
                        onClick={() => { const target = attachmentTarget(att); if (target) onOpenFilePreview(target) }}
                        title={t(`预览「${att.name}」`, `Preview ${att.name}`)}
                        className="inline-flex items-center gap-1.5 rounded-[9px] border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)', color: 'var(--text-primary)' }}
                      >
                        <Paperclip size={12} style={{ color: 'var(--accent)' }} />
                        <span className="max-w-[160px] truncate">{att.name}</span>
                      </button>
                    ))}
                  </div>
                )}
                {cleanUser && (
                  <div
                    className="max-w-[78%] whitespace-pre-wrap rounded-[18px] rounded-br-[6px] px-4 py-2.5 text-[13.5px] leading-relaxed"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)' }}
                  >
                    {cleanUser}
                  </div>
                )}
              </div>
            )
          }
          if (entry.kind === 'permission') {
            return (
              <div
                key={entry.id}
                className="rounded-[14px] border p-3.5"
                style={{
                  background: 'var(--bg-card)',
                  borderColor: entry.status === 'pending' ? 'rgb(250 86 21 / 45%)' : 'var(--border-subtle)',
                }}
              >
                <div className="flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <ShieldAlert size={14} style={{ color: 'var(--attention-dot)' }} />
                  <span>{t('需要确认操作', 'Action Approval')}</span>
                </div>
                <div className="mt-2 rounded-[9px] px-3 py-2 text-[12px]" style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}>
                  {entry.command || t('确认后继续执行', 'Approve to continue')}
                </div>
                {entry.status === 'pending' ? (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button type="button" onClick={() => void handleRespondPermission(entry.id, 'allow_once')} className="hs-btn-primary h-7 px-3 text-[11.5px]">
                      {t('允许一次', 'Allow Once')}
                    </button>
                    {!entry.localOnly && !entry.onceOnly && <button type="button" onClick={() => void handleRespondPermission(entry.id, 'allow_always')} className="hs-btn-surface h-7 px-3 text-[11.5px]">
                      {t('始终允许', 'Always Allow')}
                    </button>}
                    <button type="button" onClick={() => void handleRespondPermission(entry.id, 'reject')} className="hs-btn-danger h-7 px-3 text-[11.5px]">
                      {t('拒绝', 'Reject')}
                    </button>
                  </div>
                ) : (
                  <div className="mt-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {entry.status === 'approved' ? t('已允许', 'Approved') : t('已拒绝', 'Rejected')}
                  </div>
                )}
              </div>
            )
          }
          if (entry.kind === 'error') {
            return (
              <div
                key={entry.id}
                className="flex items-start gap-2 rounded-[12px] border px-3.5 py-2.5 text-[12.5px]"
                style={{ background: 'var(--danger-tint)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span className="whitespace-pre-wrap">{entry.text}</span>
              </div>
            )
          }
          if (entry.kind !== 'assistant') return null
          const cleanAssistant = stripBotActionTags(entry.text)
          if (!cleanAssistant && !entry.streaming) return null
          const files = extractPreviewableFilesFromText(cleanAssistant)
          return (
            <div key={entry.id} className="space-y-2">
              <HsocialMarkdownProse
                text={cleanAssistant || (entry.streaming ? '…' : '')}
                onCopy={(code) => {
                  void navigator.clipboard?.writeText(code)
                  onToast('info', t('已复制代码', 'Copied'))
                }}
                onPreviewFile={(target) => onOpenFilePreview(target, 'local', mainSession?.id)}
              />
              {files.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {files.map((fileRef) => {
                    const name = fileRef.replace(/^file:\/\//, '').split('/').pop() || fileRef
                    return (
                      <button
                        key={fileRef}
                        type="button"
                        onClick={() => onOpenFilePreview(fileRef, 'local', mainSession?.id)}
                        className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                        style={{ borderColor: 'var(--border-default)', background: 'var(--bg-card)', color: 'var(--accent)' }}
                      >
                        <Eye size={12} />
                        <span className="max-w-[220px] truncate">{name}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
        {mainRunning && (
          <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            <Loader2 size={13} className="animate-spin" />
            <span>
              {runningTools.length > 0
                ? t(`正在执行：${runningTools[runningTools.length - 1].title || '工具调用'}…`, `Running: ${runningTools[runningTools.length - 1].title || 'tool'}…`)
                : t('思考中…', 'Thinking…')}
            </span>
          </div>
        )}
      </>
    )
  }

  const isStreaming = mainRunning || Boolean(selectedBot?.mainRunning)

  return (
    <div className="relative flex h-full min-h-0 w-full overflow-hidden">
      <section className="flex min-w-0 flex-1 flex-col" style={{ background: 'var(--bg-app)' }}>
        {!selectedBot ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl text-white" style={{ background: '#18181B' }}>
              <Sparkles size={26} />
            </div>
            <h2 className="mt-4 text-[20px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {t('随时开聊的个人 Agent', 'Your Personal AI Agent')}
            </h2>
            <p className="mt-1.5 max-w-sm text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('持续记住你的偏好、生成可预览报告、提交审批草稿并跨设备执行任务。', 'Persistent chat, automatic memory, inline draft approvals, and cross-host tasks.')}
            </p>
            <button
              type="button"
              onClick={() => {
                const assistantTpl = snapshot.templates.find((x) => x.id === 'assistant') || snapshot.templates[0]
                if (assistantTpl) void createFromTemplate(assistantTpl)
                else setShowTemplatePicker(true)
              }}
              className="hs-btn-primary mt-5 flex h-9 items-center gap-2 px-5 text-[13px]"
            >
              <Sparkles size={14} />
              <span>{t('启用我的私人助理', 'Start Personal Assistant')}</span>
            </button>
          </div>
        ) : (
          <>
            {/* Compact Chat Header */}
            <header
              className="flex h-13 shrink-0 items-center justify-between gap-2 border-b px-3 @[560px]:px-5"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-white"
                  style={{ background: selectedBot.enabled ? selectedBot.accent : 'var(--text-disabled)' }}
                >
                  {botAvatarIcon(selectedBot.avatar, 15)}
                </div>
                <select value={selectedBot.id} aria-label={t('切换个人助理', 'Switch assistant')}
                  title={`@${selectedBot.handle}`} onChange={(e) => setSelectedBotId(e.target.value)}
                  className="min-w-0 max-w-48 truncate bg-transparent py-1 text-[14px] font-semibold text-[var(--text-primary)]">
                  {snapshot.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}{!bot.enabled ? t(' · 已暂停', ' · Paused') : ''}</option>)}
                </select>
                <button type="button" title={t('添加助理或专职分身', 'Add assistant')}
                  onClick={() => setShowTemplatePicker(true)} className="hs-icon-btn !h-7 !w-7"><Plus size={14} /></button>
                <button type="button" title={t('刷新助理', 'Refresh assistants')} onClick={() => void refresh()}
                  className="hs-icon-btn !hidden !h-7 !w-7 @[560px]:!inline-flex"><RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} /></button>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {botPendingDrafts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setDrawerOpen(true)
                      setDrawerTab('approvals')
                    }}
                    className="rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                    style={{ background: 'var(--attention-tint)', color: 'var(--attention-text)' }}
                  >
                    {t(`${botPendingDrafts.length} 待审批`, `${botPendingDrafts.length} pending`)}
                  </button>
                )}
                <button
                  type="button"
                  disabled={resettingChat || isStreaming}
                  onClick={() => void handleResetMainChat()}
                  className="hs-btn-surface flex h-8 items-center gap-1.5 px-2.5 text-[12px] disabled:opacity-45"
                  title={t('开启新对话（保留全部长期记忆）', 'New chat (keeps memory)')}
                >
                  <RotateCcw size={12.5} />
                  <span className="hidden @[480px]:inline">{t('新对话', 'New Chat')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerOpen((v) => !v)}
                  className="hs-btn-surface flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
                  title={t('人设 / 记忆 / 任务 / 审批', 'Inspector')}
                >
                  {drawerOpen ? <PanelRightClose size={13.5} /> : <PanelRightOpen size={13.5} />}
                  <span className="hidden @[480px]:inline">{t('助理设置', 'Inspector')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => deleteBot(selectedBot)}
                  className="hs-icon-btn !h-8 !w-8 hover:text-[var(--danger)]"
                  title={t(`删除助理「${selectedBot.name}」`, `Delete "${selectedBot.name}"`)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </header>

            {/* Circuit Breaker Banner */}
            {selectedBot.circuitBreaker?.tripped && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2 text-[12px]"
                style={{ background: 'var(--danger-tint)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle size={14} />
                  <span>{selectedBot.circuitBreaker.reason || t('已触发风控熔断保护', 'Circuit breaker tripped')}</span>
                </div>
                <button type="button" onClick={() => void resetBreaker(selectedBot)} className="hs-btn-surface h-7 px-2.5 text-[11.5px]">
                  {t('解除熔断', 'Reset')}
                </button>
              </div>
            )}

            {/* Autonomous Notice Toast Bar */}
            {selectedBot.lastNotice && (
              <div
                className="flex items-center justify-between gap-3 border-b px-5 py-2 text-[12px]"
                style={{ background: 'var(--accent-soft)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Bell size={13} style={{ color: 'var(--accent)' }} className="shrink-0" />
                  <span className="truncate font-medium">{selectedBot.lastNotice.title}</span>
                  <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                    {selectedBot.lastNotice.summary}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedBot.lastNotice.sessionId && (
                    <button
                      type="button"
                      onClick={() => openJobSession(selectedBot.lastNotice?.targetHostId || 'local', selectedBot.lastNotice!.sessionId!)}
                      className="hs-btn-surface h-6 px-2 text-[11px]"
                    >
                      {t('查看', 'Open')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void rpc('bots.clearNotice', { id: selectedBot.id }).catch(() => {})}
                    className="hs-icon-btn !h-6 !w-6"
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
            )}

            {/* Scrollable Live Chat Stream */}
            <div ref={chatScrollRef} className="flex-1 overflow-y-auto px-5 py-5">
              <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4">
                {loadingSession && !mainSession ? (
                  <div className="flex items-center justify-center py-20 text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
                    <Loader2 size={16} className="mr-2 animate-spin" />
                    <span>{t('加载对话中…', 'Loading chat…')}</span>
                  </div>
                ) : !mainSession || mainSession.entries.length === 0 ? (
                  /* Grok-style Empty Welcome Stage */
                  <div className="flex flex-col items-center justify-center py-14 text-center">
                    <div
                      className="flex h-14 w-14 items-center justify-center rounded-[18px] text-white shadow-sm"
                      style={{ background: selectedBot.accent }}
                    >
                      {botAvatarIcon(selectedBot.avatar, 26)}
                    </div>
                    <h3 className="mt-4 text-[22px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
                      {t(`嗨，我是${selectedBot.name}`, `Hi, I'm ${selectedBot.name}`)}
                    </h3>
                    <p className="mt-1.5 max-w-md text-[13px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                      {selectedBot.description || t('直接像聊天一样说你的目标，我会记住偏好并持续跟进。', 'Tell me what you need — I remember your preferences and follow through.')}
                    </p>
                    <div className="mt-6 grid w-full max-w-[600px] grid-cols-1 gap-2 sm:grid-cols-2">
                      {starterPromptsForBot(selectedBot, isEn).map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => {
                            setChatInput(p)
                            chatEditor.current?.focus()
                          }}
                          className="rounded-[13px] border px-3.5 py-2.5 text-left text-[12.5px] leading-snug transition hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-default)', background: 'var(--bg-card)', color: 'var(--text-secondary)' }}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  renderChatEntries(mainSession.entries)
                )}

                {/* Inline Pending Draft Approval Cards right inside chat flow */}
                {botPendingDrafts.map((draft) => {
                  const isEditing = editingDraftId === draft.id
                  return (
                    <div
                      key={draft.id}
                      className="space-y-2.5 rounded-[14px] border p-4"
                      style={{
                        background: 'var(--bg-card)',
                        borderColor: 'rgb(250 86 21 / 38%)',
                        boxShadow: 'var(--shadow-card)',
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: 'var(--attention-tint)', color: 'var(--attention-text)' }}>
                            {t('待审批草稿', 'Draft Approval')}
                          </span>
                          <span className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {draft.title}
                          </span>
                          {draft.platform && (
                            <span className="rounded px-1.5 py-0.5 text-[10.5px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                              {draft.platform}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditing) {
                              setEditingDraftId(null)
                            } else {
                              setEditingDraftId(draft.id)
                              setEditingDraftContent(draft.content)
                            }
                          }}
                          className="text-[11.5px] font-medium"
                          style={{ color: 'var(--accent)' }}
                        >
                          {isEditing ? t('完成编辑', 'Done') : t('微调内容', 'Edit')}
                        </button>
                      </div>
                      {isEditing ? (
                        <textarea
                          rows={5}
                          value={editingDraftContent}
                          onChange={(e) => setEditingDraftContent(e.target.value)}
                          className="hs-input w-full rounded-[10px] p-2.5 text-[12.5px] leading-relaxed"
                        />
                      ) : (
                        <pre className="max-h-[200px] overflow-y-auto whitespace-pre-wrap rounded-[10px] p-3 font-sans text-[12.5px] leading-relaxed" style={{ background: 'var(--bg-card-soft)', color: 'var(--text-primary)' }}>
                          {draft.content}
                        </pre>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                          {formatRelTime(draft.createdAt, isEn)}
                        </span>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={resolvingDraftId === draft.id}
                            onClick={() => void handleResolveDraft(draft, 'reject')}
                            className="hs-btn-surface h-7.5 px-3 text-[12px]"
                          >
                            {t('驳回', 'Reject')}
                          </button>
                          <button
                            type="button"
                            disabled={resolvingDraftId === draft.id}
                            onClick={() => void handleResolveDraft(draft, 'approve')}
                            className="hs-btn-primary flex h-7.5 items-center gap-1 px-3.5 text-[12px]"
                          >
                            <CheckCircle2 size={12.5} />
                            <span>{t('批准通过', 'Approve')}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Bottom Floating Studio Composer */}
            <div className="shrink-0 px-5 pt-1 pb-4">
              <div
                onDragEnter={(e) => {
                  if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
                    e.preventDefault()
                    dragDepthRef.current += 1
                    setDragActive(true)
                  }
                }}
                onDragOver={(e) => {
                  if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
                    e.preventDefault()
                  }
                }}
                onDragLeave={(e) => {
                  if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
                    e.preventDefault()
                    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
                    if (dragDepthRef.current === 0) setDragActive(false)
                  }
                }}
                onDrop={(e) => {
                  dragDepthRef.current = 0
                  handleBotDrop(e)
                }}
                onClick={(e) => {
                  if (!(e.target as HTMLElement).closest('button, select, input, a')) {
                    chatEditor.current?.focus()
                  }
                }}
                className="ks-composer-card relative mx-auto w-full max-w-[780px] cursor-text px-3.5 pt-2.5 pb-2.5 transition"
              >
                {dragActive && (
                  <div
                    className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[15px] border-[1.5px] border-dashed text-[12.5px] font-semibold backdrop-blur-[3px]"
                    style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)', color: 'var(--accent)' }}
                  >
                    <Paperclip size={14} />
                    <span>{t('松手即可添加文件或图片', 'Drop files or images to attach')}</span>
                  </div>
                )}
                <input
                  ref={botFileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || [])
                    e.target.value = ''
                    if (files.length > 0) void handleBotFiles(files)
                  }}
                />
                {(chatAttachments.length > 0 || uploadingFile) && (
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    {chatAttachments.map((att) => (
                      <div
                        key={att.id}
                        className="flex items-center gap-2 rounded-[9px] border p-1 pr-2"
                        style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-default)' }}
                      >
                        <button
                          type="button"
                          onClick={() => { const target = attachmentTarget(att); if (target) onOpenFilePreview(target, att.hostId || 'local') }}
                          title={t(`预览「${att.name}」`, `Preview ${att.name}`)}
                          className="flex cursor-pointer items-center gap-2"
                        >
                          {att.previewUrl && (
                            <img src={att.previewUrl} alt={att.name} className="h-9 w-9 rounded-[6px] object-cover" />
                          )}
                          <span className="max-w-[120px] truncate text-[11.5px]" style={{ color: 'var(--text-primary)' }}>
                            {att.name}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setChatAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                          title={t(`移除附件「${att.name}」`, `Remove ${att.name}`)}
                          className="flex h-4.5 w-4.5 items-center justify-center rounded-full hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                    {uploadingFile && (
                      <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                        <Loader2 size={12} className="animate-spin" />
                        <span>{t('正在传输', 'Uploading')} {Math.round((uploadingJob?.progress ?? 0) * 100)}%</span>
                        {uploadingJob && <button type="button" onClick={uploadingJob.cancel}>{t('取消', 'Cancel')}</button>}
                      </span>
                    )}
                  </div>
                )}
                <textarea
                  ref={chatEditor}
                  rows={2}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onCompositionEnd={() => {
                    compositionEndAtRef.current = Date.now()
                  }}
                  onPaste={handleBotPaste}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Enter' && !e.shiftKey) {
                      if (Date.now() - compositionEndAtRef.current < 65) return
                      e.preventDefault()
                      void handleSendMessage()
                    }
                  }}
                  placeholder={t(`给 ${selectedBot.name} 发消息…`, `Message ${selectedBot.name}…`)}
                  className="w-full resize-none bg-transparent text-[13.5px] leading-relaxed outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />

                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(!sendTarget || peer?.online) && <div className="relative" ref={attachmentRef}>
                      <button type="button" onClick={() => setAttachmentMenu((v) => !v)} aria-expanded={attachmentMenu}
                        title={t('添加附件', 'Add attachments')} className="hs-icon-btn !h-7 !w-7"><Plus size={16} /></button>
                      {attachmentMenu && <div className="ks-picker-popover absolute bottom-[calc(100%+8px)] left-0 z-50 max-h-[40vh] w-64 overflow-auto p-1.5">
                        <AttachmentActions key={sendTarget} hostId={sendTarget || 'local'} attachments={chatAttachments}
                          busy={uploadingFile || sending} writable={!!allowAttachments}
                          onUpload={() => { setAttachmentMenu(false); botFileInputRef.current?.click() }}
                          onChoose={(file) => { setChatAttachments((prev) => [...prev, file]); setAttachmentMenu(false) }} />
                      </div>}
                    </div>}
                    {sendTarget && !sendAgents.length ? (
                      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {!peer ? t('请重新选择设备', 'Choose a device') : peer.online
                          ? t('未获取到可用 Agent', 'No agents available')
                          : `${choice.id} · ${choice.model || t('默认模型', 'Default model')}`}
                      </span>
                    ) : <AgentModelPicker
                      agents={sendAgents}
                      selectedAgentId={choice.id}
                      selectedModelId={choice.model}
                      selectedEffort={choice.effort}
                      placement="top"
                      onSelectAgentModel={(aid, mid, eff) => {
                        setComposerAgentId(aid)
                        setComposerModelId(mid)
                        setComposerEffort(eff ?? null)
                      }}
                      onChangeEffort={(eff) => setComposerEffort(eff)}
                    />}

                    <select
                      disabled={sending || uploadingFile || !!chatAttachments.length}
                      value={sendTarget}
                      onChange={(e) => {
                        setSendTarget(e.target.value)
                        setComposerAgentId(selectedBot.agentId)
                        setComposerModelId(selectedBot.modelId)
                        setComposerEffort(selectedBot.effort ?? null)
                      }}
                      className="hs-input h-7 rounded-full px-2.5 text-[11.5px]"
                      title={t('选择直接对话或派往其他电脑后台执行', 'Chat locally or dispatch to another host')}
                    >
                      <option value="">{backgroundMode ? t('后台任务 · 本机', 'Local task') : t('主对话 · 本机', 'Main Chat')}</option>
                      {sendTarget && !peer && <option value={sendTarget} disabled>{t('配对失效', 'Pairing expired')}</option>}
                      {activePeers.map((p) => (
                        <option key={p.hostId} value={p.hostId}>
                          {p.name} {p.online ? t('(后台执行)', '(Remote)') : t('(离线排队)', '(Queue)')}
                        </option>
                      ))}
                    </select>

                    <button type="button"
                      className="hs-btn-surface flex h-7 items-center gap-1 px-2 text-[11.5px] disabled:opacity-50"
                      disabled={unavailable || sending || uploadingFile || !!chatAttachments.length}
                      title={t('带入草稿，在所选设备新建独立任务', 'Start a separate task on the selected device with this draft')}
                      onClick={() => onOpenTask(sendTarget || 'local', chatInput, choice)}>
                      <FolderOpen size={13} />
                      {t('项目会话', 'Project chat')}
                    </button>
                    {!sendTarget && (
                      <button
                        type="button"
                        onClick={() => setBackgroundMode((v) => !v)}
                        className="h-7 rounded-full border px-2.5 text-[11px] font-medium transition"
                        style={{
                          borderColor: backgroundMode ? 'var(--accent)' : 'var(--border-subtle)',
                          background: backgroundMode ? 'var(--accent-soft)' : 'transparent',
                          color: backgroundMode ? 'var(--accent)' : 'var(--text-tertiary)',
                        }}
                        title={t('开启后将在独立后台会话执行，不打断当前对话', 'Run in a separate background session')}
                      >
                        {backgroundMode ? t('后台任务', 'Background') : t('连续对话', 'Continuous')}
                      </button>
                    )}
                  </div>

                  {isStreaming && !sendTarget && !backgroundMode ? (
                    <button
                      type="button"
                      onClick={() => void handleCancelMain()}
                      className="flex h-8 w-8 items-center justify-center rounded-full text-white"
                      style={{ background: 'var(--text-primary)' }}
                      title={t('停止生成', 'Stop')}
                    >
                      <Square size={12} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!selectedBot.enabled || sending || uploadingFile || unavailable || (!chatInput.trim() && chatAttachments.length === 0)}
                      onClick={() => void handleSendMessage()}
                      className="flex h-8 w-8 items-center justify-center rounded-full text-white transition disabled:opacity-35"
                      style={{ background: 'var(--accent)' }}
                      title={t('发送', 'Send')}
                    >
                      {sending ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={15} strokeWidth={2.4} />}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </section>

      {/* Right Collapsible Inspector Drawer */}
      {drawerOpen && selectedBot && (
        <aside
          className="absolute inset-y-0 right-0 z-20 flex w-[336px] max-w-full shrink-0 flex-col border-l shadow-lg @[860px]:static @[860px]:shadow-none"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}
        >
          <div className="flex items-center justify-between border-b px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="hs-seg inline-flex">
              {(
                [
                  ['config', t('人设', 'Role'), Sliders],
                  ['memory', t(`记忆`, 'Memory'), Brain],
                  ['tasks', t(`任务`, 'Jobs'), ListTodo],
                  ['approvals', t(`审批`, 'Drafts'), Inbox],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setDrawerTab(id)}
                  className={`hs-seg-btn flex items-center gap-1 !px-2.5 !py-1 !text-[11px] ${drawerTab === id ? 'hs-seg-btn-active' : ''}`}
                >
                  <Icon size={11.5} />
                  <span>{label}</span>
                  {id === 'approvals' && botPendingDrafts.length > 0 && (
                    <span className="ml-0.5 font-semibold" style={{ color: 'var(--attention-text)' }}>
                      {botPendingDrafts.length}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <button type="button" title={t('关闭助理设置', 'Close inspector')} onClick={() => setDrawerOpen(false)} className="hs-icon-btn !h-7 !w-7">
              <X size={13.5} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5">
            {drawerTab === 'config' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t(`今日 ${selectedBot.stats.todayRuns}/${selectedBot.rateLimits.maxActionsPerDay} · 小时 ${selectedBot.stats.hourRuns}/${selectedBot.rateLimits.maxActionsPerHour}`, `Today ${selectedBot.stats.todayRuns}/${selectedBot.rateLimits.maxActionsPerDay}`)}
                  </span>
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={() => void toggleBotEnabled(selectedBot)} className="hs-btn-surface h-6.5 px-2 text-[11px]">
                      {selectedBot.enabled ? t('暂停', 'Pause') : t('启用', 'Enable')}
                    </button>
                    <button type="button" onClick={() => deleteBot(selectedBot)} className="hs-icon-btn !h-6.5 !w-6.5" title={t('移除', 'Remove')}>
                      <Trash2 size={12.5} />
                    </button>
                  </div>
                </div>

                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('名称', 'Name')}</span>
                  <input value={cfgName} onChange={(e) => setCfgName(e.target.value)} className="hs-input h-8 w-full px-2.5 text-[12px]" />
                </label>
                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('代号 (@handle)', 'Handle')}</span>
                  <input value={cfgHandle} onChange={(e) => setCfgHandle(e.target.value)} className="hs-input font-mono-code h-8 w-full px-2.5 text-[12px]" />
                </label>
                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('简介', 'Description')}</span>
                  <input value={cfgDesc} onChange={(e) => setCfgDesc(e.target.value)} className="hs-input h-8 w-full px-2.5 text-[12px]" />
                </label>
                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('默认模型', 'Default Agent & Model')}</span>
                  {cfgTarget !== 'local' && cfgTarget !== 'auto' && !configAgents.length
                    ? <div>{cfgAgent} · {t('设备连接后可选模型', 'Connect to choose a model')}</div>
                    : <AgentModelPicker
                    agents={configAgents}
                    selectedAgentId={configChoice.id}
                    selectedModelId={configChoice.model}
                    selectedEffort={configChoice.effort}
                    placement="bottom"
                    onSelectAgentModel={(aid, mid, eff) => {
                      setCfgAgent(aid)
                      setCfgModel(mid)
                      setCfgEffort(eff ?? null)
                    }}
                    onChangeEffort={(eff) => setCfgEffort(eff)}
                  />}
                </label>
                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('默认多机路由', 'Default Host')}</span>
                  <select value={cfgTarget} onChange={(e) => setCfgTarget(e.target.value)} className="hs-input h-8 w-full px-2 text-[12px]">
                    <option value="local">{t('本机执行', 'Local Host')}</option>
                    <option value="auto">{t('智能路由', 'Auto Route')}</option>
                    {cfgTarget !== 'local' && cfgTarget !== 'auto' && !configPeer && <option value={cfgTarget} disabled>{t('配对失效', 'Pairing expired')}</option>}
                    {activePeers.map((p) => (
                      <option key={p.hostId} value={p.hostId}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1 text-[11.5px]">
                  <span style={{ color: 'var(--text-secondary)' }}>{t('角色指令 (ROLE.md)', 'Role Instructions')}</span>
                  <textarea rows={7} value={cfgRole} onChange={(e) => setCfgRole(e.target.value)} className="hs-input font-mono-code w-full resize-y px-2.5 py-2 text-[11.5px] leading-relaxed" />
                </label>

                <div className="grid grid-cols-2 gap-2 rounded-[10px] border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
                  <label className="col-span-2 space-y-1 text-[11.5px]">
                    <span className="flex items-center gap-1" style={{ color: 'var(--text-secondary)' }}>
                      <Shield size={11} /> {t('权限上限', 'Permission')}
                    </span>
                    <select value={cfgGrant} onChange={(e) => setCfgGrant(e.target.value as PeerGrantMode)} className="hs-input h-7.5 w-full px-2 text-[11.5px]">
                      <option value="readonly">{t('只读模式', 'Read-only')}</option>
                      <option value="confirm_writes">{t('写入需审批', 'Confirm Writes')}</option>
                      <option value="full">{t('完全访问', 'Full Access')}</option>
                    </select>
                  </label>
                  <label className="space-y-1 text-[11px]">
                    <span className="flex items-center gap-1" style={{ color: 'var(--text-secondary)' }}>
                      <Clock size={10.5} /> {t('每小时上限', 'Max/hr')}
                    </span>
                    <input type="number" min={1} max={200} value={cfgMaxHour} onChange={(e) => setCfgMaxHour(Number(e.target.value) || 1)} className="hs-input h-7.5 w-full px-2 text-[11.5px]" />
                  </label>
                  <label className="space-y-1 text-[11px]">
                    <span style={{ color: 'var(--text-secondary)' }}>{t('每日上限', 'Max/day')}</span>
                    <input type="number" min={1} max={2000} value={cfgMaxDay} onChange={(e) => setCfgMaxDay(Number(e.target.value) || 1)} className="hs-input h-7.5 w-full px-2 text-[11.5px]" />
                  </label>
                  <label className="col-span-2 flex cursor-pointer items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    <input type="checkbox" checked={cfgApproveWrites} onChange={(e) => setCfgApproveWrites(e.target.checked)} />
                    <span>{t('外发写操作前需人工确认', 'Confirm before external writes')}</span>
                  </label>
                </div>

                {platforms.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                      {t('已启用平台插件范围（留空不限）', 'Enabled Platform Plugins Scope (empty = all)')}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {platforms.map((p) => {
                        const on = cfgPlatforms.includes(p.id)
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => setCfgPlatforms((prev) => (prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id]))}
                            className={`rounded-full border px-2 py-0.5 text-[10.5px] ${on ? 'hs-btn-primary border-transparent' : 'hs-btn-surface'}`}
                          >
                            {p.name}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                  className="hs-btn-primary flex h-8 w-full items-center justify-center gap-1.5 text-[12px]"
                >
                  {savingConfig ? <Loader2 size={12.5} className="animate-spin" /> : <Check size={12.5} />}
                  <span>{t('保存配置', 'Save Settings')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => deleteBot(selectedBot)}
                  className="flex h-8 w-full items-center justify-center gap-1.5 rounded-[9px] border text-[12px] font-medium transition hover:bg-[var(--danger-tint)]"
                  style={{ borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
                >
                  <Trash2 size={12.5} />
                  <span>{t('删除此助理', 'Delete Assistant')}</span>
                </button>
              </div>
            )}

            {drawerTab === 'memory' && (
              <div className="space-y-3">
                <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                  {t('在聊天中直接说“记住…”时，助理会自动沉淀到这里；也可手动添加或删除。', 'Say "remember..." in chat to auto-save, or manage memories manually here.')}
                </p>
                <div className="space-y-2">
                  <select value={memoryCategory} onChange={(e) => setMemoryCategory(e.target.value as BotMemoryCategory)} className="hs-input h-8 w-full px-2 text-[12px]">
                    <option value="style">{t('风格 / 人设', 'Style')}</option>
                    <option value="rule">{t('规则 / 禁用词', 'Rule')}</option>
                    <option value="lead">{t('客户偏好', 'Lead')}</option>
                    <option value="fact">{t('业务事实', 'Fact')}</option>
                  </select>
                  <div className="flex gap-1.5">
                    <input
                      value={memoryText}
                      onChange={(e) => setMemoryText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleAddMemory()
                      }}
                      placeholder={t('输入要记住的规则或偏好…', 'Add memory…')}
                      className="hs-input h-8 flex-1 px-2.5 text-[12px]"
                    />
                    <button type="button" disabled={!memoryText.trim() || savingMemory} onClick={() => void handleAddMemory()} className="hs-btn-primary h-8 px-3 text-[11.5px] disabled:opacity-45">
                      {t('添加', 'Add')}
                    </button>
                  </div>
                </div>

                {selectedBot.memory.length === 0 ? (
                  <div className="rounded-[10px] border px-3 py-6 text-center text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('暂无记忆', 'No memories yet')}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {selectedBot.memory.map((mem) => (
                      <div key={mem.id} className="flex items-start justify-between gap-2 rounded-[9px] border px-2.5 py-2" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="min-w-0 text-[12px]">
                          <span className="mr-1.5 rounded px-1 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                            {mem.category}
                          </span>
                          <span style={{ color: 'var(--text-primary)' }}>{mem.text}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void rpc('bots.memory.delete', { botId: selectedBot.id, memoryId: mem.id }).catch(() => {})}
                          className="hs-icon-btn !h-5.5 !w-5.5 shrink-0"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {drawerTab === 'tasks' && (
              <div className="space-y-3">
                {otherBots.length > 0 && (
                  <div className="space-y-1.5 rounded-[10px] border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
                    <div className="flex items-center gap-1 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      <ArrowRight size={11.5} />
                      <span>{t('手动委派子任务', 'Delegate to Bot')}</span>
                    </div>
                    <select value={handoffTo} onChange={(e) => setHandoffTo(e.target.value)} className="hs-input h-7.5 w-full px-2 text-[11.5px]">
                      <option value="">{t('选择助理…', 'Pick assistant…')}</option>
                      {otherBots.map((ob) => (
                        <option key={ob.id} value={ob.handle}>
                          {ob.name} (@{ob.handle})
                        </option>
                      ))}
                    </select>
                    <div className="flex gap-1.5">
                      <input value={handoffPrompt} onChange={(e) => setHandoffPrompt(e.target.value)} placeholder={t('任务说明…', 'Instructions…')} className="hs-input h-7.5 flex-1 px-2 text-[11.5px]" />
                      <button type="button" disabled={!handoffTo || !handoffPrompt.trim() || handingOff} onClick={() => void handleHandoff()} className="hs-btn-surface h-7.5 px-2.5 text-[11px] disabled:opacity-45">
                        {t('派单', 'Send')}
                      </button>
                    </div>
                  </div>
                )}

                {selectedBot.workLedger.length === 0 ? (
                  <div className="rounded-[10px] border px-3 py-6 text-center text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('暂无后台 / 跨机 / 定时任务记录', 'No background jobs yet')}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {selectedBot.workLedger.map((job) => (
                      <div key={job.id} className="space-y-1.5 rounded-[10px] border p-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                            style={{
                              background:
                                job.status === 'done'
                                  ? 'var(--success-tint)'
                                  : job.status === 'failed'
                                    ? 'var(--danger-tint)'
                                    : job.status === 'queued'
                                      ? 'var(--warning-tint)'
                                      : 'var(--accent-soft)',
                              color:
                                job.status === 'done'
                                  ? 'var(--success)'
                                  : job.status === 'failed'
                                    ? 'var(--danger)'
                                    : job.status === 'queued'
                                      ? 'var(--warning)'
                                      : 'var(--accent)',
                            }}
                          >
                            {job.status === 'done'
                              ? t('完成', 'Done')
                              : job.status === 'failed'
                                ? t('失败', 'Failed')
                                : job.status === 'queued'
                                  ? t('排队中', 'Queued')
                                  : job.status === 'waiting_approval'
                                    ? t('待审批', 'Approval')
                                    : t('执行中', 'Running')}
                          </span>
                          <span className="inline-flex items-center gap-1 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                            {job.targetHostId === 'local' ? <Monitor size={10} /> : <Server size={10} />}
                            {job.targetHostName}
                          </span>
                        </div>
                        <div className="line-clamp-2 text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                          {job.prompt}
                        </div>
                        {job.summary && (
                          <div className="line-clamp-2 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                            {job.summary}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                          <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                            {formatRelTime(job.updatedAt, isEn)} · {grantText(job.permissionMode || selectedBot.permissionCeiling, isEn)}
                          </span>
                          {job.sessionId && (
                            <button
                              type="button"
                              onClick={() => openJobSession(job.targetHostId, job.sessionId!)}
                              className="hs-btn-surface h-6 px-2 text-[10.5px]"
                            >
                              {t('打开会话', 'Open')}
                            </button>
                          )}
                        </div>
                        {job.artifacts?.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {job.artifacts.map((art) => (
                              <button
                                key={art}
                                type="button"
                                onClick={() => onOpenFilePreview(art, job.targetHostId, job.sessionId)}
                                className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px]"
                                style={{ borderColor: 'var(--border-default)', color: 'var(--accent)' }}
                              >
                                <FileText size={10} />
                                <span className="max-w-[160px] truncate">{art}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {drawerTab === 'approvals' && (
              <div className="space-y-2.5">
                {botAllDrafts.length === 0 ? (
                  <div className="rounded-[10px] border px-3 py-6 text-center text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                    {t('暂无草稿审批记录', 'No drafts yet')}
                  </div>
                ) : (
                  botAllDrafts.map((draft) => (
                    <div key={draft.id} className="space-y-2 rounded-[10px] border p-2.5" style={{ borderColor: 'var(--border-default)' }}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {draft.title}
                        </span>
                        <span className="shrink-0 text-[10.5px]" style={{ color: draft.status === 'approved' ? 'var(--success)' : draft.status === 'rejected' ? 'var(--text-tertiary)' : 'var(--attention-text)' }}>
                          {draft.status === 'approved' ? t('已通过', 'Approved') : draft.status === 'rejected' ? t('已驳回', 'Rejected') : t('待处理', 'Pending')}
                        </span>
                      </div>
                      <pre className="max-h-[140px] overflow-y-auto whitespace-pre-wrap rounded p-2 font-sans text-[11.5px]" style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}>
                        {draft.content}
                      </pre>
                      {draft.status === 'pending' && (
                        <div className="flex justify-end gap-1.5">
                          <button type="button" disabled={resolvingDraftId === draft.id} onClick={() => void handleResolveDraft(draft, 'reject')} className="hs-btn-surface h-6.5 px-2.5 text-[11px]">
                            {t('驳回', 'Reject')}
                          </button>
                          <button type="button" disabled={resolvingDraftId === draft.id} onClick={() => void handleResolveDraft(draft, 'approve')} className="hs-btn-primary h-6.5 px-2.5 text-[11px]">
                            {t('通过', 'Approve')}
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {/* Template / New Assistant Modal */}
      {showTemplatePicker && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
          onClick={() => setShowTemplatePicker(false)}
        >
          <div
            className="hs-card w-full max-w-[560px] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div>
                <div className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('新建个人助理 / 专职分身', 'Add Assistant or Specialist Bot')}
                </div>
                <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t('每个助理都有独立持久对话、长期记忆与权限护栏', 'Each bot has its own persistent chat, memory, and guardrails')}
                </div>
              </div>
              <button type="button" onClick={() => setShowTemplatePicker(false)} className="hs-icon-btn">
                <X size={15} />
              </button>
            </div>
            <div className="max-h-[65vh] space-y-2 overflow-y-auto p-4">
              {snapshot.templates.map((tpl) => (
                <div
                  key={tpl.id}
                  className="flex items-start justify-between gap-3 rounded-[12px] border p-3"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-white" style={{ background: tpl.accent }}>
                      {botAvatarIcon(tpl.avatar, 16)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        <span>{tpl.name}</span>
                        <span className="font-mono-code text-[11px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                          @{tpl.handle}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                        {tpl.description}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={creatingTpl !== null}
                    onClick={() => void createFromTemplate(tpl)}
                    className="hs-btn-primary shrink-0 px-3 py-1.5 text-[11.5px]"
                  >
                    {creatingTpl === tpl.id ? <Loader2 size={12} className="animate-spin" /> : t('添加', 'Add')}
                  </button>
                </div>
              ))}
              <button
                type="button"
                disabled={creatingTpl !== null}
                onClick={() => void createCustomBot()}
                className="flex w-full items-center justify-center gap-1.5 rounded-[12px] border border-dashed py-3 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
              >
                <Plus size={14} />
                <span>{t('从空白创建自定义助理', 'Create Blank Custom Assistant')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
