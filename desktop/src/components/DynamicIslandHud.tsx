import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { ChevronLeft, ChevronRight, Clock } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ISLAND_OPEN_MS, waitingCount, type IslandAction, type IslandItem, type IslandPayload } from '../lib/island-queue'
import { AgentMark } from './AgentMark'
import { StepProgressRing } from './StepProgressRing'

interface IslandGeometry {
  notch: boolean
  notchWidth: number
  topInset: number
}

const SPRING_OPEN = 'cubic-bezier(0.2, 1.06, 0.32, 1)'
const SPRING_CLOSE = 'cubic-bezier(0.32, 0.72, 0, 1)'
const OPEN_MS = 280
const CLOSE_MS = 220
const OPEN_WIDTH = 420
/** Brief hover-enter dwell prevents accidental pops when sweeping across the top edge. */
const HOVER_OPEN_MS = 70
/** Leave grace prevents abrupt collapse when sliding down toward buttons or grazing the edge. */
const HOVER_CLOSE_MS = 160
/** After the card changes, ignore clicks briefly so a double click never lands on the next request. */
const SETTLE_MS = 600

function evenPx(n: number): number {
  const r = Math.round(n)
  return r % 2 === 0 ? r : r + 1
}

/**
 * Drawn inside a fixed-size transparent native canvas anchored to the notch screen.
 * The native NSWindow never resizes on hover/expand/collapse; `island_resize` only updates
 * the interactive click-through hit region while CSS handles the entire morph smoothly.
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
  const [mountedBody, setMountedBody] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const busyRef = useRef<string | null>(null)
  busyRef.current = busyId
  const seen = useRef<Set<string>>(new Set())
  const announcedDriveRef = useRef<Set<string>>(new Set())
  const closeTimer = useRef(0)
  const hoverTimer = useRef(0)
  const hoveredRef = useRef(false)
  hoveredRef.current = hovered
  const openRef = useRef(false)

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
    // Native pointer watcher drives hover because the non-key island ignores mouse events outside its pill.
    on<boolean>('hsocial:island-hover', (inside) => {
      window.clearTimeout(hoverTimer.current)
      if (inside) {
        if (hoveredRef.current || openRef.current) {
          setHovered(true)
        } else {
          hoverTimer.current = window.setTimeout(() => setHovered(true), HOVER_OPEN_MS)
        }
      } else {
        hoverTimer.current = window.setTimeout(() => setHovered(false), HOVER_CLOSE_MS)
      }
    })
    return () => {
      active = false
      window.clearTimeout(hoverTimer.current)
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

  const visible = Boolean(state?.visible) && geo.notch
  const strip = Math.max(28, Math.round(geo.topInset))
  const closedWidth = evenPx(geo.notchWidth + 170)
  const open = visible && (hovered || (Boolean(item) && item?.id === timedOpenId))
  openRef.current = open
  // Keep body mounted throughout the collapse animation so content fades smoothly instead of popping out.
  const renderBody = open || mountedBody

  useEffect(() => {
    if (open) {
      setMountedBody(true)
      return
    }
    if (!mountedBody) return
    const timer = window.setTimeout(() => setMountedBody(false), CLOSE_MS + 60)
    return () => window.clearTimeout(timer)
  }, [open, mountedBody])

  useEffect(() => {
    if (visible) return
    window.clearTimeout(hoverTimer.current)
    setHovered(false)
    setMountedBody(false)
  }, [visible])

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const measure = () => {
      const next = Math.ceil(el.offsetHeight)
      if (next > 0) setBodyHeight((cur) => (cur === next ? cur : next))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [renderBody, visible, item?.id])

  const w = open ? OPEN_WIDTH : closedWidth
  const h = open ? Math.ceil(strip + bodyHeight) : strip

  // Immediately sync the interactive hit region inside the fixed-size canvas (never resizes NSWindow).
  // On the very first visible frame, wait one rAF so WebKit paints before native orderFrontRegardless.
  const lastSize = useRef<[number, number]>([0, 0])
  useEffect(() => {
    if (!visible) {
      lastSize.current = [0, 0]
      return
    }
    const [pw, ph] = lastSize.current
    if (pw === w && ph === h) return
    lastSize.current = [w, h]
    const sync = () => void invoke('island_resize', { width: Math.max(w, 1), height: Math.max(h, 1) }).catch(() => {})
    if (pw === 0 && ph === 0) {
      const raf = window.requestAnimationFrame(sync)
      return () => window.cancelAnimationFrame(raf)
    }
    sync()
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
  const leadIsSchedule = Boolean(
    (item && (item.kind === 'done' || item.kind === 'error' || item.kind === 'reply') && item.isSchedule)
    || (!item && state.runs[0]?.isSchedule),
  )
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

  const morphMs = open ? OPEN_MS : CLOSE_MS
  const morphEase = open ? SPRING_OPEN : SPRING_CLOSE
  const earSize = open ? 12 : 8

  return (
    <div
      className="flex h-screen w-screen select-none justify-center"
      style={{ alignItems: 'flex-start' }}
    >
      <div
        className="relative"
        onMouseDown={() => {
          if (!open) {
            window.clearTimeout(hoverTimer.current)
            setHovered(true)
          }
        }}
        style={{
          width: w,
          height: h,
          transform: 'translateZ(0)',
          willChange: 'width, height',
          transition: `width ${morphMs}ms ${morphEase}, height ${morphMs}ms ${morphEase}`,
        }}
      >
        <NotchEar side="left" size={earSize} ms={morphMs} ease={morphEase} />
        <NotchEar side="right" size={earSize} ms={morphMs} ease={morphEase} />

        <div
          role="region"
          aria-label="hsocial"
          className="flex h-full w-full flex-col items-center overflow-hidden text-[#f4f4f6]"
          style={{
            background: '#000',
            borderRadius: open ? '0 0 24px 24px' : '0 0 14px 14px',
            boxShadow: open
              ? '0 14px 36px -6px rgba(0, 0, 0, 0.52), inset 0 -0.5px 0 rgba(255, 255, 255, 0.08)'
              : '0 0 0 0 rgba(0, 0, 0, 0)',
            willChange: 'border-radius, box-shadow',
            transition: `border-radius ${morphMs}ms ${morphEase}, box-shadow ${morphMs}ms ease-out`,
          }}
        >
          {/* The middle stays empty behind the camera housing. */}
          <div className="flex w-full shrink-0 items-center justify-between text-[12px]" style={{ height: strip }}>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 pl-3">
              {leadIsSchedule && lead?.agentId === 'schedule'
                ? <Clock size={14} className="shrink-0 text-[#8ab8ff]" />
                : <AgentMark agentId={lead?.agentId || 'codex'} size={14} />}
              <span
                className="truncate"
                style={{
                  opacity: open ? 1 : 0,
                  maxWidth: open ? 120 : 0,
                  transition: open
                    ? 'opacity 180ms ease-out 50ms, max-width 220ms ease-out'
                    : 'opacity 110ms ease-out, max-width 180ms ease-out',
                }}
              >
                {item ? item.agentName : t(`${state.runningCount} 个在运行`, `${state.runningCount} running`)}
              </span>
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

          {renderBody && (
            <div
              ref={bodyRef}
              className="shrink-0 px-4 pt-1 pb-3.5"
              style={{
                width: OPEN_WIDTH,
                opacity: open ? 1 : 0,
                transform: open ? 'translateY(0px) scale(1)' : 'translateY(-6px) scale(0.96)',
                transformOrigin: 'top center',
                pointerEvents: open ? 'auto' : 'none',
                transition: open
                  ? `opacity 200ms ease-out 45ms, transform ${OPEN_MS}ms ${SPRING_OPEN}`
                  : `opacity 120ms ease-out, transform 170ms ${SPRING_CLOSE}`,
              }}
            >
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
                <Runs state={state} t={t} onOpen={(run) => send({ type: 'focus', sessionId: run.sessionId, hostId: run.hostId, tab: run.tab, scheduleKey: run.scheduleKey, focusMain: true })} />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function NotchEar({ side, size, ms, ease }: { side: 'left' | 'right'; size: number; ms: number; ease: string }) {
  const isLeft = side === 'left'
  return (
    <svg
      aria-hidden
      viewBox="0 0 13 12"
      preserveAspectRatio="none"
      className="pointer-events-none absolute top-0"
      style={{
        width: size + 1,
        height: size,
        ...(isLeft ? { right: 'calc(100% - 1px)' } : { left: 'calc(100% - 1px)' }),
        transition: `width ${ms}ms ${ease}, height ${ms}ms ${ease}`,
      }}
    >
      <path
        fill="#000"
        d={isLeft ? 'M 0 0 L 13 0 L 13 12 L 12 12 A 12 12 0 0 0 0 0 Z' : 'M 0 0 L 13 0 A 12 12 0 0 0 1 12 L 0 12 Z'}
      />
    </svg>
  )
}

type T = (zh: string, en: string) => string

function Card({ item, t, disabled, notice, act }: { item: IslandItem; t: T; disabled: boolean; notice: string; act: (a: IslandAction) => void }) {
  const [picked, setPicked] = useState<number | null>(null)
  const scheduleTab = (item.kind === 'done' || item.kind === 'error' || item.kind === 'reply') ? item.tab : undefined
  const scheduleKey = (item.kind === 'done' || item.kind === 'error' || item.kind === 'reply') ? item.scheduleKey : undefined
  const open = () => act({ type: 'focus', sessionId: item.sessionId, hostId: item.hostId, id: item.id, tab: scheduleTab, scheduleKey, focusMain: true })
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
            {item.kind === 'reply'
              ? t('去回复', 'Reply')
              : item.tab === 'schedules' && !item.sessionId
                ? t('查看定时', 'View schedule')
                : item.kind === 'error'
                  ? t('打开会话', 'Open session')
                  : t('查看结果', 'View result')}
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
            {run.isSchedule && run.agentId === 'schedule'
              ? <Clock size={15} className="shrink-0 text-[#8ab8ff]" />
              : <AgentMark agentId={run.agentId} size={15} />}
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="truncate text-[12.5px] font-semibold">{run.title}</span>
                {run.isSchedule && (
                  <span className="shrink-0 rounded-full bg-[#1f2937] px-1.5 py-[1px] text-[10px] font-medium text-[#8ab8ff]">
                    {t('定时', 'Sched')}
                  </span>
                )}
              </span>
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
