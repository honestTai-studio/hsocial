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
import { useEffect, useMemo, useRef, useState, type ReactNode, useLayoutEffect } from 'react'
import { coverImageSrc, exportDatasetFull, openExternalUrl, rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { formatCount, getPlatformVisual } from '../lib/platform-meta'
import type {
  AcpAgentInfo,
  AgentPlan,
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
import type { SidePanelTab } from '../components/SidePanel'
import { AgentMark } from '../components/AgentMark'
import { getModelEffortInfo } from '../components/AgentModelPicker'
import {
  attachmentTarget,
  extractPreviewableFilesFromText,
  isPreviewableFileReference,
} from '../lib/file-preview-utils'
import { extractLinksFromText, splitTextWithLinks } from '../lib/link-utils'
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
  onChangePermissionMode: (mode: AcpPermissionMode, nativeModeId?: string) => void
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
  onOpenUrl?: (url: string) => void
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

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\[[^\]]+\]\((?:https?:\/\/|file:\/\/)[^\s)]+\)|\*\*(?:(?!\*\*)[\s\S])+\*\*|__(?:(?!__)[\s\S])+__|~~[^~\n]+~~|(?<![*\w])\*[^*\n]+\*(?!\*))/g

function renderInlineFormatting(
  line: string,
  depth = 0,
  onPreviewFile?: (target: string) => void,
): ReactNode[] {
  if (!line) return []
  const cleaned = depth === 0 ? line.replace(/^\s*#{1,6}\s+/, '') : line
  if (depth > 4) return [<span key="raw">{cleaned}</span>]

  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g')
  let idx = 0

  while ((match = re.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(<span key={`t-${idx++}`}>{cleaned.slice(lastIndex, match.index)}</span>)
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      const innerCode = token.slice(1, -1)
      if (onPreviewFile && isPreviewableFileReference(innerCode)) {
        nodes.push(
          <button
            key={`fp-${idx++}`}
            type="button"
            onClick={() => onPreviewFile(innerCode)}
            title="点击在右侧预览栏直接渲染查看该文档"
            className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono-code text-[12px] font-medium transition hover:opacity-85"
            style={{
              background: 'var(--fox-soft)',
              color: 'var(--fox-ink)',
              boxShadow: '0 0 0 0.5px var(--border-default)',
            }}
          >
            <FileText size={11.5} className="shrink-0" />
            <span>{innerCode}</span>
          </button>,
        )
      } else {
        nodes.push(
          <code key={`c-${idx++}`} className="hs-code-inline">
            {innerCode}
          </code>,
        )
      }
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(((?:https?:\/\/|file:\/\/)[^\s)]+)\)$/)
      if (linkMatch) {
        const [, label, href] = linkMatch
        if (href.startsWith('file://')) {
          if (onPreviewFile && isPreviewableFileReference(href)) {
            nodes.push(
              <button
                key={`flp-${idx++}`}
                type="button"
                onClick={() => onPreviewFile(href)}
                title="点击在右侧预览栏直接渲染查看该文档"
                className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono-code text-[12px] font-medium transition hover:opacity-85"
                style={{
                  background: 'var(--fox-soft)',
                  color: 'var(--fox-ink)',
                  boxShadow: '0 0 0 0.5px var(--border-default)',
                }}
              >
                <FileText size={11.5} className="shrink-0" />
                <span>{label}</span>
              </button>,
            )
          } else {
            nodes.push(
              <code key={`fl-${idx++}`} className="hs-code-inline">
                {label}
              </code>,
            )
          }
        } else {
          nodes.push(
            <a
              key={`a-${idx++}`}
              href={href}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                e.preventDefault()
                openExternalUrl(href)
              }}
              className="cursor-pointer underline decoration-1 underline-offset-2 transition hover:opacity-80"
              style={{ color: 'var(--send)' }}
            >
              {renderInlineFormatting(label, depth + 1)}
            </a>,
          )
        }
      } else {
        nodes.push(<span key={`p-${idx++}`}>{token}</span>)
      }
    } else if (
      ((token.startsWith('**') && token.endsWith('**')) ||
        (token.startsWith('__') && token.endsWith('__'))) &&
      token.length >= 4
    ) {
      nodes.push(
        <strong key={`b-${idx++}`} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
          {renderInlineFormatting(token.slice(2, -2), depth + 1, onPreviewFile)}
        </strong>,
      )
    } else if (token.startsWith('~~') && token.endsWith('~~') && token.length >= 4) {
      nodes.push(
        <del key={`s-${idx++}`} className="opacity-65">
          {renderInlineFormatting(token.slice(2, -2), depth + 1, onPreviewFile)}
        </del>,
      )
    } else if (token.startsWith('*') && token.endsWith('*') && token.length >= 3) {
      nodes.push(
        <em key={`i-${idx++}`} className="italic">
          {renderInlineFormatting(token.slice(1, -1), depth + 1, onPreviewFile)}
        </em>,
      )
    } else {
      nodes.push(<span key={`u-${idx++}`}>{token}</span>)
    }
    lastIndex = match.index + token.length
  }

  if (lastIndex < cleaned.length) {
    nodes.push(<span key={`t-${idx++}`}>{cleaned.slice(lastIndex)}</span>)
  }
  return nodes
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
                              {renderInlineFormatting(h, 0, onPreviewFile)}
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
                                {renderInlineFormatting(row[cIdx] || '—', 0, onPreviewFile)}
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
                        <div key={qIdx}>{renderInlineFormatting(ql, 0, onPreviewFile)}</div>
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
                      const titleContent = renderInlineFormatting(headingMatch[2], 0, onPreviewFile)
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
                          <div className="min-w-0 flex-1">{renderInlineFormatting(taskMatch[2], 0, onPreviewFile)}</div>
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
                          <div className="min-w-0 flex-1">{renderInlineFormatting(trimmed.replace(/^[-*•]\s+/, ''), 0, onPreviewFile)}</div>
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
                          <div className="min-w-0 flex-1">{renderInlineFormatting(numMatch[2], 0, onPreviewFile)}</div>
                        </div>
                      )
                    }
                    return <p key={lIdx}>{renderInlineFormatting(trimmed, 0, onPreviewFile)}</p>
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

