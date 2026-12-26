import { GitBranchPicker } from '../components/GitBranchPicker'
import type { SendPrompt } from '../lib/execution'
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpLeft,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  Link2,
  Workflow,
  Folder,
  Monitor,
  Paperclip,
  Play,
  LayoutGrid,
  Layers,
  Loader2,
  PanelRightOpen,
  Send,
  ShieldAlert,
  Table,
  X,
  Clock,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, useLayoutEffect } from 'react'
import { coverImageSrc, exportDatasetFull, openExternalUrl, rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { formatCount, getPlatformVisual } from '../lib/platform-meta'
import type {
  AcpAgentInfo,
  AcpCompactionEntry,
  AcpEntry,
  AcpPermissionMode,
  AcpSessionDetail,
  AcpSessionSummary,
  CollectedDataset,
  DashboardSnapshotResponse,
  PromptAttachment,
  WorkbenchProject,
} from '../types'
import { AgentLiveDock } from '../components/AgentLiveDock'
import { BackgroundTasks } from '../components/BackgroundTasks'
import { AgentQuestionCard } from '../components/AgentQuestionCard'
import { ArtifactCard, ChatImage, ChatPreviewDialog } from '../components/SessionPreviews'
import { indexTurnArtifacts, publishedFile, type ChatArtifact } from '../lib/session-artifacts'
import type { SidePanelTab } from '../components/SidePanel'
import { AgentMark } from '../components/AgentMark'
import { getModelEffortInfo } from '../components/AgentModelPicker'
import {
  attachmentTarget,
  extractPreviewableFilesFromText,
  isDeliverableArtifactReference,
  isImageFile,
  isPreviewableFileReference,
  resolveChatFileTarget,
  uniqueFileTargets,
} from '../lib/file-preview-utils'
import { groupSteps, summarizeTools, unwrapShellCommand } from '../lib/step-format'
import { PlanBar, ThinkingBars, ThoughtText, ToolGroup } from '../components/TurnSteps'
import { extractLinksFromText, splitTextWithLinks } from '../lib/link-utils'
import { tokenizeInlineMarkdown, type InlineMarkdownNode } from '../lib/markdown-inline'
import { parseQuotedUserMessage } from '../lib/selection-quote'
import {
  formatCompactTokens,
  formatDurationCompact,
  type SessionTelemetrySnapshot,
} from '../lib/session-telemetry'
import { runnableCommand } from '../lib/runnable-command'
import { stripBotActionTags, stripBotContextHeader } from '../lib/bot-text'
import { HsocialComposer } from '../components/HsocialComposer'
import { draftKey } from '../lib/composer-drafts'

export interface DelegateSubAgentPayload {
  parentSessionId: string
  agentId: string
  modelId: string
  effort: string | null
  title?: string
  delegateRole?: string
  prompt: string
  copies: number
}

interface SessionViewProps {
  session: AcpSessionDetail
  artifacts: ChatArtifact[]
  allSessions?: AcpSessionSummary[]
  runningSessionIds?: Set<string>
  agents: AcpAgentInfo[]
  selectedAgentId: string
  selectedModelId: string
  selectedEffort: string | null
  permissionMode: AcpPermissionMode
  agentPermissionMode?: string | null
  running: boolean
  draftPrompt?: string
  onConsumeDraftPrompt?: () => void
  snapshot: DashboardSnapshotResponse | null
  onSelectSession?: (sessionId: string) => void
  onDelegateSubAgent?: (payload: DelegateSubAgentPayload) => Promise<void>
  onReportToParentSession?: (parentSessionId: string, summaryText: string) => Promise<void>
  onSelectAgentModel: (agentId: string, modelId: string, effort?: string | null) => void
  onChangeEffort: (effort: string | null) => void
  onChangeFastMode?: (fastMode: boolean) => void
  onChangePermissionMode: (mode: AcpPermissionMode, nativeModeId?: string) => void
  onOpenUsage?: () => void
  onOpenAgentSettings?: (hostId: string, agentId: string) => void
  onSendPrompt: SendPrompt
  executionHostId: string
  executionHostName: string
  permissionCeiling: AcpPermissionMode
  executionOffline?: boolean
  deniedFolder?: WorkbenchProject['deniedFolder']
  onCancelPrompt: () => void
  /** Open a side-panel tool (browser / computer / terminal) from the live dock. */
  onOpenPanel?: (tab: SidePanelTab, opts?: { focusAgent?: boolean }) => void
  onRemoveQueuedPrompt?: (queueId?: string) => void
  onRespondPermission: (permissionId: string, decision: 'allow_once' | 'allow_always' | 'reject') => void
  onAnswerQuestion?: (questionId: string, action: 'accept' | 'decline' | 'cancel', answers?: Record<string, unknown>) => void
  onInspectDatasetInBoard: (datasetId: string) => void
  onOpenFullDataset?: (datasetId: string) => void
  onSelectItem?: (item: Record<string, unknown>, platformId: string) => void
  onPreviewFile?: (target: string) => void
  /** Runs a command from a reply in the workbench terminal. Absent where there is no local terminal. */
  onRunCommand?: (command: string) => Promise<boolean>
  onOpenTerminal?: (id: string) => void
  onRefreshAgents: (discoverModels?: boolean) => Promise<void> | void
  onInstallAgent?: (agentId: string) => void
  onUpdateAgent?: (agentId: string) => void
  onCancelAgentJob?: (agentId: string) => void
  onCopyInstallCmd: (cmd: string) => void
  onCopyText: (text: string, label: string) => void
  onCompactContext?: () => Promise<void> | void
  compacting?: boolean
  telemetry?: SessionTelemetrySnapshot | null
}

type ThoughtEntry = {
  id: string
  kind: 'thought'
  text: string
  at: string
  streaming?: boolean
  startedAt?: number
  durationMs?: number
}
type AssistantStepEntry = {
  id: string
  kind: 'assistant'
  text: string
  at: string
  streaming?: boolean
  startedAt?: number
  durationMs?: number
}
type ToolEntry = Extract<AcpEntry, { kind: 'tool' }>
type StepEntry = ThoughtEntry | ToolEntry | AssistantStepEntry
type SingleEntry =
  | {
      id: string
      kind: 'user' | 'assistant' | 'error'
      text: string
      at: string
      streaming?: boolean
      startedAt?: number
      durationMs?: number
      attachments?: PromptAttachment[]
      auto?: 'update' | 'background'
    }
  | Extract<AcpEntry, { kind: 'permission' }>
  | Extract<AcpEntry, { kind: 'question' }>

type ThreadBlock =
  | { kind: 'single'; entry: SingleEntry }
  | { kind: 'steps'; id: string; entries: StepEntry[]; turnFinished: boolean }

export type TurnPhase = 'idle' | 'thinking' | 'tool' | 'writing' | 'approval' | 'working'

/**
 * Turn phase derivation from the active turn's entries:
 * 1. Any pending permission in the active turn takes top priority (`approval`).
 * 2. Aggregates ALL concurrent running tools in the active turn (never early-exiting on a completed sibling tool).
 * 3. Checks active streaming thought / streaming assistant message cleanly.
 */
export function deriveTurnPhase(entries: AcpEntry[], running: boolean): TurnPhase {
  if (!running) return 'idle'
  // Find start of latest user turn (capped to last 64 entries for O(1) streaming perf)
  let turnStart = Math.max(0, entries.length - 64)
  for (let i = entries.length - 1; i >= turnStart; i--) {
    if (entries[i]?.kind === 'user') {
      turnStart = i + 1
      break
    }
  }
  if (turnStart >= entries.length) return 'thinking'

  let hasRunningTool = false
  let hasStreamingThought = false
  let hasStreamingAssistant = false
  for (let i = entries.length - 1; i >= turnStart; i--) {
    const entry = entries[i]
    if (!entry) continue
    if ((entry.kind === 'permission' || entry.kind === 'question') && entry.status === 'pending') return 'approval'
    if (entry.kind === 'tool' && entry.status === 'running') hasRunningTool = true
    if (entry.kind === 'thought' && entry.streaming === true) hasStreamingThought = true
    if (entry.kind === 'assistant' && entry.streaming === true) hasStreamingAssistant = true
  }
  if (hasRunningTool) return 'tool'
  if (hasStreamingAssistant) return 'writing'
  if (hasStreamingThought) return 'thinking'
  return 'working'
}

/**
 * Turn-aware entry grouping:
 * - Splits history into turns anchored by `user` messages.
 * - Within each turn, folds thoughts, tool executions, AND pre-final intermediate assistant notes
 *   (assistant text followed by later thoughts/tools in the same turn) into one collapsible Steps rail.
 * - Only the trailing post-step assistant response renders as the main final answer block.
 */
export function groupEntriesIntoBlocks(entries: AcpEntry[], running = false): ThreadBlock[] {
  const blocks: ThreadBlock[] = []

  // Split entries into turn slices (each starting at a `user` entry, or index 0)
  const turns: AcpEntry[][] = []
  let curTurn: AcpEntry[] = []
  for (const e of entries) {
    if (e.kind === 'compaction') continue
    if (e.kind === 'user' && curTurn.length > 0) {
      turns.push(curTurn)
      curTurn = [e]
    } else {
      curTurn.push(e)
    }
  }
  if (curTurn.length > 0) turns.push(curTurn)

  for (let tIdx = 0; tIdx < turns.length; tIdx++) {
    const turn = turns[tIdx]
    const isLatestTurn = tIdx === turns.length - 1
    const turnFinished = !(isLatestTurn && running)

    // Find the last non-user step (`thought` or `tool`) in this turn.
    // Any `assistant` entry that appears BEFORE a later `thought` or `tool` is intermediate
    // narration (not the final reply), so it folds into the steps rail cleanly!
    let lastWorkStepIdx = -1
    for (let i = turn.length - 1; i >= 0; i--) {
      if (turn[i].kind === 'thought' || turn[i].kind === 'tool') {
        lastWorkStepIdx = i
        break
      }
    }

    let pendingSteps: StepEntry[] = []
    const flushSteps = () => {
      if (pendingSteps.length > 0) {
        blocks.push({
          kind: 'steps',
          id: pendingSteps[0].id,
          entries: pendingSteps,
          turnFinished,
        })
        pendingSteps = []
      }
    }

    for (let i = 0; i < turn.length; i++) {
      const entry = turn[i]
      if (entry.kind === 'thought') {
        pendingSteps.push(entry as ThoughtEntry)
      } else if (entry.kind === 'tool') {
        pendingSteps.push(entry)
      } else if (entry.kind === 'assistant' && i < lastWorkStepIdx) {
        // Pre-final narration before later thought/tool steps stays inside the process rail!
        pendingSteps.push(entry as AssistantStepEntry)
      } else if (entry.kind === 'permission' || entry.kind === 'question') {
        flushSteps()
        blocks.push({ kind: 'single', entry })
      } else {
        flushSteps()
        blocks.push({
          kind: 'single',
          entry: entry as SingleEntry,
        })
      }
    }
    flushSteps()
  }

  return blocks
}

function handleExternalLinkClick(e: ReactMouseEvent<HTMLAnchorElement>, href: string) {
  e.preventDefault()
  const sel = window.getSelection()
  if (e.detail && sel?.rangeCount && !sel.isCollapsed && sel.getRangeAt(0).intersectsNode(e.currentTarget)) return
  void openExternalUrl(href)
}

export function ExternalLinkText({ text, linkColor = 'var(--send)' }: { text: string; linkColor?: string }) {
  const { t } = useDesktopI18n()
  const segments = useMemo(() => splitTextWithLinks(text), [text])
  if (!text) return null
  if (segments.length === 1 && segments[0].kind === 'text') return <>{text}</>
  return (
    <>
      {segments.map((seg, idx) =>
        seg.kind === 'link' && seg.link ? (
          <a
            key={idx}
            href={seg.link.url}
            target="_blank"
            rel="noopener noreferrer"
            title={t(`在外部浏览器打开 ${seg.link.url}`, `Open ${seg.link.url} in external browser`)}
            onClick={(e) => handleExternalLinkClick(e, seg.link!.url)}
            className="cursor-pointer underline decoration-1 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
            style={{ color: linkColor }}
          >
            {seg.value}
            <ExternalLink size={11} aria-hidden="true" className="ml-0.5 inline-block align-[-1.5px] opacity-70" />
          </a>
        ) : (
          <span key={idx}>{seg.value}</span>
        ),
      )}
    </>
  )
}

function renderInlineNodes(
  nodes: InlineMarkdownNode[],
  onPreviewFile?: (target: string) => void,
  openExternalTitle?: (href: string) => string,
  keyPrefix = 'n',
): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`
    switch (node.kind) {
      case 'text':
        return <span key={key}>{node.value}</span>
      case 'code':
        if (onPreviewFile && isPreviewableFileReference(node.value)) {
          return (
            <button
              key={key}
              type="button"
              onClick={() => onPreviewFile(node.value)}
              title="点击预览文件"
              className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono-code text-[12px] font-medium transition hover:opacity-85"
              style={{
                background: 'var(--fox-soft)',
                color: 'var(--fox-ink)',
                boxShadow: '0 0 0 0.5px var(--border-default)',
              }}
            >
              <FileText size={11.5} className="shrink-0" />
              <span>{node.value}</span>
            </button>
          )
        }
        if (node.externalUrl) {
          const href = node.externalUrl
          return (
            <a
              key={key}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              title={openExternalTitle ? openExternalTitle(href) : href}
              onClick={(e) => handleExternalLinkClick(e, href)}
              className="hs-code-inline cursor-pointer underline decoration-current/45 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
            >
              {node.value}
              <ExternalLink size={11} aria-hidden="true" className="ml-1 inline-block align-[-1.5px] opacity-75" />
            </a>
          )
        }
        return (
          <code key={key} className="hs-code-inline">
            {node.value}
          </code>
        )
      case 'link':
        if (node.isFile) {
          if (onPreviewFile && isPreviewableFileReference(node.href)) {
            return (
              <button
                key={key}
                type="button"
                onClick={() => onPreviewFile(node.href)}
                title="点击预览文件"
                className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono-code text-[12px] font-medium transition hover:opacity-85"
                style={{
                  background: 'var(--fox-soft)',
                  color: 'var(--fox-ink)',
                  boxShadow: '0 0 0 0.5px var(--border-default)',
                }}
              >
                <FileText size={11.5} className="shrink-0" />
                <span>{node.label}</span>
              </button>
            )
          }
          return (
            <code key={key} className="hs-code-inline">
              {node.label}
            </code>
          )
        }
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            title={openExternalTitle ? openExternalTitle(node.href) : node.href}
            onClick={(e) => handleExternalLinkClick(e, node.href)}
            className="cursor-pointer underline decoration-1 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
            style={{ color: 'var(--send)' }}
          >
            {renderInlineNodes(node.children, undefined, openExternalTitle, `${key}-c`)}
            <ExternalLink size={11} aria-hidden="true" className="ml-0.5 inline-block align-[-1.5px] opacity-70" />
          </a>
        )
      case 'autolink':
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            title={openExternalTitle ? openExternalTitle(node.href) : node.href}
            onClick={(e) => handleExternalLinkClick(e, node.href)}
            className="cursor-pointer underline decoration-1 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
            style={{ color: 'var(--send)' }}
          >
            {node.display}
            <ExternalLink size={11} aria-hidden="true" className="ml-0.5 inline-block align-[-1.5px] opacity-70" />
          </a>
        )
      case 'strong':
        return (
          <strong key={key} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {renderInlineNodes(node.children, onPreviewFile, openExternalTitle, `${key}-b`)}
          </strong>
        )
      case 'del':
        return (
          <del key={key} className="opacity-65">
            {renderInlineNodes(node.children, onPreviewFile, openExternalTitle, `${key}-s`)}
          </del>
        )
      case 'em':
        return (
          <em key={key} className="italic">
            {renderInlineNodes(node.children, onPreviewFile, openExternalTitle, `${key}-i`)}
          </em>
        )
    }
  })
}

function renderInlineFormatting(
  line: string,
  depth = 0,
  onPreviewFile?: (target: string) => void,
  openExternalTitle?: (href: string) => string,
): ReactNode[] {
  if (!line) return []
  return renderInlineNodes(tokenizeInlineMarkdown(line, { depth }), onPreviewFile, openExternalTitle)
}

function parseMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false
  const cells = parseMarkdownTableRow(trimmed)
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

type ProseBlock =
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'blockquote'; alertType?: string; lines: string[] }
  | { kind: 'lines'; lines: string[] }

function splitProseBlocks(content: string): ProseBlock[] {
  const rawLines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: ProseBlock[] = []
  let lineBuf: string[] = []

  const flushLines = () => {
    if (lineBuf.length > 0) {
      blocks.push({ kind: 'lines', lines: lineBuf })
      lineBuf = []
    }
  }

  let i = 0
  while (i < rawLines.length) {
    const cur = rawLines[i]
    const next = rawLines[i + 1]
    if (
      cur &&
      next &&
      cur.includes('|') &&
      isMarkdownTableSeparator(next)
    ) {
      flushLines()
      const headers = parseMarkdownTableRow(cur)
      const rows: string[][] = []
      i += 2
      while (i < rawLines.length && rawLines[i].trim().includes('|')) {
        if (!isMarkdownTableSeparator(rawLines[i])) {
          rows.push(parseMarkdownTableRow(rawLines[i]))
        }
        i++
      }
      blocks.push({ kind: 'table', headers, rows })
      continue
    }

    if (/^\s*>\s?/.test(cur)) {
      flushLines()
      const qLines: string[] = []
      let alertType: string | undefined
      while (i < rawLines.length && /^\s*>\s?/.test(rawLines[i])) {
        const stripped = rawLines[i].replace(/^\s*>\s?/, '')
        const alertMatch = qLines.length === 0 ? stripped.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i) : null
        if (alertMatch) {
          alertType = alertMatch[1].toUpperCase()
          if (alertMatch[2].trim()) qLines.push(alertMatch[2].trim())
        } else {
          qLines.push(stripped)
        }
        i++
      }
      blocks.push({ kind: 'blockquote', alertType, lines: qLines })
      continue
    }

    lineBuf.push(cur)
    i++
  }
  flushLines()
  return blocks
}

const IS_WINDOWS = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)

function RunCommandButton({ command, onRun }: { command: string; onRun: (command: string) => Promise<boolean> }) {
  const { t } = useDesktopI18n()
  const [busy, setBusy] = useState(false)
  return (
    <button
      data-select-none
      type="button"
      disabled={busy}
      title={t(`在终端运行：\n${command}`, `Run in terminal:\n${command}`)}
      onClick={() => {
        setBusy(true)
        void onRun(command).finally(() => setBusy(false))
      }}
      className="flex items-center gap-1 rounded px-1.5 py-0.5 font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
      style={{ color: 'var(--fox-ink)' }}
    >
      <Play size={11} />
      <span>{t('运行', 'Run')}</span>
    </button>
  )
}

export function HsocialMarkdownProse({
  text,
  onCopy,
  onPreviewFile,
  onRunCommand,
}: {
  text: string
  onCopy?: (t: string) => void
  onPreviewFile?: (target: string) => void
  onRunCommand?: (command: string) => Promise<boolean>
}) {
  const { t } = useDesktopI18n()
  const openExternalTitle = (href: string) => t(`在外部浏览器打开 ${href}`, `Open ${href} in external browser`)
  const segments = useMemo(() => {
    const normalized = (text || '').replace(/\r\n/g, '\n')
    const out: Array<{ type: 'prose' | 'code'; lang?: string; content: string; closed?: boolean }> = []
    const regex = /^[ \t]*```([a-zA-Z0-9_+#.-]*)[ \t]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm
    let lastIdx = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(normalized)) !== null) {
      if (match.index > lastIdx) {
        out.push({ type: 'prose', content: normalized.slice(lastIdx, match.index) })
      }
      out.push({ type: 'code', lang: match[1] || 'text', content: match[2].replace(/\n$/, ''), closed: true })
      lastIdx = match.index + match[0].length
    }
    if (lastIdx < normalized.length) {
      const tail = normalized.slice(lastIdx)
      const unclosed = tail.match(/^([\s\S]*?)(?:^|\n)[ \t]*```([a-zA-Z0-9_+#.-]*)[ \t]*\n([\s\S]*)$/)
      if (unclosed) {
        if (unclosed[1]) {
          out.push({ type: 'prose', content: unclosed[1] })
        }
        out.push({ type: 'code', lang: unclosed[2] || 'text', content: unclosed[3].replace(/\n$/, '') })
      } else {
        out.push({ type: 'prose', content: tail })
      }
    }
    return out
  }, [text])

  return (
    <div data-select-text className="space-y-3 text-[13.8px] leading-[1.68]" style={{ color: 'var(--thread-ink)' }}>
      {segments.map((seg, sIdx) => {
        if (seg.type === 'code') {
          const command = onRunCommand && seg.closed ? runnableCommand(seg.lang, seg.content, IS_WINDOWS) : null
          return (
            <div
              key={sIdx}
              className="overflow-hidden rounded-[10px]"
              style={{ background: 'var(--bg-code-block)', border: '0.5px solid var(--border-subtle)' }}
            >
              <div
                data-select-none
                className="flex items-center justify-between border-b px-3 py-1.5 text-[11px]"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
              >
                <span className="mr-auto font-mono-code">{seg.lang}</span>
                {command && onRunCommand && <RunCommandButton command={command} onRun={onRunCommand} />}
                {onCopy && (
                  <button
                    data-select-none
                    type="button"
                    onClick={() => onCopy(seg.content)}
                    className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--bg-hover)]"
                  >
                    <Copy size={11} />
                    <span>复制</span>
                  </button>
                )}
              </div>
              <pre className="font-mono-code overflow-x-auto p-3 text-[12px] leading-[1.55]">
                <code>{seg.content}</code>
              </pre>
            </div>
          )
        }

        const proseBlocks = splitProseBlocks(seg.content)
        return (
          <div key={sIdx} className="space-y-2.5">
            {proseBlocks.map((b, bIdx) => {
              if (b.kind === 'table') {
                return (
                  <div
                    key={bIdx}
                    className="overflow-x-auto rounded-[10px]"
                    style={{
                      background: 'var(--bg-card)',
                      boxShadow: '0 0 0 0.5px var(--border-default)',
                    }}
                  >
                    <table className="w-full border-collapse text-left text-[12.5px]">
                      <thead>
                        <tr
                          className="border-b text-[11.5px]"
                          style={{
                            borderColor: 'var(--border-subtle)',
                            background: 'var(--bg-card-soft)',
                            color: 'var(--text-tertiary)',
                          }}
                        >
                          {b.headers.map((h, hIdx) => (
                            <th key={hIdx} className="px-3 py-2 font-semibold">
                              {renderInlineFormatting(h, 0, onPreviewFile, openExternalTitle)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                        {b.rows.map((row, rIdx) => (
                          <tr key={rIdx} className="transition hover:bg-[var(--bg-hover)]">
                            {b.headers.map((_, cIdx) => (
                              <td
                                key={cIdx}
                                className="px-3 py-2 align-top"
                                style={{ color: cIdx === 0 ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                              >
                                {renderInlineFormatting(row[cIdx] || '—', 0, onPreviewFile, openExternalTitle)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              }

              if (b.kind === 'blockquote') {
                const accentColor =
                  b.alertType === 'WARNING' || b.alertType === 'CAUTION'
                    ? '#d97706'
                    : b.alertType === 'TIP'
                      ? '#059669'
                      : 'var(--send)'
                return (
                  <blockquote
                    key={bIdx}
                    className="space-y-1 rounded-r-[8px] border-l-2 py-1.5 pr-3 pl-3 text-[13px]"
                    style={{
                      borderColor: accentColor,
                      background: 'var(--bg-card-soft)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {b.alertType && (
                      <div className="text-[11px] font-semibold tracking-wide uppercase" style={{ color: accentColor }}>
                        {b.alertType}
                      </div>
                    )}
                    {b.lines.map((ql, qIdx) =>
                      ql.trim() ? (
                        <div key={qIdx}>{renderInlineFormatting(ql, 0, onPreviewFile, openExternalTitle)}</div>
                      ) : (
                        <div key={qIdx} className="h-1" />
                      ),
                    )}
                  </blockquote>
                )
              }

              return (
                <div key={bIdx} className="space-y-1.5">
                  {b.lines.map((line, lIdx) => {
                    const trimmed = line.trim()
                    if (!trimmed) return <div key={lIdx} className="h-1" />
                    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
                      return (
                        <hr
                          key={lIdx}
                          className="my-2 border-0 border-t"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        />
                      )
                    }

                    const headingMatch = trimmed.match(/^(#{1,6})(?:\s+|(?=[^#\s]))(.+?)\s*#*$/)
                    if (headingMatch) {
                      const level = headingMatch[1].length
                      const titleContent = renderInlineFormatting(headingMatch[2], 0, onPreviewFile, openExternalTitle)
                      if (level <= 2) {
                        return (
                          <h3
                            key={lIdx}
                            className="pt-2.5 pb-0.5 text-[15.5px] font-semibold tracking-[-0.01em]"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {titleContent}
                          </h3>
                        )
                      }
                      if (level === 3) {
                        return (
                          <h4
                            key={lIdx}
                            className="pt-2 pb-0.5 text-[14.5px] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {titleContent}
                          </h4>
                        )
                      }
                      if (level === 4) {
                        return (
                          <h5
                            key={lIdx}
                            className="pt-1.5 text-[13.8px] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {titleContent}
                          </h5>
                        )
                      }
                      return (
                        <h6
                          key={lIdx}
                          className="pt-1 text-[13.2px] font-semibold"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {titleContent}
                        </h6>
                      )
                    }

                    const indentSpaces = line.replace(/\t/g, '  ').match(/^(\s*)/)?.[1].length ?? 0
                    const nestLevel = Math.min(4, Math.floor(indentSpaces / 2))

                    const taskMatch = trimmed.match(/^[-*•]\s+\[([ xX])\]\s+(.*)$/)
                    if (taskMatch) {
                      const checked = taskMatch[1].toLowerCase() === 'x'
                      return (
                        <div
                          key={lIdx}
                          className="flex items-start gap-2"
                          style={{ paddingLeft: `${nestLevel * 18 + 4}px` }}
                        >
                          <span
                            className="mt-[4px] inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] text-[10px] font-bold"
                            style={{
                              background: checked ? 'var(--send)' : 'transparent',
                              border: checked ? 'none' : '1px solid var(--border-default)',
                              color: checked ? '#fff' : 'transparent',
                            }}
                          >
                            ✓
                          </span>
                          <div className="min-w-0 flex-1">{renderInlineFormatting(taskMatch[2], 0, onPreviewFile, openExternalTitle)}</div>
                        </div>
                      )
                    }

                    if (/^[-*•]\s+/.test(trimmed)) {
                      return (
                        <div
                          key={lIdx}
                          className="flex items-start gap-2"
                          style={{ paddingLeft: `${nestLevel * 18 + 4}px` }}
                        >
                          <span
                            className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full"
                            style={
                              nestLevel === 0
                                ? { background: 'var(--text-tertiary)' }
                                : { border: '1px solid var(--text-tertiary)', background: 'transparent' }
                            }
                          />
                          <div className="min-w-0 flex-1">{renderInlineFormatting(trimmed.replace(/^[-*•]\s+/, ''), 0, onPreviewFile, openExternalTitle)}</div>
                        </div>
                      )
                    }

                    const numMatch = trimmed.match(/^(\d+)[.)]\s+(.*)$/)
                    if (numMatch) {
                      return (
                        <div
                          key={lIdx}
                          className="flex items-start gap-2"
                          style={{ paddingLeft: `${nestLevel * 18 + 2}px` }}
                        >
                          <span className="tabular shrink-0 font-medium" style={{ color: 'var(--text-tertiary)' }}>
                            {numMatch[1]}.
                          </span>
                          <div className="min-w-0 flex-1">{renderInlineFormatting(numMatch[2], 0, onPreviewFile, openExternalTitle)}</div>
                        </div>
                      )
                    }
                    return <p key={lIdx}>{renderInlineFormatting(trimmed, 0, onPreviewFile, openExternalTitle)}</p>
                  })}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}

function extractRowInfo(raw: Record<string, unknown>, fallbackPlatform: string, idx: number) {
  const st = (raw._structured && typeof raw._structured === 'object' ? raw._structured : null) as
    | {
        title?: string
        summary?: string
        authorName?: string | null
        platformId?: string
        url?: string | null
        cover?: string | null
        metrics?: Record<string, number | null>
      }
    | null

  const stats = (raw.stats && typeof raw.stats === 'object' ? raw.stats : {}) as Record<string, unknown>
  const authorObj = (raw.author && typeof raw.author === 'object' ? raw.author : null) as
    | { name?: string; nickname?: string }
    | null

  const title = String(
    st?.title ||
      raw.title ||
      raw.word ||
      raw.name ||
      raw.train_code ||
      raw.text ||
      `条目 #${idx + 1}`,
  )
  const author = String(st?.authorName || authorObj?.name || authorObj?.nickname || '—')
  const likes = Number(st?.metrics?.likes ?? stats.likes ?? 0)
  const comments = Number(st?.metrics?.comments ?? stats.comments ?? 0)
  const collects = Number(st?.metrics?.collects ?? stats.collects ?? 0)
  const heat = Number(st?.metrics?.heat ?? raw.hot ?? raw.heat ?? 0)
  const views = Number(st?.metrics?.views ?? stats.views ?? 0)
  const score = typeof raw._score === 'number' ? raw._score : null
  const url = typeof (st?.url || raw.url) === 'string' ? String(st?.url || raw.url) : null
  const cover =
    (typeof st?.cover === 'string' && st.cover) ||
    (typeof raw.cover === 'string' && raw.cover) ||
    null

  let metricText = '—'
  if (likes > 0 || comments > 0 || collects > 0) {
    const parts = []
    if (likes > 0) parts.push(`${formatCount(likes)} 赞`)
    if (comments > 0) parts.push(`${formatCount(comments)} 评`)
    if (collects > 0) parts.push(`${formatCount(collects)} 藏`)
    metricText = parts.join(' · ')
  } else if (heat > 0) {
    metricText = `热度 ${formatCount(heat)}`
  } else if (views > 0) {
    metricText = `${formatCount(views)} 播放`
  } else if (raw.member_count != null) {
    metricText = `${String(raw.member_count)} 成员`
  }

  return {
    rank: typeof raw._rank === 'number' ? raw._rank : idx + 1,
    platformId: st?.platformId || fallbackPlatform,
    title,
    author,
    metricText,
    score,
    url,
    cover,
  }
}

function InlineDatasetDeliveryCard({
  dataset,
  onInspect,
  onOpenFullDataset,
  onSelectItem,
}: {
  dataset: CollectedDataset
  onInspect: (datasetId: string) => void
  onOpenFullDataset?: (datasetId: string) => void
  onSelectItem?: (item: Record<string, unknown>, platformId: string) => void
}) {
  const [mode, setMode] = useState<'table' | 'cards'>('table')
  const vis = getPlatformVisual(dataset.platformId)
  const summary = dataset.summary
  const rows = useMemo(
    () =>
      dataset.items.slice(0, 8).map((it, idx) => ({
        ...extractRowInfo(it, dataset.platformId, idx),
        raw: it,
      })),
    [dataset.items, dataset.platformId],
  )

  const handleRowClick = (rawItem: Record<string, unknown>, platformId: string) => {
    if (onSelectItem) {
      onSelectItem(rawItem, platformId)
    } else {
      onInspect(dataset.id)
    }
  }

  return (
    <div
      className="mt-2.5 overflow-hidden rounded-[12px]"
      style={{
        background: 'var(--bg-card)',
        boxShadow: 'var(--shadow-card)',
      }}
    >
      {/* Header Bar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-[10.5px] font-bold"
            style={{ background: vis.tileBg, color: vis.tileFg }}
          >
            {vis.glyph.slice(0, 2)}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                结构化采集结果 · {dataset.title}
              </span>
              <span
                className="tabular shrink-0 rounded-full px-1.5 py-0.2 text-[10.5px] font-medium"
                style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
              >
                {dataset.count} 条
              </span>
            </div>
            <div className="truncate text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
              {vis.short} · {dataset.source === 'routine' ? '定时采集' : '智能数据采集'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="hs-seg">
            <button
              type="button"
              onClick={() => setMode('table')}
              className={`hs-seg-btn !h-6 !px-1.5 !text-[11px] ${mode === 'table' ? 'hs-seg-btn-active' : ''}`}
              title="结构化表格回显"
            >
              <Table size={11.5} />
              <span>表格</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('cards')}
              className={`hs-seg-btn !h-6 !px-1.5 !text-[11px] ${mode === 'cards' ? 'hs-seg-btn-active' : ''}`}
              title="图文卡片回显"
            >
              <LayoutGrid size={11.5} />
              <span>卡片</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void exportDatasetFull(dataset, 'csv')}
            className="hs-btn-ghost flex h-6.5 items-center gap-1 px-2 text-[11px]"
          >
            <Download size={11.5} />
            <span>CSV</span>
          </button>
          <button
            type="button"
            onClick={() => onInspect(dataset.id)}
            className="hs-btn-surface flex h-6.5 items-center gap-1 px-2 text-[11px]"
          >
            <PanelRightOpen size={12} style={{ color: 'var(--control-on)' }} />
            <span>在看板打开</span>
          </button>
        </div>
      </div>

      {/* Structured Statistical KPI Strip */}
      {summary && (
        <div
          className="grid grid-cols-2 gap-2 border-b px-3.5 py-2 text-[11.5px] sm:grid-cols-4"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-app)' }}
        >
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>累计互动：</span>
            <strong className="tabular font-semibold" style={{ color: 'var(--text-primary)' }}>
              {summary.totals.likes > 0
                ? `${formatCount(summary.totals.likes)} 赞`
                : summary.totals.heat > 0
                  ? `热度 ${formatCount(summary.totals.heat)}`
                  : `${dataset.count} 条记录`}
            </strong>
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>单条均赞/评：</span>
            <strong className="tabular font-semibold" style={{ color: 'var(--text-primary)' }}>
              {formatCount(summary.averages.likes)} / {formatCount(summary.averages.comments)}
            </strong>
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>质量打分均值/峰值：</span>
            <strong className="tabular font-semibold" style={{ color: 'var(--send)' }}>
              {summary.averages.score} / {summary.maxScore} 分
            </strong>
          </div>
          <div className="truncate">
            <span style={{ color: 'var(--text-tertiary)' }}>头部来源：</span>
            <strong className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {summary.topAuthors[0]?.name || vis.short}
            </strong>
          </div>
        </div>
      )}

      {/* Structured Table Echo */}
      {mode === 'table' && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead>
              <tr
                className="border-b text-[11px]"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
              >
                <th className="w-9 px-3 py-1.5 font-medium">#</th>
                <th className="px-2.5 py-1.5 font-medium">结构化标题 / 摘要</th>
                <th className="w-28 px-2.5 py-1.5 font-medium">作者 / 来源</th>
                <th className="w-36 px-2.5 py-1.5 font-medium">核心指标</th>
                <th className="w-16 px-3 py-1.5 text-right font-medium">综合分</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
              {rows.map((r, idx) => (
                <tr
                  key={idx}
                  onClick={() => handleRowClick(r.raw, r.platformId)}
                  title="点击打开该条目的完整详情抽屉"
                  className="cursor-pointer transition hover:bg-[var(--bg-hover)]"
                >
                  <td className="tabular px-3 py-1.5 font-semibold" style={{ color: idx < 3 ? 'var(--send)' : 'var(--text-tertiary)' }}>
                    {r.rank}
                  </td>
                  <td className="max-w-[290px] truncate px-2.5 py-1.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                    <span className="flex items-center gap-1.5">
                      <span className="truncate">{r.title}</span>
                      {r.url && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            openExternalUrl(r.url!)
                          }}
                          title="打开原始链接"
                          className="shrink-0 opacity-60 hover:opacity-100"
                        >
                          <ExternalLink size={11} />
                        </button>
                      )}
                    </span>
                  </td>
                  <td className="max-w-[110px] truncate px-2.5 py-1.5" style={{ color: 'var(--text-secondary)' }}>
                    {r.author}
                  </td>
                  <td className="tabular truncate px-2.5 py-1.5" style={{ color: 'var(--text-secondary)' }}>
                    {r.metricText}
                  </td>
                  <td className="tabular px-3 py-1.5 text-right font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {r.score ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {dataset.count > 0 && (
            <button
              type="button"
              onClick={() => (onOpenFullDataset ? onOpenFullDataset(dataset.id) : onInspect(dataset.id))}
              className="flex w-full items-center justify-center gap-1 border-t py-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--control-on)' }}
            >
              <BarChart3 size={12} />
              <span>查看全部 {dataset.count} 条结构化数据与完整字段 →</span>
            </button>
          )}
        </div>
      )}

      {/* Cards Echo */}
      {mode === 'cards' && rows.length > 0 && (
        <div className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-2">
          {rows.slice(0, 6).map((r, idx) => {
            const cover = coverImageSrc(r.cover, r.platformId)
            return (
              <button
                key={idx}
                type="button"
                onClick={() => handleRowClick(r.raw, r.platformId)}
                className="flex items-center gap-2.5 rounded-[9px] p-2 text-left transition hover:bg-[var(--bg-hover)]"
                style={{ background: 'var(--bg-card-soft)', boxShadow: '0 0 0 0.5px var(--border-subtle)' }}
              >
                {cover ? (
                  <img
                    src={cover}
                    alt=""
                    loading="lazy"
                    className="h-11 w-11 shrink-0 rounded-[6px] object-cover"
                  />
                ) : (
                  <div
                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[6px]"
                    style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                  >
                    <Layers size={14} />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="line-clamp-1 text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {r.title}
                  </div>
                  <div className="mt-0.5 flex items-center justify-between text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    <span className="truncate">{r.author} · {r.metricText}</span>
                    {r.score != null && (
                      <span className="tabular shrink-0 font-semibold" style={{ color: 'var(--send)' }}>
                        {r.score}分
                      </span>
                    )}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function formatDurationSec(ms: number | undefined, isEn: boolean): string {
  if (!ms || ms < 1000) return ''
  const sec = Math.round(ms / 1000)
  if (sec < 60) return isEn ? `${sec}s` : `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return isEn ? `${min}m ${rem}s` : `${min} 分 ${rem} 秒`
}

/** Rows shown while a turn runs. Older ones stay behind a button, so the thread stops growing. */
const LIVE_STEPS = 6

function TurnStepsBlock({
  entries,
  isLatestActive,
  turnFinished,
  turnPhase,
  datasetsById,
  onInspectDataset,
  onOpenFullDataset,
  onSelectItem,
  onCopyCode,
  onRunCommand,
  live,
}: {
  entries: StepEntry[]
  /** Time and tokens of the running turn, shown here while this block is the newest one. */
  live?: ReactNode
  onCopyCode?: (code: string) => void
  onRunCommand?: (command: string) => Promise<boolean>
  isLatestActive: boolean
  turnFinished: boolean
  turnPhase: TurnPhase
  datasetsById: Map<string, CollectedDataset>
  onInspectDataset: (datasetId: string) => void
  onOpenFullDataset?: (datasetId: string) => void
  onSelectItem?: (item: Record<string, unknown>, platformId: string) => void
}) {
  const { isEn, t } = useDesktopI18n()
  const activeStreamingThought = entries.some((e) => e.kind === 'thought' && Boolean(e.streaming))
  const toolEntries = entries.filter((e): e is ToolEntry => e.kind === 'tool')
  const steps = useMemo(() => groupSteps(entries), [entries])
  const toolSteps = steps.flatMap((step) => (step.kind === 'tools' ? step.tools : []))
  const hasRunningTool = toolSteps.some((e) => e.status === 'running')
  const isActivelyWorking = !turnFinished && turnPhase !== 'writing' && (isLatestActive || hasRunningTool || activeStreamingThought)

  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  // First step on screen while the turn runs. Null follows the newest steps.
  const [firstShown, setFirstShown] = useState<number | null>(null)
  const [showLiveDatasets, setShowLiveDatasets] = useState(false)

  // Open for the whole turn and folded once when it ends. Folding for every note the agent writes
  // between two tools would make the thread jump each time.
  const isOpen = manualOpen ?? !turnFinished
  const firstStep = turnFinished ? 0 : Math.min(firstShown ?? Infinity, Math.max(0, steps.length - LIVE_STEPS))

  const hasVisibleNarrative = steps.length > 0

  const deliveredDatasets = useMemo(() => {
    const list: CollectedDataset[] = []
    const seen = new Set<string>()
    for (const dTool of toolEntries) {
      for (const dsId of dTool.datasetIds ?? []) {
        if (!seen.has(dsId)) {
          seen.add(dsId)
          const ds = datasetsById.get(dsId)
          if (ds) list.push(ds)
        }
      }
    }
    return list
  }, [toolEntries, datasetsById])

  const thoughtMs = entries.reduce((sum, e) => sum + (e.kind === 'thought' ? e.durationMs || 0 : 0), 0)
  const thoughtDurStr = formatDurationSec(thoughtMs, isEn)
  const activeLabel = turnPhase === 'approval' ? t('等你确认', 'Waiting for you')
    : hasRunningTool || turnPhase === 'tool' ? t('正在执行', 'Working')
    : activeStreamingThought || turnPhase === 'thinking' ? t('正在思考', 'Thinking') : t('正在处理', 'Working')

  const summaryParts: string[] = []
  if (!isActivelyWorking && entries.some((e) => e.kind === 'thought')) {
    summaryParts.push(thoughtDurStr ? t(`思考了 ${thoughtDurStr}`, `Thought for ${thoughtDurStr}`) : t('已思考', 'Thought'))
  }
  if (toolSteps.length > 0) {
    summaryParts.push(isActivelyWorking
      ? t(`已完成 ${toolSteps.filter((e) => e.status !== 'running').length} 步`, `${toolSteps.filter((e) => e.status !== 'running').length} steps done`)
      : summarizeTools(toolSteps, isEn))
  }
  if (deliveredDatasets.length > 0) {
    const totalRows = deliveredDatasets.reduce((s, d) => s + d.count, 0)
    summaryParts.push(t(`入库 ${totalRows} 条数据`, `${totalRows} items collected`))
  }

  // While the agent is still actively thinking/working in this turn, keep raw dataset cards
  // collapsed behind a compact live progress chip so intermediate data never looks like the final answer!
  const shouldShowInlineCards = turnFinished || turnPhase === 'writing' || showLiveDatasets

  return (
    <div className="my-2">
      <button
        type="button"
        onClick={() => hasVisibleNarrative && setManualOpen(!isOpen)}
        className={`group inline-flex max-w-full items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left text-[12.5px] transition ${
          hasVisibleNarrative ? 'hover:bg-[var(--bg-hover)]' : 'cursor-default'
        }`}
        style={{ color: 'var(--thread-muted)' }}
      >
        <span className="flex w-3.5 shrink-0 items-center justify-center">
          {isActivelyWorking ? <ThinkingBars /> : !hasVisibleNarrative ? (
            <CheckCircle2 size={13} style={{ color: 'var(--success)' }} />
          ) : (
            <ChevronRight size={13.5} className={`transition-transform ${isOpen ? 'rotate-90' : ''}`} />
          )}
        </span>
        {isActivelyWorking && <span className="ks-think-shimmer shrink-0 font-medium" role="status">{activeLabel}</span>}
        <span className="truncate" style={{ fontWeight: isActivelyWorking ? 400 : 500 }}>
          {summaryParts.join(' · ') || (isActivelyWorking ? '' : t('处理完成', 'Completed'))}
        </span>
        {isActivelyWorking && live}
      </button>

      {isOpen && hasVisibleNarrative && (
        <div
          data-quotable-source={t('AI 执行过程', 'AI Execution Step')}
          data-quotable-kind="tool"
          className="ks-step-rail mt-0.5 space-y-px"
        >
          {firstStep > 0 && (
            <button
              type="button"
              onClick={() => setFirstShown(0)}
              className="rounded-[7px] px-2 py-1 text-[11.5px] transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t(`显示之前的 ${firstStep} 步`, `Show ${firstStep} earlier step${firstStep > 1 ? 's' : ''}`)}
            </button>
          )}
          {steps.slice(firstStep).map((step) => {
            // Reading one step keeps it on screen while newer ones arrive.
            const hold = () => { if (!turnFinished) setFirstShown(firstStep) }
            if (step.kind === 'tools') return <ToolGroup key={step.id} tools={step.tools} onOpen={hold} />
            const e = step.entry
            if (e.kind === 'thought') {
              return (
                <ThoughtText key={e.id} streaming={Boolean(e.streaming)} length={e.text.length}>
                  <InlineEmphasis text={e.text.trim().replace(/\n{2,}/g, '\n')} />
                </ThoughtText>
              )
            }
            return (
              <div key={e.id} className="px-1.5 py-1 text-[13px] leading-[1.6]" style={{ color: 'var(--text-primary)' }}>
                {e.text.includes('```')
                  ? <HsocialMarkdownProse text={e.text} onCopy={onCopyCode} onRunCommand={onRunCommand} />
                  : <InlineEmphasis text={e.text.trim()} />}
              </div>
            )
          })}
        </div>
      )}

      {/* Structured Dataset Echo: hold full card expansion until agent finishes thinking or user peeks */}
      {deliveredDatasets.length > 0 &&
        (shouldShowInlineCards ? (
          deliveredDatasets.map((ds) => (
            <InlineDatasetDeliveryCard
              key={ds.id}
              dataset={ds}
              onInspect={onInspectDataset}
              onOpenFullDataset={onOpenFullDataset}
              onSelectItem={onSelectItem}
            />
          ))
        ) : (
          <button
            type="button"
            onClick={() => setShowLiveDatasets(true)}
            className="mt-2 inline-flex items-center gap-2 rounded-[9px] border px-3 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-card-soft)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <Layers size={13} style={{ color: 'var(--control-on)' }} />
            <span>
              {t(
                `已实时入库 ${deliveredDatasets.reduce((s, d) => s + d.count, 0)} 条数据（Agent 仍在思考整合，点击提前展开）`,
                `${deliveredDatasets.reduce((s, d) => s + d.count, 0)} items staged (Agent still analyzing — click to preview)`,
              )}
            </span>
          </button>
        ))}
    </div>
  )
}

