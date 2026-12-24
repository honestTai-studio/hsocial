import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  Activity,
  AlertCircle,
  ArrowDown,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Minus,
  Plus,
  SquareTerminal,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { rpc } from '../lib/api'
import { notifyProjectChange, workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import { notifyToolActivity } from '../lib/tool-activity'
import type { AcpEntry, AcpSessionDetail } from '../types'
import { ToolControlBar } from './ToolControlBar'

interface Tab { command?: string; id: string; name: string; agent: boolean; held: boolean; exitCode: number | null }
interface ReadResult extends Tab { output: string; cursor: number; more: boolean; reset: boolean }
type Send = <T>(action: string, params?: Record<string, unknown>) => Promise<T>
type ToolEntry = Extract<AcpEntry, { kind: 'tool' }>

const AGENT_LIVE_TAB = '__agent_live__'
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const SHELL_LIKE_CMD_RE = /^(?:bash|sh|zsh|fish|powershell|pwsh|cmd|git|npm|npx|pnpm|yarn|node|cargo|rustc|python\d*|pytest|go|make|rg|grep|sed|awk|find|ls|cat|head|tail|wc|curl|wget|docker|kubectl|vitest|tsc|eslint)\b/i
const EDIT_LIKE_CMD_RE = /^(?:write|create|edit|multiedit|notebookedit|apply_patch|str_replace_editor|preparing file)\b/i
const PLACEHOLDER_TITLE_RE = /^(?:terminal|preparing file(?:\.\.\.|…)?|tool|执行工具)$/i

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '')
}

function unwrapShell(cmd: string): string {
  const m = cmd.match(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z|fi)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/)
  return (m ? m[2] : cmd).replace(/\s+/g, ' ').trim()
}

function isShellTool(entry: ToolEntry): boolean {
  if (entry.category === 'shell') return true
  if (entry.category === 'edit' || entry.category === 'read' || entry.category === 'search' || entry.category === 'mcp') {
    return false
  }
  const cmd = unwrapShell((entry.command || '').trim())
  const title = unwrapShell((entry.title || '').trim())
  if (EDIT_LIKE_CMD_RE.test(cmd) || EDIT_LIKE_CMD_RE.test(title)) return false
  return /^terminal$/i.test(title) || SHELL_LIKE_CMD_RE.test(cmd) || SHELL_LIKE_CMD_RE.test(title)
}

function formatToolDisplayCommand(entry: ToolEntry): string {
  const title = unwrapShell((entry.title || '').trim())
  const cmd = unwrapShell((entry.command || '').trim())
  if (cmd && !PLACEHOLDER_TITLE_RE.test(cmd)) {
    if (title && !PLACEHOLDER_TITLE_RE.test(title) && title.length >= cmd.length) return title
    return cmd
  }
  return title || cmd || 'tool'
}

interface TerminalDockProps {
  /** 'local' or the server the terminal runs on. */
  hostId?: string
  projectId: string | null
  sessionId: string | null
  agentSession?: AcpSessionDetail | null
  agentRunning?: boolean
  focusAgentSeq?: number
  /** Show this terminal, e.g. a command just started from a reply. */
  focusTerminal?: { id: string; seq: number } | null
  onHide: () => void
  variant?: 'dock' | 'sidebar'
  agentName?: string
  onCountChange?: (count: number) => void
}

