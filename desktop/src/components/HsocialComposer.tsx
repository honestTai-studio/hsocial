import { formatShortcut } from '../lib/shortcut'
import { limitPermission, type SendPrompt } from '../lib/execution'
import {
  ArrowUp,
  AudioLines,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownRight,
  ExternalLink,
  Globe,
  Link2,
  Mic,
  Minimize2,
  Presentation,
  type LucideIcon,
  Check,
  FileCode2,
  FolderPlus,
  GitCompare,
  Layers,
  Paperclip,
  ListOrdered,
  Loader2,
  Lock,
  Pencil,
  Plus,
  Shield,
  Square,
  Terminal,
  X,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { getAgentPermissionSpec, resolveAgentPermissionOption } from '../lib/agent-permissions'
import { openExternalUrl, subscribeEvents } from '../lib/api'
import { workspaceRpc } from '../lib/execution'
import { clearAcceptedDraft, readDraft, saveDraft } from '../lib/composer-drafts'
import { extractLinksFromText, removeLinkFromText, splitTextWithLinks } from '../lib/link-utils'
import { formatQuotedPrompt, subscribeSelectionQuotes, type ComposerQuote } from '../lib/selection-quote'
import { formatCompactTokens, type SessionTelemetrySnapshot } from '../lib/session-telemetry'
import { uploadFile, useTransfers } from '../lib/transfers'
import { usageCache } from '../lib/usage-cache'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpAgentInfo, AcpPermissionMode, AcpQueuedPrompt, AgentPlan, OAuthQuotasResponse, PromptAttachment, WorkbenchProject } from '../types'
import { ProjectAccessNotice } from './ProjectAccessNotice'
import { attachmentTarget } from '../lib/file-preview-utils'
import { AttachmentActions } from './AttachmentActions'
import { AgentMark } from './AgentMark'
import { AgentModelPicker, getModelEffortInfo } from './AgentModelPicker'
import { consumeSkyTurnHandoff, joinSpeechSegments, startVoiceCapture, type VoiceCaptureHandle } from '../lib/voice-input'
import { VoiceSkyOverlay, type SkyReplySnapshot } from './VoiceSkyOverlay'

export interface ComposerPreset {
  id: string
  icon: LucideIcon
  starter?: boolean
  label: string
  enLabel: string
  hint: string
  enHint: string
  prompt: string
  enPrompt: string
}

export const WORKBENCH_PRESETS: ComposerPreset[] = [
  {
    id: 'code-review',
    icon: FileCode2,
    label: '代码库结构梳理',
    enLabel: 'Explore Codebase',
    hint: '梳理当前项目的目录结构、入口与核心模块',
    enHint: 'Map directory structure, entry points, and core modules',
    prompt: '请先阅读当前项目目录结构与核心入口文件，为我梳理架构设计、关键模块职责与后续可改进点。',
    enPrompt: 'Inspect the current project layout and entry points, then summarize architecture, module roles, and key improvement opportunities.',
  },
  {
    id: 'social-recap',
    icon: ChartNoAxesCombined,
    starter: true,
    label: '自媒体账号复盘',
    enLabel: 'Review social accounts',
    hint: '通过已连接的 MCP 分析近 7 天的表现',
    enHint: 'Analyze the last seven days using your connected MCP servers',
    prompt: '请通过当前设备已连接的自媒体 MCP 查看我近 7 天的内容表现，按账号列出互动率和表现最好的作品，再给出 3 个选题建议。只读取数据，不发布内容。',
    enPrompt: 'Use the connected social media MCP to review the last seven days by account. Compare engagement and top posts, then suggest three topics. Do not publish.',
  },
  {
    id: 'git-diff-review',
    icon: GitCompare,
    starter: true,
    label: '审查 Git 改动',
    enLabel: 'Review Git Diff',
    hint: '检查未提交改动、潜在缺陷与边界条件',
    enHint: 'Audit uncommitted changes for bugs and edge cases',
    prompt: '请检查当前仓库的 `git status` 和 `git diff`，逐文件审查潜在 Bug、安全边界与测试覆盖情况，给出清晰修改建议。',
    enPrompt: 'Inspect `git status` and `git diff` in this repo, review potential bugs, edge cases, and missing tests, and suggest concrete fixes.',
  },
  {
    id: 'fix-and-test',
    icon: Terminal,
    starter: true,
    label: '修复并验证',
    enLabel: 'Fix & test',
    hint: '运行测试定位失败项并修复验证',
    enHint: 'Run tests, diagnose failures, and verify fixes',
    prompt: '请先读仓库说明和当前 Git 差异，复现失败的检查，修复问题并补回归测试。重新运行相关测试，列出修改和遗留风险，不提交。',
    enPrompt: 'Read the project guide and current Git diff. Reproduce the failing check, fix it, add a regression test, and rerun the relevant tests. Summarize the changes and remaining risks without committing.',
  },
  {
    id: 'doc-artifact',
    icon: Presentation,
    starter: true,
    label: '制作 PPT',
    enLabel: 'Create slides',
    hint: '用当前资料制作 6 页可编辑的演示文稿，保存到 exports/',
    enHint: 'Turn your materials into an editable six-slide deck in exports/',
    prompt: '请根据当前资料制作一份可编辑的 6 页汇报 PPT，保存为 exports/brief.pptx，检查生成的文件并告诉我路径。',
    enPrompt: 'Create an editable six-slide presentation from the current materials. Save it to exports/brief.pptx, verify the file and return its path.',
  },
  // Not a starter card: the empty state keeps one row of four.
  {
    id: 'artifact',
    icon: Layers,
    label: '制作 Artifact',
    enLabel: 'Create an artifact',
    hint: '把内容做成网页、设计稿、看板或图解，直接在右侧预览',
    enHint: 'Turn it into a page, design, dashboard or diagram and preview it on the right',
    prompt: '请把下面的内容做成一个 Artifact。先读取设计规范，再写成单个自包含的网页并发布到右侧预览。\n\n内容：',
    enPrompt: 'Turn the following into an artifact. Read the design guide first, then write one self-contained page and publish it to the preview.\n\nContent: ',
  },
]

export const STARTER_PRESETS = WORKBENCH_PRESETS.filter((preset) => preset.starter)
  .sort((a, b) => Number(b.id === 'fix-and-test') - Number(a.id === 'fix-and-test'))

function tierIconAndTone(tier: AcpPermissionMode) {
  if (tier === 'readonly') return { icon: Shield, tone: 'var(--success)' }
  if (tier === 'full') return { icon: Zap, tone: 'var(--send)' }
  return { icon: Lock, tone: 'var(--warning)' }
}

interface HsocialComposerProps {
  agents: AcpAgentInfo[]
  selectedAgentId: string
  selectedModelId: string
  selectedEffort: string | null
  fastMode?: boolean
  fastModeState?: 'on' | 'off' | 'cooldown' | null
  fastModeDisabledReason?: string | null
  onChangeFastMode?: (fastMode: boolean) => void
  sessionId?: string | null
  remoteSessionId?: string | null
  onCopyText?: (text: string, label: string) => void
  onOpenUsage?: () => void
  onOpenAgentSettings?: (hostId: string, agentId: string) => void
  permissionMode: AcpPermissionMode
  agentPermissionMode?: string | null
  running: boolean
  variant?: 'hero' | 'thread'
  placeholder?: string
  draftPrompt?: string
  onConsumeDraftPrompt?: () => void
  queuedPrompts?: AcpQueuedPrompt[]
  onRemoveQueuedPrompt?: (queueId?: string) => void
  onSelectAgentModel: (agentId: string, modelId: string, effort?: string | null) => void
  onChangeEffort: (effort: string | null) => void
  onChangePermissionMode: (mode: AcpPermissionMode, nativeModeId?: string) => void
  onPickProjectFolder?: () => void
  onSend: SendPrompt
  blockedReason?: string
  deniedFolder?: WorkbenchProject['deniedFolder']
  permissionCeiling?: AcpPermissionMode
  hostId: string
  remote?: boolean
  draftId: string
  onCancel: () => void
  onRefreshAgents?: (discoverModels?: boolean) => Promise<void> | void
  onInstallAgent?: (agentId: string) => void
  onUpdateAgent?: (agentId: string) => void
  onCancelAgentJob?: (agentId: string) => void
  onCopyInstallCmd?: (cmd: string) => void
  telemetry?: SessionTelemetrySnapshot | null
  /** The agent's own step list for the running/last turn. */
  plan?: AgentPlan | null
  projectName?: string | null
  onCompactContext?: () => Promise<void> | void
  compacting?: boolean
  onOpenUrl?: (url: string) => void
  onPreviewFile?: (target: string) => void
  latestReply?: SkyReplySnapshot | null
  awaitingApproval?: boolean
  footerLeft?: ReactNode
  footerRight?: ReactNode
}