export function SessionView({
  session,
  artifacts,
  allSessions = [],
  runningSessionIds,
  agents,
  selectedAgentId,
  selectedModelId,
  selectedEffort,
  permissionMode,
  agentPermissionMode,
  running,
  draftPrompt,
  onConsumeDraftPrompt,
  snapshot,
  onSelectSession,
  onDelegateSubAgent,
  onReportToParentSession,
  onSelectAgentModel,
  onChangeEffort,
  onChangeFastMode,
  onChangePermissionMode,
  onOpenUsage,
  onOpenAgentSettings,
  onSendPrompt,
  executionHostId,
  executionHostName,
  permissionCeiling,
  executionOffline,
  deniedFolder,
  onCancelPrompt,
  onOpenPanel,
  onRemoveQueuedPrompt,
  onRespondPermission,
  onAnswerQuestion,
  onInspectDatasetInBoard,
  onOpenFullDataset,
  onSelectItem,
  onPreviewFile,
  onRunCommand,
  onOpenTerminal,
  onRefreshAgents,
  onInstallAgent,
  onUpdateAgent,
  onCancelAgentJob,
  onCopyInstallCmd,
  onCopyText,
  onCompactContext,
  compacting = false,
  telemetry = null,
}: SessionViewProps) {
  const { t } = useDesktopI18n()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const threadInnerRef = useRef<HTMLDivElement | null>(null)
  const stickBottomRef = useRef(true)
  const [showFollowBtn, setShowFollowBtn] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const datasetsById = useMemo(() => {
    const map = new Map<string, CollectedDataset>()
    for (const d of snapshot?.datasets ?? []) {
      map.set(d.id, d)
    }
    return map
  }, [snapshot?.datasets])

  const { archivedEntries, compactionEntry, activeEntries, previousCliId } = useMemo(() => {
    const all = session.entries ?? []
    let lastCmpIdx = -1
    let prevCli: string | null = null
    for (let i = all.length - 1; i >= 0; i--) {
      const e = all[i]
      if (e?.kind === 'compaction') {
        if (lastCmpIdx < 0) lastCmpIdx = i
        if (!prevCli && e.previousRemoteSessionId) prevCli = e.previousRemoteSessionId
      }
    }
    if (lastCmpIdx < 0) {
      return { archivedEntries: [] as AcpEntry[], compactionEntry: null as AcpCompactionEntry | null, activeEntries: all, previousCliId: null }
    }
    const cmp = all[lastCmpIdx] as AcpCompactionEntry
    return {
      archivedEntries: all.slice(0, lastCmpIdx).filter((e) => e.kind !== 'compaction'),
      compactionEntry: cmp,
      activeEntries: all.slice(lastCmpIdx + 1),
      previousCliId: prevCli,
    }
  }, [session.entries])

  const turnPhase = useMemo(() => deriveTurnPhase(activeEntries, running), [activeEntries, running])
  const blocks = useMemo(() => groupEntriesIntoBlocks(activeEntries, running), [activeEntries, running])
  const turns = useMemo(() => indexTurnArtifacts(blocks, artifacts), [blocks, artifacts])
  const project = session.projectId ? { id: session.projectId, path: session.projectPath } : null
  const pending = running && Boolean(session.artifactPending)
  const [preview, setPreview] = useState<{ sessionId: string; target?: string; after?: number } | null>(null)
  const openPreview = (target: string) => setPreview({ sessionId: session.id, target })
  const previewFile = (ref: string) => {
    const file = publishedFile(ref, artifacts, project, session.id)
    if (file) return openPreview(file.target)
    const resolved = resolveChatFileTarget(ref, project, session.id)
    if (resolved.mode === 'preview' && isDeliverableArtifactReference(ref)) return openPreview(resolved.target)
    onPreviewFile?.(ref)
  }
  // Pin the first file published after opening the loading card, even if more arrive later.
  useLayoutEffect(() => {
    if (!preview) return
    if (preview.sessionId !== session.id) {
      setPreview(null)
    } else if (preview.after !== undefined) {
      const after = preview.after
      const next = artifacts.filter((a) => a.updatedAt > after).at(-1)
      if (next) setPreview({ sessionId: session.id, target: next.target })
      else if (!pending) setPreview({ sessionId: session.id })
    }
  }, [artifacts, pending, preview, session.id])

  const latestVoiceReply = useMemo(() => {
    if (running || !session.entries.length) return null
    let lastUserIdx = -1
    for (let i = session.entries.length - 1; i >= 0; i--) {
      if (session.entries[i]?.kind === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx < 0) return null
    const parts: string[] = []
    let lastId = ''
    let isError = false
    for (let i = lastUserIdx + 1; i < session.entries.length; i++) {
      const entry = session.entries[i]
      if (!entry) continue
      if (entry.kind === 'assistant' && entry.text.trim()) {
        parts.push(entry.text.trim())
        lastId = entry.id
      } else if (entry.kind === 'error' && entry.text.trim() && parts.length === 0) {
        parts.push(entry.text.trim())
        lastId = entry.id
        isError = true
      }
    }
    return parts.length > 0 && lastId ? { id: lastId, text: parts.join('\n\n'), isError } : null
  }, [running, session.entries])

  const lastEntry = session.entries[session.entries.length - 1]
  const lastEntryLength =
    lastEntry && 'text' in lastEntry && typeof lastEntry.text === 'string' ? lastEntry.text.length : 0

  useEffect(() => {
    stickBottomRef.current = true
    setShowFollowBtn(false)
  }, [session.id])

  // Smart Streaming Auto-Scroll: ResizeObserver tracks text, thoughts, tool blocks & code growth seamlessly
  useEffect(() => {
    const scroller = scrollRef.current
    const inner = threadInnerRef.current
    if (!scroller || !inner) return
    let rafId = 0
    const syncBottom = () => {
      if (!stickBottomRef.current) return
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        if (stickBottomRef.current && scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight
        }
      })
    }
    const ro = new ResizeObserver(syncBottom)
    ro.observe(inner)
    syncBottom()
    return () => {
      cancelAnimationFrame(rafId)
      ro.disconnect()
    }
  }, [session.id])

  // Opening a session lands on its latest message before the first paint (no top-then-jump flash).
  const lastSessionIdRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (lastSessionIdRef.current !== session.id) {
      lastSessionIdRef.current = session.id
      stickBottomRef.current = true
    }
    if (!stickBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [session.id, session.entries.length, lastEntryLength, running])

  function handleScroll() {
    const el = scrollRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distFromBottom < 48
    stickBottomRef.current = nearBottom
    setShowFollowBtn(!nearBottom && distFromBottom > 64)
  }

  function scrollToLatest() {
    const el = scrollRef.current
    if (!el) return
    stickBottomRef.current = true
    setShowFollowBtn(false)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  function handleCopy(id: string, text: string) {
    onCopyText(text, t('已复制内容', 'Copied'))
    setCopiedId(id)
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500)
  }

  const [delegateOpen, setDelegateOpen] = useState(false)
  const [delegateAgentId, setDelegateAgentId] = useState(() => selectedAgentId || agents[0]?.id || 'codex')
  const [delegateModelId, setDelegateModelId] = useState(() => selectedModelId || '')
  const [delegateEffort, setDelegateEffort] = useState<string | null>(() => selectedEffort ?? null)
  const [delegateRole, setDelegateRole] = useState('')
  const [delegatePrompt, setDelegatePrompt] = useState('')
  const [delegateCopies, setDelegateCopies] = useState<number>(1)
  const [includeLastContext, setIncludeLastContext] = useState(true)
  const [delegating, setDelegating] = useState(false)

  const parentSession = useMemo(
    () => (session.parentSessionId ? allSessions.find((s) => s.id === session.parentSessionId) ?? null : null),
    [allSessions, session.parentSessionId],
  )
  const childSessions = useMemo(
    () => allSessions.filter((s) => s.parentSessionId === session.id),
    [allSessions, session.id],
  )
  const latestAssistantText = useMemo(() => {
    for (let i = session.entries.length - 1; i >= 0; i--) {
      const e = session.entries[i]
      if (e.kind === 'assistant' && e.text.trim()) return e.text.trim()
    }
    return ''
  }, [session.entries])

  const openDelegateDrawer = () => {
    const installed = agents.filter((a) => a.installed)
    const other = installed.find((a) => a.id !== session.agentId) || installed[0] || agents[0]
    if (other) {
      const mid = other.defaultModel || other.models[0]?.id || ''
      const eff = getModelEffortInfo(other, mid)
      setDelegateAgentId(other.id)
      setDelegateModelId(mid)
      setDelegateEffort(eff.efforts.length > 0 ? eff.defaultEffort : null)
    }
    setDelegateOpen(true)
  }

  const handleSubmitDelegate = async () => {
    if (!onDelegateSubAgent || !delegatePrompt.trim() || delegating) return
    setDelegating(true)
    try {
      const promptWithCtx =
        includeLastContext && latestAssistantText
          ? `${delegatePrompt.trim()}\n\n---\n【来自上游会话「${session.title}」的最新结论参考】\n${latestAssistantText.slice(0, 3200)}`
          : delegatePrompt.trim()
      await onDelegateSubAgent({
        parentSessionId: session.id,
        agentId: delegateAgentId,
        modelId: delegateModelId,
        effort: delegateEffort,
        delegateRole: delegateRole.trim() || undefined,
        title: delegateRole.trim()
          ? `${delegateRole.trim()} · ${delegatePrompt.trim().slice(0, 26)}`
          : delegatePrompt.trim().slice(0, 38),
        prompt: promptWithCtx,
        copies: delegateCopies,
      })
      setDelegatePrompt('')
      setDelegateRole('')
      setDelegateCopies(1)
      setDelegateOpen(false)
    } finally {
      setDelegating(false)
    }
  }

  const phaseLabel: Record<TurnPhase, string> = {
    idle: '',
    thinking: t('思考中…', 'Thinking…'),
    tool: t('正在执行工具…', 'Running tools…'),
    writing: t('正在撰写回复…', 'Writing…'),
    approval: t('等待你确认敏感操作…', 'Waiting for your approval…'),
    working: t('处理中…', 'Working…'),
  }
  const retry = running && turnPhase !== 'approval' ? session.retry : undefined
  const retryCode = retry?.status ? ` (HTTP ${retry.status})` : ''
  /** Files the same turn already lists above its reply. */
  const listedFiles = (at: number) => {
    const paths = turns[at].files.map((file) => file.relPath)
    for (let i = at - 1; i >= 0; i--) {
      const block = blocks[i]
      if (block.kind === 'steps') paths.push(...touchedFilesFromSteps(block.entries).map((f) => f.path))
      else if (block.entry.kind === 'user') break
    }
    return paths
  }
  // The newest steps block carries the status itself; a second line below would say the same.
  const lastBlock = blocks[blocks.length - 1]
  const stepsAreLive = lastBlock?.kind === 'steps' && turnPhase !== 'writing'
  const liveInfo = telemetry?.live ? (
    <span className="tabular flex shrink-0 items-center gap-2 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
      <span>{formatDurationCompact(telemetry.live.elapsedMs)}</span>
      {telemetry.live.outputTokens > 0 && (
        <span title={t('流式文本估算，回合结束后显示 Agent 返回的真实用量', 'Streaming estimate; real usage appears when the agent reports it')}>
          ≈ {formatCompactTokens(telemetry.live.outputTokens)} tok
        </span>
      )}
    </span>
  ) : null
  const lastUserAt = Date.parse([...session.entries].reverse().find((e) => e.kind === 'user')?.at ?? '') || 0
  // Steps of an earlier request say nothing about this one.
  const currentPlan = session.plan && (!session.plan.updatedAt || session.plan.updatedAt >= lastUserAt) ? session.plan : null

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {preview?.sessionId === session.id && (
        <ChatPreviewDialog target={preview.target} pending={pending && preview.after !== undefined}
          projectId={session.projectId} artifacts={artifacts} hostId={executionHostId} hostName={executionHostName}
          onSelect={openPreview} onClose={() => setPreview(null)} />
      )}
      {/* Session Tree Bar (only shown when this session is part of a parent/child collaboration tree) */}
      {(parentSession || childSessions.length > 0) && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-5 py-2"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {parentSession && onSelectSession && (
              <button
                type="button"
                onClick={() => onSelectSession(parentSession.id)}
                className="inline-flex h-[25px] max-w-[240px] items-center gap-1 rounded-[7px] border px-2 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                style={{
                  background: 'var(--bg-surface)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <ArrowUpLeft size={12} />
                <span className="truncate">{t(`父会话：${parentSession.title}`, `Parent: ${parentSession.title}`)}</span>
              </button>
            )}

            {parentSession && onReportToParentSession && latestAssistantText && !running && (
              <button
                type="button"
                onClick={() =>
                  void onReportToParentSession(
                    parentSession.id,
                    `【子 Agent 汇报 · ${session.title}】\n${latestAssistantText.slice(0, 4000)}`,
                  )
                }
                className="inline-flex h-[25px] items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-medium transition hover:brightness-95"
                style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
              >
                <Send size={11} />
                <span>{t('汇入父会话继续', 'Send back to parent')}</span>
              </button>
            )}

            {childSessions.length > 0 && onSelectSession && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t('子 Agent 会话：', 'Sub-agents:')}
                </span>
                {childSessions.map((cs) => {
                  const isChildRunning = runningSessionIds?.has(cs.id)
                  return (
                    <button
                      key={cs.id}
                      type="button"
                      onClick={() => onSelectSession(cs.id)}
                      className="inline-flex h-[24px] max-w-[200px] items-center gap-1.5 rounded-[7px] border px-2 text-[11px] transition hover:bg-[var(--bg-hover)]"
                      style={{
                        background: 'var(--bg-surface)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <AgentMark agentId={cs.agentId} size={12} />
                      <span className="truncate">{cs.title}</span>
                      {isChildRunning ? (
                        <Loader2 size={10.5} className="shrink-0 animate-spin" style={{ color: 'var(--attention-dot)' }} />
                      ) : (
                        <CheckCircle2 size={10.5} className="shrink-0" style={{ color: 'var(--success)' }} />
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {onDelegateSubAgent && (
            <button
              type="button"
              onClick={openDelegateDrawer}
              className="inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-[7px] border px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{
                background: 'var(--bg-surface)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
              title={t('在当前会话下派生任意异构或同引擎子 Agent 会话（支持多副本并行与多层嵌套接力）', 'Delegate to one or more sub-agent sessions (same or different engine)')}
            >
              <Workflow size={12} style={{ color: 'var(--send)' }} />
              <span>{t('委派子 Agent', 'Delegate Sub-Agent')}</span>
            </button>
          )}
        </div>
      )}

      {currentPlan && <PlanBar key={session.id} plan={currentPlan} running={running} />}

      {/* Inline Sub-Agent Delegation Drawer */}
      {delegateOpen && onDelegateSubAgent && (
        <div
          className="shrink-0 border-b px-5 py-3"
          style={{ borderColor: 'var(--border-default)', background: 'var(--bg-surface)' }}
        >
          <div className="mx-auto w-full max-w-[960px] space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Workflow size={13.5} style={{ color: 'var(--send)' }} />
                <span>{t('派生子 Agent 协作会话（支持同引擎多副本 / 跨引擎接力）', 'Spawn Sub-Agent Session(s)')}</span>
              </div>
              <button type="button" onClick={() => setDelegateOpen(false)} className="hs-icon-btn !h-6 !w-6">
                <X size={13} />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={delegateAgentId}
                onChange={(e) => {
                  const aid = e.target.value
                  setDelegateAgentId(aid)
                  const ag = agents.find((a) => a.id === aid)
                  const mid = ag?.defaultModel || ag?.models[0]?.id || ''
                  setDelegateModelId(mid)
                  const eff = getModelEffortInfo(ag, mid)
                  setDelegateEffort(eff.efforts.length > 0 ? eff.defaultEffort : null)
                }}
                className="hs-input h-8 px-2.5 text-[12px]"
              >
                {agents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    {ag.name} {ag.installed ? '' : '(未安装)'}
                  </option>
                ))}
              </select>

              {(() => {
                const ag = agents.find((a) => a.id === delegateAgentId)
                const models = ag?.models ?? []
                const effInfo = getModelEffortInfo(ag, delegateModelId)
                return (
                  <>
                    {models.length > 0 && (
                      <select
                        value={delegateModelId}
                        onChange={(e) => {
                          setDelegateModelId(e.target.value)
                          const nextEff = getModelEffortInfo(ag, e.target.value)
                          setDelegateEffort(nextEff.efforts.length > 0 ? nextEff.defaultEffort : null)
                        }}
                        className="hs-input h-8 max-w-[200px] px-2.5 text-[12px]"
                      >
                        {models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {effInfo.efforts.length > 0 && (
                      <select
                        value={delegateEffort || effInfo.defaultEffort || ''}
                        onChange={(e) => setDelegateEffort(e.target.value || null)}
                        className="hs-input h-8 px-2 text-[12px]"
                      >
                        {effInfo.efforts.map((ef) => (
                          <option key={ef} value={ef}>
                            {ef}
                          </option>
                        ))}
                      </select>
                    )}
                  </>
                )
              })()}

              <div className="flex items-center gap-1 rounded-[7px] border px-1.5 py-0.5 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)' }}>
                <span style={{ color: 'var(--text-tertiary)' }}>{t('并行副本', 'Copies')}</span>
                {[1, 2, 3].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setDelegateCopies(n)}
                    className="h-5.5 rounded-[5px] px-1.5 text-[11px] font-medium transition"
                    style={{
                      background: delegateCopies === n ? 'var(--fill-ink)' : 'transparent',
                      color: delegateCopies === n ? 'var(--on-fill)' : 'var(--text-secondary)',
                    }}
                  >
                    ×{n}
                  </button>
                ))}
              </div>

              <input
                value={delegateRole}
                onChange={(e) => setDelegateRole(e.target.value)}
                placeholder={t('角色标签（如：代码审查 / 架构分析）', 'Role badge (optional)')}
                className="hs-input h-8 min-w-[150px] flex-1 px-2.5 text-[12px]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                value={delegatePrompt}
                onChange={(e) => setDelegatePrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void handleSubmitDelegate()
                  }
                }}
                placeholder={t('输入要委派给子 Agent 的子任务（支持再从子会话继续向下委派，形成 主会话 → Agent1 → Agent1 → Agent2 多跳链路）…', 'Enter delegated task for sub-agent session…')}
                className="hs-input h-9 min-w-[260px] flex-1 px-3 text-[12.5px]"
              />
              {latestAssistantText && (
                <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={includeLastContext}
                    onChange={(e) => setIncludeLastContext(e.target.checked)}
                  />
                  <span>{t('附带本会话最新结论', 'Attach latest reply')}</span>
                </label>
              )}
              <button
                type="button"
                disabled={delegating || !delegatePrompt.trim()}
                onClick={() => void handleSubmitDelegate()}
                className="hs-btn-primary flex h-9 items-center gap-1.5 px-3.5 text-[12px] disabled:opacity-45"
              >
                {delegating ? <Loader2 size={13} className="animate-spin" /> : <Send size={12.5} />}
                <span>{delegateCopies > 1 ? t(`并行派发 ${delegateCopies} 个子会话`, `Spawn ${delegateCopies}`) : t('立即派发', 'Dispatch')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={(e) => {
          if (e.deltaY < -2) {
            const el = scrollRef.current
            if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 24) {
              stickBottomRef.current = false
              setShowFollowBtn(true)
            }
          }
        }}
        data-select-scope="thread"
        className="min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-4"
      >
        <div ref={threadInnerRef} className="mx-auto w-full max-w-[780px] space-y-5">
          {/* Compact Session Status & Dual Session ID Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            {telemetry && telemetry.turnCount > 0 ? (
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
                <span
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium"
                  style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
                >
                  <span>
                    {compactionEntry
                      ? t(
                          `新上下文起点 · 已连续 ${telemetry.turnCount} 轮 · ${formatCompactTokens(telemetry.totalTokens)} tok (${telemetry.contextPct}%)`,
                          `Fresh context · ${telemetry.turnCount} turns · ${formatCompactTokens(telemetry.totalTokens)} tok (${telemetry.contextPct}%)`,
                        )
                      : t(
                          `对话上下文连续继承中 · ${telemetry.turnCount} 轮 · ${formatCompactTokens(telemetry.totalTokens)} tok (${telemetry.contextPct}%)`,
                          `Context linked · ${telemetry.turnCount} turns · ${formatCompactTokens(telemetry.totalTokens)} tok (${telemetry.contextPct}%)`,
                        )}
                  </span>
                </span>
                <span className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
              </div>
            ) : (
              <span className="flex-1" />
            )}
            <SessionIdInspector
              session={session}
              previousCliId={previousCliId}
              telemetry={telemetry}
              onCopyText={onCopyText}
            />
          </div>

          {compactionEntry && (
            <CompactionArchiveCard
              compaction={compactionEntry}
              archivedEntries={archivedEntries}
              onCopyText={onCopyText}
            />
          )}

          {blocks.length === 0 && !compactionEntry ? (
            <div className="py-20 text-center">
              <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-[11px]" style={{ background: 'var(--bg-subtle)' }}>
                <AgentMark agentId={session.agentId} size={20} />
              </div>
              <div className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('会话已就绪', 'Session ready')}
              </div>
              <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {t(
                  '输入任务指令后将实时展示推理步骤、工具调用与最终交付结果',
                  'Send a task prompt to inspect live tool calls, file diffs, and agent output',
                )}
              </p>
            </div>
          ) : (
            blocks.map((block, idx) => {
              const isLast = idx === blocks.length - 1
              if (block.kind === 'steps') {
                const touched = touchedFilesFromSteps(block.entries).filter((f) => !publishedFile(f.path, turns[idx].files, project, session.id))
                const images = touched.filter((f) => f.status === 'done' && isImageFile(f.path) && isPreviewableFileReference(f.path)).slice(0, 12)
                const otherFiles = touched.filter((f) => !images.includes(f))
                return (
                  <div key={block.id}>
                  <TurnStepsBlock
                    entries={block.entries}
                    isLatestActive={isLast && running}
                    turnFinished={block.turnFinished}
                    turnPhase={isLast ? turnPhase : 'idle'}
                    live={isLast && running ? liveInfo : undefined}
                    datasetsById={datasetsById}
                    onInspectDataset={onInspectDatasetInBoard}
                    onOpenFullDataset={onOpenFullDataset}
                    onSelectItem={onSelectItem}
                    onCopyCode={(code) => onCopyText(code, t('已复制代码块', 'Code copied'))}
                    onRunCommand={onRunCommand}
                  />
                  {otherFiles.length > 0 && <TurnFilesCard files={otherFiles} projectPath={session.projectPath} onOpen={previewFile} />}
                  {images.length > 0 && <ReplyFiles files={images.map((f) => f.path)} session={session} hostId={executionHostId}
                    settled={block.turnFinished} listed={[]} onOpen={previewFile} />}
                  </div>
                )
              }

              const entry = block.entry
              if (entry.kind === 'user') {
                if (entry.auto) return (
                  <div key={entry.id} data-select-none className="text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {entry.auto === 'background' ? t('后台任务有新消息，自动继续', 'Continued by a background task') : t('版本已更新，自动继续之前的任务', 'Updated. Continuing the previous task')}
                  </div>
                )
                const displayUserText = stripBotContextHeader(entry.text)
                const parsedQuoteMsg = parseQuotedUserMessage(displayUserText)
                const bodyText = parsedQuoteMsg.body
                const userAttachments = entry.attachments || []
                const userLinks = extractLinksFromText(bodyText || displayUserText, 4)
                const userSegments = userLinks.length > 0 ? splitTextWithLinks(bodyText) : null
                return (
                  <div key={entry.id} className="group flex flex-col items-end gap-1">
                    {userAttachments.length > 0 && (
                      <div className="flex max-w-[82%] flex-wrap justify-end gap-1.5">
                        {userAttachments.map((att) => {
                          const target = attachmentTarget(att)
                          if (target && isImageFile(att.name)) {
                            return <ChatImage key={att.id} small name={att.name} target={target} hostId={executionHostId} onOpen={openPreview} />
                          }
                          return (
                            <button
                              key={att.id}
                              type="button"
                              onClick={() => { if (target) onPreviewFile?.(target) }}
                              className="inline-flex items-center gap-1.5 rounded-[9px] border px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                              style={{
                                background: 'var(--bg-surface)',
                                borderColor: 'var(--border-default)',
                                color: 'var(--text-primary)',
                              }}
                              title={t(`预览「${att.name}」`, `Preview ${att.name}`)}
                            >
                              <Paperclip size={12.5} style={{ color: 'var(--accent)' }} />
                              <span className="max-w-[180px] truncate">{att.name}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                    {displayUserText && (
                      <div className="ks-user-bubble whitespace-pre-wrap">
                        {parsedQuoteMsg.quotes.length > 0 && (
                          <div className="mb-2 space-y-1.5">
                            {parsedQuoteMsg.quotes.map((q, qi) => (
                              <div
                                key={qi}
                                className="rounded-[8px] border-l-[3px] px-2.5 py-1.5 text-[12px]"
                                style={{
                                  borderLeftColor: 'var(--fox)',
                                  background: 'rgba(128, 128, 128, 0.08)',
                                }}
                              >
                                <div className="text-[10.5px] font-semibold" style={{ color: 'var(--text-tertiary)' }}>
                                  {q.sourceLabel}
                                </div>
                                <div className="mt-0.5 line-clamp-3 leading-[1.45]" style={{ color: 'var(--text-secondary)' }}>
                                  {q.text}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {userSegments ? (
                          userSegments.map((seg, idx) =>
                            seg.kind === 'link' && seg.link ? (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => void openExternalUrl(seg.link!.url)}
                                title={t(`在系统浏览器打开 ${seg.link.url}`, `Open ${seg.link.url} in system browser`)}
                                className="inline-flex items-center gap-1 rounded-[5px] px-1 py-0.2 align-baseline font-medium underline decoration-current/45 underline-offset-2 transition hover:brightness-95"
                                style={{
                                  background: seg.link.isLocal ? 'rgba(16, 185, 129, 0.14)' : 'rgba(37, 99, 235, 0.12)',
                                  color: seg.link.isLocal ? '#047857' : '#2563eb',
                                }}
                              >
                                {seg.link.isLocal ? <Link2 size={11} className="shrink-0" /> : <Globe size={11} className="shrink-0" />}
                                <span className="break-all">{seg.value}</span>
                              </button>
                            ) : (
                              <span key={idx}>{seg.value}</span>
                            ),
                          )
                        ) : (
                          bodyText
                        )}
                      </div>
                    )}
                    {userLinks.length > 0 && (
                      <div className="flex max-w-[82%] flex-wrap justify-end gap-1.5">
                        {userLinks.map((lk) => (
                          <button
                            key={lk.url}
                            type="button"
                            onClick={() => void openExternalUrl(lk.url)}
                            className="inline-flex items-center gap-1.5 rounded-[8px] border px-2 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                            style={{
                              background: 'var(--bg-surface)',
                              borderColor: lk.isLocal ? 'rgba(16, 185, 129, 0.35)' : 'var(--border-default)',
                              color: 'var(--text-secondary)',
                            }}
                            title={lk.url}
                          >
                            {lk.isLocal ? (
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                            ) : (
                              <Globe size={11} style={{ color: 'var(--accent)' }} />
                            )}
                            <span className="font-mono-code max-w-[200px] truncate">{lk.displayLabel}</span>
                            <ExternalLink size={10} style={{ color: 'var(--text-tertiary)' }} />
                          </button>
                        ))}
                      </div>
                    )}
                    <div
                      className="flex items-center gap-2 pr-1 text-[11px] opacity-0 transition-opacity group-hover:opacity-100"
                      style={{ color: 'var(--thread-faint)' }}
                    >
                      <span>
                        {new Date(entry.at).toLocaleTimeString('zh-CN', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy(entry.id, displayUserText)}
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                      >
                        {copiedId === entry.id ? <Check size={11} /> : <Copy size={11} />}
                        <span>复制</span>
                      </button>
                    </div>
                  </div>
                )
              }

              if (entry.kind === 'permission') {
                const isPending = entry.status === 'pending'
                return (
                  <div
                    key={entry.id}
                    className="overflow-hidden rounded-[13px] border"
                    style={{
                      background: 'var(--bg-card)',
                      borderColor: isPending ? 'var(--fox-border)' : 'var(--border-default)',
                      boxShadow: isPending
                        ? '0 8px 24px -12px rgb(242 88 27 / 22%), var(--shadow-card)'
                        : 'var(--shadow-card)',
                    }}
                  >
                    <div
                      className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
                      style={{
                        background: isPending ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                        borderColor: isPending ? 'var(--fox-border)' : 'var(--border-subtle)',
                      }}
                    >
                      <div className="flex items-center gap-2 text-[12.8px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        <ShieldAlert size={15} style={{ color: isPending ? 'var(--attention-dot)' : 'var(--text-tertiary)' }} />
                        <span>{entry.localOnly && executionHostId !== 'local'
                          ? t('需要执行设备确认', 'Approval on the execution device')
                          : t('请求确认敏感操作', 'Confirm sensitive action')}</span>
                      </div>
                      <span
                        className="rounded-full border px-2 py-0.5 text-[10.5px] font-semibold"
                        style={{
                          background: 'var(--bg-surface)',
                          borderColor: isPending ? 'var(--fox-border)' : 'var(--border-subtle)',
                          color: isPending ? 'var(--fox-ink)' : 'var(--text-tertiary)',
                        }}
                      >
                        {isPending
                          ? t('待审批', 'Needs approval')
                          : entry.status === 'approved'
                            ? t('已授权', 'Approved')
                            : t('已拒绝', 'Rejected')}
                      </span>
                    </div>

                    <div className="p-3.5">
                      <div
                        className="font-mono-code whitespace-pre-wrap break-words rounded-[8px] border px-3 py-2 text-[12px] leading-relaxed [overflow-wrap:anywhere]"
                        style={{
                          background: 'var(--bg-code-block)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {entry.command || t('需要您确认后才能继续执行写入或互动操作', 'Approval required to continue this write action')}
                      </div>
                      {isPending && !(entry.localOnly && executionHostId !== 'local') && (
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onRespondPermission(entry.id, 'allow_once')}
                            className="flex h-7.5 items-center rounded-[8px] px-3 text-[12px] font-semibold text-white transition hover:brightness-95"
                            style={{ background: 'var(--fox)' }}
                          >
                            {t('允许本次执行', 'Allow once')}
                          </button>
                          {!entry.localOnly && !entry.onceOnly && (
                            <button
                              type="button"
                              onClick={() => onRespondPermission(entry.id, 'allow_always')}
                              className="hs-btn-surface h-7.5 px-3 text-[12px]"
                            >
                              {t('本会话始终允许', 'Always in session')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onRespondPermission(entry.id, 'reject')}
                            className="hs-btn-danger h-7.5 px-3 text-[12px]"
                          >
                            {t('拒绝', 'Reject')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )
              }

              if (entry.kind === 'question') {
                return (
                  <AgentQuestionCard
                    key={entry.id}
                    entry={entry}
                    disabled={executionOffline}
                    onSubmit={(qid, action, answers) => onAnswerQuestion?.(qid, action, answers)}
                  />
                )
              }

              if (entry.kind === 'error') {
                return (
                  <div
                    key={entry.id}
                    className="flex items-start gap-2.5 rounded-[11px] px-3.5 py-2.5 text-[13px]"
                    style={{
                      background: 'var(--danger-tint)',
                      border: '1px solid var(--danger-border)',
                      color: 'var(--danger)',
                    }}
                  >
                    <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                    <div className="min-w-0 flex-1 whitespace-pre-wrap"><ExternalLinkText text={entry.text} linkColor="currentColor" /></div>
                  </div>
                )
              }

              const displayAssistantText = stripBotActionTags(entry.text)
              const previewFiles = onPreviewFile ? extractPreviewableFilesFromText(displayAssistantText) : []
              const entryMetric = telemetry?.byEntryId.get(entry.id)

              return (
                <div
                  key={entry.id}
                  data-quotable-source={t('AI 回复', 'AI Reply')}
                  data-quotable-kind="assistant"
                  className="group space-y-2"
                >
                  <HsocialMarkdownProse
                    text={displayAssistantText}
                    onCopy={(code) => onCopyText(code, '已复制代码块')}
                    onPreviewFile={previewFile}
                    onRunCommand={onRunCommand}
                  />
                  {previewFiles.length > 0 && onPreviewFile && (
                    <ReplyFiles
                      files={previewFiles}
                      session={session}
                      hostId={executionHostId}
                      settled={!entry.streaming}
                      listed={listedFiles(idx)}
                      onOpen={previewFile}
                    />
                  )}
                  <div
                    data-select-none
                    className="flex flex-wrap items-center gap-2 border-t pt-1.5 text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--thread-faint)' }}
                  >
                    <AgentMark agentId={session.agentId} size={12} />
                    {entryMetric && (entryMetric.reported || entryMetric.durationMs > 0) && (
                      <div
                        className="tabular flex flex-wrap items-center gap-1.5"
                        title={entryMetric.reported
                          ? t('以上数据由 Agent 返回', 'Reported by the agent')
                          : t('该 Agent 未返回用量，仅显示耗时', 'Agent did not report usage; showing duration only')}
                      >
                        {entryMetric.tokPerSec !== null && (
                          <span
                            className="rounded-[5px] px-1.5 py-0.2 font-semibold"
                            style={{ background: 'var(--success-soft)', color: 'var(--success)' }}
                          >
                            {entryMetric.tokPerSec} tok/s
                          </span>
                        )}
                        {entryMetric.reported && typeof entryMetric.inputTokens === 'number' && (
                          <span
                            className="rounded-[5px] px-1.5 py-0.2"
                            style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
                          >
                            ↑ {formatCompactTokens(entryMetric.inputTokens)}
                            {entryMetric.cachedTokens ? ` (${t('缓存', 'cached')} ${formatCompactTokens(entryMetric.cachedTokens)})` : ''}
                          </span>
                        )}
                        {entryMetric.reported && (
                          <span
                            className="rounded-[5px] px-1.5 py-0.2"
                            style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
                          >
                            ↓ {formatCompactTokens(entryMetric.tokens)} tok
                          </span>
                        )}
                        {entryMetric.durationMs > 0 && (
                          <span>{formatDurationCompact(entryMetric.durationMs)}</span>
                        )}
                        {entryMetric.cost && entryMetric.cost.amount > 0 && (
                          <span>${entryMetric.cost.amount.toFixed(entryMetric.cost.amount < 0.1 ? 4 : 2)}</span>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => handleCopy(entry.id, displayAssistantText)}
                      className="ml-auto inline-flex items-center gap-1 opacity-60 transition hover:opacity-100 hover:text-[var(--text-primary)]"
                    >
                      {copiedId === entry.id ? <Check size={11} /> : <Copy size={11} />}
                      <span>{t('复制', 'Copy')}</span>
                    </button>
                  </div>
                </div>
              )
            }).flatMap((message, idx) => {
              const turn = turns[idx]
              if (turn.end !== idx) return [message]
              const generating = pending && idx === blocks.length - 1
              if (!turn.files.length && !generating) return [message]
              return [message, (
                <div key={`artifacts-${turn.start}`} className="flex flex-col items-start gap-2.5" data-select-none>
                  {turn.files.map((file) => file.kind === 'image' || file.kind === 'svg'
                    ? <ChatImage key={`${file.id}:${file.updatedAt}`} name={file.title} target={file.target} hostId={executionHostId} onOpen={openPreview} />
                    : <ArtifactCard key={file.id} file={file} onOpen={() => openPreview(file.target)} />)}
                  {generating && <ArtifactCard onOpen={() => setPreview({ sessionId: session.id, after: artifacts[0]?.updatedAt ?? 0 })} />}
                </div>
              )]
            })
          )}

          {/* Live TurnStatus & Streaming Token Speed Bar */}
          {running && turnPhase !== 'idle' && !(stepsAreLive && !retry && turnPhase !== 'approval') && (
            <div
              className={`flex flex-wrap items-center justify-between gap-2 text-[12px] ${
                retry || turnPhase === 'approval' ? 'rounded-[11px] border px-3 py-2' : 'px-1.5'
              }`}
              style={{
                background: retry || turnPhase === 'approval' ? 'var(--bg-card-soft)' : undefined,
                borderColor: 'var(--warning)',
                color: 'var(--text-secondary)',
              }}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {retry || turnPhase === 'approval'
                  ? <span className="ks-turn-dot h-2 w-2 shrink-0 rounded-full" style={{ background: 'var(--warning)' }} />
                  : <ThinkingBars />}
                <span className="font-medium" style={{ color: 'var(--text-primary)' }} role="status">
                  {retry ? t(
                    `模型服务暂时不可用${retryCode}，第 ${retry.attempt} 次重试中。可停止后切换模型。`,
                    `Model service unavailable${retryCode}. Retry ${retry.attempt} in progress. Stop to switch models.`,
                  ) : phaseLabel[turnPhase]}
                </span>
                {!retry && liveInfo}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Floating Follow-Latest Pill when user scrolled up during streaming */}
      {showFollowBtn && (
        <div className="pointer-events-none absolute right-0 bottom-[132px] left-0 z-20 flex justify-center">
          <button
            type="button"
            onClick={scrollToLatest}
            className="pointer-events-auto inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-semibold shadow-lg transition hover:brightness-105"
            style={{
              background: 'var(--fill-ink)',
              color: 'var(--on-fill)',
            }}
          >
            <span>{running ? t('↓ 跟随最新输出', '↓ Follow live output') : t('↓ 回到底部', '↓ Jump to bottom')}</span>
            {running && (
              <span className="ks-turn-dot h-2 w-2 rounded-full" style={{ background: 'var(--fox)' }} />
            )}
          </button>
        </div>
      )}

      <div data-select-none className="shrink-0 px-5 pt-1 pb-4">
        <div className="mx-auto w-full max-w-[780px]">
          <AgentLiveDock
            session={session}
            running={running}
            local={executionHostId === 'local'}
            onOpenPanel={onOpenPanel}
          />
          <BackgroundTasks session={session} running={running} local={executionHostId === 'local'} onOpenTerminal={onOpenTerminal} />
          {session.watch && (
            <div className="mb-1.5 flex items-center gap-2 rounded-[10px] border px-3 py-1.5 text-[12px]" title={session.watch.prompt}
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)', color: 'var(--text-secondary)' }}>
              <Clock size={13} className="shrink-0" style={{ color: 'var(--fox)' }} />
              <span className="min-w-0 flex-1 truncate">
                {t(`等「${session.watch.sessions.map((s) => s.title).join('」「')}」结束后自动继续`, `Continues when ${session.watch.sessions.map((s) => `"${s.title}"`).join(', ')} finish`)}
              </span>
              {executionHostId === 'local' && (
                <button type="button" onClick={() => void rpc('acp.cancelWatch', { sessionId: session.id }).catch(() => {})}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] hover:bg-[var(--bg-hover)]">{t('取消等待', 'Cancel')}</button>
              )}
            </div>
          )}
          <HsocialComposer
            key={session.id}
            variant="thread"
            footerLeft={<>
              <span className="inline-flex items-center gap-1.5 px-1 text-[var(--text-secondary)]" title={executionHostName}>
                <Monitor size={13} /><span className="hidden max-w-[140px] truncate @[460px]:inline">{executionHostName}</span>
              </span>
              <span className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[var(--text-secondary)]" title={session.projectName || ''}>
                <Folder size={13} className="shrink-0 text-[var(--accent)]" />
                <span className="max-w-[140px] truncate">{session.projectName || t('默认工作区', 'Default workspace')}</span>
              </span>
              {session.projectId && !deniedFolder && <GitBranchPicker hostId={executionHostId} projectId={session.projectId}
                projectName={session.projectName ?? ''} hostName={executionHostName} running={running}
                readOnly={permissionCeiling === 'readonly'} offline={executionOffline} />}
            </>}
            draftId={draftKey(executionHostId, 'session', session.id)}
            permissionCeiling={permissionCeiling}
            hostId={executionHostId}
            remote={executionHostId !== 'local'}
            deniedFolder={deniedFolder}
            blockedReason={executionOffline ? t('执行设备已离线，恢复连接后可继续。', 'Execution device offline. Reconnect to continue.') : undefined}
            agents={agents}
            selectedAgentId={selectedAgentId}
            selectedModelId={selectedModelId}
            selectedEffort={selectedEffort}
            fastMode={Boolean(session.fastMode)}
            fastModeState={session.fastModeState ?? null}
            fastModeDisabledReason={session.fastModeDisabledReason ?? null}
            onChangeFastMode={onChangeFastMode}
            sessionId={session.id}
            remoteSessionId={session.remoteSessionId ?? null}
            onCopyText={onCopyText}
            onOpenUsage={onOpenUsage}
            onOpenAgentSettings={onOpenAgentSettings}
            permissionMode={permissionMode}
            agentPermissionMode={agentPermissionMode}
            running={running}
            draftPrompt={draftPrompt}
            onConsumeDraftPrompt={onConsumeDraftPrompt}
            queuedPrompts={session.queuedPrompts ?? []}
            onRemoveQueuedPrompt={onRemoveQueuedPrompt}
            onSelectAgentModel={onSelectAgentModel}
            onChangeEffort={onChangeEffort}
            onChangePermissionMode={onChangePermissionMode}
            onSend={onSendPrompt}
            onCancel={onCancelPrompt}
            onPreviewFile={onPreviewFile}
            onRefreshAgents={onRefreshAgents}
            onInstallAgent={onInstallAgent}
            onUpdateAgent={onUpdateAgent}
            onCancelAgentJob={onCancelAgentJob}
            onCopyInstallCmd={onCopyInstallCmd}
            telemetry={telemetry}
            plan={session.plan ?? null}
            latestReply={latestVoiceReply}
            awaitingApproval={turnPhase === 'approval'}
            projectName={session.projectName ?? null}
            onCompactContext={onCompactContext}
            compacting={compacting}
          />
        </div>
      </div>
    </div>
  )
}

/** Render `**bold**`, `` `code` ``, and external links inside reasoning/notes without a full block pass. */
function InlineEmphasis({ text }: { text: string }) {
  const { t } = useDesktopI18n()
  const openExternalTitle = (href: string) => t(`在外部浏览器打开 ${href}`, `Open ${href} in external browser`)
  const renderNodes = (nodes: InlineMarkdownNode[], prefix = 'ie'): ReactNode[] =>
    nodes.map((node, i) => {
      const key = `${prefix}-${i}`
      switch (node.kind) {
        case 'text':
          return <span key={key}>{node.value}</span>
        case 'strong':
          return <strong key={key} style={{ color: 'var(--text-secondary)' }}>{renderNodes(node.children, `${key}-b`)}</strong>
        case 'em':
          return <em key={key} className="italic">{renderNodes(node.children, `${key}-i`)}</em>
        case 'del':
          return <del key={key} className="opacity-65">{renderNodes(node.children, `${key}-s`)}</del>
        case 'code':
          if (node.externalUrl) {
            const href = node.externalUrl
            return (
              <a
                key={key}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                title={openExternalTitle(href)}
                onClick={(e) => handleExternalLinkClick(e, href)}
                className="font-mono-code cursor-pointer rounded px-1 text-[11.5px] underline decoration-current/45 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
                style={{ background: 'var(--bg-subtle)', color: 'var(--send)' }}
              >
                {node.value}
                <ExternalLink size={10} aria-hidden="true" className="ml-0.5 inline-block align-[-1px] opacity-75" />
              </a>
            )
          }
          return <code key={key} className="font-mono-code rounded px-1 text-[11.5px]" style={{ background: 'var(--bg-subtle)' }}>{node.value}</code>
        case 'link':
          if (node.isFile) {
            return <code key={key} className="font-mono-code rounded px-1 text-[11.5px]" style={{ background: 'var(--bg-subtle)' }}>{node.label}</code>
          }
          return (
            <a
              key={key}
              href={node.href}
              target="_blank"
              rel="noopener noreferrer"
              title={openExternalTitle(node.href)}
              onClick={(e) => handleExternalLinkClick(e, node.href)}
              className="cursor-pointer underline decoration-1 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
              style={{ color: 'var(--send)' }}
            >
              {renderNodes(node.children, `${key}-c`)}
              <ExternalLink size={10} aria-hidden="true" className="ml-0.5 inline-block align-[-1px] opacity-70" />
            </a>
          )
        case 'autolink':
          return (
            <a
              key={key}
              href={node.href}
              target="_blank"
              rel="noopener noreferrer"
              title={openExternalTitle(node.href)}
              onClick={(e) => handleExternalLinkClick(e, node.href)}
              className="cursor-pointer underline decoration-1 underline-offset-2 transition hover:opacity-80 [overflow-wrap:anywhere]"
              style={{ color: 'var(--send)' }}
            >
              {node.display}
              <ExternalLink size={10} aria-hidden="true" className="ml-0.5 inline-block align-[-1px] opacity-70" />
            </a>
          )
      }
    })
  return <>{renderNodes(tokenizeInlineMarkdown(text, { stripHeadingPrefix: false }))}</>
}

/** Files a reply offers: each real file once, and only files that exist. */
function ReplyFiles({ files, session, hostId, settled, listed, onOpen }: {
  files: string[]
  session: AcpSessionDetail
  hostId: string
  settled: boolean
  listed: string[]
  onOpen: (target: string) => void
}) {
  const { t } = useDesktopI18n()
  const project = session.projectId ? { id: session.projectId, path: session.projectPath } : null
  const unique = uniqueFileTargets(files, project, session.id, listed)
  const key = unique.map((f) => f.target).join('\n')
  const [missing, setMissing] = useState<string[]>([])
  useEffect(() => {
    if (hostId !== 'local' || !settled || !key) return
    let live = true
    rpc<{ missing: string[] }>('files.probe', { targets: key.split('\n') }).then((res) => { if (live) setMissing(res.missing) }).catch(() => {})
    return () => { live = false }
  }, [key, hostId, settled])
  const shown = unique.filter((f) => !missing.includes(f.target))
  if (!shown.length) return null
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      {shown.map(({ ref, target }) => {
        const name = target.split('/').pop() || target
        if (isImageFile(name)) {
          return <ChatImage key={target} name={name} target={target} hostId={hostId} onOpen={() => onOpen(ref)} />
        }
        return (
          <button
            key={target}
            type="button"
            onClick={() => onOpen(ref)}
            title={t('全屏预览', 'Preview full screen')}
            className="flex max-w-full cursor-pointer items-center gap-2 rounded-[10px] border px-3 py-1.5 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
            style={{ background: 'var(--bg-card)', borderColor: 'var(--border-default)' }}
          >
            <span className="rounded px-1.5 py-0.5 font-mono-code text-[10px] font-bold" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
              {(name.split('.').pop() || '').toUpperCase()}
            </span>
            <span className="max-w-[260px] truncate font-medium" style={{ color: 'var(--text-primary)' }}>{name}</span>
            <Eye size={13} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
          </button>
        )
      })}
    </div>
  )
}

