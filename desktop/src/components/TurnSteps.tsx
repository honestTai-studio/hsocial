import { AlertCircle, ChevronRight, FilePenLine, FileText, Globe, Search, SquareTerminal, Wrench } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import { describeStep, summarizeTools, unwrapShellCommand, type StepKind, type ToolStep } from '../lib/step-format'
import type { AgentPlan } from '../types'
import { StepProgressRing, summarizePlan } from './StepProgressRing'

/** Three soft bars. Still when nothing is happening. */
export function ThinkingBars() {
  return <span className="ks-think-bars" aria-hidden="true"><span /><span /><span /></span>
}

const ICONS: Record<StepKind, typeof FileText> = {
  read: FileText, edit: FilePenLine, search: Search, shell: SquareTerminal, web: Globe, tool: Wrench,
}
const VERBS: Record<StepKind, [string, string]> = {
  read: ['读取', 'Read'], edit: ['修改', 'Edit'], search: ['搜索', 'Search'], shell: ['运行', 'Run'], web: ['浏览', 'Browse'], tool: ['调用', 'Use'],
}

function ToolRow({ step, onOpen }: { step: ToolStep; onOpen?: () => void }) {
  const { t } = useDesktopI18n()
  const { kind, target } = describeStep(step)
  const Icon = ICONS[kind]
  const running = step.status === 'running'
  const failed = step.status === 'error'
  const output = (step.output || '').trim()
  const command = unwrapShellCommand((step.command || step.title || '').trim())
  const hasDetail = Boolean(output) || command !== target
  return (
    <details
      data-quotable-source={target || t('工具输出', 'Tool Output')}
      data-quotable-kind="tool"
      className="group/tool text-[12.5px]"
      onToggle={(ev) => { if (ev.currentTarget.open) onOpen?.() }}
    >
      <summary className="flex h-[26px] cursor-pointer list-none items-center gap-2 rounded-[7px] px-1.5 select-none hover:bg-[var(--bg-hover)]">
        {failed
          ? <AlertCircle size={13} className="shrink-0" style={{ color: 'var(--danger)' }} />
          : <Icon size={13} className={`shrink-0 ${running ? 'ks-ring-pulse' : ''}`} style={{ color: running ? 'var(--fox)' : 'var(--text-tertiary)' }} />}
        <span className="shrink-0" style={{ color: 'var(--text-tertiary)' }}>{t(...VERBS[kind])}</span>
        <span
          className={`min-w-0 truncate ${kind === 'shell' || kind === 'search' ? 'font-mono-code text-[11.5px]' : ''}`}
          style={{ color: failed ? 'var(--danger)' : running ? 'var(--text-primary)' : 'var(--text-secondary)' }}
        >
          {target}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
          {typeof step.durationMs === 'number' && step.durationMs >= 1000 && <span className="tabular">{(step.durationMs / 1000).toFixed(1)}s</span>}
          {hasDetail && <ChevronRight size={11.5} className="opacity-0 transition group-open/tool:rotate-90 group-open/tool:opacity-100 group-hover/tool:opacity-100" />}
        </span>
      </summary>
      {hasDetail && (
        <div className="space-y-1.5 py-1 pr-1.5 pl-[27px]">
          {command !== target && (
            <div className="font-mono-code max-h-[120px] overflow-auto whitespace-pre-wrap break-all text-[11px]" style={{ color: 'var(--text-secondary)' }}>{command}</div>
          )}
          {output && (
            <pre className="font-mono-code max-h-[200px] overflow-auto whitespace-pre-wrap break-words rounded-[7px] p-2 text-[11px] leading-relaxed" style={{ background: 'var(--bg-code-block)', color: 'var(--text-secondary)' }}>{output}</pre>
          )}
        </div>
      )}
    </details>
  )
}