/** Steps shown while a turn runs. Older ones stay behind a button, so the thread stops growing. */
const LIVE_STEPS = 8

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
}: {
  entries: StepEntry[]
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
  const hasRunningTool = entries.some((e) => e.kind === 'tool' && e.status === 'running')
  const activeStreamingThought = entries.find((e): e is ThoughtEntry => e.kind === 'thought' && Boolean(e.streaming))
  const isActivelyWorking = isLatestActive || hasRunningTool || Boolean(activeStreamingThought)

  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  // First step on screen while the turn runs. Null follows the newest steps.
  const [firstShown, setFirstShown] = useState<number | null>(null)
  const [showLiveDatasets, setShowLiveDatasets] = useState(false)
  const thoughtBoxRef = useRef<HTMLDivElement | null>(null)
  const thoughtStickyRef = useRef(true)

  // Open for the whole turn and folded once when it ends. Folding for every note the agent writes
  // between two tools would make the thread jump each time.
  const isOpen = manualOpen ?? !turnFinished
  const firstStep = turnFinished ? 0 : Math.min(firstShown ?? Infinity, Math.max(0, entries.length - LIVE_STEPS))

  const toolEntries = entries.filter((e): e is ToolEntry => e.kind === 'tool')
  const thoughtEntries = entries.filter((e): e is ThoughtEntry => e.kind === 'thought')
  const interimNotes = entries.filter((e): e is AssistantStepEntry => e.kind === 'assistant')
  const hasVisibleNarrative = thoughtEntries.length > 0 || interimNotes.length > 0 || toolEntries.length > 0

  // Auto-scroll live thought viewport only when user hasn't scrolled up to read earlier thought lines
  const latestThoughtLen = thoughtEntries[thoughtEntries.length - 1]?.text.length ?? 0
  useEffect(() => {
    if (!isOpen || !activeStreamingThought || !thoughtStickyRef.current) return
    const el = thoughtBoxRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [isOpen, activeStreamingThought, latestThoughtLen])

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

  const totalThoughtMs = thoughtEntries.reduce((sum, th) => sum + (th.durationMs || 0), 0)
  const thoughtDurStr = formatDurationSec(totalThoughtMs, isEn)

  const summaryParts: string[] = []
  if (activeStreamingThought || (isLatestActive && turnPhase === 'thinking')) {
    summaryParts.push(t('正在深度思考…', 'Thinking…'))
  } else if (thoughtEntries.length > 0) {
    summaryParts.push(
      thoughtDurStr ? t(`已思考 ${thoughtDurStr}`, `Thought for ${thoughtDurStr}`) : t('已思考', 'Thought'),
    )
  }
  if (hasRunningTool) {
    summaryParts.push(
      t(
        `正在执行工具（${toolEntries.length}）…`,
        `Running tools (${toolEntries.length})…`,
      ),
    )
  } else if (toolEntries.length > 0) {
    summaryParts.push(
      t(
        `${toolEntries.length} 次工具调用`,
        `${toolEntries.length} tool call${toolEntries.length > 1 ? 's' : ''}`,
      ),
    )
  }
  if (interimNotes.length > 0) {
    summaryParts.push(t(`${interimNotes.length} 条过程说明`, `${interimNotes.length} note${interimNotes.length > 1 ? 's' : ''}`))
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
          {isActivelyWorking && turnPhase !== 'writing' ? (
            <span className="ks-turn-dot h-2 w-2 rounded-full" style={{ background: 'var(--attention-dot)' }} />
          ) : !hasVisibleNarrative ? (
            <CheckCircle2 size={13} style={{ color: 'var(--success)' }} />
          ) : (
            <ChevronRight size={13.5} className={`transition-transform ${isOpen ? 'rotate-90' : ''}`} />
          )}
        </span>
        <span className="truncate font-medium">
          {summaryParts.join(' · ') || t('处理完成', 'Completed')}
        </span>
      </button>

      {isOpen && hasVisibleNarrative && (
        <div
          data-quotable-source={t('AI 执行过程', 'AI Execution Step')}
          data-quotable-kind="tool"
          className="ks-step-rail mt-1 space-y-0.5"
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
          {entries.slice(firstStep).map((e) => {
            if (e.kind === 'thought') {
              const isStreamingThis = Boolean(e.streaming)
              return (
                <div
                  key={e.id}
                  ref={isStreamingThis ? thoughtBoxRef : undefined}
                  onScroll={
                    isStreamingThis
                      ? (ev) => {
                          const el = ev.currentTarget
                          thoughtStickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28
                        }
                      : undefined
                  }
                  className={`whitespace-pre-wrap px-2 py-1 text-[12.5px] leading-[1.6] ${
                    turnFinished ? '' : 'max-h-[112px] overflow-y-auto'
                  }`}
                  style={{ color: 'var(--thread-quiet)' }}
                >
                  <InlineEmphasis text={e.text} />
                </div>
              )
            }

            if (e.kind === 'assistant') {
              return (
                <div
                  key={e.id}
                  className="px-2 py-1 text-[12.5px] leading-[1.6]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {e.text.includes('```')
                    ? <HsocialMarkdownProse text={e.text} onCopy={onCopyCode} onRunCommand={onRunCommand} />
                    : <InlineEmphasis text={e.text} />}
                </div>
              )
            }

            if (e.kind === 'tool') {
              const isRun = e.status === 'running'
              const isErr = e.status === 'error'
              const detailText = (e.output || '').trim()
              const cmdLine = unwrapShellCommand((e.command || '').trim())
              const titleText = unwrapShellCommand((e.title || '').trim())
              const showCmd = cmdLine && cmdLine !== titleText
              const outLines = detailText ? detailText.split('\n').length : 0
              const outPreview = detailText ? detailText.split('\n').map((l) => l.trim()).filter(Boolean).slice(-1)[0] || '' : ''
              return (
                <details
                  key={e.id}
                  data-quotable-source={titleText || t('工具输出', 'Tool Output')}
                  data-quotable-kind="tool"
                  className="group/tool text-[12px]"
                  // Reading one step keeps it on screen while newer ones arrive.
                  onToggle={(ev) => { if (ev.currentTarget.open && !turnFinished) setFirstShown(firstStep) }}
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-[7px] px-2 py-1 select-none hover:bg-[var(--bg-hover)]">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {isRun ? (
                        <Loader2 size={12} className="shrink-0 animate-spin" style={{ color: 'var(--send)' }} />
                      ) : isErr ? (
                        <AlertCircle size={12} className="shrink-0" style={{ color: 'var(--danger)' }} />
                      ) : (
                        <Check size={12} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                      )}
                      <span className="truncate font-mono-code text-[11.5px]" style={{ color: isRun ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
                        {titleText || cmdLine || t('执行工具', 'Tool call')}
                      </span>
                      {outPreview && !isRun && (
                        <span className="hidden min-w-0 truncate text-[11px] @[560px]:inline" style={{ color: isErr ? 'var(--danger)' : 'var(--text-tertiary)' }}>
                          → {outPreview.slice(0, 120)}
                        </span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {outLines > 0 && <span className="tabular">{t(`${outLines} 行`, `${outLines} lines`)}</span>}
                      {typeof e.durationMs === 'number' && e.durationMs > 0 && (
                        <span className="tabular">{e.durationMs >= 1000 ? `${(e.durationMs / 1000).toFixed(1)}s` : `${e.durationMs}ms`}</span>
                      )}
                      {(detailText || showCmd) && (
                        <ChevronRight size={11.5} className="transition-transform group-open/tool:rotate-90" />
                      )}
                    </span>
                  </summary>
                  {(detailText || showCmd) && (
                    <div className="space-y-1.5 py-1 pr-2 pl-[26px]">
                      {showCmd && (
                        <div className="font-mono-code break-all text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          $ {cmdLine}
                        </div>
                      )}
                      {detailText && (
                        <pre
                          className="font-mono-code max-h-[200px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] p-2 text-[11px] leading-relaxed"
                          style={{ background: 'var(--bg-code-block)', color: 'var(--text-secondary)' }}
                        >
                          {detailText}
                        </pre>
                      )}
                    </div>
                  )}
                </details>
              )
            }

            return null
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
  onChangePermissionMode,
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
  onOpenUrl,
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

  const turnPhase = useMemo(() => deriveTurnPhase(session.entries, running), [session.entries, running])
  const blocks = useMemo(() => groupEntriesIntoBlocks(session.entries, running), [session.entries, running])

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

  return (
    <div className="relative flex h-full min-h-0 flex-col">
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
          {telemetry && telemetry.turnCount > 0 && (
            <div className="flex items-center gap-3 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              <span className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
              <span
                className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium"
                style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
              >
                <span>
                  {t(
                    `对话上下文连续继承中 · ${telemetry.turnCount} 轮 · ${formatCompactTokens(telemetry.totalTokens)} tok (${telemetry.contextPct}%)`,
                    `Context linked · ${telemetry.turnCount} turns · ${formatCompactTokens(telemetry.totalTokens)} tok (${telemetry.contextPct}%)`,
                  )}
                </span>
              </span>
              <span className="h-px flex-1" style={{ background: 'var(--border-subtle)' }} />
            </div>
          )}
          {blocks.length === 0 ? (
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
                const touched = touchedFilesFromSteps(block.entries)
                return (
                  <div key={block.id}>
                  <TurnStepsBlock
                    entries={block.entries}
                    isLatestActive={isLast && running}
                    turnFinished={block.turnFinished}
                    turnPhase={isLast ? turnPhase : 'idle'}
                    datasetsById={datasetsById}
                    onInspectDataset={onInspectDatasetInBoard}
                    onOpenFullDataset={onOpenFullDataset}
                    onSelectItem={onSelectItem}
                    onCopyCode={(code) => onCopyText(code, t('已复制代码块', 'Code copied'))}
                    onRunCommand={onRunCommand}
                  />
                  {touched.length > 0 && <TurnFilesCard files={touched} projectPath={session.projectPath} onOpen={onPreviewFile} />}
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
                const handleOpenUserLink = (url: string) => {
                  if (onOpenUrl) onOpenUrl(url)
                  else void openExternalUrl(url)
                }
                return (
                  <div key={entry.id} className="group flex flex-col items-end gap-1">
                    {userAttachments.length > 0 && (
                      <div className="flex max-w-[82%] flex-wrap justify-end gap-1.5">
                        {userAttachments.map((att) => (
                          <button
                            key={att.id}
                            type="button"
                            onClick={() => { const target = attachmentTarget(att); if (target) onPreviewFile?.(target) }}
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
                        ))}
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
                                onClick={() => handleOpenUserLink(seg.link!.url)}
                                title={onOpenUrl ? t(`在右侧浏览器打开 ${seg.link.url}`, `Open ${seg.link.url} in browser panel`) : seg.link.url}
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
                            onClick={() => handleOpenUserLink(lk.url)}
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
                    <div className="min-w-0 flex-1 whitespace-pre-wrap">{entry.text}</div>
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
                    onPreviewFile={onPreviewFile}
                    onRunCommand={onRunCommand}
                  />
                  {previewFiles.length > 0 && onPreviewFile && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {previewFiles.map((fileRef) => {
                        const shortName = fileRef.replace(/^file:\/\//, '').split('/').pop() || fileRef
                        const ext = (shortName.split('.').pop() || '').toUpperCase()
                        return (
                          <button
                            key={fileRef}
                            type="button"
                            onClick={() => onPreviewFile(fileRef)}
                            className="flex cursor-pointer items-center gap-2 rounded-[10px] border px-3 py-1.5 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                            style={{
                              background: 'var(--bg-card)',
                              borderColor: 'var(--border-default)',
                              boxShadow: 'var(--shadow-card)',
                            }}
                          >
                            <span
                              className="rounded px-1.5 py-0.5 font-mono-code text-[10px] font-bold"
                              style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                            >
                              {ext}
                            </span>
                            <span className="max-w-[240px] truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                              {shortName}
                            </span>
                            <span className="flex items-center gap-1 text-[11px] font-medium" style={{ color: 'var(--control-on)' }}>
                              <Eye size={12} />
                              <span>右侧栏预览</span>
                            </span>
                          </button>
                        )
                      })}
                    </div>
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
            })
          )}

          {session.plan && session.plan.entries.length > 0 && (() => {
            const lastUser = [...session.entries].reverse().find((e) => e.kind === 'user')
            const lastUserAt = lastUser ? Date.parse(lastUser.at) : 0
            const fresh = running || !session.plan.updatedAt || !lastUserAt || session.plan.updatedAt >= lastUserAt
            return fresh ? <AgentPlanCard plan={session.plan} running={running} /> : null
          })()}

          {/* Live TurnStatus & Streaming Token Speed Bar */}
          {running && turnPhase !== 'idle' && (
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
                <span
                  className="ks-turn-dot h-2 w-2 shrink-0 rounded-full"
                  style={{
                    background: retry || turnPhase === 'approval' ? 'var(--warning)' : 'var(--attention-dot)',
                  }}
                />
                <span className="font-medium" style={{ color: 'var(--text-primary)' }} role="status">
                  {retry ? t(
                    `模型服务暂时不可用${retryCode}，第 ${retry.attempt} 次重试中。可停止后切换模型。`,
                    `Model service unavailable${retryCode}. Retry ${retry.attempt} in progress. Stop to switch models.`,
                  ) : phaseLabel[turnPhase]}
                </span>
                {telemetry?.live && !retry && (
                  <span className="tabular flex items-center gap-2 text-[11.5px]">
                    {telemetry.live.outputTokens > 0 && (
                      <span title={t('流式文本估算，回合结束后显示 Agent 返回的真实用量', 'Streaming estimate; real usage appears when the agent reports it')}>
                        ≈ {formatCompactTokens(telemetry.live.outputTokens)} tok
                      </span>
                    )}
                    <span style={{ color: 'var(--text-tertiary)' }}>
                      {formatDurationCompact(telemetry.live.elapsedMs)}
                    </span>
                  </span>
                )}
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
            onOpenUrl={onOpenUrl}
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

/** Strip `/bin/zsh -lc '…'` / `bash -c "…"` wrappers so the step shows what actually ran. */
export function unwrapShellCommand(cmd: string): string {
  const m = cmd.match(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z|fi)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/)
  if (!m) return cmd
  return m[2].replace(m[1] === '"' ? /\\"/g : /'\\''/g, m[1]).trim()
}

/** Render `**bold**` and `` `code` `` inside reasoning/notes without a full markdown pass. */
function InlineEmphasis({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          return <strong key={i} style={{ color: 'var(--text-secondary)' }}>{part.slice(2, -2)}</strong>
        }
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          return <code key={i} className="font-mono-code rounded px-1 text-[11.5px]" style={{ background: 'var(--bg-subtle)' }}>{part.slice(1, -1)}</code>
        }
        return <span key={i}>{part}</span>
      })}
    </>
  )
}

/** The agent's own step list (ACP plan / Codex plan / todo list), as reported. */
function AgentPlanCard({ plan, running }: { plan: AgentPlan; running: boolean }) {
  const { t } = useDesktopI18n()
  const [open, setOpen] = useState(true)
  const done = plan.entries.filter((e) => e.status === 'completed').length
  const total = plan.entries.length
  return (
    <div className="my-2 rounded-[11px] border text-[12.5px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
        style={{ color: 'var(--text-secondary)' }}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{t('执行计划', 'Plan')}</span>
        <span className="tabular text-[11.5px]">{done}/{total}</span>
        <span className="ml-auto h-1 w-24 overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
          <span className="block h-full rounded-full transition-all" style={{ width: `${total ? (done / total) * 100 : 0}%`, background: 'var(--success)' }} />
        </span>
      </button>
      {open && (
        <div className="space-y-1 border-t px-3 py-2" style={{ borderColor: 'var(--border-subtle)' }}>
          {plan.explanation && (
            <div className="pb-1 text-[12px] leading-relaxed" style={{ color: 'var(--thread-quiet)' }}>{plan.explanation}</div>
          )}
          {plan.entries.map((entry, i) => {
            const active = entry.status === 'in_progress'
            const complete = entry.status === 'completed'
            return (
              <div key={i} className="flex items-start gap-2 leading-[1.55]">
                <span className="mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  {complete ? (
                    <CheckCircle2 size={13} style={{ color: 'var(--success)' }} />
                  ) : active && running ? (
                    <Loader2 size={12} className="animate-spin" style={{ color: 'var(--send)' }} />
                  ) : (
                    <span className="h-2.5 w-2.5 rounded-full border" style={{ borderColor: active ? 'var(--send)' : 'var(--border-strong, var(--border-default))' }} />
                  )}
                </span>
                <span
                  style={{
                    color: complete ? 'var(--text-tertiary)' : active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    textDecoration: complete ? 'line-through' : undefined,
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  {entry.content}
                </span>
              </div>
            )
          })}
        </div>
      )}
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