interface TouchedFile {
  path: string
  status: 'writing' | 'done' | 'error'
  verb: 'write' | 'edit'
}

const FILE_TOOL_RE = /^(write|create|edit|multiedit|notebookedit|apply_patch|str_replace_editor)\s+(.+)$/i

/** Files the agent created or edited in a steps block, latest status per path. */
export function touchedFilesFromSteps(entries: StepEntry[]): TouchedFile[] {
  const byPath = new Map<string, TouchedFile>()
  for (const e of entries) {
    if (e.kind !== 'tool') continue
    const m = unwrapShellCommand((e.command || '').trim()).match(FILE_TOOL_RE)
    if (!m) continue
    const verb = /^(write|create)$/i.test(m[1]) ? 'write' : 'edit'
    for (const raw of m[2].split(/,\s+/)) {
      const path = raw.trim().replace(/^["']|["']$/g, '')
      if (!path || path.length > 400) continue
      byPath.set(path, {
        path,
        verb: byPath.get(path)?.verb === 'write' ? 'write' : verb,
        status: e.status === 'running' ? 'writing' : e.status === 'error' || e.status === 'cancelled' ? 'error' : 'done',
      })
    }
  }
  return [...byPath.values()]
}

const PREVIEW_KIND: Record<string, string> = {
  pptx: 'PPT', ppt: 'PPT', key: 'PPT', docx: 'Word', doc: 'Word', xlsx: 'Excel', csv: 'CSV', pdf: 'PDF',
  html: '网页', htm: '网页', svg: '设计', png: '图片', jpg: '图片', jpeg: '图片', webp: '图片', gif: '图片', avif: '图片', bmp: '图片', md: '文稿', mp4: '视频', mov: '视频', webm: '视频', mp3: '音频', m4a: '音频', wav: '音频',
}

/** A long list folds to this many rows, which also keeps its height still while files are added. */
const FILES_SHOWN = 4

/**
 * Drafts and files produced in a turn: visible even when the steps are
 * collapsed, shows "writing…" while the tool runs, opens in the preview panel.
 */
function TurnFilesCard({
  files,
  projectPath,
  onOpen,
}: {
  files: TouchedFile[]
  projectPath?: string | null
  onOpen?: (target: string) => void
}) {
  const { t } = useDesktopI18n()
  const [showAll, setShowAll] = useState(false)
  const writing = files.filter((f) => f.status === 'writing').length
  const normProj = projectPath ? projectPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/' : ''
  const rows = files.map((f) => {
    const path = f.path.replace(/\\/g, '/')
    const shown = normProj && path.toLowerCase().startsWith(normProj.toLowerCase()) ? path.slice(normProj.length) : path
    const cut = shown.lastIndexOf('/')
    const name = shown.slice(cut + 1) || shown
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
    return { ...f, shown, name, dir: cut > 0 ? shown.slice(0, cut) : '', ext, kind: PREVIEW_KIND[ext] }
  })
  // Things made to be looked at come before source files.
  const ordered = [...rows.filter((f) => f.kind), ...rows.filter((f) => !f.kind)]
  const foldable = files.length > FILES_SHOWN + 1
  const visible = foldable && !showAll ? ordered.slice(0, FILES_SHOWN) : ordered
  return (
    <div className="mt-2 mb-2 rounded-[11px] border p-1" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
      <div className="px-2 pt-1 pb-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
        {writing > 0 ? t(`正在生成 ${writing} 个文件…`, `Writing ${writing} file(s)…`) : t(`${files.length} 个文件已生成或修改`, `${files.length} file(s) created or changed`)}
      </div>
      {visible.map((f) => (
        <button
          key={f.path}
          type="button"
          disabled={!onOpen || f.status === 'writing'}
          onClick={() => onOpen?.(f.path)}
          className="group/file flex h-[30px] w-full items-center gap-2 rounded-[7px] px-2 text-left text-[12.5px] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:hover:bg-transparent"
        >
          <span className="font-mono-code w-[38px] shrink-0 text-[10px] font-semibold" style={{ color: f.kind ? 'var(--fox-ink)' : 'var(--text-tertiary)' }}>
            {f.kind || f.ext.toUpperCase().slice(0, 5) || 'FILE'}
          </span>
          <span className="max-w-[60%] shrink-0 truncate font-medium" style={{ color: 'var(--text-primary)' }}>{f.name}</span>
          <span className="min-w-0 flex-1 truncate text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>{f.dir}</span>
          {f.status === 'writing' ? (
            <span className="flex shrink-0 items-center gap-1 text-[11.5px]" style={{ color: 'var(--send)' }}><Loader2 size={12} className="animate-spin" />{t('生成中', 'Writing')}</span>
          ) : f.status === 'error' ? (
            <span className="flex shrink-0 items-center gap-1 text-[11.5px]" style={{ color: 'var(--danger)' }}><AlertCircle size={12} />{t('失败', 'Failed')}</span>
          ) : onOpen && (
            <span className="shrink-0 text-[11.5px] opacity-0 transition-opacity group-hover/file:opacity-100 group-focus-visible/file:opacity-100" style={{ color: 'var(--text-secondary)' }}>
              {f.verb === 'write' ? t('预览', 'Open') : t('查看', 'View')}
            </span>
          )}
        </button>
      ))}
      {foldable && (
        <button
          type="button"
          onClick={() => setShowAll(!showAll)}
          aria-expanded={showAll}
          className="flex h-[28px] w-full items-center gap-1 rounded-[7px] px-2 text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-tertiary)' }}
        >
          <ChevronRight size={12} className={`transition-transform ${showAll ? '-rotate-90' : 'rotate-90'}`} />
          {showAll ? t('收起', 'Show less') : t(`其余 ${files.length - FILES_SHOWN} 个文件`, `${files.length - FILES_SHOWN} more files`)}
        </button>
      )}
    </div>
  )
}

/** Compact header badge + popover to copy hsocial session ID, underlying CLI session ID, resume command & redacted diagnostics. */
function SessionIdInspector({
  session,
  previousCliId,
  telemetry,
  onCopyText,
}: {
  session: AcpSessionDetail
  previousCliId: string | null
  telemetry: SessionTelemetrySnapshot | null
  onCopyText: (text: string, label: string) => void
}) {
  const { t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const cliAgent = session.lastRemoteAgentId || session.agentId
  const cliId = session.remoteSessionId || ''
  const resumeCmd = cliId
    ? cliAgent === 'claude-code'
      ? `claude --resume ${cliId}`
      : cliAgent === 'codex'
        ? `codex resume ${cliId}`
        : ''
    : ''
  const cliLabel =
    cliAgent === 'codex'
      ? t('底层 Codex Thread ID', 'Codex Thread ID')
      : cliAgent === 'claude-code'
        ? t('底层 Claude CLI 会话 ID', 'Claude CLI Session ID')
        : t('底层 CLI / ACP 会话 ID', 'Underlying CLI / ACP Session ID')

  const copyDiagnostics = () => {
    const lines = [
      `hsocial_session_id: ${session.id}`,
      `cli_session_id: ${cliId || '(pending)'}`,
      ...(previousCliId ? [`previous_cli_session_id: ${previousCliId}`] : []),
      `agent: ${session.agentId}`,
      `model: ${session.modelId || 'default'}`,
      ...(session.effort ? [`effort: ${session.effort}`] : []),
      ...(session.fastMode ? [`fast_mode: ${session.fastModeState || 'requested'}`] : []),
      `permission: ${session.agentPermissionMode || session.permissionMode}`,
      ...(session.projectName ? [`project: ${session.projectName}`] : []),
      ...(telemetry ? [`context: ${formatCompactTokens(telemetry.totalTokens)}/${formatCompactTokens(telemetry.contextWindow)} (${telemetry.contextPct}%)`] : []),
    ]
    onCopyText(lines.join('\n'), t('脱敏排障摘要', 'Diagnostics'))
  }

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={t('查看并复制工作台会话 ID 与底层 CLI 会话 ID', 'Inspect & copy workbench and underlying CLI session IDs')}
        className="font-mono-code inline-flex h-[24px] items-center gap-1 rounded-[7px] border px-2 text-[11px] transition hover:bg-[var(--bg-hover)]"
        style={{
          borderColor: open ? 'var(--accent-border)' : 'var(--border-default)',
          background: open ? 'var(--accent-soft)' : 'var(--bg-card)',
          color: open ? 'var(--accent)' : 'var(--text-secondary)',
        }}
      >
        <span>ID</span>
        <span>{session.id.slice(0, 11)}</span>
        <ChevronDown size={11} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('会话标识与排障溯源', 'Session IDs & diagnostics')}
          className="ks-picker-popover absolute top-[calc(100%+6px)] right-0 z-30 w-[min(360px,calc(100vw-32px))] p-3 text-[12px]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('会话标识与排障溯源', 'Session IDs & Diagnostics')}
            </span>
            <span className="rounded-full px-2 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}>
              {t('零密钥 · 仅 ID', 'IDs only')}
            </span>
          </div>
          <p className="mt-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('定位 CLI 日志、反馈问题或在终端续接会话时可直接复制。', 'Copy IDs to trace CLI logs, report bugs, or resume in terminal.')}
          </p>

          <div className="mt-2 space-y-1.5">
            <div className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ background: 'var(--bg-card-soft)' }}>
              <div className="min-w-0 flex-1">
                <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('工作台会话 ID (session.id)', 'Workbench Session ID')}</div>
                <div className="font-mono-code truncate text-[11.5px]" style={{ color: 'var(--text-primary)' }} title={session.id}>{session.id}</div>
              </div>
              <button
                type="button"
                onClick={() => onCopyText(session.id, t('工作台会话 ID', 'Session ID'))}
                className="hs-btn-surface inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
              >
                <Copy size={11} />
                <span>{t('复制', 'Copy')}</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ background: 'var(--bg-card-soft)' }}>
              <div className="min-w-0 flex-1">
                <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{cliLabel}</div>
                <div className="font-mono-code truncate text-[11.5px]" style={{ color: cliId ? 'var(--text-primary)' : 'var(--text-tertiary)' }} title={cliId}>
                  {cliId || t('首轮对话完成后由 CLI 生成', 'Assigned after first turn')}
                </div>
              </div>
              {cliId && (
                <button
                  type="button"
                  onClick={() => onCopyText(cliId, t('底层 CLI 会话 ID', 'CLI Session ID'))}
                  className="hs-btn-surface inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
                >
                  <Copy size={11} />
                  <span>{t('复制', 'Copy')}</span>
                </button>
              )}
            </div>

            {resumeCmd && (
              <div className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ background: 'var(--bg-card-soft)' }}>
                <div className="min-w-0 flex-1">
                  <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('终端续接命令', 'Terminal resume command')}</div>
                  <div className="font-mono-code truncate text-[11.5px]" style={{ color: 'var(--text-primary)' }} title={resumeCmd}>{resumeCmd}</div>
                </div>
                <button
                  type="button"
                  onClick={() => onCopyText(resumeCmd, t('续接命令', 'Resume command'))}
                  className="hs-btn-surface inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
                >
                  <Copy size={11} />
                  <span>{t('复制', 'Copy')}</span>
                </button>
              </div>
            )}

            {previousCliId && (
              <div className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ background: 'var(--bg-card-soft)' }}>
                <div className="min-w-0 flex-1">
                  <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('压缩前旧 CLI 会话 ID', 'Pre-compaction CLI ID')}</div>
                  <div className="font-mono-code truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }} title={previousCliId}>{previousCliId}</div>
                </div>
                <button
                  type="button"
                  onClick={() => onCopyText(previousCliId, t('压缩前 CLI ID', 'Previous CLI ID'))}
                  className="hs-btn-surface inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
                >
                  <Copy size={11} />
                  <span>{t('复制', 'Copy')}</span>
                </button>
              </div>
            )}
          </div>

          <div className="mt-2.5 flex items-center justify-between gap-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
            <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{t('不含密钥与本机路径', 'No secrets or local paths')}</span>
            <button type="button" onClick={copyDiagnostics} className="hs-btn-surface inline-flex h-6.5 items-center gap-1 px-2.5 text-[11px] font-medium">
              <Copy size={11} />
              <span>{t('复制排障摘要', 'Copy diagnostics')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Collapsible pre-compaction history card: preserves full prior turns on demand without bloating live model context. */
function CompactionArchiveCard({
  compaction,
  archivedEntries,
  onCopyText,
}: {
  compaction: AcpCompactionEntry
  archivedEntries: AcpEntry[]
  onCopyText: (text: string, label: string) => void
}) {
  const { t } = useDesktopI18n()
  const [showSummary, setShowSummary] = useState(false)
  const [showArchive, setShowArchive] = useState(false)
  const [visibleCount, setVisibleCount] = useState(20)

  const savedPct =
    compaction.tokensBefore > 0 && compaction.tokensBefore > compaction.tokensAfter
      ? Math.round(((compaction.tokensBefore - compaction.tokensAfter) / compaction.tokensBefore) * 100)
      : 0

  const readableEntries = useMemo(
    () => archivedEntries.filter((e) => e.kind === 'user' || e.kind === 'assistant' || e.kind === 'tool' || e.kind === 'error'),
    [archivedEntries],
  )
  const shown = readableEntries.slice(0, visibleCount)

  return (
    <div className="overflow-hidden rounded-[12px] border" style={{ borderColor: 'var(--border-default)', background: 'var(--bg-surface)' }}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
            {t('已压缩归档', 'Compacted archive')}
          </span>
          <span style={{ color: 'var(--text-primary)' }}>
            {t(
              `前 ${Math.max(1, compaction.compactedTurns)} 轮对话（${readableEntries.length || compaction.compactedCount} 条记录）`,
              `Prior ${Math.max(1, compaction.compactedTurns)} turns (${readableEntries.length || compaction.compactedCount} entries)`,
            )}
          </span>
          {compaction.tokensBefore > 0 && (
            <span className="font-mono-code text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              {formatCompactTokens(compaction.tokensBefore)} → {formatCompactTokens(compaction.tokensAfter)}
              {savedPct > 0 ? t(`（省 ${savedPct}%）`, ` (-${savedPct}%)`) : ''}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-expanded={showSummary}
            onClick={() => setShowSummary((v) => !v)}
            className="hs-btn-surface h-6.5 px-2.5 text-[11.5px]"
          >
            {showSummary ? t('收起摘要', 'Hide summary') : t('查看摘要', 'Summary')}
          </button>
          {readableEntries.length > 0 && (
            <button
              type="button"
              aria-expanded={showArchive}
              onClick={() => setShowArchive((v) => !v)}
              className="hs-btn-surface inline-flex h-6.5 items-center gap-1 px-2.5 text-[11.5px]"
            >
              {showArchive ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{showArchive ? t('收起历史', 'Hide history') : t(`展开历史 (${readableEntries.length})`, `History (${readableEntries.length})`)}</span>
            </button>
          )}
        </div>
      </div>

      {showSummary && (
        <div
          className="border-t px-3.5 py-2.5 text-[12px] leading-relaxed whitespace-pre-wrap"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
        >
          {compaction.summary}
        </div>
      )}

      {showArchive && readableEntries.length > 0 && (
        <div className="border-t px-3.5 py-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-app)' }}>
          <div
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-[11.5px]"
            style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
          >
            <span>{t('以下为压缩前完整原文，仅供查阅与复制，不再计入当前模型上下文。', 'Archived pre-compaction history for reading only; excluded from live model context.')}</span>
            {compaction.previousRemoteSessionId && (
              <button
                type="button"
                onClick={() => onCopyText(compaction.previousRemoteSessionId!, t('压缩前 CLI ID', 'Pre-compaction CLI ID'))}
                className="font-mono-code text-[11px] hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                {t('旧 CLI ID: ', 'Old CLI ID: ')}{compaction.previousRemoteSessionId.slice(0, 10)}…
              </button>
            )}
          </div>

          <div className="space-y-3 border-l-2 border-dashed pl-3.5 opacity-90" style={{ borderColor: 'var(--border-strong)' }}>
            {shown.map((e) => {
              if (e.kind === 'user') {
                const txt = stripBotContextHeader(e.text)
                return (
                  <div key={e.id} className="flex flex-col items-end gap-0.5">
                    <div className="max-w-[88%] rounded-[12px] px-3 py-2 text-[13px] whitespace-pre-wrap break-words" style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)' }}>
                      <ExternalLinkText text={txt} />
                    </div>
                    <div className="flex items-center gap-2 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      <span>{new Date(e.at).toLocaleTimeString()}</span>
                      <button type="button" className="hover:underline" onClick={() => onCopyText(txt, t('历史消息', 'Archived message'))}>
                        {t('复制', 'Copy')}
                      </button>
                    </div>
                  </div>
                )
              }
              if (e.kind === 'tool') {
                return (
                  <div
                    key={e.id}
                    className="flex items-center gap-2 rounded-[8px] border px-2.5 py-1.5 text-[11.5px]"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                  >
                    <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}>
                      {e.category || 'tool'}
                    </span>
                    <span className="font-mono-code min-w-0 flex-1 truncate" title={e.command || e.title}>{e.title || e.command}</span>
                    <span className="text-[10.5px]" style={{ color: e.status === 'error' ? 'var(--danger)' : 'var(--text-tertiary)' }}>{e.status}</span>
                  </div>
                )
              }
              if (e.kind === 'error') {
                return (
                  <div key={e.id} className="rounded-[8px] px-3 py-2 text-[12px]" style={{ background: 'var(--danger-tint)', color: 'var(--danger)' }}>
                    <ExternalLinkText text={e.text} linkColor="currentColor" />
                  </div>
                )
              }
              if (e.kind === 'assistant') {
                const cleanText = stripBotActionTags(e.text)
                return (
                  <div key={e.id} className="space-y-1">
                    <div className="text-[13px] leading-relaxed whitespace-pre-wrap break-words" style={{ color: 'var(--text-primary)' }}>
                      <ExternalLinkText text={cleanText.length > 1800 ? `${cleanText.slice(0, 1800)}…` : cleanText} />
                    </div>
                    <div className="flex items-center gap-2 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      <span>{new Date(e.at).toLocaleTimeString()}</span>
                      <button type="button" className="hover:underline" onClick={() => onCopyText(cleanText, t('历史回复', 'Archived reply'))}>
                        {t('复制全文', 'Copy full')}
                      </button>
                    </div>
                  </div>
                )
              }
              return null
            })}
          </div>

          {readableEntries.length > visibleCount && (
            <div className="mt-3 flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setVisibleCount((n) => n + 20)}
                className="hs-btn-surface h-7 px-3 text-[11.5px]"
              >
                {t(`再展开 20 条（剩余 ${readableEntries.length - visibleCount} 条）`, `Load 20 more (${readableEntries.length - visibleCount} left)`)}
              </button>
              <button
                type="button"
                onClick={() => setVisibleCount(readableEntries.length)}
                className="set-link text-[11.5px]"
              >
                {t('全部展开', 'Show all')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
