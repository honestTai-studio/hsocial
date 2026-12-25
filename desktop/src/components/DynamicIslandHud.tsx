import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ISLAND_OPEN_MS, waitingCount, type IslandAction, type IslandItem, type IslandPayload } from '../lib/island-queue'
import { AgentMark } from './AgentMark'
import { StepProgressRing } from './StepProgressRing'

interface IslandGeometry {
  notch: boolean
  notchWidth: number
  topInset: number
}

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'
const ANIM_MS = 240
const OPEN_WIDTH = 420
/** After the card changes, ignore clicks briefly so a double click never lands on the next request. */
const SETTLE_MS = 600

/**
 * Drawn inside the native island window, flush with the top edge of the notch screen. This page
 * owns the window size: it grows the window before animating out and shrinks it afterwards.
 */
export function DynamicIslandHud() {
  const [state, setState] = useState<IslandPayload | null>(null)
  const [geo, setGeo] = useState<IslandGeometry>({ notch: false, notchWidth: 0, topInset: 32 })
  const [hovered, setHovered] = useState(false)
  const [timedOpenId, setTimedOpenId] = useState<string | null>(null)
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [settled, setSettled] = useState(true)
  const [bodyHeight, setBodyHeight] = useState(0)
  const bodyRef = useRef<HTMLDivElement>(null)
  const busyRef = useRef<string | null>(null)
  busyRef.current = busyId
  const seen = useRef<Set<string>>(new Set())
  const announcedDriveRef = useRef<Set<string>>(new Set())
  const closeTimer = useRef(0)
  const hoveredRef = useRef(false)
  hoveredRef.current = hovered

  useEffect(() => {
    document.documentElement.classList.add('hs-island')
    document.documentElement.style.background = 'transparent'
    document.body.style.background = 'transparent'
    document.body.style.overflow = 'hidden'
    const rootEl = document.getElementById('root')
    if (rootEl) rootEl.style.background = 'transparent'
    let active = true
    const offs: Array<() => void> = []
    const on = <T,>(name: string, fn: (payload: T) => void) =>
      void listen<T>(name, (ev) => { if (active) fn(ev.payload) }).then((off) => (active ? offs.push(off) : off()))
    void invoke<IslandPayload | null>('island_get_state').then((s) => { if (active && s) setState((cur) => cur ?? s) }).catch(() => {})
    void invoke<IslandGeometry>('island_get_geometry').then((g) => { if (active && g) setGeo(g) }).catch(() => {})
    on<IslandPayload>('hsocial:island-state', setState)
    on<IslandGeometry>('hsocial:island-geometry', (g) =>
      setGeo((cur) => (cur.notch === g.notch && cur.notchWidth === g.notchWidth && cur.topInset === g.topInset ? cur : g)))
    // The island never becomes the key window, where web views don't report hover. Native code does.
    on<boolean>('hsocial:island-hover', setHovered)
    return () => {
      active = false
      offs.forEach((off) => off())
    }
  }, [])

  const t = (zh: string, en: string) => (state?.en ? en : zh)
  const items = state?.items ?? []
  const index = Math.max(0, items.findIndex((i) => i.id === currentId))
  const item: IslandItem | undefined = items[index]

  // Something new: show it, unless the pointer is on the island and could hit the wrong button.
  const ids = items.map((i) => i.id).join('\n')
  useEffect(() => {
    const fresh = items.find((i) => {
      if (seen.current.has(i.id)) return false
      if (i.kind === 'drive') {
        if (i.silent || announcedDriveRef.current.has(i.id)) return false
      }
      return true
    })
    seen.current = new Set(items.map((i) => i.id))
    if (!fresh || !state?.visible) return
    if (fresh.kind === 'drive') {
      announcedDriveRef.current.add(fresh.id)
      if (announcedDriveRef.current.size > 100) {
        const oldest = announcedDriveRef.current.values().next().value
        if (oldest) announcedDriveRef.current.delete(oldest)
      }
    }
    if (!hoveredRef.current) setCurrentId(fresh.id)
    setTimedOpenId(fresh.id)
    // Not an effect cleanup: the list changing again must not cancel the closing.
    window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => setTimedOpenId((cur) => (cur === fresh.id ? null : cur)), ISLAND_OPEN_MS[fresh.kind])
  }, [ids, state?.visible])

  const shownId = item?.id ?? null
  useEffect(() => {
    if (!shownId) return
    setCurrentId(shownId)
    setSettled(false)
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [shownId])

  const notice = state?.notice
  useEffect(() => {
    if (notice) setBusyId((cur) => (cur === notice.id ? null : cur))
  }, [notice])

  const strip = Math.max(28, Math.round(geo.topInset))
  const open = hovered || (Boolean(item) && item?.id === timedOpenId)
  const w = open ? OPEN_WIDTH : Math.round(geo.notchWidth + 170)
  const h = open ? Math.ceil(strip + bodyHeight) : strip

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const measure = () => setBodyHeight(el.offsetHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, state?.visible, geo.notch])

  // Window size follows the shape: grow first, shrink after the animation.
  const lastSize = useRef<[number, number]>([0, 0])
  const visible = Boolean(state?.visible) && geo.notch
  useEffect(() => {
    if (!visible) return
    const [pw, ph] = lastSize.current
    lastSize.current = [w, h]
    const timer = window.setTimeout(() => {
      void invoke('island_resize', { width: Math.max(w, 1), height: Math.max(h, 1) }).catch(() => {})
    }, w >= pw && h >= ph ? 0 : ANIM_MS)
    return () => window.clearTimeout(timer)
  }, [w, h, visible])

  if (!state || !visible) return null

  const send = (action: IslandAction) => void invoke('island_action', { action }).catch(() => {})
  const act = (action: IslandAction) => {
    // The ref closes the gap between two clicks that land before React renders again.
    if (!settled || busyRef.current === shownId) return
    if (action.type !== 'focus') {
      busyRef.current = shownId
      setBusyId(shownId)
      window.setTimeout(() => setBusyId((cur) => (cur === shownId ? null : cur)), 8000)
    }
    send(action)
  }
  const waiting = waitingCount(items)
  const step = (delta: number) => {
    const next = items[(index + delta + items.length) % items.length]
    if (next) setCurrentId(next.id)
  }
  const lead = item ?? state.runs[0]
  const leadPlan = !item ? state.runs.find((r) => r.plan && r.plan.total > 0)?.plan ?? null : null
  const statusText = !item
    ? leadPlan
      ? (
        <span className="inline-flex items-center gap-1.5">
          <StepProgressRing statuses={leadPlan.statuses} size={15} strokeWidth={2.5} dark running />
          <span className="tabular font-semibold text-[#f4f4f6]">{leadPlan.displayCount}/{leadPlan.total}</span>
        </span>
      )
      : <><Dot />{state.runningCount}</>
    : waiting > 0
      ? <><Dot /><span className="font-semibold text-[#ff9a6b]">{t(`${waiting} 等你`, `${waiting} waiting`)}</span></>
      : item.kind === 'drive'
        ? item.held
          ? <span className="font-semibold text-[#8ab8ff]">{t('你在控制', 'You’re in')}</span>
          : <><Dot />{t('操作中', 'In use')}</>
        : <span className="font-semibold text-[#5fdd93]">{t('完成', 'Done')}</span>

  return (
    <div
      className="flex h-screen w-screen select-none justify-center"
      style={{ alignItems: 'flex-start' }}
    >
      <div
        role="region"
        aria-label="hsocial"
        className="overflow-hidden text-[#f4f4f6]"
        style={{
          width: w,
          height: h,
          background: '#000',
          borderRadius: open ? '0 0 24px 24px' : '0 0 14px 14px',
          transition: `width ${ANIM_MS}ms ${EASE}, height ${ANIM_MS}ms ${EASE}, border-radius ${ANIM_MS}ms ${EASE}`,
        }}
      >
        {/* The middle stays empty behind the camera housing. */}
        <div className="flex items-center justify-between text-[12px]" style={{ height: strip }}>
          <span className="flex min-w-0 flex-1 items-center gap-1.5 pl-3">
            <AgentMark agentId={lead?.agentId || 'codex'} size={14} />
            {open && <span className="truncate">{item ? item.agentName : t(`${state.runningCount} 个在运行`, `${state.runningCount} running`)}</span>}
          </span>
          <span className="shrink-0" style={{ width: geo.notchWidth }} />
          <span className="tabular flex min-w-0 flex-1 items-center justify-end gap-1.5 whitespace-nowrap pr-3">
            {open && items.length > 1 ? (
              <span className="flex items-center text-[#b4b4bd]">
                <Pager label={t('上一件', 'Previous')} onClick={() => step(-1)}><ChevronLeft size={13} /></Pager>
                {index + 1}/{items.length}
                <Pager label={t('下一件', 'Next')} onClick={() => step(1)}><ChevronRight size={13} /></Pager>
              </span>
            ) : statusText}
          </span>
        </div>

        {open && (
          <div ref={bodyRef} className="px-4 pt-1 pb-3.5" style={{ width: OPEN_WIDTH }}>
            {item ? (
              <Card
                key={item.id}
                item={item}
                t={t}
                disabled={!settled || busyId === item.id}
                notice={notice?.id === item.id ? notice.text : ''}
                act={act}
              />
            ) : (
              <Runs state={state} t={t} onOpen={(run) => send({ type: 'focus', sessionId: run.sessionId, hostId: run.hostId, focusMain: true })} />
            )}
          </div>
        )}
      </div>
    </div>
  )
}

