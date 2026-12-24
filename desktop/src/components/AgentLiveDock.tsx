import { Eye, FilePenLine, Globe, Hand, Monitor, Smartphone, Square, SquareTerminal, Undo2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { notifyToolActivity } from '../lib/tool-activity'
import type { AcpSessionDetail } from '../types'
import { stopComputer, useComputerStatus } from '../lib/computer'
import type { SidePanelTab } from './SidePanel'

type Activity =
  | { kind: 'computer'; name: string; held: boolean; idle: boolean }
  | { kind: 'browser'; label: string }
  | { kind: 'simulator' }
  | { kind: 'edit'; label: string; since: number }
  | { kind: 'terminal'; label: string; since: number }

const SIMULATOR_RE = /DeviceInteraction/
const BROWSER_RE = /\b(browser|navigate|playwright|chrome|page\.|snapshot|screenshot)\b/i
const EDIT_TOOL_RE = /^(?:write|create|edit|multiedit|notebookedit|apply_patch|str_replace_editor|preparing file)\b/i
const PLACEHOLDER_LABEL_RE = /^(?:terminal|preparing file(?:\.\.\.|…)?|tool|执行工具)$/i

function unwrapShell(cmd: string): string {
  const m = cmd.match(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z|fi)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/)
  return (m ? m[2] : cmd).replace(/\s+/g, ' ').trim()
}

function pickToolLabel(title: string, command: string): string {
  const cleanTitle = unwrapShell(title || '')
  const cleanCmd = unwrapShell(command || '')
  if (cleanTitle && !PLACEHOLDER_LABEL_RE.test(cleanTitle)) return cleanTitle
  if (cleanCmd && !PLACEHOLDER_LABEL_RE.test(cleanCmd)) return cleanCmd
  return cleanTitle || cleanCmd
}

const SETTLE_MS = 1500

/**
 * Most steps last under a second. Showing each one would push the thread up and down all the time,
 * so the bar waits for a step that lasts and stays through the gap before the next one.
 * Computer control is the user's to stop: it shows and leaves at once.
 */
