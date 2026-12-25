import { uploadFile, useTransfers } from '../lib/transfers'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Bell,
  Bot,
  Brain,
  Check,
  Clock,
  Ellipsis,
  Eye,
  FileText,
  Flame,
  Paperclip,
  Inbox,
  ListTodo,
  Loader2,
  Magnet,
  Mail,
  PenTool,
  Plus,
  Server,
  Shield,
  ShieldAlert,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type SetStateAction } from 'react'
import { AddServerDialog } from '../components/AddDeviceDialogs'
import { AttachmentActions } from '../components/AttachmentActions'
import { AgentModelPicker } from '../components/AgentModelPicker'
import { AgentQuestionCard } from '../components/AgentQuestionCard'
import type { ConfirmRequest } from '../components/ConfirmModal'
import { openExternalUrl, rpc, subscribeEvents } from '../lib/api'
import { useAssistants } from '../lib/assistant-hosts'
import { stripBotActionTags, stripBotContextHeader } from '../lib/bot-text'
import { attachmentTarget, extractPreviewableFilesFromText } from '../lib/file-preview-utils'
import { workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import type {
  AcpAgentInfo,
  AcpAgentsResponse,
  AcpEntry,
  AcpSessionDetail,
  BotDraftApproval,
  BotMemoryCategory,
  BotSummary,
  BotTemplate,
  PeerGrantMode,
  PeerMeshStatus,
  PlatformMeta,
  PromptAttachment,
} from '../types'
import { ExternalLinkText, HsocialMarkdownProse } from './SessionView'

interface Props {
  onSelectBot: (botId: string | null) => void
  peers: PeerMeshStatus['peers']
  /** Follow this conversation: live updates and its browser. */
  onWatchSession: (target: { hostId: string; sessionId: string } | null) => void
  onWatchBrowser: () => void
  browserInUse: boolean
  /** Accounts and keys of an agent on that server. */
  onOpenAgentAccounts: (hostId: string, agentId: string) => void
  platforms: PlatformMeta[]
  onOpenRemoteSession: (hostId: string, sessionId: string) => void
  onOpenFilePreview: (relPath: string, hostId?: string, sessionId?: string | null) => void
  onRequestConfirm?: (req: ConfirmRequest) => void
  onToast: (type: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

type DrawerTab = 'tasks' | 'config' | 'memory' | 'approvals'

/** What can be the base of an assistant on this server. */
function useServerAgents(hostId: string, online: boolean) {
  const [catalog, setCatalog] = useState<{ hostId: string; agents: AcpAgentInfo[] }>()
  const load = useCallback(async (refresh = false) => {
    if (!hostId || !online) return
    const res = await rpc<AcpAgentsResponse>('peers.agents', { hostId, ...(refresh && { refresh }) }).catch(() => null)
    setCatalog((prev) => res ? { hostId, agents: res.agents.filter((a) => a.installed) } : prev?.hostId === hostId ? prev : { hostId, agents: [] })
  }, [hostId, online])
  useEffect(() => { void load() }, [load])
  return { agents: catalog?.hostId === hostId ? catalog.agents : [], loaded: catalog?.hostId === hostId, reload: load }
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
    ? ["Check today's mail and tell me what needs a reply", 'Compare prices of three cloud servers in a table', 'Turn these meeting notes into a to-do list', 'Watch this product and tell me when the price drops']
    : ['看今天的邮件，告诉我哪些要回', '查三家云服务器的价格，做成表格', '把这份会议记录整理成待办', '盯着这个商品，降价了告诉我']
}

export function BotsView({
  onSelectBot,
  peers,
  onOpenAgentAccounts,
  onWatchSession,
  onWatchBrowser,
  browserInUse,
  platforms,
  onOpenRemoteSession,
  onOpenFilePreview,
  onRequestConfirm,
  onToast,
}: Props) {
  const { t, isEn } = useDesktopI18n()
  const { all: assistants, current, hostId, servers, peer: server, snapshot, waiting, choose } = useAssistants(peers)
  const selectedBot = current?.bot ?? null
  const selectedBotId = selectedBot?.id ?? null
  const setSelectedBotId = (id: string | null) => choose(hostId, id)
  const offline = !server?.online
  const call = useCallback(<T,>(method: string, params: Record<string, unknown> = {}) => workspaceRpc<T>(hostId, method, params), [hostId])
  const [addingServer, setAddingServer] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const [signingIn, setSigningIn] = useState(false)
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
  const [sending, setSending] = useState(false)
  const [resettingChat, setResettingChat] = useState(false)
  const chatScrollRef = useRef<HTMLDivElement | null>(null)
  const activeMainSidRef = useRef<string | null>(null)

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

  const mainSession = loadedSession && loadedSession.id === selectedBot?.mainSessionId ? loadedSession : null
  const mainRunning = !!mainSession && loadedRunning

  const { agents: hostAgents, loaded: agentsLoaded, reload: reloadAgents } = useServerAgents(hostId, !offline)
  // Shown at once; the server confirms it with its next update.
  const [baseDraft, setBaseDraft] = useState<{ botId: string; auto: boolean; id: string; model: string; effort: string | null } | null>(null)
  useEffect(() => setBaseDraft(null), [selectedBot?.id, selectedBot?.updatedAt])
  const baseAuto = baseDraft?.botId === selectedBotId ? baseDraft!.auto : selectedBot?.agentAuto !== false
  const base = baseDraft && baseDraft.botId === selectedBotId ? baseDraft
    : targetChoice(hostAgents, selectedBot?.agentId || '', selectedBot?.modelId || '', selectedBot?.effort ?? null)
  const signedOut = (id: string) => snapshot.signIns?.[id] === false
  const baseMissing = !offline && agentsLoaded && !!selectedBot && (baseAuto ? hostAgents.every((a) => signedOut(a.id)) : signedOut(base.id))
  const allowAttachments = !offline && server?.grant !== 'readonly'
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
      const res = await rpc<{ session: AcpSessionDetail; running?: boolean }>('peers.sessionDetail', { hostId, sessionId: sid })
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
  }, [hostId])

  useEffect(() => {
    return subscribeEvents(
      (ev) => {
        const own = ev.channel === 'peer:event' && ev.hostId === hostId ? ev.event : null
        if (own?.channel === 'acp:session') {
          const evObj = own as { sessionId?: string; running?: boolean; session?: AcpSessionDetail }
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
  }, [hostId])

  useEffect(() => { onSelectBot(selectedBotId) }, [selectedBotId, onSelectBot])
  const watchedSession = selectedBot?.mainSessionId ?? null
  useEffect(() => {
    if (!watchedSession || offline) return
    onWatchSession({ hostId, sessionId: watchedSession })
    return () => onWatchSession(null)
  }, [hostId, watchedSession, offline, onWatchSession])

  useEffect(() => {
    if (!menuOpen) return
    const outside = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false) }
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false) }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', close)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', close) }
  }, [menuOpen])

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
  }, [selectedBot?.id])

  useEffect(() => {
    void loadMainSession(selectedBot?.mainSessionId ?? null)
  }, [selectedBot?.id, selectedBot?.mainSessionId, loadMainSession, offline])

  // Auto-scroll chat to bottom on new streaming messages
  useEffect(() => {
    const el = chatScrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: mainRunning ? 'auto' : 'smooth' })
  }, [mainSession?.entries?.length, mainRunning, botPendingDrafts.length])

  const createFromTemplate = async (tpl: BotTemplate) => {
    setCreatingTpl(tpl.id)
    try {
      const preferredAgent = hostAgents.find((a) => a.installed)?.id || 'codex'
      const res = await call<{ bot: BotSummary }>('bots.save', {
        templateId: tpl.id,
        agentAuto: true,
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
      const preferredAgent = hostAgents.find((a) => a.installed)?.id || 'codex'
      const res = await call<{ bot: BotSummary }>('bots.save', {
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
        const saved = await uploadFile(hostId, file, undefined, id)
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
    if (!selectedBot || (!text && sendingAttachments.length === 0) || sending || uploadingFile || offline) return
    if (sendingAttachments.some((a) => (a.hostId || 'local') !== hostId)) {
      onToast('error', t('请重新选择目标设备的附件', 'Select attachments for this device'))
      return
    }
    setSending(true)
    try {
      const res = await call<{ sessionId?: string | null }>('bots.chat', {
        botId: selectedBot.id,
        text,
        ...(sendingAttachments.length > 0 ? { attachmentIds: sendingAttachments.map((f) => f.id) } : {}),
        targetHostId: 'local',
      })
      setChatInput((draft) => draft === chatInput ? '' : draft)
      if (currentBotId.current !== selectedBot.id) return
      setChatAttachments((items) => items.filter((a) => !sendingAttachments.some((sent) => sent.id === a.id)))
      if (res.sessionId) void loadMainSession(res.sessionId)
    } catch (err) {
      onToast('error', t('发送失败', 'Send failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const handleCancelMain = async () => {
    if (!selectedBot?.mainSessionId) return
    try {
      await rpc('peers.cancel', { hostId, sessionId: selectedBot.mainSessionId })
    } catch {}
  }

  const handleResetMainChat = async () => {
    if (!selectedBot || resettingChat) return
    setResettingChat(true)
    try {
      const res = await call<{ sessionId: string }>('bots.newChat', {
        botId: selectedBot.id,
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
      const result = await rpc<{ ok: boolean }>('peers.permission', { hostId, sessionId, permissionId, decision })
      if (!result.ok) {
        if (activeMainSidRef.current === sessionId) void loadMainSession(sessionId)
        onToast('info', t('该审批已处理或已过期', 'Already handled or expired'))
      }
    } catch (err) {
      onToast('error', t('审批失败', 'Approval failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const handleAnswerQuestion = async (questionId: string, action: 'accept' | 'decline' | 'cancel', answers?: Record<string, unknown>) => {
    const sessionId = mainSession?.id
    if (!sessionId) return
    try {
      await rpc('peers.answerQuestion', { hostId, sessionId, questionId, action: action === 'cancel' ? 'decline' : action, answers })
    } catch (err) {
      onToast('error', t('没有提交成功', 'Could not submit'), err instanceof Error ? err.message : String(err))
      void loadMainSession(sessionId)
    }
  }

  const handleGoogleSignIn = async () => {
    setSigningIn(true)
    try {
      const { url } = await rpc<{ url: string }>('google.signIn', { hostId })
      openExternalUrl(url)
    } catch (err) {
      onToast('error', t('打不开 Google 登录', 'Could not open Google sign-in'), err instanceof Error ? err.message : String(err))
    } finally { setSigningIn(false) }
  }

  const changeRoutine = (id: string, enabled: boolean | null) => {
    if (!selectedBot) return
    void call(enabled === null ? 'bots.routine.delete' : 'bots.routine.toggle', { botId: selectedBot.id, id, ...(enabled !== null && { enabled }) })
      .catch((err) => onToast('error', t('没有保存', 'Not saved'), err instanceof Error ? err.message : String(err)))
  }

  const handleResolveDraft = async (draft: BotDraftApproval, decision: 'approve' | 'reject') => {
    setResolvingDraftId(draft.id)
    try {
      const editedContent = editingDraftId === draft.id ? editingDraftContent : undefined
      await call('bots.draft.resolve', { draftId: draft.id, decision, editedContent })
      setEditingDraftId(null)
      onToast(
        decision === 'approve' ? 'success' : 'info',
        draft.actionType === 'email'
          ? decision === 'approve' ? t('已发送', 'Sent') : t('没有发送', 'Not sent')
          : decision === 'approve' ? t('已同意', 'Approved') : t('已取消', 'Dismissed'),
        draft.title,
      )
    } catch (err) {
      onToast('error', draft.actionType === 'email' ? t('没有发出去', 'Not sent') : t('处理失败', 'Failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setResolvingDraftId(null)
    }
  }

  const handleSaveConfig = async () => {
    if (!selectedBot || savingConfig) return
    setSavingConfig(true)
    try {
      await call('bots.save', {
        id: selectedBot.id,
        name: cfgName.trim(),
        handle: cfgHandle.trim(),
        description: cfgDesc.trim(),
        roleMarkdown: cfgRole,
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

  const saveBase = async (next: { auto: boolean; id?: string; model?: string; effort?: string | null }) => {
    if (!selectedBot) return
    const botId = selectedBot.id
    const picked = { id: next.id ?? base.id, model: next.model ?? base.model, effort: next.effort === undefined ? base.effort : next.effort }
    setBaseDraft({ botId, auto: next.auto, ...picked })
    try {
      await call('bots.save', { id: botId, agentAuto: next.auto, ...(!next.auto && { agentId: picked.id, modelId: picked.model, effort: picked.effort }) })
    } catch (err) {
      setBaseDraft(null)
      onToast('error', t('底座没有换成', 'The base was not changed'), err instanceof Error ? err.message : String(err))
    }
  }

  const basePicker = (placement: 'top' | 'bottom', label?: string) => !hostAgents.length ? null : (
    <AgentModelPicker
      agents={hostAgents}
      providerHostId={hostId}
      label={label}
      auto={{ on: baseAuto, onSelect: () => void saveBase({ auto: true }) }}
      selectedAgentId={base.id}
      selectedModelId={base.model}
      selectedEffort={base.effort}
      disabled={offline}
      placement={placement}
      onRefreshAgents={() => reloadAgents(true)}
      onSelectAgentModel={(id, model, effort) => void saveBase({ auto: false, id, model, effort: effort ?? null })}
      onChangeEffort={(effort) => void saveBase({ auto: false, effort })}
    />
  )

  const handleAddMemory = async () => {
    if (!selectedBot || !memoryText.trim() || savingMemory) return
    setSavingMemory(true)
    try {
      await call('bots.memory.add', {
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
      const res = await call<{ queued?: boolean; botHandle?: string; targetHostName?: string }>('bots.handoff', {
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
      await call('bots.toggle', { id: bot.id, enabled: !bot.enabled })
    } catch (err) {
      onToast('error', t('切换状态失败', 'Failed to toggle'), err instanceof Error ? err.message : String(err))
    }
  }

  const resetBreaker = async (bot: BotSummary) => {
    try {
      await call('bots.resetBreaker', { id: bot.id })
      onToast('success', t('已解除风控熔断', 'Circuit breaker cleared'), `@${bot.handle}`)
    } catch (err) {
      onToast('error', t('解除熔断失败', 'Failed to reset breaker'), err instanceof Error ? err.message : String(err))
    }
  }

  const deleteBot = (bot: BotSummary) => {
    const run = async () => {
      try {
        await call('bots.delete', { id: bot.id })
        choose(hostId, null)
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

  const openJobSession = (jobHostId: string, sessionId: string) => {
    const targetHostId = !jobHostId || jobHostId === 'local' ? hostId : jobHostId
    onOpenRemoteSession(targetHostId, sessionId)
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
                        onClick={() => { const target = attachmentTarget(att); if (target) onOpenFilePreview(target, hostId) }}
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
                    <ExternalLinkText text={cleanUser} />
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
                {entry.status === 'pending' && entry.localOnly ? (
                  <div className="mt-1.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>{t('只能在那台设备上确认', 'Can only be approved on that device')}</div>
                ) : entry.status === 'pending' ? (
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
          if (entry.kind === 'question') {
            return <AgentQuestionCard key={entry.id} entry={entry} disabled={offline} onSubmit={(id, action, answers) => void handleAnswerQuestion(id, action, answers)} />
          }
          if (entry.kind === 'error') {
            return (
              <div
                key={entry.id}
                className="flex items-start gap-2 rounded-[12px] border px-3.5 py-2.5 text-[12.5px]"
                style={{ background: 'var(--danger-tint)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span className="whitespace-pre-wrap"><ExternalLinkText text={entry.text} linkColor="currentColor" /></span>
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
                onPreviewFile={(target) => onOpenFilePreview(target, hostId, mainSession?.id)}
              />
              {files.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {files.map((fileRef) => {
                    const name = fileRef.replace(/^file:\/\//, '').split('/').pop() || fileRef
                    return (
                      <button
                        key={fileRef}
                        type="button"
                        onClick={() => onOpenFilePreview(fileRef, hostId, mainSession?.id)}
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
            {browserInUse && (
              <button type="button" onClick={onWatchBrowser} className="hs-btn-surface ml-1 h-6.5 px-2.5 text-[11.5px]">{t('看它操作', 'Watch')}</button>
            )}
          </div>
        )}
      </>
    )
  }

  const isStreaming = mainRunning || Boolean(selectedBot?.mainRunning)

  return (
    <div className="relative flex h-full min-h-0 w-full overflow-hidden">
      <section className="flex min-w-0 flex-1 flex-col" style={{ background: 'var(--bg-app)' }}>
        {!selectedBot && waiting ? (
          <div className="flex flex-1 items-center justify-center" style={{ color: 'var(--text-tertiary)' }}><Loader2 size={18} className="animate-spin" /></div>
        ) : !selectedBot ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl text-white" style={{ background: '#18181B' }}>
              {servers.length ? <Sparkles size={26} /> : <Server size={24} />}
            </div>
            <h2 className="mt-4 text-[20px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {!servers.length ? t('助理住在云服务器上', 'Your assistant lives on a cloud server')
                : offline ? t('连不上服务器', 'Server unreachable') : t('还没有助理', 'No assistant yet')}
            </h2>
            <p className="mt-1.5 max-w-sm text-[13px]" style={{ color: 'var(--text-secondary)' }}>
              {!servers.length ? t('这台电脑关了，它也照样工作。添加一台服务器，助理会自动装好。', 'It keeps working when this computer is off. Add a server and the assistant comes with it.')
                : offline ? t(`「${server?.name}」恢复后会自动连上。`, `${server?.name} connects by itself once it is back.`)
                  : t(`它会一直在「${server?.name}」上运行。`, `It keeps running on ${server?.name}.`)}
            </p>
            {!servers.length ? (
              <button type="button" onClick={() => setAddingServer(true)} className="hs-btn-primary mt-5 flex h-9 items-center gap-2 px-5 text-[13px]">
                <Plus size={14} />{t('添加服务器', 'Add a server')}
              </button>
            ) : !offline && (
              <button type="button" disabled={creatingTpl !== null}
                onClick={() => {
                  const personal = snapshot.templates.find((x) => x.id === 'assistant')
                  if (personal) void createFromTemplate(personal)
                  else setShowTemplatePicker(true)
                }}
                className="hs-btn-primary mt-5 flex h-9 items-center gap-2 px-5 text-[13px]">
                {creatingTpl ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}{t('启用助理', 'Start the assistant')}
              </button>
            )}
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
                <div className="min-w-0">
                  <div className="truncate text-[14px] leading-tight font-semibold" style={{ color: 'var(--text-primary)' }}>{selectedBot.name}</div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] leading-tight" style={{ color: 'var(--text-secondary)' }}>
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: offline ? 'var(--danger)' : selectedBot.enabled ? 'var(--success)' : 'var(--text-disabled)' }} />
                    <span className="truncate">
                      {!selectedBot.enabled ? t('已暂停', 'Paused')
                        : offline ? t('连不上服务器，恢复后自动继续', 'Server unreachable. It resumes by itself')
                          : t(`一直在线 · ${server?.name}`, `Always on · ${server?.name}`)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="relative flex shrink-0 items-center" ref={menuRef}>
                <button type="button" onClick={() => setMenuOpen((v) => !v)} aria-haspopup="menu" aria-expanded={menuOpen}
                  aria-label={t('更多', 'More')} title={t('更多', 'More')} className="hs-icon-btn !h-8 !w-8"><Ellipsis size={16} /></button>
                {menuOpen && (
                  <div role="menu" className="ks-picker-popover absolute top-[calc(100%+6px)] right-0 z-50 w-52 p-1.5 text-[13px]">
                    {assistants.length > 1 && (
                      <>
                        {assistants.map((a) => (
                          <button key={`${a.hostId}:${a.bot.id}`} type="button" role="menuitemradio" aria-checked={a.bot.id === selectedBot.id && a.hostId === hostId}
                            onClick={() => { choose(a.hostId, a.bot.id); setMenuOpen(false) }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]">
                            <span className="min-w-0 flex-1 truncate">{a.bot.name}{servers.length > 1 && <span style={{ color: 'var(--text-tertiary)' }}> · {a.hostName}</span>}</span>
                            {a.bot.id === selectedBot.id && a.hostId === hostId && <Check size={13} className="shrink-0" />}
                          </button>
                        ))}
                        <div className="my-1 h-px" style={{ background: 'var(--border-subtle)' }} />
                      </>
                    )}
                    {([
                      [t('新对话', 'New chat'), () => void handleResetMainChat(), resettingChat || isStreaming || offline],
                      [t('助理设置', 'Assistant settings'), () => setDrawerOpen(true), false],
                      [t('添加助理', 'Add assistant'), () => setShowTemplatePicker(true), offline],
                    ] as const).map(([label, run, disabled]) => (
                      <button key={label} type="button" role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); run() }}
                        className="block w-full rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-45">{label}</button>
                    ))}
                  </div>
                )}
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
                    onClick={() => void call('bots.clearNotice', { id: selectedBot.id }).catch(() => {})}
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
                    <p className="mt-1.5 max-w-lg text-[13px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                      {selectedBot.templateId === 'assistant' || !selectedBot.description
                        ? t('想到什么直接说。邮件、日程、查资料、写代码、做文档，都可以。', 'Just say it. Mail, calendar, research, code or documents.')
                        : selectedBot.description}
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

                {baseMissing && (
                  <div className="flex items-center gap-3 rounded-[14px] border p-4" style={{ background: 'var(--bg-card)', borderColor: 'var(--border-default)' }}>
                    <Server size={18} className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {baseAuto ? t('还差一步：给底座配一个账号', 'One more step: give the base an account')
                          : t(`服务器上的 ${hostAgents.find((a) => a.id === base.id)?.name ?? base.id} 还没有账号`, `${hostAgents.find((a) => a.id === base.id)?.name ?? base.id} has no account on the server`)}
                      </div>
                      <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{t('填一个 API Key 就能用', 'An API key is enough')}</div>
                    </div>
                    <button type="button" onClick={() => onOpenAgentAccounts(hostId, baseAuto ? hostAgents.find((a) => signedOut(a.id))?.id ?? base.id : base.id)} className="hs-btn-primary h-8 shrink-0 px-4 text-[12.5px]">{t('去设置', 'Set up')}</button>
                  </div>
                )}

                {selectedBot.needs?.some((n) => n.kind === 'google') && (
                  <div className="flex items-center gap-3 rounded-[14px] border p-4" style={{ background: 'var(--bg-card)', borderColor: 'var(--border-default)' }}>
                    <Mail size={18} className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{t('Gmail 和日历', 'Gmail and Calendar')}</div>
                      <div className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>{t('登录一次，以后都能用', 'Sign in once')}</div>
                    </div>
                    <button type="button" disabled={signingIn || offline} onClick={() => void handleGoogleSignIn()} className="hs-btn-primary h-8 px-4 text-[12.5px] disabled:opacity-45">
                      {signingIn ? <Loader2 size={13} className="animate-spin" /> : t('登录', 'Sign in')}
                    </button>
                  </div>
                )}

                {/* Drafts wait inside the conversation */}
                {botPendingDrafts.map((draft) => {
                  const isEditing = editingDraftId === draft.id
                  const mail = draft.actionType === 'email' ? draft.email : null
                  const busy = resolvingDraftId === draft.id || offline
                  return (
                    <div key={draft.id} className="rounded-[14px] border p-4" style={{ background: 'var(--bg-card)', borderColor: 'rgb(250 86 21 / 38%)', boxShadow: 'var(--shadow-card)' }}>
                      <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {draft.title}
                        {draft.platform && !mail && <span className="ml-1.5 text-[11.5px] font-normal" style={{ color: 'var(--text-tertiary)' }}>{draft.platform}</span>}
                      </div>
                      {mail && (
                        <div className="mt-1 text-[12px] break-all" style={{ color: 'var(--text-secondary)' }}>
                          <div>{t('发给', 'To')} {mail.to.join('、')}</div>
                          {mail.cc.length > 0 && <div>{t('抄送', 'Cc')} {mail.cc.join('、')}</div>}
                          {!!mail.bcc?.length && <div>{t('密送', 'Bcc')} {mail.bcc.join('、')}</div>}
                        </div>
                      )}
                      {isEditing ? (
                        <textarea rows={6} autoFocus aria-label={t('正文', 'Text')} value={editingDraftContent} onChange={(e) => setEditingDraftContent(e.target.value)}
                          className="hs-input mt-2.5 w-full rounded-[10px] p-2.5 text-[13px] leading-relaxed" />
                      ) : (
                        <pre className="mt-2.5 max-h-[260px] overflow-y-auto font-sans text-[13px] leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--text-primary)' }}>{draft.content}</pre>
                      )}
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button type="button" disabled={busy} onClick={() => void handleResolveDraft(draft, 'approve')} className="hs-btn-primary flex h-8 items-center gap-1.5 px-4 text-[12.5px] disabled:opacity-45">
                          {resolvingDraftId === draft.id && <Loader2 size={12.5} className="animate-spin" />}
                          {mail ? t('发送', 'Send') : t('同意', 'Approve')}
                        </button>
                        <button type="button" disabled={busy} onClick={() => {
                          setEditingDraftId(isEditing ? null : draft.id)
                          setEditingDraftContent(draft.content)
                        }} className="hs-btn-surface h-8 px-3.5 text-[12.5px]">{isEditing ? t('不改了', 'Discard changes') : t('修改', 'Edit')}</button>
                        <button type="button" disabled={busy} onClick={() => void handleResolveDraft(draft, 'reject')} className="hs-btn-surface h-8 px-3.5 text-[12.5px]">
                          {mail ? t('不发', "Don't send") : t('不用了', 'Dismiss')}
                        </button>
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
                  placeholder={t('想让我做什么？', 'What can I do for you?')}
                  aria-label={t('给助理发消息', 'Message the assistant')}
                  className="w-full resize-none bg-transparent text-[13.5px] leading-relaxed outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />

                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="relative" ref={attachmentRef}>
                      <button type="button" onClick={() => setAttachmentMenu((v) => !v)} aria-expanded={attachmentMenu}
                        title={t('添加附件', 'Add attachments')} className="hs-icon-btn !h-7 !w-7"><Plus size={16} /></button>
                      {attachmentMenu && <div className="ks-picker-popover absolute bottom-[calc(100%+8px)] left-0 z-50 max-h-[40vh] w-64 overflow-auto p-1.5">
                        <AttachmentActions key={hostId} hostId={hostId} attachments={chatAttachments}
                          busy={uploadingFile || sending} writable={!!allowAttachments}
                          onUpload={() => { setAttachmentMenu(false); botFileInputRef.current?.click() }}
                          onChoose={(file) => { setChatAttachments((prev) => [...prev, file]); setAttachmentMenu(false) }} />
                      </div>}
                    </div>
                    {basePicker('top', t('底座', 'Base'))}
                  </div>

                  {isStreaming && !chatInput.trim() && !chatAttachments.length ? (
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
                      disabled={!selectedBot.enabled || sending || uploadingFile || offline || (!chatInput.trim() && chatAttachments.length === 0)}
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
                <div className="space-y-1 text-[11.5px]">
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--text-secondary)' }}>{t('底座', 'Base')}</span>
                    {!offline && hostAgents.length > 0 && <button type="button" onClick={() => onOpenAgentAccounts(hostId, base.id)} className="hover:underline" style={{ color: 'var(--accent)' }}>{t('账号和 API Key', 'Accounts and API keys')}</button>}
                  </div>
                  {basePicker('bottom') ?? <div style={{ color: 'var(--text-tertiary)' }}>{t('服务器连上后可选', 'Available once the server is connected')}</div>}
                </div>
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
                          onClick={() => void call('bots.memory.delete', { botId: selectedBot.id, memoryId: mem.id }).catch(() => {})}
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
                {!!selectedBot.routines?.length && (
                  <div className="space-y-1.5">
                    <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>{t('定时', 'Scheduled')}</div>
                    {selectedBot.routines.map((r) => (
                      <div key={r.id} className="flex items-center gap-2 rounded-[10px] border p-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12px] font-medium" style={{ color: r.enabled ? 'var(--text-primary)' : 'var(--text-tertiary)' }}>{r.title}</div>
                          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{r.scheduleText}{r.enabled ? '' : t(' · 已停', ' · Off')}</div>
                        </div>
                        <button type="button" onClick={() => changeRoutine(r.id, !r.enabled)} className="hs-btn-surface h-6.5 px-2 text-[11px]">{r.enabled ? t('停', 'Stop') : t('恢复', 'Resume')}</button>
                        <button type="button" aria-label={t(`删除「${r.title}」`, `Delete ${r.title}`)} onClick={() => changeRoutine(r.id, null)} className="hs-icon-btn !h-6.5 !w-6.5"><Trash2 size={12} /></button>
                      </div>
                    ))}
                  </div>
                )}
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
                            <Server size={10} />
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
                                onClick={() => onOpenFilePreview(art, job.targetHostId === 'local' ? hostId : job.targetHostId, job.sessionId)}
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

      {addingServer && <AddServerDialog onCompleted={() => {}} onClose={() => setAddingServer(false)} />}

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