type T = (zh: string, en: string) => string

function Card({ item, t, disabled, notice, act }: { item: IslandItem; t: T; disabled: boolean; notice: string; act: (a: IslandAction) => void }) {
  const [picked, setPicked] = useState<number | null>(null)
  const open = () => act({ type: 'focus', sessionId: item.sessionId, hostId: item.hostId, id: item.id, focusMain: true })
  const title =
    item.kind === 'approval'
      ? t('等你批准这个操作', 'Approve this action?')
      : item.kind === 'question'
        ? item.secret
          ? t('需要填写敏感信息', 'Sensitive information needed')
          : item.prompt || t('等你做选择', 'Waiting for your choice')
        : item.kind === 'drive'
          ? item.held
            ? t(`你已接管「${item.window}」`, `You have control of “${item.window}”`)
            : t(`正在操作「${item.window}」`, `Using “${item.window}”`)
          : item.text

  return (
    <>
      <div className="line-clamp-3 text-[13.5px] font-semibold leading-snug">{title}</div>
      <div className="truncate text-[11.5px] leading-5 text-[#a1a1aa]">
        {item.kind === 'drive' && item.held ? t(`${item.agentName} 已暂停操作`, `${item.agentName} is paused`) : item.where}
      </div>

      {item.kind === 'approval' && (
        <div className="font-mono-code mt-2 rounded-[9px] bg-[#1b1b1f] px-2.5 py-2 text-[11.5px] leading-[1.6] text-[#e7e7ea]">
          <div className={`break-all whitespace-break-spaces ${item.inline ? '' : 'line-clamp-3'}`}>{item.command}</div>
        </div>
      )}

      {item.kind === 'question' && item.choice && (
        <div className="mt-2 space-y-1" role="radiogroup" aria-label={title}>
          {item.choice.options.map((o, i) => (
            <button
              key={String(o.value)}
              type="button"
              role="radio"
              aria-checked={picked === i}
              disabled={disabled}
              onClick={() => setPicked(i)}
              className={`flex w-full items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-left text-[12.5px] ${picked === i ? 'bg-[#3a1d10]' : 'bg-[#1b1b1f] hover:bg-[#28282e]'}`}
            >
              <span className={`h-[13px] w-[13px] shrink-0 rounded-full ${picked === i ? 'border-4 border-[#ff7a3d]' : 'border-[1.5px] border-[#82828c]'}`} />
              <span className="line-clamp-2">{o.label}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mt-2.5 flex items-center justify-end gap-1.5">
        {notice && <span role="alert" className="mr-auto min-w-0 truncate text-[11.5px] text-[#ff8f8f]">{notice}</span>}
        {item.kind === 'approval' && (
          <>
            <IslandButton disabled={disabled} onClick={() => act({ type: 'reject', item })}>{t('拒绝', 'Reject')}</IslandButton>
            {item.inline
              ? <IslandButton primary disabled={disabled} onClick={() => act({ type: 'allow', item })}>{t('允许一次', 'Allow once')}</IslandButton>
              : <IslandButton primary disabled={disabled} onClick={open}>{t('查看完整命令', 'View full command')}</IslandButton>}
          </>
        )}
        {item.kind === 'question' && (item.choice ? (
          <>
            <IslandButton disabled={disabled} onClick={open}>{t('去会话里回答', 'Answer in session')}</IslandButton>
            <IslandButton
              primary
              disabled={disabled || picked == null}
              onClick={() => { if (picked != null) act({ type: 'answer', item, value: item.choice!.options[picked].value }) }}
            >
              {t('发送', 'Send')}
            </IslandButton>
          </>
        ) : <IslandButton primary disabled={disabled} onClick={open}>{t('去回答', 'Answer')}</IslandButton>)}
        {item.kind === 'drive' && (
          <>
            <IslandButton disabled={disabled} onClick={() => act({ type: 'stop', item })}>{t('停止', 'Stop')}</IslandButton>
            <IslandButton primary={!item.held} disabled={disabled} onClick={() => act({ type: item.held ? 'release' : 'take', item })}>
              {item.held ? t('交还给 Agent', 'Hand back') : t('接管', 'Take over')}
            </IslandButton>
          </>
        )}
        {(item.kind === 'reply' || item.kind === 'error' || item.kind === 'done') && (
          <IslandButton primary={item.kind !== 'done'} disabled={disabled} onClick={open}>
            {item.kind === 'reply' ? t('去回复', 'Reply') : item.kind === 'error' ? t('打开会话', 'Open session') : t('查看结果', 'View result')}
          </IslandButton>
        )}
      </div>
    </>
  )
}

function Runs({ state, t, onOpen }: { state: IslandPayload; t: T; onOpen: (run: IslandPayload['runs'][number]) => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const more = state.runningCount - state.runs.length
  return (
    <>
      {state.runs.map((run) => {
        const s = run.startedAt == null ? null : Math.max(0, Math.floor((now - run.startedAt) / 1000))
        return (
          <button key={run.key} type="button" onClick={() => onOpen(run)} className="-mx-2 flex w-[calc(100%+16px)] items-center gap-2.5 rounded-[9px] px-2 py-1.5 text-left hover:bg-[#1f1f24]">
            <AgentMark agentId={run.agentId} size={15} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12.5px] font-semibold">{run.title}</span>
              <span className="block truncate text-[11.5px] text-[#a1a1aa]">
                {run.plan?.currentLabel ? `${run.plan.currentLabel} · ${run.where}` : run.where}
              </span>
            </span>
            {run.plan && run.plan.total > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <StepProgressRing statuses={run.plan.statuses} size={14} strokeWidth={2.3} dark running />
                <span className="tabular text-[11.5px] font-semibold text-[#f4f4f6]">{run.plan.displayCount}/{run.plan.total}</span>
              </span>
            )}
            {s != null && <span className="tabular text-[11.5px] text-[#a1a1aa]">{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</span>}
          </button>
        )
      })}
      {more > 0 && <div className="pt-1 text-[11.5px] text-[#a1a1aa]">{t(`还有 ${more} 个`, `${more} more`)}</div>}
    </>
  )
}

function Dot() {
  return <span aria-hidden className="ks-turn-dot h-2 w-2 shrink-0 rounded-full bg-[#ff7a3d]" />
}

function Pager({ children, label, onClick }: { children: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className="flex h-[22px] w-[22px] items-center justify-center rounded-full hover:bg-white/15 hover:text-white">
      {children}
    </button>
  )
}

function IslandButton({ children, onClick, primary, disabled }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`h-7 shrink-0 rounded-full px-3.5 text-[12px] font-semibold transition disabled:opacity-45 ${primary ? 'bg-[#cf460d] text-white enabled:hover:bg-[#e0530f]' : 'bg-[#2b2b31] text-[#ececef] enabled:hover:bg-[#3a3a42]'}`}
    >
      {children}
    </button>
  )
}