function useSettled(activity: Activity | null, running: boolean): Activity | null {
  const last = useRef(activity)
  if (activity) last.current = activity
  const present = activity !== null
  const atOnce = last.current?.kind === 'computer' || !running
  const [open, setOpen] = useState(present && atOnce)
  useEffect(() => {
    if (present === open) return
    if (atOnce) {
      setOpen(present)
      return
    }
    const timer = window.setTimeout(() => setOpen(present), SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [present, open, atOnce])
  return open ? last.current : null
}

/**
 * One line above the composer telling what the agent is driving right now
 * (computer window, browser, file edit, terminal command) with the controls
 * that matter: look at it, take over / hand back, stop.
 */
export function AgentLiveDock({
  session,
  running,
  local,
  onOpenPanel,
}: {
  session: AcpSessionDetail
  running: boolean
  local: boolean
  onOpenPanel?: (tab: SidePanelTab, opts?: { focusAgent?: boolean }) => void
}) {
  const { t } = useDesktopI18n()
  const computer = useComputerStatus()
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  const current = useMemo<Activity | null>(() => {
    const active = local ? computer?.active : null
    if (active && active.session === session.id) return { kind: 'computer', name: active.name, held: active.held, idle: active.whole && !running }
    if (!running) return null
    for (let i = session.entries.length - 1; i >= 0; i--) {
      const e = session.entries[i]
      if (e.kind === 'user') break
      if (e.kind !== 'tool' || e.status !== 'running') continue
      const label = pickToolLabel(e.title, e.command)
      const text = `${e.title} ${e.command}`
      if (SIMULATOR_RE.test(text)) return { kind: 'simulator' }
      if (BROWSER_RE.test(text)) return { kind: 'browser', label }
      const since = Date.parse(e.at) || Date.now()
      if (e.category === 'edit' || EDIT_TOOL_RE.test(label) || EDIT_TOOL_RE.test(e.command || '')) {
        return { kind: 'edit', label, since }
      }
      return { kind: 'terminal', label, since }
    }
    return null
  }, [computer?.active, local, running, session.entries, session.id])

  const activity = useSettled(current, running)
  const hasTimer = activity?.kind === 'terminal' || activity?.kind === 'edit'
  useEffect(() => {
    if (!hasTimer) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasTimer])

  if (!activity) return null

  const control = async (action: 'take' | 'release') => {
    setBusy(true)
    try {
      await rpc('workspace.computer', { action, sessionId: session.id, projectId: session.projectId ?? null })
      window.dispatchEvent(new Event('hsocial:computer-changed'))
      notifyToolActivity()
    } catch {
      /* status poll will reflect the real state */
    } finally {
      setBusy(false)
    }
  }

  const icon =
    activity.kind === 'computer'
      ? <Monitor size={13} />
      : activity.kind === 'simulator' ? <Smartphone size={13} />
      : activity.kind === 'browser'
        ? <Globe size={13} />
        : activity.kind === 'edit'
          ? <FilePenLine size={13} />
          : <SquareTerminal size={13} />
  const agentDriving = activity.kind !== 'computer' || !activity.held
  const elapsed =
    activity.kind === 'terminal' || activity.kind === 'edit'
      ? Math.max(0, Math.round((now - activity.since) / 1000))
      : 0

  return (
    <div
      className="mx-auto mb-1.5 flex w-full max-w-[min(100%,860px)] items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-[12px]"
      style={{
        background: agentDriving ? 'var(--fox-soft)' : 'var(--accent-soft)',
        borderColor: agentDriving ? 'var(--fox-border)' : 'var(--accent-border)',
        color: 'var(--text-secondary)',
      }}
      role="status"
    >
      <span className="flex shrink-0 items-center" style={{ color: agentDriving ? 'var(--fox-ink)' : 'var(--accent)' }}>
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate">
        {activity.kind === 'computer'
          ? activity.held
            ? t(`你正在控制「${activity.name}」`, `You have control of "${activity.name}"`)
            : activity.idle
              ? t('Agent 可以控制这台电脑', 'Agent can control this computer')
              : t(`Agent 正在使用「${activity.name}」`, `Agent is using "${activity.name}"`)
          : activity.kind === 'simulator'
            ? t('Agent 正在操作 iOS 模拟器', 'Agent is using the iOS Simulator')
          : activity.kind === 'browser'
            ? <>{t('Agent 正在操作浏览器', 'Agent is using the browser')} <span style={{ color: 'var(--text-tertiary)' }}>· {activity.label}</span></>
            : activity.kind === 'edit'
              ? <>{t('正在写入', 'Writing')} <code className="font-mono-code" style={{ color: 'var(--text-primary)' }}>{activity.label}</code></>
              : <>{t('正在执行', 'Running')} <code className="font-mono-code" style={{ color: 'var(--text-primary)' }}>{activity.label}</code></>}
      </span>
      {hasTimer && <span className="tabular shrink-0 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{elapsed}s</span>}
      {onOpenPanel && local && activity.kind === 'computer' && (
        <DockButton onClick={() => onOpenPanel('computer')} title={t('在右侧实时观看 Agent 操作软件的过程', 'Watch live app projection in the side panel')}>
          <Eye size={11} />{t('观看', 'Watch')}
        </DockButton>
      )}
      {onOpenPanel && local && activity.kind !== 'computer' && (
        <DockButton
          onClick={() => {
            if (activity.kind === 'browser' || activity.kind === 'simulator') onOpenPanel(activity.kind)
            else onOpenPanel('terminal', { focusAgent: true })
          }}
        >
          {t('查看', 'View')}
        </DockButton>
      )}
      {activity.kind === 'computer' && (
        activity.held ? (
          <DockButton disabled={busy} onClick={() => void control('release')}><Undo2 size={11} />{t('交还给 Agent', 'Hand back')}</DockButton>
        ) : (
          <DockButton disabled={busy} onClick={() => void control('take')}><Hand size={11} />{t('接管', 'Take over')}</DockButton>
        )
      )}
      {/* The composer right below already stops the turn. */}
      {activity.kind === 'computer' && (
        <DockButton strong onClick={() => void stopComputer().catch(() => {})} title={t('停止电脑控制', 'Stop computer control')}>
          <Square size={10} />{t('停止', 'Stop')}
        </DockButton>
      )}
    </div>
  )
}

function DockButton({ children, onClick, disabled, strong, title }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; strong?: boolean; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-6.5 shrink-0 items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-medium transition hover:brightness-95 disabled:opacity-50"
      style={strong ? { background: 'var(--fill-ink)', color: 'var(--on-fill)' } : { background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' }}
    >
      {children}
    </button>
  )
}