export function TerminalDock({
  hostId = 'local',
  projectId,
  sessionId,
  agentSession = null,
  agentRunning = false,
  focusAgentSeq = 0,
  focusTerminal = null,
  onHide,
  variant = 'dock',
  agentName,
  onCountChange,
}: TerminalDockProps) {
  const { t } = useDesktopI18n()
  const toolEntries = useMemo<ToolEntry[]>(
    () => (agentSession?.entries ?? []).filter((e): e is ToolEntry => e.kind === 'tool'),
    [agentSession?.entries],
  )
  const hasRunningAgentTool = Boolean(agentRunning) && toolEntries.some((e) => e.status === 'running')
  const showAgentTab = toolEntries.length > 0 || Boolean(agentRunning) || focusAgentSeq > 0

  const [tabs, setTabs] = useState<Tab[]>([])
  const [selected, setSelected] = useState(() => focusTerminal?.id ?? (focusAgentSeq > 0 || hasRunningAgentTool ? AGENT_LIVE_TAB : ''))
  const [pulseSeq, setPulseSeq] = useState(0)
  const [height, setHeight] = useState(() => Number(localStorage.getItem('terminal.height')) || 242)
  const [error, setError] = useState('')
  const creating = useRef(false)
  const revision = useRef(0)
  const tabsRef = useRef<Tab[]>(tabs)
  tabsRef.current = tabs
  const lastFocusSeqRef = useRef(0)
  const preferAgentOnBootRef = useRef(focusAgentSeq > 0 || hasRunningAgentTool)
  const isSidebar = variant === 'sidebar'

  const isAgentTabActive = showAgentTab && (selected === AGENT_LIVE_TAB || (!selected && !tabs.length))
  const active = isAgentTabActive ? undefined : tabs.find((item) => item.id === selected) ?? tabs.at(-1)
  const send: Send = useCallback(<T,>(action: string, params = {}) =>
    hostId === 'local' ? rpc<T>('workspace.terminal', { projectId, sessionId, action, ...params })
      : workspaceRpc<T>(hostId, 'remote.terminal', { projectId, action, ...params, ...(action === 'read' && { waitMs: 8000 }) }), [hostId, projectId, sessionId])

  useEffect(() => {
    const runningPtys = tabs.filter((item) => item.exitCode === null).length
    onCountChange?.(runningPtys + (hasRunningAgentTool ? 1 : 0))
  }, [tabs, hasRunningAgentTool, onCountChange])

  // Whenever user clicks "View" in AgentLiveDock, immediately focus the live
  // MCP Agent PTY (if one is running) or the session's live Agent Execution tab.
  useEffect(() => {
    if (focusAgentSeq <= 0 || focusAgentSeq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = focusAgentSeq
    const liveAgentPty = tabsRef.current.find((item) => item.agent && item.exitCode === null)
    if (liveAgentPty) {
      setSelected(liveAgentPty.id)
    } else {
      setSelected(AGENT_LIVE_TAB)
      setPulseSeq((n) => n + 1)
    }
  }, [focusAgentSeq])

  const focusTerminalRef = useRef(focusTerminal)
  focusTerminalRef.current = focusTerminal
  useEffect(() => {
    if (!focusTerminal) return
    setSelected(focusTerminal.id)
    void send<{ terminals: Tab[] }>('list').then((r) => {
      revision.current++
      setTabs(r.terminals)
    }).catch(() => {})
  }, [focusTerminal, send])

  const create = useCallback(async () => {
    if (creating.current) return
    creating.current = true
    try {
      setError('')
      const tab = await send<Tab>('run')
      revision.current++
      setTabs((prev) => [...prev.filter((s) => s.id !== tab.id), tab])
      setSelected(tab.id)
    } catch (err) { setError(String(err)) }
    finally { creating.current = false }
  }, [send])

  const update = useCallback((tab: Tab) => {
    setTabs((prev) => prev.map((s) => s.id === tab.id ? tab : s))
  }, [])

  useEffect(() => {
    let mounted = true
    let timer: ReturnType<typeof setTimeout>
    const load = async (first: boolean) => {
      const seq = revision.current
      try {
        const result = await send<{ terminals: Tab[] }>('list')
        if (!mounted || revision.current !== seq) return
        setTabs(result.terminals)
        // Open on the terminal the agent is working in, so the take over bar is right there.
        const liveAgentPty = first && !focusTerminalRef.current && result.terminals.find((item) => item.agent && item.exitCode === null)
        if (liveAgentPty) {
          setSelected(liveAgentPty.id)
        } else if (first && !preferAgentOnBootRef.current && !result.terminals.length && !showAgentTab) {
          await create()
        }
      } catch (err) { if (mounted) setError(String(err)) }
      finally { if (mounted) timer = setTimeout(() => void load(false), 2200) }
    }
    void load(true)
    return () => { mounted = false; clearTimeout(timer) }
  }, [send, create])

  const control = async (action: 'take' | 'release', id: string) => {
    try {
      setError('')
      const tab = await send<Tab>(action, { id })
      revision.current++
      update(tab)
      notifyToolActivity()
    } catch (err) { setError(String(err)) }
  }

  const close = async (id: string) => {
    try {
      await send('close', { id })
      revision.current++
      setTabs((prev) => prev.filter((s) => s.id !== id))
      if (selected === id && showAgentTab) setSelected(AGENT_LIVE_TAB)
      if (tabs.length === 1 && !isSidebar && !showAgentTab) onHide()
    } catch (err) { setError(String(err)) }
  }

  return (
    <section
      className={
        isSidebar
          ? 'mx-2 mb-2 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[11px] border border-white/10 bg-[#15171c]'
          : 'relative flex min-h-[120px] shrink-0 flex-col border-t border-white/10 bg-[#15171c]'
      }
      style={isSidebar ? undefined : { height, maxHeight: '58%' }}
      aria-label={t('项目终端', 'Project terminal')}
    >
      {!isSidebar && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('拖动调整终端高度', 'Resize terminal')}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            const next = Math.max(120, Math.min(window.innerHeight * 0.55, height + (event.key === 'ArrowUp' ? 16 : -16)))
            setHeight(next)
            localStorage.setItem('terminal.height', String(next))
          }}
          className="absolute -top-1 z-10 h-2 w-full cursor-row-resize hover:bg-[var(--fox-soft)]"
          onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
            const bottom = event.currentTarget.parentElement!.getBoundingClientRect().bottom
            setHeight(Math.max(120, Math.min(window.innerHeight * 0.55, bottom - event.clientY)))
          }}
          onPointerUp={() => localStorage.setItem('terminal.height', String(height))}
        />
      )}

      {/* Adaptive Dark Terminal Chrome Bar */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-white/10 bg-[#1c1f26] px-2 text-[11.5px] text-[#cbd5e1]">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {showAgentTab && (
            <button
              type="button"
              onClick={() => {
                setSelected(AGENT_LIVE_TAB)
                setPulseSeq((n) => n + 1)
              }}
              className={`flex h-6 shrink-0 items-center gap-1.5 rounded-[6px] px-2 font-mono-code text-[11px] transition ${
                isAgentTabActive ? 'bg-white/12 text-white' : 'text-white/65 hover:bg-white/6 hover:text-white/90'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${hasRunningAgentTool ? 'ks-turn-dot' : ''}`}
                style={{ background: hasRunningAgentTool ? '#f96b32' : agentRunning ? '#fbbf24' : '#34d399' }}
              />
              <Activity size={12} className="shrink-0 opacity-85" />
              <span>{t('Agent 执行', 'Agent Live')}</span>
              {toolEntries.length > 0 && (
                <span className="tabular rounded bg-white/10 px-1 text-[10px] leading-[15px] text-white/80">
                  {toolEntries.length}
                </span>
              )}
            </button>
          )}
          {tabs.map((s, index) => {
            const isSel = !isAgentTabActive && s.id === active?.id
            return (
              <div
                key={s.id}
                className={`flex shrink-0 items-center rounded-[6px] transition ${
                  isSel ? 'bg-white/12 text-white' : 'text-white/60 hover:bg-white/6 hover:text-white/90'
                }`}
              >
                <button
                  type="button"
                  className="flex h-6 items-center gap-1.5 px-2 font-mono-code text-[11px]"
                  onClick={() => setSelected(s.id)}
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${s.agent && !s.held && s.exitCode === null ? 'ks-turn-dot' : ''}`}
                    style={{
                      background: s.held ? '#60a5fa' : s.exitCode !== null ? '#94a3b8' : s.agent ? '#f96b32' : '#34d399',
                    }}
                  />
                  <SquareTerminal size={12} className="shrink-0 opacity-80" />
                  <span>{s.command && !s.agent ? s.name : `${s.name} ${index + 1}`}</span>
                  {s.exitCode !== null && <span className="opacity-65">({s.exitCode})</span>}
                </button>
                <button
                  type="button"
                  title={t('关闭并终止进程', 'Close and stop process')}
                  className="flex size-5 items-center justify-center rounded text-white/55 hover:bg-white/10 hover:text-white"
                  onClick={() => void close(s.id)}
                >
                  <X size={11.5} />
                </button>
              </div>
            )
          })}
        </div>

        <button
          type="button"
          className="flex size-6 shrink-0 items-center justify-center rounded text-white/70 hover:bg-white/10 hover:text-white"
          title={t('新建交互终端', 'New shell terminal')}
          onClick={create}
        >
          <Plus size={14} />
        </button>

        {!isSidebar && (
          <button
            type="button"
            className="flex size-6 shrink-0 items-center justify-center rounded text-white/70 hover:bg-white/10 hover:text-white"
            title={t('取消固定，进程继续运行', 'Unpin; processes keep running')}
            aria-label={t('取消固定下方终端', 'Unpin bottom terminal')}
            onClick={onHide}
          >
            <Minus size={14} />
          </button>
        )}
      </div>

      {active?.agent && (active.held || active.exitCode === null) && (
        <div className="shrink-0" style={{ background: 'var(--bg-sheet)' }}>
          <ToolControlBar
            tool="terminal"
            state={active.held ? 'taken' : 'using'}
            agentName={agentName}
            onTake={() => control('take', active.id)}
            onRelease={() => control('release', active.id)}
          />
        </div>
      )}

      {error && (
        <div className="border-b border-white/10 bg-red-500/15 px-3 py-1 text-[11.5px] text-red-300" role="alert">
          {error}
        </div>
      )}

      {isAgentTabActive ? (
        <AgentExecutionPane
          entries={toolEntries}
          running={Boolean(agentRunning)}
          pulseSeq={pulseSeq}
          onStartShell={create}
        />
      ) : active ? (
        <Shell key={active.id} hostId={hostId} tab={active} project={projectId} send={send} update={update} fail={setError} />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-[11.5px] text-white/55">
          <SquareTerminal size={18} className="opacity-60" />
          <span>{t('暂无运行中的终端', 'No active terminal')}</span>
          <button
            type="button"
            onClick={create}
            className="rounded-md bg-white/10 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-white/15"
          >
            {t('启动终端', 'Start shell')}
          </button>
        </div>
      )}
    </section>
  )
}

function AgentExecutionPane({
  entries,
  running,
  pulseSeq,
  onStartShell,
}: {
  entries: ToolEntry[]
  running: boolean
  pulseSeq: number
  onStartShell: () => void
}) {
  const { t } = useDesktopI18n()
  const [filter, setFilter] = useState<'all' | 'shell'>('all')
  const [sticky, setSticky] = useState(true)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const scrollerRef = useRef<HTMLDivElement>(null)

  const hasRunning = entries.some((e) => e.status === 'running')
  const shellEntries = useMemo(() => entries.filter(isShellTool), [entries])
  const visible = filter === 'shell' ? shellEntries : entries
  const latestEntry = visible[visible.length - 1] ?? null

  useEffect(() => {
    if (!hasRunning) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  const outputSignature = useMemo(() => {
    const last = visible[visible.length - 1]
    return `${visible.length}:${last?.id ?? ''}:${last?.status ?? ''}:${last?.output?.length ?? 0}`
  }, [visible])

  useEffect(() => {
    if (!sticky) return
    const el = scrollerRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [outputSignature, sticky])

  // Explicitly triggered when the user clicks "View" in AgentLiveDock or the Agent tab
  useEffect(() => {
    if (pulseSeq <= 0) return
    const activeEntry = [...entries].reverse().find((e) => e.status === 'running') ?? entries[entries.length - 1] ?? null
    if (activeEntry && filter === 'shell' && !isShellTool(activeEntry)) {
      setFilter('all')
    }
    setSticky(true)
    window.requestAnimationFrame(() => {
      const el = scrollerRef.current
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    })
    if (!activeEntry) return
    setHighlightedId(activeEntry.id)
    const timer = window.setTimeout(() => setHighlightedId((cur) => (cur === activeEntry.id ? null : cur)), 1100)
    return () => window.clearTimeout(timer)
  }, [pulseSeq])

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value).catch(() => {})
    setCopiedKey(key)
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400)
  }

  const copyAll = () => {
    const dump = visible
      .map((e) => {
        const prefix = isShellTool(e) ? '$ ' : `[${(e.category || 'tool').toUpperCase()}] `
        const head = `${prefix}${formatToolDisplayCommand(e)}`
        const body = e.output ? stripAnsi(e.output).trimEnd() : ''
        return body ? `${head}\n${body}` : head
      })
      .join('\n\n')
    copyText('__all__', dump)
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-[#15171c] text-[#e7e9f1]">
      {/* Sub-header toolbar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-white/8 bg-[#181b22] px-2.5 text-[11px] text-white/65">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFilter('all')}
            className={`rounded px-1.5 py-0.5 transition ${
              filter === 'all' ? 'bg-white/12 font-medium text-white' : 'hover:bg-white/6 hover:text-white/90'
            }`}
          >
            {t(`全部 (${entries.length})`, `All (${entries.length})`)}
          </button>
          <button
            type="button"
            onClick={() => setFilter('shell')}
            className={`rounded px-1.5 py-0.5 transition ${
              filter === 'shell' ? 'bg-white/12 font-medium text-white' : 'hover:bg-white/6 hover:text-white/90'
            }`}
          >
            {t(`仅命令 (${shellEntries.length})`, `Commands (${shellEntries.length})`)}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {visible.length > 0 && (
            <button
              type="button"
              onClick={copyAll}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-white/65 transition hover:bg-white/10 hover:text-white"
              title={t('复制全部执行记录', 'Copy all logs')}
            >
              {copiedKey === '__all__' ? <Check size={11} className="text-[#34d399]" /> : <Copy size={11} />}
              <span>{copiedKey === '__all__' ? t('已复制', 'Copied') : t('复制', 'Copy')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Live stream viewport */}
      <div
        ref={scrollerRef}
        onScroll={(ev) => {
          const el = ev.currentTarget
          setSticky(el.scrollHeight - el.scrollTop - el.clientHeight < 36)
        }}
        className="font-mono-code min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-2.5 text-[11.5px] leading-[1.55]"
      >
        {visible.length === 0 ? (
          <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 text-center text-[11.5px] text-white/50">
            <Activity size={18} className={running ? 'animate-pulse text-[#f96b32]' : 'opacity-60'} />
            <span>
              {running
                ? t('Agent 正在思考，开始执行命令或工具后会实时显示在此处…', 'Agent is thinking; command & tool output will stream here…')
                : filter === 'shell' && entries.length > 0
                  ? t('当前会话暂无终端命令，可切到「全部」查看文件与其他工具记录', 'No shell commands yet; switch to All to view file/tool steps')
                  : t('当前会话暂无 Agent 执行记录', 'No agent execution logs in this session yet')}
            </span>
            <button
              type="button"
              onClick={onStartShell}
              className="mt-1 rounded-md bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/85 hover:bg-white/15"
            >
              {t('打开交互终端', 'Open interactive shell')}
            </button>
          </div>
        ) : (
          visible.map((entry) => {
            const shell = isShellTool(entry)
            const isRun = entry.status === 'running'
            const isErr = entry.status === 'error'
            const cmdLabel = formatToolDisplayCommand(entry)
            const cleanOut = entry.output ? stripAnsi(entry.output).replace(/\r\n/g, '\n').trimEnd() : ''
            const startedMs = Date.parse(entry.at)
            const liveSec = isRun && Number.isFinite(startedMs) ? Math.max(0, Math.round((now - startedMs) / 1000)) : null
            const durText =
              liveSec !== null
                ? `${liveSec}s`
                : typeof entry.durationMs === 'number' && entry.durationMs > 0
                  ? entry.durationMs >= 1000
                    ? `${(entry.durationMs / 1000).toFixed(1)}s`
                    : `${entry.durationMs}ms`
                  : null
            const isHighlighted = highlightedId === entry.id
            const badge =
              entry.category === 'edit' || EDIT_LIKE_CMD_RE.test(cmdLabel)
                ? 'WRITE'
                : entry.category === 'read'
                  ? 'READ'
                  : entry.category === 'search'
                    ? 'SEARCH'
                    : entry.category === 'mcp'
                      ? 'MCP'
                      : 'TOOL'

            return (
              <div
                key={entry.id}
                className={`group rounded-[8px] border transition-all duration-300 ${
                  isHighlighted
                    ? 'border-[#f96b32]/75 bg-[#f96b32]/8 ring-1 ring-[#f96b32]/40'
                    : isRun
                      ? 'border-[#f96b32]/35 bg-white/[0.035]'
                      : isErr
                        ? 'border-red-500/30 bg-red-500/[0.05]'
                        : 'border-white/8 bg-white/[0.02]'
                }`}
              >
                <div className="flex items-start justify-between gap-2 px-2.5 py-1.5">
                  <div className="flex min-w-0 flex-1 items-start gap-1.5">
                    <span className="mt-[2px] shrink-0">
                      {isRun ? (
                        <Loader2 size={12} className="animate-spin text-[#f96b32]" />
                      ) : isErr ? (
                        <AlertCircle size={12} className="text-red-400" />
                      ) : (
                        <CheckCircle2 size={12} className="text-[#34d399]" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1 break-all">
                      {shell ? (
                        <span className="mr-1.5 select-none font-semibold text-[#34d399]">$</span>
                      ) : (
                        <span className="mr-1.5 inline-block rounded bg-white/10 px-1 py-[1px] text-[9.5px] font-semibold tracking-wide text-[#93c5fd]">
                          {badge}
                        </span>
                      )}
                      <span className="text-white/95">{cmdLabel}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-white/45">
                    {durText && <span className="tabular">{durText}</span>}
                    <button
                      type="button"
                      onClick={() => copyText(entry.id, cleanOut ? `${cmdLabel}\n${cleanOut}` : cmdLabel)}
                      title={t('复制此步骤', 'Copy step')}
                      className="rounded p-0.5 text-white/45 opacity-0 transition hover:bg-white/10 hover:text-white group-hover:opacity-100"
                    >
                      {copiedKey === entry.id ? <Check size={11} className="text-[#34d399]" /> : <Copy size={11} />}
                    </button>
                  </div>
                </div>

                {cleanOut ? (
                  <pre className="max-h-[260px] overflow-auto border-t border-white/6 bg-black/25 px-2.5 py-2 whitespace-pre-wrap break-words text-[11px] leading-[1.5] text-[#cbd5e1]">
                    {cleanOut}
                  </pre>
                ) : isRun ? (
                  <div className="flex items-center gap-1.5 border-t border-white/6 px-2.5 py-1.5 text-[11px] text-white/45">
                    <span>
                      {badge === 'WRITE'
                        ? t('正在生成或写入文件内容…', 'Generating / writing file content…')
                        : t('正在执行，等待实时输出…', 'Running, waiting for live output…')}
                    </span>
                    <span className="inline-block h-3 w-1.5 animate-pulse bg-[#f96b32]/80" />
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>

      {!sticky && latestEntry && (
        <button
          type="button"
          onClick={() => {
            setSticky(true)
            scrollerRef.current?.scrollTo({ top: scrollerRef.current.scrollHeight, behavior: 'smooth' })
          }}
          className="absolute right-3 bottom-3 inline-flex items-center gap-1 rounded-full border border-white/15 bg-[#222630]/95 px-2.5 py-1 text-[11px] font-medium text-white shadow-lg transition hover:bg-[#2b303d]"
        >
          <ArrowDown size={11} />
          <span>{hasRunning ? t('跟随实时输出', 'Follow live') : t('回到底部', 'Bottom')}</span>
        </button>
      )}
    </div>
  )
}

function Shell({
  hostId,
  tab,
  project,
  send,
  update,
  fail,
}: {
  hostId: string
  tab: Tab
  project: string | null
  send: Send
  update: (t: Tab) => void
  fail: (s: string) => void
}) {
  const node = useRef<HTMLDivElement>(null)
  const { id, held, agent } = tab
  useEffect(() => {
    const target = node.current!
    const term = new Terminal({
      fontFamily: 'SF Mono, JetBrains Mono, Menlo, Consolas, monospace',
      fontSize: 11.5,
      lineHeight: 1.24,
      cursorBlink: true,
      disableStdin: agent && !held,
      scrollback: 5000,
      theme: { background: '#15171c', foreground: '#e7e9f1', cursor: '#ff935c' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(target)
    let alive = true, cursor = 0, timer: ReturnType<typeof setTimeout>
    let pending = Promise.resolve()
    const sendData = (data: string) => {
      if (agent && !held) return
      pending = pending.then(async () => {
        if (alive) await send('input', { id, data })
      }).catch((e) => fail(String(e)))
    }
    term.onData(sendData)
    term.onResize(({ cols, rows }) => void send('resize', { id, cols, rows }).catch(() => {}))
    const observer = new ResizeObserver(() => { if (alive && target.clientWidth) fit.fit() })
    observer.observe(target)
    fit.fit()
    const read = async () => {
      try {
        const r = await send<ReadResult>('read', { id, cursor })
        if (!alive) return
        if (r.reset) term.reset()
        if (r.output) term.write(r.output)
        cursor = r.cursor
        if (r.exitCode !== null && !r.more) {
          update({ id, name: r.name, held: r.held, agent, exitCode: r.exitCode })
          term.options.disableStdin = true
          if (project) notifyProjectChange(hostId, project)
          return
        }
        timer = setTimeout(read, r.more ? 0 : document.hidden ? 700 : 85)
      } catch (err) { if (alive) fail(String(err)) }
    }
    void read()
    return () => { alive = false; clearTimeout(timer); observer.disconnect(); term.dispose() }
  }, [id, held, agent, send, update, fail, project, hostId])
  return (
    <div
      className="min-h-0 flex-1 bg-[#15171c] px-2 py-1.5"
      onKeyDown={(e) => { if (e.code !== 'Backquote') e.stopPropagation() }}
    >
      <div ref={node} className="h-full w-full" />
    </div>
  )
}
