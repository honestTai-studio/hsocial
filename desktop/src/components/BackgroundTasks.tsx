import { Radar, Square, SquareTerminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { formatDurationCompact } from '../lib/session-telemetry'
import type { AcpSessionDetail } from '../types'

interface AgentTerminal { id: string; name: string; agent: boolean; held: boolean; exitCode: number | null; command?: string; startedAt: number }
interface Row { id: string; monitor: boolean; title: string; startedAt: number; stop?: () => Promise<unknown>; terminal?: boolean }

/** What goes on after the reply: the agent's own background tasks, and commands it left in workbench terminals. */
export function BackgroundTasks({
  session,
  running,
  local,
  onOpenTerminal,
}: {
  session: AcpSessionDetail
  running: boolean
  local: boolean
  onOpenTerminal?: (id: string) => void
}) {
  const { t } = useDesktopI18n()
  const [terminals, setTerminals] = useState<AgentTerminal[]>([])
  const [stopping, setStopping] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const projectId = session.projectId ?? null

  useEffect(() => {
    setTerminals([])
    if (!local) return
    let live = true
    const refresh = () => {
      if (document.hidden) return
      void rpc<{ terminals: AgentTerminal[] }>('workspace.terminal', { action: 'list', sessionId: session.id, projectId })
        .then((r) => { if (live) setTerminals(r.terminals.filter((s) => s.agent && !s.held && s.exitCode === null)) })
        .catch(() => {})
    }
    refresh()
    const timer = window.setInterval(refresh, running ? 2000 : 4000)
    return () => { live = false; window.clearInterval(timer) }
  }, [local, session.id, projectId, running])

  const rows: Row[] = [
    ...(session.background ?? []).map((task) => ({
      id: task.id, monitor: task.kind === 'monitor', title: task.title, startedAt: task.startedAt,
      stop: local && task.canStop ? () => rpc('acp.stopBackgroundTask', { sessionId: session.id, taskId: task.id }) : undefined,
    })),
    ...terminals.map((s) => ({
      id: s.id, monitor: false, title: s.command || s.name, startedAt: s.startedAt, terminal: true,
      stop: () => rpc('workspace.terminal', { action: 'close', id: s.id, sessionId: session.id, projectId })
        .then(() => setTerminals((prev) => prev.filter((item) => item.id !== s.id))),
    })),
  ]
  const active = rows.length > 0
  useEffect(() => {
    if (!active) return
    setError('')
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  if (!active) return null

  const stop = (row: Row) => {
    setStopping(row.id)
    setError('')
    void row.stop?.()
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setStopping(null))
  }

  return (
    <section
      aria-label={t('后台任务', 'Background tasks')}
      className="mb-1.5 max-h-[132px] overflow-y-auto rounded-[10px] border px-3 py-1 text-[12px]"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)', color: 'var(--text-secondary)' }}
    >
      {rows.map((row) => (
        <div key={row.id} className="flex h-7 items-center gap-2">
          <span className="ks-turn-dot h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--success)' }} />
          {row.monitor ? <Radar size={13} className="shrink-0" /> : <SquareTerminal size={13} className="shrink-0" />}
          <span className="shrink-0">{row.monitor ? t('后台监听', 'Monitoring') : t('后台运行', 'In background')}</span>
          <code className="font-mono-code min-w-0 flex-1 truncate" style={{ color: 'var(--text-primary)' }} title={row.title}>{row.title}</code>
          <span className="tabular shrink-0 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            {formatDurationCompact(Math.max(0, now - row.startedAt))}
          </span>
          {row.terminal && onOpenTerminal && (
            <button type="button" onClick={() => onOpenTerminal(row.id)} className="shrink-0 rounded px-1.5 py-0.5 text-[11.5px] hover:bg-[var(--bg-hover)]">
              {t('查看', 'View')}
            </button>
          )}
          {row.stop && (
            <button
              type="button"
              disabled={stopping === row.id}
              onClick={() => stop(row)}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <Square size={9} />{t('停止', 'Stop')}
            </button>
          )}
        </div>
      ))}
      {error && <p role="alert" className="py-1 text-[11.5px]" style={{ color: 'var(--danger)' }}>{error}</p>}
    </section>
  )
}
