import { Hand, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import type { ControlState } from '../lib/panel-tools'

type ControlledTool = 'browser' | 'terminal' | 'computer'

/**
 * The one take over / hand back bar, identical in Browser, Terminal and Computer.
 * Orange while the agent operates the tool, blue once the user took it, quiet otherwise.
 */
export function ToolControlBar({
  tool,
  whole = false,
  state,
  agentName,
  detail,
  onTake,
  onRelease,
}: {
  tool: ControlledTool
  /** The whole computer, not one window. */
  whole?: boolean
  state: ControlState
  agentName?: string
  detail?: string
  /** Leave out when there is no session to hand control to. */
  onTake?: () => Promise<unknown> | void
  onRelease?: () => Promise<unknown> | void
}) {
  const { t } = useDesktopI18n()
  const [busy, setBusy] = useState(false)
  const agent = agentName || 'Agent'
  const held = state === 'taken' || state === 'own'
  const action = held ? onRelease : onTake
  const noun = {
    browser: t('这个页面', 'this page'),
    terminal: t('这个终端', 'this terminal'),
    computer: whole ? t('这台电脑', 'this computer') : t('这个窗口', 'this window'),
  }[tool]
  const text = {
    using: t(`${agent} 正在操作${noun}`, `${agent} is using ${noun}`),
    taken: t(`你已接管 · ${agent} 已暂停使用${noun}`, `You have control · ${agent} is paused on ${noun}`),
    shared: t(`${agent} 可以使用${noun}`, `${agent} can use ${noun}`),
    own: t(`只有你在使用${noun}`, `Only you are using ${noun}`),
  }[state]
  const tone = {
    using: { background: 'var(--fox-soft)', borderColor: 'var(--fox-border)', color: 'var(--fox-ink)' },
    taken: { background: 'var(--accent-soft)', borderColor: 'var(--accent-border)', color: 'var(--accent)' },
    shared: { background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' },
    own: { background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' },
  }[state]

  const run = async () => {
    if (!action || busy) return
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="status"
      data-control-state={state}
      className="flex h-[34px] shrink-0 items-center gap-2 border-b px-3 text-[11.5px]"
      style={tone}
    >
      {state === 'using' ? (
        <span aria-hidden className="ks-turn-dot h-2 w-2 shrink-0 rounded-full" style={{ background: 'var(--fox)' }} />
      ) : (
        <Hand aria-hidden size={12.5} className="shrink-0" style={{ opacity: state === 'taken' ? 1 : 0.6 }} />
      )}
      <span className="min-w-0 flex-1 truncate" title={detail ? `${text} · ${detail}` : text}>
        <span className="font-medium">{text}</span>
        {detail && <span style={{ color: 'var(--text-tertiary)' }}> · {detail}</span>}
      </span>
      {action && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void run()}
          className="hs-btn-surface flex h-6 shrink-0 items-center gap-1 px-2 text-[11px] disabled:opacity-50"
        >
          {held ? <Undo2 size={11.5} /> : <Hand size={11.5} />}
          <span>
            {state === 'taken' ? t('交还给 Agent', 'Hand back to agent') : held ? t('交给 Agent', 'Hand to agent') : t('接管', 'Take over')}
          </span>
        </button>
      )}
    </div>
  )
}