export function HsocialComposer({
  agents,
  selectedAgentId,
  selectedModelId,
  selectedEffort,
  fastMode = false,
  fastModeState = null,
  fastModeDisabledReason = null,
  onChangeFastMode,
  sessionId = null,
  remoteSessionId = null,
  onCopyText,
  onOpenUsage,
  onOpenAgentSettings,
  permissionMode,
  agentPermissionMode,
  running,
  variant = 'thread',
  placeholder,
  draftPrompt,
  onConsumeDraftPrompt,
  queuedPrompts = [],
  onRemoveQueuedPrompt,
  onSelectAgentModel,
  onChangeEffort,
  onChangePermissionMode,
  onPickProjectFolder,
  onSend,
  blockedReason,
  deniedFolder,
  permissionCeiling = 'full',
  hostId,
  remote,
  draftId,
  onCancel,
  onRefreshAgents,
  onInstallAgent,
  onUpdateAgent,
  onCancelAgentJob,
  onCopyInstallCmd,
  telemetry = null,
  plan = null,
  projectName = null,
  onCompactContext,
  compacting = false,
  onOpenUrl,
  onPreviewFile,
  latestReply = null,
  awaitingApproval = false,
  footerLeft,
  footerRight,
}: HsocialComposerProps) {
  const { isEn, t } = useDesktopI18n()
  const [submitting, setSubmitting] = useState(false)
  const [initial] = useState(() => readDraft(draftId, hostId))
  const retry = useRef(initial.retry)
  const sending = useRef(false)
  const [text, setText] = useState(initial.text)
  const [attachments, setAttachments] = useState<PromptAttachment[]>(initial.attachments)
  const [quotes, setQuotes] = useState<ComposerQuote[]>([])
  const previous = useRef({ text, attachments })

  // Voice dictation (one-shot auto-send) & ChatGPT Sky Drive (continuous always-on) state — strictly mutually exclusive
  const [dictating, setDictating] = useState(false)
  const [dictationSec, setDictationSec] = useState(0)
  const [dictationBars, setDictationBars] = useState<number[]>([0.14, 0.24, 0.36, 0.22, 0.14])
  const dictationHandleRef = useRef<VoiceCaptureHandle | null>(null)
  const dictationBaseTextRef = useRef('')
  const dictationLiveTextRef = useRef('')
  const dictationLastSpokenRef = useRef('')
  const dictationSilenceTimerRef = useRef<number | null>(null)
  const dictationLastVocalRef = useRef<number>(0)
  const dictationExtCountRef = useRef(0)
  const sendDictatedTextRef = useRef<(fullText: string) => Promise<void>>(async () => {})
  const [skyHandoffInit] = useState(() => consumeSkyTurnHandoff())
  const [skyOpen, setSkyOpen] = useState(() => Boolean(skyHandoffInit))

  useEffect(() => {
    return () => {
      if (dictationSilenceTimerRef.current !== null) {
        window.clearTimeout(dictationSilenceTimerRef.current)
        dictationSilenceTimerRef.current = null
      }
      void dictationHandleRef.current?.stop()
      dictationHandleRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!dictating) return
    const timer = window.setInterval(() => setDictationSec((s) => s + 1), 1000)
    return () => window.clearInterval(timer)
  }, [dictating])

  useEffect(() => {
    return subscribeSelectionQuotes((q) => {
      setQuotes((prev) => {
        if (prev.some((item) => item.text === q.text && item.sourceLabel === q.sourceLabel)) return prev
        return [...prev, q].slice(-4)
      })
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    })
  }, [])
  useLayoutEffect(() => {
    if (previous.current.text !== text || previous.current.attachments !== attachments) retry.current = undefined
    previous.current = { text, attachments }
    saveDraft(draftId, { text, attachments, retry: retry.current })
  }, [draftId, text, attachments])
  const [uploading, setUploading] = useState(false)
  const jobs = useTransfers()
  const uploadId = useRef<string>('')
  const currentJob = jobs.find((job) => job.id === uploadId.current && job.state === 'running')
  const activeHost = useRef(hostId)
  useEffect(() => {
    activeHost.current = hostId
    return () => { activeHost.current = '' }
  }, [hostId])
  const [dragActive, setDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  const compositionEndAtRef = useRef(0)
  const [attachError, setAttachError] = useState<string | null>(null)
  const [openMenu, setOpenMenu] = useState<'none' | 'plus' | 'perm' | 'context' | 'quota'>('none')
  const [openCtxCat, setOpenCtxCat] = useState<string | null>('skills')
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({})
  const [quotas, setQuotas] = useState<OAuthQuotasResponse | null>(() => {
    const qKey = hostId === 'local' ? 'quotas' : `quotas:${hostId}`
    return usageCache.peek<OAuthQuotasResponse>(qKey)?.value ?? null
  })
  const prevRunningRef = useRef(running)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const highlightBackdropRef = useRef<HTMLDivElement | null>(null)
  const [copiedLinkUrl, setCopiedLinkUrl] = useState<string | null>(null)
  const detectedLinks = useMemo(() => extractLinksFromText(text), [text])
  const highlightedSegments = useMemo(
    () => (detectedLinks.length > 0 ? splitTextWithLinks(text) : null),
    [detectedLinks.length, text],
  )
  const lastMeasuredKeyRef = useRef<string>('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const plusTriggerRef = useRef<HTMLButtonElement | null>(null)
  const permTriggerRef = useRef<HTMLButtonElement | null>(null)
  const ctxTriggerRef = useRef<HTMLButtonElement | null>(null)
  const quotaTriggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const presetMenuOpen = openMenu === 'plus'
  const permMenuOpen = openMenu === 'perm'
  const ctxMenuOpen = openMenu === 'context'
  const quotaMenuOpen = openMenu === 'quota'

  const refreshQuotas = useCallback((forceRefresh = false) => {
    const qKey = hostId === 'local' ? 'quotas' : `quotas:${hostId}`
    if (!forceRefresh) {
      const cached = usageCache.peek<OAuthQuotasResponse>(qKey)?.value ?? null
      if (cached) setQuotas(cached)
    }
    void workspaceRpc<OAuthQuotasResponse>(hostId, 'usage.quotas', { forceRefresh })
      .then((res) => {
        if (activeHost.current !== hostId) return
        usageCache.put(qKey, res)
        setQuotas(res)
      })
      .catch(() => {})
  }, [hostId])

  // Load OAuth quotas lazily on mount / host switch, refresh lightly when a turn completes or provider switches.
  useEffect(() => {
    refreshQuotas(false)
    const stop = subscribeEvents((raw) => {
      const ev = hostId === 'local' ? raw : raw?.channel === 'peer:event' && raw.hostId === hostId ? raw.event : null
      if (ev?.channel === 'providers:changed') {
        usageCache.clear(hostId === 'local' ? 'quotas' : `quotas:${hostId}`)
        refreshQuotas(true)
      }
    }, () => {})
    return stop
  }, [hostId, refreshQuotas])

  useEffect(() => {
    if (prevRunningRef.current && !running) {
      refreshQuotas(false)
    }
    prevRunningRef.current = running
  }, [running, refreshQuotas])

  const agentQuota = useMemo(
    () => quotas?.providers?.find((p) => p.agentId === selectedAgentId) ?? null,
    [quotas, selectedAgentId],
  )
  const isRelayRoute = Boolean(agentQuota?.activeRelay?.host || agentQuota?.status === 'relay_mode')
  const supportsFastMode = selectedAgentId === 'claude-code' || selectedAgentId === 'codex'

  const currentAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) ?? agents[0] ?? null,
    [agents, selectedAgentId],
  )

  const permSpec = useMemo(() => getAgentPermissionSpec(selectedAgentId), [selectedAgentId])
  // The app-server policy set no longer includes the legacy "on-failure" mode.
  const usesAppServer = selectedAgentId === 'codex' && currentAgent?.appServer === true
  const allowedModes = permSpec.modes.filter((m) => !(usesAppServer && m.id === 'full-auto') &&
    limitPermission(m.tier, permissionCeiling) === m.tier &&
    (!remote || resolveAgentPermissionOption(selectedAgentId, null, m.tier).id === m.id))
  const currentPermOption = useMemo(
    () => resolveAgentPermissionOption(selectedAgentId, usesAppServer && agentPermissionMode === 'full-auto'
      ? 'workspace-write' : agentPermissionMode, permissionMode),
    [selectedAgentId, agentPermissionMode, permissionMode, usesAppServer],
  )

  const currentModelEfforts = useMemo(
    () => getModelEffortInfo(currentAgent, selectedModelId),
    [currentAgent, selectedModelId],
  )

  useEffect(() => {
    if (draftPrompt !== undefined) {
      setText((draft) => draft === draftPrompt ? draft : [draft, draftPrompt].filter(Boolean).join('\n'))
      onConsumeDraftPrompt?.()
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (el) {
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
        }
      })
    }
  }, [draftPrompt, onConsumeDraftPrompt])

  // Auto-dismiss transient attachment errors after 5 seconds
  useEffect(() => {
    if (!attachError) return
    const timer = window.setTimeout(() => setAttachError(null), 5000)
    return () => window.clearTimeout(timer)
  }, [attachError])

  // Flicker-free textarea auto-grow (skip redundant style resets when text/variant unchanged)
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const key = `${variant}:${text}`
    if (lastMeasuredKeyRef.current === key) return
    lastMeasuredKeyRef.current = key
    const minH = variant === 'hero' ? 72 : 46
    const maxH = 220
    el.style.height = `${minH}px`
    const nextH = Math.min(maxH, Math.max(minH, el.scrollHeight))
    el.style.height = `${nextH}px`
    el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden'
  }, [text, variant])

  // Viewport-aware Portal positioning + strict mutual exclusion + Escape returns focus
  useLayoutEffect(() => {
    if (openMenu === 'none') return
    const triggerEl =
      openMenu === 'plus'
        ? plusTriggerRef.current
        : openMenu === 'perm'
          ? permTriggerRef.current
          : openMenu === 'quota'
            ? quotaTriggerRef.current
            : ctxTriggerRef.current
    const updatePosition = () => {
      if (!triggerEl) return
      const rect = triggerEl.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const popW = Math.min(openMenu === 'context' ? 404 : openMenu === 'quota' ? 320 : openMenu === 'perm' ? 310 : 292, vw - 24)
      const estH = openMenu === 'context' ? 420 : openMenu === 'quota' ? 240 : openMenu === 'perm' ? 240 : 340
      const preferAbove = variant !== 'hero' || openMenu === 'quota'
      const spaceAbove = rect.top - 14
      const spaceBelow = vh - rect.bottom - 14
      const openAbove = preferAbove ? spaceAbove >= Math.min(estH, 180) || spaceAbove > spaceBelow : spaceBelow < Math.min(estH, 200) && spaceAbove > spaceBelow
      const preferredLeft = openMenu === 'context' || openMenu === 'quota' ? rect.right - popW : rect.left
      const left = Math.max(12, Math.min(preferredLeft, vw - popW - 12))
      const maxHeight = Math.max(180, Math.min(480, openAbove ? spaceAbove : spaceBelow))
      setMenuStyle({
        position: 'fixed',
        left: `${Math.round(left)}px`,
        width: `${Math.round(popW)}px`,
        maxHeight: `${Math.round(maxHeight)}px`,
        zIndex: 9999,
        ...(openAbove ? { bottom: `${Math.round(vh - rect.top + 8)}px` } : { top: `${Math.round(rect.bottom + 8)}px` }),
      })
    }
    updatePosition()
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        (!popoverRef.current || !popoverRef.current.contains(target)) &&
        (!plusTriggerRef.current || !plusTriggerRef.current.contains(target)) &&
        (!permTriggerRef.current || !permTriggerRef.current.contains(target)) &&
        (!ctxTriggerRef.current || !ctxTriggerRef.current.contains(target)) &&
        (!quotaTriggerRef.current || !quotaTriggerRef.current.contains(target))
      ) {
        setOpenMenu('none')
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpenMenu('none')
        textareaRef.current?.focus()
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [openMenu, variant])

  function cyclePermissionMode() {
    const idx = allowedModes.findIndex((m) => m.id === currentPermOption.id)
    const next = allowedModes[(idx + 1) % allowedModes.length]
    if (next) onChangePermissionMode(next.tier, next.id)
  }

  function cycleEffort() {
    const list = currentModelEfforts.efforts
    if (!currentAgent || list.length === 0) return
    const idx = selectedEffort ? list.indexOf(selectedEffort) : -1
    const next = list[(idx + 1) % list.length]
    onChangeEffort(next)
  }

  async function handleFiles(files: File[]) {
    if (uploading || !files.length) return
    if (remote && permissionCeiling === 'readonly') {
      setAttachError(t('只读设备可引用收件箱中的文件。上传需要写入确认权限。', 'Uploads require write approval.'))
      return
    }
    if (attachments.length + files.length > 6) { setAttachError(t('每次最多添加 6 个文件', 'Up to 6 files per message')); return }
    setAttachError(null)
    setUploading(true)
    try {
      for (const file of files) {
        const id = crypto.randomUUID()
        uploadId.current = id
        const saved = await uploadFile(hostId, file, undefined, id)
        if (activeHost.current !== hostId) return
        setAttachments((prev) => [...prev, saved].slice(0, 6))
      }
    } catch (err) {
      if (activeHost.current === hostId) setAttachError(err instanceof Error ? err.message : t('添加文件失败', 'Could not attach file'))
    } finally { setUploading(false) }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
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
      void handleFiles(imgFiles)
    }
  }

  function handleDragEnter(e: DragEvent<HTMLDivElement>) {
    if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
      e.preventDefault()
      dragDepthRef.current += 1
      setDragActive(true)
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
      e.preventDefault()
    }
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
      e.preventDefault()
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDragActive(false)
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    dragDepthRef.current = 0
    setDragActive(false)
    const files = Array.from(e.dataTransfer?.files || [])
    if (files.length > 0) {
      e.preventDefault()
      void handleFiles(files)
    }
  }

  const clearDictationSilenceTimer = useCallback(() => {
    if (dictationSilenceTimerRef.current !== null) {
      window.clearTimeout(dictationSilenceTimerRef.current)
      dictationSilenceTimerRef.current = null
    }
  }, [])

  const stopDictationInternal = useCallback(async () => {
    clearDictationSilenceTimer()
    const handle = dictationHandleRef.current
    dictationHandleRef.current = null
    setDictating(false)
    if (handle) await handle.stop().catch(() => {})
  }, [clearDictationSilenceTimer])

  const sendDictatedText = useCallback(
    async (fullText: string) => {
      const clean = fullText.trim()
      await stopDictationInternal()
      if (!clean || sending.current || uploading || submitting || Boolean(deniedFolder || blockedReason)) {
        return
      }
      const payload = attachments.map(({ previewUrl: _p, ...rest }) => rest)
      const finalPrompt = formatQuotedPrompt(quotes, fullText)
      const sentQuotes = quotes
      const settings = JSON.stringify([selectedAgentId, selectedModelId, selectedEffort, permissionMode, agentPermissionMode])
      if (retry.current?.settings !== settings) retry.current = { settings, id: crypto.randomUUID() }
      const requestId = retry.current.id
      saveDraft(draftId, { text: fullText, attachments, retry: retry.current })
      sending.current = true
      setSubmitting(true)
      try {
        if (await onSend(finalPrompt, payload.length ? payload : undefined, requestId)) {
          clearAcceptedDraft(draftId, requestId)
          retry.current = undefined
          setText('')
          setQuotes((prev) => prev.filter((item) => !sentQuotes.some((sq) => sq.id === item.id)))
          setAttachments((list) => list.filter((file) => !payload.some((sent) => sent.id === file.id)))
          setAttachError(null)
        }
      } finally {
        sending.current = false
        setSubmitting(false)
      }
    },
    [
      agentPermissionMode,
      attachments,
      blockedReason,
      deniedFolder,
      draftId,
      onSend,
      permissionMode,
      quotes,
      selectedAgentId,
      selectedEffort,
      selectedModelId,
      stopDictationInternal,
      submitting,
      uploading,
    ],
  )
  sendDictatedTextRef.current = sendDictatedText

  /** Stops one-shot dictation and keeps the transcribed text in the box for manual editing. */
  const keepDictationInComposer = useCallback(async () => {
    await stopDictationInternal()
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      }
    })
  }, [stopDictationInternal])

  /** Finishes one-shot dictation and immediately sends if spoken content exists. */
  const finishDictation = useCallback(async () => {
    const live = dictationLiveTextRef.current.trim()
    if (live) {
      await sendDictatedText(live)
      return
    }
    await keepDictationInComposer()
  }, [keepDictationInComposer, sendDictatedText])

  const cancelDictation = useCallback(async () => {
    const base = dictationBaseTextRef.current
    dictationLiveTextRef.current = ''
    await stopDictationInternal()
    setText(base)
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
  }, [stopDictationInternal])

  const scheduleDictationAutoSend = useCallback(
    (delayMs = 1100, isExtension = false) => {
      clearDictationSilenceTimer()
      if (!isExtension) dictationExtCountRef.current = 0
      dictationSilenceTimerRef.current = window.setTimeout(() => {
        if (!dictationHandleRef.current) return
        const spokenNow = dictationLiveTextRef.current.trim()
        if (!spokenNow) return
        // Allow at most ONE brief extension if clearly above noise floor so ambient noise can never block auto-send
        if (dictationExtCountRef.current < 1 && Date.now() - dictationLastVocalRef.current < 320) {
          dictationExtCountRef.current += 1
          scheduleDictationAutoSend(450, true)
          return
        }
        void sendDictatedTextRef.current(dictationLiveTextRef.current)
      }, delayMs)
    },
    [clearDictationSilenceTimer],
  )

  const startDictation = useCallback(async () => {
    if (dictating || submitting || skyOpen) return
    setAttachError(null)
    dictationBaseTextRef.current = text
    dictationLiveTextRef.current = ''
    dictationLastSpokenRef.current = ''
    dictationExtCountRef.current = 0
    setDictationSec(0)
    setDictationBars([0.14, 0.22, 0.3, 0.22, 0.14])
    setDictating(true)

    const handle = await startVoiceCapture({
      locale: isEn ? 'en-US' : 'zh-CN',
      onLevel: (lvl, nextBars) => {
        if (nextBars.length) setDictationBars(nextBars)
        if (lvl > 0.35) dictationLastVocalRef.current = Date.now()
      },
      onTranscript: (spoken, isFinal) => {
        const cleanSpoken = spoken.trim()
        const merged = joinSpeechSegments(dictationBaseTextRef.current, spoken)
        const changed = cleanSpoken !== dictationLastSpokenRef.current
        dictationLastSpokenRef.current = cleanSpoken
        dictationLiveTextRef.current = merged
        setText(merged)
        if (!cleanSpoken) {
          clearDictationSilenceTimer()
          return
        }
        if (isFinal) {
          scheduleDictationAutoSend(450)
        } else if (changed) {
          scheduleDictationAutoSend(1100)
        }
      },
      onError: (msg) => {
        clearDictationSilenceTimer()
        setAttachError(msg)
        setDictating(false)
        dictationHandleRef.current = null
      },
      onStop: () => {
        clearDictationSilenceTimer()
        setDictating(false)
        dictationHandleRef.current = null
      },
    })
    dictationHandleRef.current = handle
  }, [clearDictationSilenceTimer, dictating, isEn, scheduleDictationAutoSend, skyOpen, submitting, text])

  const openSkyDrive = useCallback(async () => {
    if (dictating) await stopDictationInternal()
    setOpenMenu('none')
    setSkyOpen(true)
  }, [dictating, stopDictationInternal])

  // Global keyboard shortcuts: Alt+V (One-shot Voice Auto-Send; if Sky is active, toggles Sky), Alt+Shift+V (Sky Always-On)
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return
      if (e.code === 'KeyV' || e.key.toLowerCase() === 'v') {
        e.preventDefault()
        if (e.shiftKey || skyOpen) {
          if (skyOpen) setSkyOpen(false)
          else void openSkyDrive()
        } else if (dictating) {
          void finishDictation()
        } else {
          void startDictation()
        }
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [dictating, finishDictation, openSkyDrive, skyOpen, startDictation])

  const sendSkyVoicePrompt = useCallback(
    async (spokenText: string): Promise<boolean> => {
      const trimmed = spokenText.trim()
      if (!trimmed || sending.current || uploading || submitting || Boolean(deniedFolder || blockedReason)) {
        return false
      }
      const finalPrompt = formatQuotedPrompt(quotes, trimmed)
      const sentQuotes = quotes
      const requestId = crypto.randomUUID()
      sending.current = true
      setSubmitting(true)
      try {
        const accepted = await onSend(finalPrompt, undefined, requestId)
        if (accepted && sentQuotes.length) {
          setQuotes((prev) => prev.filter((item) => !sentQuotes.some((sq) => sq.id === item.id)))
        }
        return accepted
      } finally {
        sending.current = false
        setSubmitting(false)
      }
    },
    [blockedReason, deniedFolder, onSend, quotes, submitting, uploading],
  )

  async function submit() {
    if (dictating) await stopDictationInternal()
    if (!canSend || sending.current) return
    const payload = attachments.map(({ previewUrl: _p, ...rest }) => rest)
    const finalPrompt = formatQuotedPrompt(quotes, text)
    const sentQuotes = quotes
    const settings = JSON.stringify([selectedAgentId, selectedModelId, selectedEffort, permissionMode, agentPermissionMode])
    if (retry.current?.settings !== settings) retry.current = { settings, id: crypto.randomUUID() }
    const requestId = retry.current.id
    saveDraft(draftId, { text, attachments, retry: retry.current })
    sending.current = true
    setSubmitting(true)
    try {
      if (await onSend(finalPrompt, payload.length ? payload : undefined, requestId)) {
        clearAcceptedDraft(draftId, requestId)
        retry.current = undefined
        setText((draft) => draft === text ? '' : draft)
        setQuotes((prev) => prev.filter((item) => !sentQuotes.some((sq) => sq.id === item.id)))
        setAttachments((list) => list.filter((file) => !payload.some((sent) => sent.id === file.id)))
        setAttachError(null)
      }
    } finally {
      sending.current = false
      setSubmitting(false)
    }
  }

  const { icon: PermIcon, tone: permTone } = tierIconAndTone(currentPermOption.tier)
  const hasText = text.trim().length > 0
  const hasAttachments = attachments.length > 0
  const hasQuotes = quotes.length > 0
  const warning = deniedFolder ? <ProjectAccessNotice folder={deniedFolder} compact /> : blockedReason
  const needsWrite = currentPermOption.tier === 'readonly' && WORKBENCH_PRESETS.find((p) =>
    ['doc-artifact', 'fix-and-test', 'artifact'].includes(p.id) && (text.includes(p.prompt) || (p.enPrompt && text.includes(p.enPrompt))))
  const workspaceWrite = allowedModes.find((m) => m.tier === 'confirm_writes')
  const canSend = (hasText || hasAttachments || hasQuotes) && !uploading && !submitting && !warning
  const supportsLiveSteer = (currentAgent?.capabilities ? currentAgent.capabilities.steering === 'supported' : selectedAgentId === 'antigravity') &&
    currentAgent?.prefs?.followUp !== 'queue'
  const pickerPlacement = variant === 'hero' ? 'bottom' : 'top'

  return (
    <>
    <div className="ks-composer-shell w-full">
      {/* QueueStack Tray */}
      {queuedPrompts.length > 0 && (
        <div
          className="border-b px-3.5 py-2 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
        >
          <div className="mb-1 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: 'var(--text-secondary)' }}>
              <ListOrdered size={13} style={{ color: 'var(--send)' }} />
              <span>
                {t(
                  `待发送队列（${queuedPrompts.length} 条，当前回合结束后自动按序执行）`,
                  `Queued (${queuedPrompts.length} pending, runs automatically after current turn)`,
                )}
              </span>
            </span>
            {queuedPrompts.length > 1 && onRemoveQueuedPrompt && (
              <button
                type="button"
                onClick={() => onRemoveQueuedPrompt()}
                className="rounded px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t('清空队列', 'Clear Queue')}
              </button>
            )}
          </div>
          <div className="max-h-[120px] space-y-1 overflow-y-auto">
            {queuedPrompts.map((q, idx) => (
              <div
                key={q.id}
                className="flex items-center justify-between gap-2 rounded-[7px] px-2.5 py-1"
                style={{ background: 'var(--bg-card)', boxShadow: '0 0 0 0.5px var(--border-subtle)' }}
              >
                <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-primary)' }}>
                  <span className="tabular mr-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    #{idx + 1}
                  </span>
                  {q.text}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {onRemoveQueuedPrompt && (
                    <button
                      type="button"
                      title={t('取回输入框重新编辑', 'Edit in composer')}
                      onClick={() => {
                        setText((prev) => (prev ? `${prev}\n${q.text}` : q.text))
                        onRemoveQueuedPrompt(q.id)
                        textareaRef.current?.focus()
                      }}
                      className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      <Pencil size={11.5} />
                    </button>
                  )}
                  {onRemoveQueuedPrompt && (
                    <button
                      type="button"
                      title={t('从队列移除', 'Remove from queue')}
                      onClick={() => onRemoveQueuedPrompt(q.id)}
                      className="rounded p-1 transition hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Running Top Tray Row (Single Unified Stop Control) */}
      {running && (
        <div className="flex h-[34px] items-center justify-between gap-2 px-3.5 text-[12px]">
          <div className="flex min-w-0 items-center gap-2">
            <AgentMark agentId={selectedAgentId} size={14} />
            <span
              className="ks-turn-dot h-[6.5px] w-[6.5px] shrink-0 rounded-full"
              style={{ background: 'var(--attention-dot)' }}
            />
            <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
              {currentAgent?.name || 'Agent'} {t('正在执行中', 'is running')}
              <span className="ml-1.5 hidden font-normal sm:inline" style={{ color: 'var(--text-tertiary)' }}>
                {supportsLiveSteer
                  ? t('· 输入下方可实时引导', '· type below to steer live')
                  : t('· 输入下方将加入队列（空框按 ↑ 取回）', '· type below to queue (↑ recalls)')}
              </span>
            </span>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="hs-btn-danger flex h-[23px] shrink-0 items-center gap-1 px-2 text-[11px]"
          >
            <Square size={9.5} fill="currentColor" />
            <span>{t('停止执行', 'Stop')}</span>
          </button>
        </div>
      )}

      {/* White Writing Card (Click whitespace anywhere to focus textarea) */}
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={(e) => {
          const target = e.target as HTMLElement
          if (!target.closest('button, a, input, select, [role="dialog"]')) {
            textareaRef.current?.focus()
          }
        }}
        className="ks-composer-card flex cursor-text flex-col px-3.5 pt-3 pb-2.5 transition"
      >
        {dragActive && (
          <div
            className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[15px] border-[1.5px] border-dashed text-[13px] font-semibold backdrop-blur-[3px]"
            style={{
              background: 'var(--accent-soft)',
              borderColor: 'var(--accent)',
              color: 'var(--accent)',
            }}
          >
            <Paperclip size={15} />
            <span>{t('松手即可添加文件或图片（最多 6 个）', 'Drop files or images to attach (max 6)')}</span>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files || [])
            e.target.value = ''
            if (files.length > 0) void handleFiles(files)
          }}
        />

        {quotes.length > 0 && (
          <div className="mb-2 space-y-1.5">
            {quotes.map((q) => {
              const accentColor =
                q.sourceKind === 'diff'
                  ? '#10B981'
                  : q.sourceKind === 'artifact' || q.sourceKind === 'code'
                    ? 'var(--accent)'
                    : 'var(--fox)'
              return (
                <div
                  key={q.id}
                  className="group relative flex items-start gap-2 rounded-[10px] border py-1.5 pr-2 pl-2.5 text-[12px]"
                  style={{
                    background: 'var(--bg-card-soft)',
                    borderColor: 'var(--border-default)',
                  }}
                >
                  <span
                    className="mt-0.5 w-[3px] shrink-0 self-stretch rounded-full"
                    style={{ background: accentColor }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[10.5px] font-semibold" style={{ color: 'var(--text-tertiary)' }}>
                      <CornerDownRight size={10.5} style={{ color: accentColor }} />
                      <span className="truncate">{q.sourceLabel}</span>
                    </div>
                    <div
                      className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-[12px] leading-[1.45]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {q.text}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setQuotes((prev) => prev.filter((item) => item.id !== q.id))}
                    title={t('移除此引用', 'Remove quote')}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <X size={11.5} />
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {(attachments.length > 0 || detectedLinks.length > 0 || uploading || attachError) && (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {detectedLinks.map((lk) => (
              <div
                key={lk.url}
                className="group inline-flex max-w-full items-center gap-1.5 rounded-[10px] border px-2 py-1 text-[11.5px] transition"
                style={{
                  background: lk.isLocal ? 'rgba(16, 185, 129, 0.08)' : 'rgba(37, 99, 235, 0.07)',
                  borderColor: lk.isLocal ? 'rgba(16, 185, 129, 0.28)' : 'rgba(37, 99, 235, 0.24)',
                }}
              >
                <span
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px]"
                  style={{
                    background: lk.isLocal ? 'rgba(16, 185, 129, 0.16)' : 'rgba(37, 99, 235, 0.14)',
                    color: lk.isLocal ? '#059669' : '#2563eb',
                  }}
                >
                  {lk.isLocal ? <Link2 size={11.5} /> : <Globe size={11.5} />}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenUrl) onOpenUrl(lk.url)
                    else void openExternalUrl(lk.url)
                  }}
                  title={
                    onOpenUrl
                      ? t(`在右侧浏览器打开 ${lk.url}`, `Open ${lk.url} in browser panel`)
                      : t(`打开链接 ${lk.url}`, `Open ${lk.url}`)
                  }
                  className="flex min-w-0 items-center gap-1.5 text-left hover:underline"
                >
                  {lk.isLocal && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/15 px-1 py-0.2 text-[9.5px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      LOCAL
                    </span>
                  )}
                  <span
                    className="font-mono-code max-w-[220px] truncate font-medium"
                    style={{ color: lk.isLocal ? '#047857' : '#1d4ed8' }}
                  >
                    {lk.displayLabel}
                  </span>
                </button>
                <div className="ml-0.5 flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (onOpenUrl) onOpenUrl(lk.url)
                      else void openExternalUrl(lk.url)
                    }}
                    title={onOpenUrl ? t('在右侧浏览器预览', 'Preview in right browser') : t('外部打开', 'Open externally')}
                    className="flex h-5 w-5 items-center justify-center rounded-[5px] transition hover:bg-black/10 dark:hover:bg-white/10"
                    style={{ color: lk.isLocal ? '#059669' : '#2563eb' }}
                  >
                    <ExternalLink size={11} />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(lk.url).then(() => {
                        setCopiedLinkUrl(lk.url)
                        window.setTimeout(() => setCopiedLinkUrl((c) => (c === lk.url ? null : c)), 1400)
                      })
                    }}
                    title={t('复制链接', 'Copy URL')}
                    className="flex h-5 w-5 items-center justify-center rounded-[5px] transition hover:bg-black/10 dark:hover:bg-white/10"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    {copiedLinkUrl === lk.url ? <Check size={11} style={{ color: 'var(--success)' }} /> : <Copy size={11} />}
                  </button>
                  <button
                    type="button"
                    onClick={() => setText((prev) => removeLinkFromText(prev, lk.raw))}
                    title={t('从输入框移除该链接', 'Remove URL from input')}
                    className="flex h-5 w-5 items-center justify-center rounded-[5px] transition hover:bg-black/10 dark:hover:bg-white/10"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            ))}
            {attachments.map((att) => (
              <div
                key={att.id}
                className="group relative flex items-center gap-2 rounded-[9px] border p-1 pr-2"
                style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-default)' }}
              >
                <button
                  type="button"
                  onClick={() => { const target = attachmentTarget(att); if (target) onPreviewFile?.(target) }}
                  title={t(`预览「${att.name}」`, `Preview ${att.name}`)}
                  className="flex cursor-pointer items-center gap-2 text-left"
                >
                  {att.previewUrl ? (
                    <img
                      src={att.previewUrl}
                      alt={att.name}
                      className="h-9 w-9 rounded-[6px] object-cover"
                    />
                  ) : (
                    <div className="flex h-9 w-9 items-center justify-center rounded-[6px]" style={{ background: 'var(--bg-subtle)' }}>
                      <Paperclip size={14} style={{ color: 'var(--accent)' }} />
                    </div>
                  )}
                  <div className="max-w-[128px] min-w-0">
                    <div className="truncate text-[11.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                      {att.name}
                    </div>
                    <div className="tabular text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                      {Math.max(1, Math.round(att.size / 1024))} KB
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                  title={t('移除附件', 'Remove attachment')}
                  className="flex h-5 w-5 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <X size={11.5} />
                </button>
              </div>
            ))}
            {uploading && (
              <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                <Loader2 size={12} className="animate-spin" />
                <span className="tabular">{t('正在传输', 'Sending')} {Math.round((currentJob?.progress ?? 0) * 100)}%</span>
                {currentJob && <button type="button" className="underline" onClick={currentJob.cancel}>{t('取消', 'Cancel')}</button>}
              </span>
            )}
            {attachError && (
              <span
                role="alert"
                className="inline-flex items-center gap-1.5 rounded-[7px] border px-2 py-0.5 text-[11.5px]"
                style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                <span>{attachError}</span>
                <button
                  type="button"
                  onClick={() => setAttachError(null)}
                  aria-label={t('关闭提示', 'Dismiss error')}
                  className="rounded p-0.5 hover:bg-black/10"
                >
                  <X size={11} />
                </button>
              </span>
            )}
          </div>
        )}

        {((variant === 'thread' && telemetry && (telemetry.turnCount > 0 || telemetry.contextReported)) ||
          (agentQuota && (agentQuota.windows.length > 0 || isRelayRoute))) && (() => {
          const showCtx = variant === 'thread' && Boolean(telemetry && (telemetry.turnCount > 0 || telemetry.contextReported))
          const pct = telemetry?.contextPct ?? 0
          const tone = pct >= 85 ? 'var(--danger)' : pct >= 70 ? 'var(--fox-ink)' : 'var(--text-tertiary)'
          const oauthWindows = !isRelayRoute && agentQuota?.windows?.length ? agentQuota.windows : []
          const minLeft = oauthWindows.length
            ? Math.min(...oauthWindows.map((w) => Math.max(0, Math.min(100, Math.round(w.remainingPercent ?? 100 - (w.usedPercent ?? 0))))))
            : null
          const quotaTone = minLeft === null ? 'var(--text-tertiary)' : minLeft <= 5 ? 'var(--danger)' : minLeft <= 25 ? 'var(--warning)' : 'var(--success)'
          return (
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              {showCtx && telemetry ? (
                <button
                  type="button"
                  onClick={() => setOpenMenu((m) => (m === 'context' ? 'none' : 'context'))}
                  className="ks-composer-status inline-flex max-w-full items-center gap-2 rounded-[7px] px-1.5 py-0.5 text-left text-[11px] transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}
                  title={telemetry.contextReported
                    ? t('上下文占用由 Agent 上报 · 点击查看 6 类构成与压缩', 'Context reported by the agent · click for 6-part breakdown')
                    : t('Agent 尚未上报上下文，当前为估算 · 点击查看构成详情', 'Estimated context · click for breakdown')}
                >
                  <span className="tabular flex shrink-0 items-center gap-1" style={{ color: tone }}>
                    <Layers size={11} />
                    {telemetry.contextReported ? '' : '≈'}{formatCompactTokens(telemetry.totalTokens)}
                    <span style={{ color: 'var(--text-disabled)' }}>/</span>
                    {formatCompactTokens(telemetry.contextWindow)}
                    <span className="font-semibold">{pct}%</span>
                  </span>
                  {telemetry.tokensReported && (
                    <span className="tabular hidden shrink-0 @[420px]:inline">
                      ↑{formatCompactTokens(telemetry.inputTokens)} ↓{formatCompactTokens(telemetry.outputTokens)}
                    </span>
                  )}
                  {telemetry.cost && telemetry.cost.amount > 0 && (
                    <span className="tabular hidden shrink-0 @[420px]:inline">${telemetry.cost.amount.toFixed(2)}</span>
                  )}
                  {supportsFastMode && fastMode && !isRelayRoute && (
                    <span
                      className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.2 text-[10px] font-medium"
                      style={{
                        background: fastModeState === 'cooldown' ? 'var(--warning-soft)' : 'var(--fox-soft)',
                        color: fastModeState === 'cooldown' ? 'var(--warning)' : 'var(--fox-ink)',
                      }}
                    >
                      <Zap size={9.5} />
                      <span>{fastModeState === 'cooldown' ? t('快速冷却', 'Cooldown') : t('快速', 'Fast')}</span>
                    </span>
                  )}
                </button>
              ) : (
                <span />
              )}

              {agentQuota && (oauthWindows.length > 0 || isRelayRoute) && (
                <button
                  ref={quotaTriggerRef}
                  type="button"
                  aria-expanded={quotaMenuOpen}
                  aria-haspopup="dialog"
                  onClick={() => setOpenMenu((m) => (m === 'quota' ? 'none' : 'quota'))}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-[7px] px-2 py-0.5 text-[11px] transition hover:bg-[var(--bg-hover)]"
                  style={{ color: isRelayRoute ? 'var(--text-tertiary)' : 'var(--text-secondary)' }}
                  title={isRelayRoute
                    ? t('当前走第三方中转，点击查看线路或切换回官方 OAuth', 'Using custom relay; click to inspect or switch')
                    : t('官方 OAuth 实时余量 · 点击查看恢复倒计时', 'Official OAuth quota · click for reset times')}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: quotaTone }} />
                  {isRelayRoute ? (
                    <span className="truncate font-mono-code">
                      {t('中转', 'Relay')} · {agentQuota.activeRelay?.host || t('自定义', 'Custom')}
                    </span>
                  ) : (
                    <>
                      <span className="tabular font-mono-code truncate">
                        {oauthWindows
                          .slice(0, 2)
                          .map((w) => {
                            const left = Math.max(0, Math.min(100, Math.round(w.remainingPercent ?? 100 - (w.usedPercent ?? 0))))
                            const shortLbl = w.id.includes('5h') || /5\s*h|5\s*小/i.test(w.label)
                              ? '5h'
                              : w.id.includes('7d') || /7\s*d|周|week/i.test(w.label)
                                ? '7d'
                                : (isEn ? w.enLabel : w.label).slice(0, 6)
                            return `${shortLbl} ${t('剩', '')}${left}%`
                          })
                          .join(' · ')}
                      </span>
                      {minLeft !== null && (
                        <span className="hidden h-1 w-7 shrink-0 overflow-hidden rounded-full @[440px]:inline-block" style={{ background: 'var(--bg-subtle)' }}>
                          <span className="block h-full rounded-full" style={{ width: `${minLeft}%`, background: quotaTone }} />
                        </span>
                      )}
                    </>
                  )}
                </button>
              )}
            </div>
          )
        })()}
        {warning && <p role="status" className="mb-2 text-[12px]" style={{ color: 'var(--warning)' }}>{warning}</p>}
        {!warning && needsWrite && (
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
            {workspaceWrite ? <>
              {needsWrite.id === 'doc-artifact' ? t('保存 PPT 需要写入权限。', 'Saving slides requires write access.') : needsWrite.id === 'artifact' ? t('制作 Artifact 需要写入权限。', 'Creating an artifact requires write access.') : t('修改代码需要工作区写入权限。', 'Code changes require workspace write access.')}
              <button type="button" disabled={running || submitting} className="text-[var(--accent)] hover:underline"
                onClick={() => onChangePermissionMode(workspaceWrite.tier, workspaceWrite.id)}>
                {t(`切换为${workspaceWrite.label}`, `Switch to ${workspaceWrite.enLabel}`)}
              </button>
            </> : t('当前设备只允许读取。请在执行设备上授权写入。', 'This device only allows reading. Allow writes on the execution host.')}
          </div>
        )}
        {dictating && (
          <div
            role="status"
            className="mb-2 flex items-center justify-between gap-2 rounded-[10px] border px-2.5 py-1.5 text-[12px]"
            style={{
              background: 'color-mix(in srgb, var(--accent-soft) 72%, var(--bg-card))',
              borderColor: 'color-mix(in srgb, var(--accent) 32%, var(--border-default))',
            }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" />
              <div className="flex h-4 items-center gap-[2.5px]" aria-hidden="true">
                {dictationBars.slice(0, 5).map((b, idx) => (
                  <span
                    key={idx}
                    className="w-[3px] rounded-full transition-[height] duration-75"
                    style={{
                      height: `${Math.round(4 + Math.min(1, Math.max(0.08, b)) * 12)}px`,
                      background: 'var(--accent)',
                    }}
                  />
                ))}
              </div>
              <span className="tabular font-mono-code text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                {`${Math.floor(dictationSec / 60)}:${String(dictationSec % 60).padStart(2, '0')}`}
              </span>
              <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                {t('说完停顿自动发送 · Enter 立即发 · Esc 取消', 'Pause to auto-send · Enter to send now · Esc to cancel')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void keepDictationInComposer()}
                title={t('停止录音并保留文字到输入框继续编辑', 'Stop & keep text for editing')}
                className="rounded-full px-2 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('仅填入', 'Edit')}
              </button>
              <button
                type="button"
                onClick={() => void cancelDictation()}
                title={t('取消并还原输入前内容 (Esc)', 'Cancel dictation (Esc)')}
                className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <X size={13} />
              </button>
              <button
                type="button"
                onClick={() => void finishDictation()}
                title={t('立即发送语音内容 (Enter)', 'Send voice prompt now (Enter)')}
                className="flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-semibold text-white transition hover:brightness-95"
                style={{ background: 'var(--accent)' }}
              >
                <ArrowUp size={12} />
                <span>{t('发送', 'Send')}</span>
              </button>
            </div>
          </div>
        )}
        <div className="relative w-full">
          {highlightedSegments && (
            <div
              ref={highlightBackdropRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-[14px] leading-[1.55] select-none"
              style={{ color: 'transparent' }}
            >
              {highlightedSegments.map((seg, idx) =>
                seg.kind === 'link' ? (
                  <mark
                    key={idx}
                    className="rounded-[4px] border-b-[1.5px] bg-transparent px-0 text-transparent"
                    style={{
                      background: seg.link?.isLocal
                        ? 'rgba(16, 185, 129, 0.14)'
                        : 'rgba(37, 99, 235, 0.12)',
                      borderColor: seg.link?.isLocal
                        ? 'rgba(5, 150, 105, 0.55)'
                        : 'rgba(37, 99, 235, 0.55)',
                    }}
                  >
                    {seg.value}
                  </mark>
                ) : (
                  <span key={idx}>{seg.value}</span>
                ),
              )}
              {text.endsWith('\n') ? '\n' : ''}
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={text}
            readOnly={submitting}
            onScroll={(e) => {
              if (highlightBackdropRef.current) {
                highlightBackdropRef.current.scrollTop = e.currentTarget.scrollTop
              }
            }}
            onChange={(e) => {
              const val = e.target.value
              setText(val)
              if (val === '/') {
                setOpenMenu('plus')
              } else if (openMenu === 'plus' && text === '/' && val !== '/') {
                setOpenMenu('none')
              }
            }}
            onCompositionEnd={() => {
              compositionEndAtRef.current = Date.now()
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (dictating && e.key === 'Escape') {
                e.preventDefault()
                void cancelDictation()
                return
              }
              if (dictating && e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void finishDictation()
                return
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                // Guard WKWebView/Safari IME double-Enter right after compositionend
                if (Date.now() - compositionEndAtRef.current < 65) return
                e.preventDefault()
                submit()
              } else if (e.key === 'Tab' && e.shiftKey) {
                e.preventDefault()
                cyclePermissionMode()
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'u') {
                e.preventDefault()
                fileInputRef.current?.click()
              } else if (e.altKey && e.key.toLowerCase() === 'e') {
                e.preventDefault()
                cycleEffort()
              } else if (e.key === 'ArrowUp' && !text && queuedPrompts.length > 0 && onRemoveQueuedPrompt) {
                e.preventDefault()
                const lastQueued = queuedPrompts[queuedPrompts.length - 1]
                if (lastQueued) {
                  setText(lastQueued.text)
                  onRemoveQueuedPrompt(lastQueued.id)
                }
              }
            }}
            placeholder={placeholder || t('描述一个任务，或输入 / 快捷插入工作流…', 'Describe a task, or type / for quick starters…')}
            rows={variant === 'hero' ? 3 : 2}
            className="relative z-[1] w-full resize-none bg-transparent text-[14px] leading-[1.55] outline-none"
            style={{ color: 'var(--text-primary)' }}
          />
        </div>

        {/* Bottom Control Row */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-0.5">
          {/* Left Controls: + Quick Actions & Agent-Mapped Permission Mode Pill (Portal-backed) */}
          <div className="flex items-center gap-1">
            <button
              ref={plusTriggerRef}
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'plus' ? 'none' : 'plus'))}
              aria-expanded={presetMenuOpen}
              aria-haspopup="menu"
              title={`${t('添加附件或插入指令', 'Add attachments or insert a prompt')} (+ / ${formatShortcut('mod+u')})`}
              className="flex h-[28px] w-[28px] items-center justify-center rounded-[8px] transition hover:bg-[var(--bg-hover)]"
              style={{
                background: presetMenuOpen ? 'var(--bg-selected)' : undefined,
                color: 'var(--icon-default)',
              }}
            >
              <Plus size={15.5} />
            </button>

            <button
              ref={permTriggerRef}
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'perm' ? 'none' : 'perm'))}
              aria-expanded={permMenuOpen}
              aria-haspopup="menu"
              title={`${isEn ? permSpec.enGroupLabel : permSpec.groupLabel}: ${isEn ? currentPermOption.enDesc : currentPermOption.desc} (Shift+Tab)`}
              className="flex h-[28px] items-center gap-1.5 rounded-[8px] px-2 text-[12px] font-medium transition hover:brightness-95"
              style={{
                background:
                  permMenuOpen
                    ? 'var(--bg-selected)'
                    : currentPermOption.tier === 'full'
                      ? 'var(--fox-soft)'
                      : currentPermOption.tier === 'readonly'
                        ? 'var(--success-soft)'
                        : 'var(--warning-soft)',
                color:
                  currentPermOption.tier === 'full'
                    ? 'var(--fox-ink)'
                    : currentPermOption.tier === 'readonly'
                      ? 'var(--success)'
                      : 'var(--warning)',
              }}
            >
              <PermIcon size={13} style={{ color: permTone }} />
              <span className="sr-only @[440px]:not-sr-only">{isEn ? currentPermOption.enLabel : currentPermOption.label}</span>
            </button>
          </div>

          {/* Model, effort and contextual send controls */}
          <div className="flex items-center gap-1.5">
            <AgentModelPicker
              agents={agents}
              selectedAgentId={selectedAgentId}
              selectedModelId={selectedModelId}
              selectedEffort={selectedEffort}
              placement={pickerPlacement}
              onSelectAgentModel={onSelectAgentModel}
              onChangeEffort={onChangeEffort}
              onRefreshAgents={onRefreshAgents}
              providerHostId={hostId}
              onInstallAgent={onInstallAgent}
              onUpdateAgent={onUpdateAgent}
              onCancelAgentJob={onCancelAgentJob}
              onCopyInstallCmd={onCopyInstallCmd}
            />

            {/* Official OAuth Fast Mode Toggle for Claude Code & Codex */}
            {supportsFastMode && onChangeFastMode && (() => {
              const disabled = isRelayRoute || Boolean(warning)
              const isCooldown = fastMode && fastModeState === 'cooldown'
              const isActive = fastMode && !isRelayRoute
              const tip = isRelayRoute
                ? t('第三方中转不支持官方快速模式（仅官方 OAuth 账号可用）', 'Fast mode is available on official OAuth accounts only')
                : isCooldown
                  ? t('快速模式处于限流冷却期，恢复后自动重新生效', 'Fast mode is in rate-limit cooldown and will resume automatically')
                  : fastModeDisabledReason && fastMode
                    ? t(`快速模式未生效：${fastModeDisabledReason}`, `Fast mode unavailable: ${fastModeDisabledReason}`)
                    : selectedAgentId === 'codex'
                      ? t('Codex 官方快速模式（serviceTier="fast"，优先算力低延迟，按加速倍率计入额度）', 'Codex Fast Mode (serviceTier="fast", lower latency at higher quota rate)')
                      : t('Claude Code 官方快速模式（ACP fast 开关，最高 2.5x 吐字速度，计入 Extra Usage 额度）', 'Claude Code Fast Mode (ACP fast toggle, bills Extra Usage credits)')
              return (
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={isActive}
                  onClick={() => onChangeFastMode(!fastMode)}
                  title={tip}
                  className="flex h-[28px] shrink-0 items-center gap-1 rounded-[8px] border px-2 text-[11.5px] font-medium transition hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    background: isCooldown
                      ? 'var(--warning-soft)'
                      : isActive
                        ? 'var(--fox-soft)'
                        : 'var(--bg-card-soft)',
                    borderColor: isCooldown
                      ? 'var(--warning)'
                      : isActive
                        ? 'var(--fox-border)'
                        : 'var(--border-default)',
                    color: isCooldown
                      ? 'var(--warning)'
                      : isActive
                        ? 'var(--fox-ink)'
                        : 'var(--text-secondary)',
                  }}
                >
                  <Zap size={12.5} />
                  <span className="hidden @[440px]:inline">
                    {isCooldown ? t('冷却', 'Cooling') : isActive ? t('快速 开', 'Fast On') : t('快速', 'Fast')}
                  </span>
                </button>
              )
            })()}

            {/* Visible Conversation Context Ring & Inspector Trigger */}
            {(() => {
              const ctxPct = telemetry?.contextPct ?? 0
              const circumference = 44
              const dashOffset = circumference - (circumference * Math.min(100, Math.max(ctxPct > 0 ? 4 : 0, ctxPct))) / 100
              const strokeColor = ctxPct >= 80 ? 'var(--fox)' : ctxPct > 0 ? 'var(--accent)' : 'var(--text-disabled)'
              return (
                <button
                  ref={ctxTriggerRef}
                  type="button"
                  onClick={() => setOpenMenu((m) => (m === 'context' ? 'none' : 'context'))}
                  aria-expanded={ctxMenuOpen}
                  aria-haspopup="dialog"
                  title={
                    telemetry && telemetry.totalTokens > 0
                      ? t(
                          `对话上下文 ${ctxPct}% (${formatCompactTokens(telemetry.totalTokens)} / ${formatCompactTokens(telemetry.contextWindow)}) · 点击管理或压缩`,
                          `Context ${ctxPct}% (${formatCompactTokens(telemetry.totalTokens)} / ${formatCompactTokens(telemetry.contextWindow)})`,
                        )
                      : t('查看对话上下文与 @ 快捷引用', 'Inspect conversation context & @ mentions')
                  }
                  className="flex h-[28px] shrink-0 items-center gap-1.5 rounded-[8px] border px-2 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    background: ctxMenuOpen ? 'var(--bg-selected)' : 'var(--bg-card-soft)',
                    borderColor: ctxPct >= 80 ? 'var(--fox-border)' : 'var(--border-default)',
                    color: ctxPct >= 80 ? 'var(--fox-ink)' : 'var(--text-secondary)',
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 18 18" className="shrink-0">
                    <circle cx="9" cy="9" r="7" fill="none" stroke="var(--border-default)" strokeWidth="2" />
                    <circle
                      cx="9"
                      cy="9"
                      r="7"
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth="2"
                      strokeDasharray={circumference}
                      strokeDashoffset={dashOffset}
                      strokeLinecap="round"
                      transform="rotate(-90 9 9)"
                    />
                  </svg>
                  <span className="tabular hidden @[480px]:inline">
                    {telemetry && telemetry.totalTokens > 0 ? `${ctxPct}%` : t('上下文', 'Context')}
                  </span>
                </button>
              )
            })()}

            {/* Voice Controls: Strictly mutually exclusive — Regular Mic auto-sends once & stops; Sky stays continuously listening */}
            {!skyOpen && (
              <button
                type="button"
                disabled={submitting || Boolean(warning)}
                onClick={() => {
                  if (dictating) void finishDictation()
                  else void startDictation()
                }}
                aria-pressed={dictating}
                title={
                  dictating
                    ? t('立即发送并关闭麦克风 (Alt+V / Enter)', 'Send now & stop mic (Alt+V / Enter)')
                    : t('单次语音发送：说完停顿即自动发送并关麦 (Alt+V)', 'One-shot voice send: auto-sends on pause (Alt+V)')
                }
                className="flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-[8px] transition hover:bg-[var(--bg-hover)] disabled:opacity-45"
                style={{
                  background: dictating ? 'var(--accent-soft)' : undefined,
                  color: dictating ? 'var(--accent)' : 'var(--icon-default)',
                }}
              >
                <Mic size={14.5} className={dictating ? 'animate-pulse' : undefined} />
              </button>
            )}

            <button
              type="button"
              disabled={submitting || Boolean(warning)}
              onClick={() => {
                if (skyOpen) setSkyOpen(false)
                else void openSkyDrive()
              }}
              aria-pressed={skyOpen}
              title={
                skyOpen
                  ? t('Sky 持续监听中 · 点击关闭免提语音对话', 'Sky listening continuously · click to end')
                  : t('Sky 连续语音对话 — 点一下持续低功耗监听、自动发消息并语音播报回复 (Alt+Shift+V)', 'Sky Continuous Voice — hands-free always-listening mode (Alt+Shift+V)')
              }
              className="flex h-[28px] shrink-0 items-center justify-center gap-1 rounded-[8px] border px-2 text-[11.5px] font-medium transition hover:brightness-95 disabled:opacity-45"
              style={{
                background: skyOpen
                  ? 'linear-gradient(135deg, rgba(14, 165, 233, 0.22), rgba(99, 102, 241, 0.22))'
                  : 'var(--bg-card-soft)',
                borderColor: skyOpen ? 'rgba(14, 165, 233, 0.55)' : 'var(--border-default)',
                color: skyOpen ? '#0284c7' : 'var(--text-secondary)',
              }}
            >
              {skyOpen ? (
                <span className="h-1.5 w-1.5 rounded-full bg-sky-500 animate-pulse" />
              ) : (
                <AudioLines size={13.5} style={{ color: 'var(--accent)' }} />
              )}
              <span className={skyOpen ? 'inline' : 'hidden @[520px]:inline'}>
                {skyOpen ? t('Sky 监听中', 'Sky On') : 'Sky'}
              </span>
            </button>

            <button
              type="button"
              disabled={!canSend}
              onClick={submit}
              title={
                running
                  ? supportsLiveSteer
                    ? t('实时引导插入当前回合 (Enter)', 'Steer live turn (Enter)')
                    : t('加入下一轮待发队列 (Enter)', 'Queue next prompt (Enter)')
                  : t('发送指令 (Enter)', 'Send (Enter)')
              }
              className={`ml-0.5 flex h-[30px] shrink-0 items-center justify-center gap-1 rounded-full text-[12px] font-semibold transition ${
                running ? 'px-2.5' : 'w-[30px]'
              }`}
              style={{
                background: submitting
                  ? 'var(--bg-subtle)'
                  : canSend
                    ? running && supportsLiveSteer
                      ? 'var(--accent)'
                      : 'var(--send)'
                    : 'var(--bg-subtle)',
                color: submitting ? 'var(--text-secondary)' : canSend ? '#ffffff' : 'var(--text-disabled)',
                cursor: canSend ? 'pointer' : 'default',
              }}
            >
              {submitting ? (
                <Loader2 size={14} className="animate-spin" />
              ) : running ? (
                supportsLiveSteer ? (
                  <>
                    <span className="hidden @[440px]:inline">{t('引导', 'Steer')}</span>
                    <CornerDownRight size={13.5} />
                  </>
                ) : (
                  <>
                    <span className="hidden @[440px]:inline">{t('排队', 'Queue')}</span>
                    <Plus size={13.5} />
                  </>
                )
              ) : (
                <ArrowUp size={15.5} strokeWidth={2.3} />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Viewport-Safe Portal Popovers for + Menu & Permission Menu */}
      {presetMenuOpen &&
        createPortal(
          <div ref={popoverRef} style={menuStyle} className="ks-picker-popover overflow-auto p-1.5">
            <AttachmentActions
              key={hostId}
              hostId={hostId}
              attachments={attachments}
              busy={uploading || submitting}
              writable={!remote || permissionCeiling !== 'readonly'}
              onUpload={() => {
                setOpenMenu('none')
                fileInputRef.current?.click()
              }}
              onChoose={(file) => {
                setAttachments((prev) => [...prev, file])
                setOpenMenu('none')
                textareaRef.current?.focus()
              }}
            />
            {onPickProjectFolder && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu('none')
                    onPickProjectFolder()
                  }}
                  className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <FolderPlus size={14} style={{ color: 'var(--accent)' }} />
                  <span>{t('打开项目文件夹…', 'Open project folder…')}</span>
                </button>
                <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
              </>
            )}
            <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
              <span>{t('常用工作流指令', 'Quick Starters')}</span>
              <span className="font-mono-code text-[10px]">/</span>
            </div>
            <div className="space-y-0.5">
              {WORKBENCH_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setText((draft) => {
                      const clean = draft === '/' ? '' : draft
                      return [clean, t(p.prompt, p.enPrompt)].filter(Boolean).join('\n')
                    })
                    setOpenMenu('none')
                    textareaRef.current?.focus()
                  }}
                  className="flex w-full flex-col rounded-[8px] px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <span className="flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    <p.icon size={12.5} style={{ color: 'var(--text-tertiary)' }} />
                    <span>{t(p.label, p.enLabel)}</span>
                  </span>
                  <span className="truncate pl-4 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t(p.hint, p.enHint)}
                  </span>
                </button>
              ))}
            </div>
          </div>,
          document.body,
        )}

      {ctxMenuOpen &&
        createPortal(
          <div ref={popoverRef} style={menuStyle} className="ks-picker-popover overflow-auto p-3 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Layers size={13.5} style={{ color: 'var(--accent)' }} />
                <span>{t('对话上下文构成与管理', 'Conversation Context Breakdown')}</span>
              </div>
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{ background: 'var(--success-soft)', color: 'var(--success)' }}
              >
                {telemetry && telemetry.turnCount > 0
                  ? t(`当前 ${telemetry.turnCount} 轮`, `${telemetry.turnCount} turns`)
                  : t('自动继承就绪', 'Auto handoff ready')}
              </span>
            </div>

            <div className="mt-2.5">
              <div className="mb-1 flex items-center justify-between text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                <span>{telemetry?.contextReported ? t('上下文窗口（Agent 上报总计）', 'Context window (agent-reported)') : t('上下文窗口（估算）', 'Context window (estimated)')}</span>
                <span className="tabular font-mono-code font-medium" style={{ color: 'var(--text-primary)' }}>
                  {formatCompactTokens(telemetry?.totalTokens ?? 0)} / {formatCompactTokens(telemetry?.contextWindow ?? 128000)} ({telemetry?.contextPct ?? 0}%)
                </span>
              </div>
              {telemetry?.breakdown && telemetry.breakdown.length > 0 ? (
                <div className="flex h-2 w-full gap-px overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                  {telemetry.breakdown.filter((c) => c.tokens > 0).map((cat) => (
                    <div
                      key={cat.id}
                      style={{ flexGrow: cat.tokens, flexBasis: 0, background: cat.color }}
                      title={`${isEn ? cat.enLabel : cat.label}: ${formatCompactTokens(cat.tokens)}`}
                    />
                  ))}
                </div>
              ) : (
                <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${Math.max(telemetry && telemetry.totalTokens > 0 ? 4 : 0, telemetry?.contextPct ?? 0)}%`,
                      background:
                        (telemetry?.contextPct ?? 0) >= 80
                          ? 'var(--fox)'
                          : 'linear-gradient(90deg, var(--accent), var(--fox))',
                    }}
                  />
                </div>
              )}
            </div>

            {/* Expandable 6-Category Breakdown */}
            {telemetry?.breakdown && telemetry.breakdown.length > 0 && (() => {
              const denom = Math.max(1, telemetry.breakdown.reduce((sum, c) => sum + c.tokens, 0))
              return (
                <div className="mt-2.5 overflow-hidden rounded-[9px] border" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                  {telemetry.breakdown.map((cat) => {
                    const expanded = openCtxCat === cat.id
                    const pctShare = Math.round((cat.tokens / denom) * 100)
                    const hasDetail = cat.items.length > 0
                    return (
                      <div key={cat.id} className="border-b last:border-b-0" style={{ borderColor: 'var(--border-subtle)' }}>
                        <button
                          type="button"
                          disabled={!hasDetail}
                          onClick={() => hasDetail && setOpenCtxCat(expanded ? null : cat.id)}
                          aria-expanded={hasDetail ? expanded : undefined}
                          className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11.5px] transition hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:hover:bg-transparent"
                        >
                          <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: cat.color }} />
                          <span className="min-w-0 flex-1 truncate">
                            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{isEn ? cat.enLabel : cat.label}</span>
                            <span className="ml-1.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{isEn ? cat.enSummary : cat.summary}</span>
                          </span>
                          <span className="font-mono-code shrink-0 text-[11px] tabular" style={{ color: 'var(--text-primary)' }}>{formatCompactTokens(cat.tokens)}</span>
                          <span className="font-mono-code w-7 shrink-0 text-right text-[10.5px] tabular" style={{ color: 'var(--text-tertiary)' }}>{pctShare}%</span>
                          {hasDetail && (expanded ? <ChevronDown size={11} style={{ color: 'var(--text-tertiary)' }} /> : <ChevronRight size={11} style={{ color: 'var(--text-tertiary)' }} />)}
                        </button>
                        {expanded && hasDetail && (
                          <div className="space-y-1 border-t px-3 py-1.5 pl-6 text-[11px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
                            {cat.items.map((item, idx) => (
                              <div key={idx} className="flex items-center justify-between gap-2">
                                <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-secondary)' }} title={isEn && item.enLabel ? item.enLabel : item.label}>
                                  {isEn && item.enLabel ? item.enLabel : item.label}
                                </span>
                                <span className="font-mono-code shrink-0 tabular" style={{ color: 'var(--text-primary)' }}>
                                  {formatCompactTokens(item.tokens)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })()}

            <div className="mt-2 flex items-center justify-between rounded-[8px] px-2.5 py-1.5 text-[11px]" style={{ background: 'var(--bg-card-soft)' }}>
              <span style={{ color: 'var(--text-secondary)' }}>
                {projectName || t('默认工作区', 'Default')} · {telemetry?.tokensReported ? t('累计输入/输出', 'Total in/out') : t('估算输入/输出', 'Est. in/out')}
              </span>
              <span className="tabular font-mono-code" style={{ color: 'var(--text-primary)' }}>
                {formatCompactTokens(telemetry?.inputTokens ?? 0)} / {formatCompactTokens(telemetry?.outputTokens ?? 0)}
              </span>
            </div>

            {/* Quick @ Context Chips */}
            <div className="mt-2.5">
              <div className="mb-1.5 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                {t('快捷注入上下文', 'Quick Context Mentions')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: '@ Git 改动', snippet: '请结合当前项目的 `git status` 和 `git diff` 上下文：' },
                  { label: '@ 项目结构', snippet: '请先参考当前项目的目录结构与核心入口文件：' },
                  { label: '@ 最近报错', snippet: '请结合刚才终端或运行日志中的报错信息继续定位：' },
                ].map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => {
                      setText((prev) => [prev.trim(), item.snippet].filter(Boolean).join('\n'))
                      setOpenMenu('none')
                      textareaRef.current?.focus()
                    }}
                    className="rounded-[7px] border px-2 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {onCompactContext && (
              <div className="mt-2.5 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <button
                  type="button"
                  disabled={running || compacting || (telemetry?.turnCount ?? 0) < 2}
                  onClick={() => {
                    setOpenMenu('none')
                    void onCompactContext()
                  }}
                  className="flex w-full items-center justify-center gap-1.5 rounded-[8px] px-3 py-1.5 text-[12px] font-semibold text-white transition hover:brightness-95 disabled:opacity-45"
                  style={{ background: 'var(--fox)' }}
                >
                  {compacting ? <Loader2 size={13} className="animate-spin" /> : <Minimize2 size={13} />}
                  <span>{compacting ? t('正在压缩上下文…', 'Compacting…') : t('/compact 压缩历史（保留原文可查）', '/compact History (preserves archive)')}</span>
                </button>
              </div>
            )}

            {sessionId && onCopyText && (
              <div className="mt-2.5 flex items-center justify-between gap-2 border-t pt-2 text-[11px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
                <span className="font-mono-code truncate" title={`${sessionId}${remoteSessionId ? ` · ${remoteSessionId}` : ''}`}>
                  ID: {sessionId.slice(0, 12)}{remoteSessionId ? ` · CLI: ${remoteSessionId.slice(0, 8)}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => onCopyText(remoteSessionId ? `sessionId=${sessionId} cliSessionId=${remoteSessionId}` : sessionId, t('会话 ID', 'Session ID'))}
                  className="inline-flex shrink-0 items-center gap-1 font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  <Copy size={11} />
                  <span>{t('复制 ID', 'Copy ID')}</span>
                </button>
              </div>
            )}
          </div>,
          document.body,
        )}

      {quotaMenuOpen && agentQuota &&
        createPortal(
          <div ref={popoverRef} style={menuStyle} className="ks-picker-popover overflow-auto p-3 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                {isRelayRoute
                  ? t('当前走第三方中转通道', 'Custom relay active')
                  : t(`${(isEn && agentQuota.enName) || agentQuota.name} 官方订阅额度`, `${(isEn && agentQuota.enName) || agentQuota.name} Official Quota`)}
              </span>
              {agentQuota.planLabel && (
                <span className="rounded-full px-2 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                  {agentQuota.planLabel}
                </span>
              )}
            </div>

            {isRelayRoute ? (
              <p className="mt-2 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {t(
                  `当前请求走「${agentQuota.activeRelay?.host || '自定义中转'}」，按中转余额计费，不消耗官方订阅窗口。`,
                  `Traffic routes through "${agentQuota.activeRelay?.host || 'custom relay'}". Official subscription windows are not consumed.`,
                )}
              </p>
            ) : (
              <div className="mt-2.5 space-y-2.5">
                {agentQuota.windows.slice(0, 4).map((w) => {
                  const left = Math.max(0, Math.min(100, Math.round(w.remainingPercent ?? 100 - (w.usedPercent ?? 0))))
                  const barColor = left <= 5 ? 'var(--danger)' : left <= 25 ? 'var(--warning)' : 'var(--success)'
                  const resetMs = w.resetsAt ? Date.parse(w.resetsAt) - Date.now() : NaN
                  const resetMins = Number.isFinite(resetMs) ? Math.max(1, Math.round(resetMs / 60_000)) : null
                  const resetLabel = resetMins === null
                    ? t('尚未开始计时', 'Not started yet')
                    : resetMins >= 1440
                      ? t(`${Math.floor(resetMins / 1440)} 天 ${Math.floor((resetMins % 1440) / 60)} 小时后恢复`, `Resets in ${Math.floor(resetMins / 1440)}d ${Math.floor((resetMins % 1440) / 60)}h`)
                      : resetMins >= 60
                        ? t(`${Math.floor(resetMins / 60)} 小时 ${resetMins % 60} 分后恢复`, `Resets in ${Math.floor(resetMins / 60)}h ${resetMins % 60}m`)
                        : t(`${resetMins} 分钟后恢复`, `Resets in ${resetMins}m`)
                  return (
                    <div key={w.id}>
                      <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
                        <span style={{ color: 'var(--text-secondary)' }}>{(isEn && w.enLabel) || w.label}</span>
                        <span className="font-mono-code font-medium tabular" style={{ color: left <= 5 ? 'var(--danger)' : 'var(--text-primary)' }}>
                          {t(`剩 ${left}%`, `${left}% left`)}
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                        <div className="h-full rounded-full" style={{ width: `${left}%`, background: barColor }} />
                      </div>
                      <div className="mt-0.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{resetLabel}</div>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="mt-2.5 flex items-center justify-between gap-2 border-t pt-2 text-[11px]" style={{ borderColor: 'var(--border-subtle)' }}>
              {onOpenAgentSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu('none')
                    onOpenAgentSettings(hostId, selectedAgentId)
                  }}
                  className="hover:underline"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('切换供应商 / 账号', 'Providers & account')}
                </button>
              )}
              {onOpenUsage && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu('none')
                    onOpenUsage()
                  }}
                  className="ml-auto font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  {t('查看完整用量 →', 'Full usage →')}
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}

      {permMenuOpen &&
        createPortal(
          <div ref={popoverRef} style={menuStyle} className="ks-picker-popover overflow-auto p-1.5">
            <div className="flex items-center justify-between px-2.5 py-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <AgentMark agentId={selectedAgentId} size={12} />
                <span>{isEn ? permSpec.enGroupLabel : permSpec.groupLabel}</span>
              </span>
              <span className="font-mono-code text-[10px]">Shift+Tab</span>
            </div>
            {allowedModes.map((m) => {
              const { icon: Icon, tone } = tierIconAndTone(m.tier)
              const active = m.id === currentPermOption.id
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    onChangePermissionMode(m.tier, m.id)
                    setOpenMenu('none')
                    textareaRef.current?.focus()
                  }}
                  className="flex w-full items-start gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                  style={{ background: active ? 'var(--bg-selected)' : undefined }}
                >
                  <Icon size={14} className="mt-0.5 shrink-0" style={{ color: tone }} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        {isEn ? m.enLabel : m.label}
                      </span>
                      <span
                        className="font-mono-code shrink-0 rounded px-1.5 py-0.2 text-[10px]"
                        style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                      >
                        {m.badge}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug" style={{ color: 'var(--text-tertiary)' }}>
                      {isEn ? m.enDesc : m.desc}
                    </div>
                  </div>
                  {active && <Check size={13} className="mt-0.5 shrink-0" style={{ color: 'var(--control-on)' }} />}
                </button>
              )
            })}
          </div>,
          document.body,
        )}

      {/* Bottom Tray Strip: host + project folder selector on left, mode pill on right */}
      {(footerLeft || footerRight) && (
        <div className="relative flex min-h-[36px] flex-wrap items-center justify-between gap-2 px-3 py-1 text-[12px]">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">{footerLeft}</div>
          {footerRight && <div className="contents">{footerRight}</div>}
        </div>
      )}
    </div>
      {variant === 'hero' && (
        <div
          className={`mt-3.5 grid grid-cols-2 gap-2 transition-opacity duration-150 @[580px]:grid-cols-4 ${
            text || hasAttachments ? 'pointer-events-none opacity-35' : 'opacity-100'
          }`}
        >
          {STARTER_PRESETS.map((p) => (
            <button
              type="button"
              key={p.id}
              tabIndex={text || hasAttachments ? -1 : 0}
              title={t(p.hint, p.enHint)}
              className="hs-card hs-card-interactive group flex items-center gap-2.5 px-3 py-2.5 text-left"
              onClick={() => {
                setText(t(p.prompt, p.enPrompt))
                textareaRef.current?.focus()
              }}
            >
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] transition group-hover:bg-[var(--fox-soft)] group-hover:text-[var(--fox-ink)]"
                style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
              >
                <p.icon size={13.5} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t(p.label, p.enLabel)}
                </span>
                <span className="block truncate text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t(p.hint, p.enHint)}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      <VoiceSkyOverlay
        open={skyOpen}
        initialMinimized={skyHandoffInit?.minimized ?? true}
        initialVoiceOutput={skyHandoffInit?.voiceOutputEnabled ?? true}
        agentId={selectedAgentId}
        agentName={currentAgent?.name || 'Agent'}
        running={running}
        awaitingApproval={awaitingApproval}
        currentStepLabel={plan?.entries.find((e) => e.status === 'in_progress')?.content ?? null}
        latestReply={latestReply}
        onSendVoicePrompt={sendSkyVoicePrompt}
        onCancelTurn={onCancel}
        onClose={() => setSkyOpen(false)}
      />
    </>
  )
}