/** One or two calls are shown as they are; a longer run folds to a sentence plus whatever runs now. */
export function ToolGroup({ tools, onOpen }: { tools: ToolStep[]; onOpen?: () => void }) {
  const { isEn, t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  if (tools.length < 3) return <>{tools.map((step) => <ToolRow key={step.id} step={step} onOpen={onOpen} />)}</>
  const failed = tools.filter((step) => step.status === 'error').length
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => { setOpen(!open); if (!open) onOpen?.() }}
        className="flex h-[26px] w-full items-center gap-2 rounded-[7px] px-1.5 text-left text-[12.5px] transition-colors hover:bg-[var(--bg-hover)]"
        style={{ color: 'var(--text-secondary)' }}
      >
        <ChevronRight size={13} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} style={{ color: 'var(--text-tertiary)' }} />
        <span className="min-w-0 truncate">{summarizeTools(tools, isEn)}</span>
        {failed > 0 && <span className="shrink-0 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>{t(`${failed} 次未成功`, `${failed} failed`)}</span>}
      </button>
      <div className={open ? 'pl-[13px]' : ''}>
        {(open ? tools : tools.filter((step) => step.status === 'running')).map((step) => <ToolRow key={step.id} step={step} onOpen={onOpen} />)}
      </div>
    </div>
  )
}

/** Reasoning: follows the newest line while it streams, then folds to two lines. */
export function ThoughtText({ streaming, length, children }: { streaming: boolean; length: number; children: ReactNode }) {
  const { t } = useDesktopI18n()
  const box = useRef<HTMLDivElement | null>(null)
  const sticky = useRef(true)
  const [open, setOpen] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (streaming) {
      if (sticky.current) el.scrollTop = el.scrollHeight
    } else if (!open) setClipped(el.scrollHeight > el.clientHeight + 2)
  }, [streaming, length, open])
  return (
    <div className="px-1.5 py-1 text-[12.5px] leading-[1.6]" style={{ color: 'var(--thread-quiet)' }}>
      <div
        ref={box}
        onScroll={(ev) => {
          const el = ev.currentTarget
          sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28
        }}
        className={`whitespace-pre-wrap ${streaming ? 'max-h-[100px] overflow-y-auto' : open ? '' : 'line-clamp-2'}`}
      >
        {children}
      </div>
      {!streaming && (clipped || open) && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-[11.5px] hover:underline" style={{ color: 'var(--text-tertiary)' }}>
          {open ? t('收起', 'Show less') : t('展开', 'Show more')}
        </button>
      )}
    </div>
  )
}

/** The agent's own step list, always in view at the top of the conversation. */
export function PlanBar({ plan, running }: { plan: AgentPlan; running: boolean }) {
  const { t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const summary = summarizePlan(plan)
  if (!summary) return null
  const finished = summary.done === summary.total
  const label = finished ? t('全部步骤已完成', 'All steps done')
    : summary.currentLabel || (running ? plan.entries.find((e) => e.status === 'pending')?.content : null) || t('步骤未全部完成', 'Some steps are not finished')
  return (
    <div className="shrink-0 border-b px-5 text-[12.5px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="mx-auto flex h-[36px] w-full max-w-[780px] items-center gap-2 text-left">
        <StepProgressRing statuses={summary.statuses} size={16} running={running} />
        <span className="tabular shrink-0 font-semibold" style={{ color: 'var(--text-primary)' }}>{summary.displayCount}/{summary.total}</span>
        <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-secondary)' }}>{label}</span>
        <ChevronRight size={13} className={`shrink-0 transition-transform ${open ? '-rotate-90' : 'rotate-90'}`} style={{ color: 'var(--text-tertiary)' }} />
      </button>
      {open && (
        <ol className="mx-auto max-h-[230px] w-full max-w-[780px] space-y-1 overflow-y-auto pt-0.5 pb-3">
          {plan.explanation && <li className="pb-1 text-[12px] leading-relaxed" style={{ color: 'var(--thread-quiet)' }}>{plan.explanation}</li>}
          {plan.entries.map((entry, i) => {
            const active = entry.status === 'in_progress'
            const done = entry.status === 'completed'
            return (
              <li key={i} className="flex items-start gap-2.5 leading-[1.55]" aria-current={active ? 'step' : undefined}>
                <span className="mt-[2px] shrink-0"><StepProgressRing statuses={[entry.status]} size={14} running={running} /></span>
                <span style={{ color: done ? 'var(--text-tertiary)' : active ? 'var(--text-primary)' : 'var(--text-secondary)', fontWeight: active ? 600 : 400 }}>{entry.content}</span>
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
