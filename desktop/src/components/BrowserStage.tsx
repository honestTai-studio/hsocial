import { MousePointer2 } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import { modifiersOf, type BrowserEvent, type BrowserSelect, type BrowserState } from '../lib/browser-live'

const IS_MAC = /mac/i.test(navigator.userAgent)
/** These belong to the app or the system, whatever page has the keyboard. */
const APP_KEYS = new Set(['KeyQ', 'KeyW', 'KeyH', 'KeyM', 'Comma'])

/** The live page. Everything done here happens in the browser, unless the agent is driving it. */
export function BrowserStage({ canvasRef, state, select, cursor, onSelectDone, onInput, onView, onShortcut, onBlocked }: {
  canvasRef: RefObject<HTMLCanvasElement | null>
  state: BrowserState
  select: BrowserSelect | null
  cursor: string
  onSelectDone: () => void
  onInput: (events: BrowserEvent[]) => void
  onView: (view: { w: number; h: number; dpr: number; visible: boolean }) => void
  /** Browser shortcuts; true when handled. */
  onShortcut: (code: string) => boolean
  onBlocked: () => void
}) {
  const { t } = useDesktopI18n()
  const stageRef = useRef<HTMLDivElement>(null)
  const keysRef = useRef<HTMLTextAreaElement>(null)
  const [room, setRoom] = useState({ w: 0, h: 0 })
  const width = state.width || 1280
  const height = state.height || 800
  const scale = Math.min(room.w / width, room.h / height, ['auto', 'desktop', 'fit'].includes(state.preset || 'auto') ? 2 : 1) || 0
  const driving = !!state.driving

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    let timer = 0
    const report = () => {
      const w = el.clientWidth, h = el.clientHeight
      onView({ w, h, dpr: window.devicePixelRatio || 1, visible: !document.hidden && w > 0 })
    }
    const observer = new ResizeObserver(() => {
      setRoom({ w: el.clientWidth, h: el.clientHeight })
      window.clearTimeout(timer)
      timer = window.setTimeout(report, 120)
    })
    observer.observe(el)
    document.addEventListener('visibilitychange', report)
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', report)
      onView({ w: 0, h: 0, dpr: 1, visible: false })
    }
  }, [onView])

  // ---------------------------------------------------------------- pointer

  const move = useRef<BrowserEvent | null>(null)
  const wheel = useRef<BrowserEvent | null>(null)
  const raf = useRef(0)
  const flush = (events: BrowserEvent[] = []) => {
    window.cancelAnimationFrame(raf.current)
    raf.current = 0
    const all = [...(move.current ? [move.current] : []), ...(wheel.current ? [wheel.current] : []), ...events]
    move.current = null
    wheel.current = null
    if (all.length) onInput(all)
  }
  // Movement goes out once per screen refresh; presses and keys at once.
  const later = () => { raf.current ||= window.requestAnimationFrame(() => flush()) }
  const point = (e: { clientX: number; clientY: number }) => {
    const box = canvasRef.current!.getBoundingClientRect()
    return { x: Math.round(((e.clientX - box.left) / box.width) * width), y: Math.round(((e.clientY - box.top) / box.height) * height) }
  }
  const press = useRef({ at: 0, x: 0, y: 0, button: -1, clicks: 0 })

  const onPointerDown = (e: ReactPointerEvent) => {
    e.preventDefault()
    const keys = keysRef.current
    if (keys) {
      // Input methods open their candidates where this field is.
      const box = stageRef.current!.getBoundingClientRect()
      keys.style.left = `${e.clientX - box.left}px`
      keys.style.top = `${e.clientY - box.top}px`
      keys.focus({ preventScroll: true })
    }
    if (driving) return onBlocked()
    if (select) return onSelectDone()
    if (e.button > 2) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = press.current
    const near = e.timeStamp - p.at < 450 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 6 && p.button === e.button
    press.current = { at: e.timeStamp, x: e.clientX, y: e.clientY, button: e.button, clicks: near ? (p.clicks % 3) + 1 : 1 }
    flush([{ t: 'down', ...point(e), button: e.button, clicks: press.current.clicks, m: modifiersOf(e) }])
  }
  const onPointerUp = (e: ReactPointerEvent) => {
    if (driving || e.button < 0 || e.button > 2) return
    flush([{ t: 'up', ...point(e), button: e.button, clicks: press.current.clicks || 1, m: modifiersOf(e) }])
  }

  const latest = useRef({ driving, point, later })
  latest.current = { driving, point, later }
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    // React's wheel listener is passive and could not stop the panel from scrolling.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const now = latest.current
      if (now.driving || e.ctrlKey) return
      const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? 400 : 1
      const sideways = e.shiftKey && !e.deltaX
      wheel.current = {
        t: 'wheel', ...now.point(e), m: modifiersOf(e) & ~8,
        dx: Number(wheel.current?.dx ?? 0) + (sideways ? e.deltaY : e.deltaX) * unit,
        dy: Number(wheel.current?.dy ?? 0) + (sideways ? 0 : e.deltaY) * unit,
      }
      now.later()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [canvasRef])

  // ---------------------------------------------------------------- keyboard

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const { nativeEvent: n } = e
    if (n.isComposing || n.keyCode === 229 || e.key === 'Dead' || e.key === 'Process') return
    const main = IS_MAC ? e.metaKey : e.ctrlKey
    if (main && APP_KEYS.has(e.code)) return
    const down = e.type === 'keydown'
    if (down && main && !e.shiftKey && !e.altKey && onShortcut(e.code)) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    // The paste itself arrives as text below.
    if (main && e.code === 'KeyV') return e.stopPropagation()
    e.preventDefault()
    e.stopPropagation()
    if (driving) {
      if (down && !e.repeat && !['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) onBlocked()
      return
    }
    const event = { t: 'key', key: e.key, code: e.code, keyCode: n.keyCode, m: modifiersOf(e), repeat: e.repeat }
    // macOS never reports the release of a key pressed together with Command.
    flush(down && IS_MAC && e.metaKey ? [{ ...event, down: true }, { ...event, down: false }] : [{ ...event, down }])
  }
  const typed = (el: HTMLTextAreaElement) => {
    const text = el.value
    el.value = ''
    if (!text) return
    if (driving) onBlocked()
    else flush([{ t: 'text', text }])
  }

  const action = state.action
  const pointing = driving && typeof action?.x === 'number' && typeof action.y === 'number'
  const w = Math.round(width * scale), h = Math.round(height * scale)
  const framed = state.preset === 'mobile' || state.preset === 'tablet' || state.preset === 'custom'

  return (
    <div ref={stageRef} className="relative min-h-0 flex-1 overflow-hidden" style={{ background: framed ? 'var(--bg-subtle)' : 'var(--bg-sheet)' }}>
      <div
        className={`absolute top-0 left-1/2 -translate-x-1/2 overflow-hidden ${framed ? 'rounded-[10px]' : ''}`}
        style={{ width: w, height: h, boxShadow: framed ? 'var(--shadow-card)' : undefined }}
      >
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={state.title || t('网页画面', 'Web page')}
          className="block h-full w-full touch-none select-none"
          style={{ cursor: driving ? 'not-allowed' : cursor }}
          onPointerDown={onPointerDown}
          onPointerMove={(e) => {
            if (driving) return
            move.current = { t: 'move', ...point(e), m: modifiersOf(e) }
            later()
          }}
          onPointerUp={onPointerUp}
          onPointerCancel={() => flush([{ t: 'release' }])}
          onContextMenu={(e) => e.preventDefault()}
        />
        {pointing && (
          <div
            aria-hidden
            className="pointer-events-none absolute top-0 left-0 transition-transform duration-300 ease-out"
            style={{ transform: `translate(${action!.x! * scale}px, ${action!.y! * scale}px)`, color: 'var(--fox)' }}
          >
            <span key={action!.at} className="animate-browser-ping absolute -top-3 -left-3 size-6 rounded-full" style={{ background: 'var(--fox)' }} />
            <MousePointer2 size={18} fill="currentColor" stroke="#fff" strokeWidth={1.5} className="relative drop-shadow" />
          </div>
        )}
        {select && (
          <div
            role="listbox"
            aria-label={t('选项', 'Options')}
            className="absolute z-10 overflow-y-auto rounded-[8px] border p-1 text-[12px]"
            style={{
              left: Math.max(4, Math.min(select.x * scale, w - Math.max(140, select.width * scale) - 4)),
              ...(select.y * scale > h * 0.6 ? { bottom: h - select.y * scale + 26 } : { top: select.y * scale + 2 }),
              minWidth: Math.max(140, select.width * scale), maxHeight: Math.max(120, h * 0.5),
              background: 'var(--bg-card)', borderColor: 'var(--border-default)', boxShadow: 'var(--shadow-modal)', color: 'var(--text-primary)',
            }}
          >
            {select.options.map((o, i) => (
              <button
                key={i}
                type="button"
                role="option"
                aria-selected={i === select.index}
                disabled={o.disabled}
                autoFocus={i === select.index}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') return onSelectDone()
                  const next = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : null
                  if (!next) return
                  e.preventDefault()
                  ;(next as HTMLElement).focus()
                }}
                onClick={() => {
                  onInput([{ t: 'choose', ref: select.ref, index: i }])
                  onSelectDone()
                  keysRef.current?.focus({ preventScroll: true })
                }}
                className="block w-full truncate rounded-[6px] px-2 py-1 text-left hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)] focus:outline-none disabled:opacity-40"
                style={{ fontWeight: i === select.index ? 600 : 400 }}
              >
                {o.label || ' '}
              </button>
            ))}
          </div>
        )}
      </div>
      <textarea
        ref={keysRef}
        aria-label={t('在网页中输入', 'Type into the page')}
        className="pointer-events-none absolute size-px resize-none overflow-hidden border-0 p-0 opacity-0"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onKeyDown={onKey}
        onKeyUp={onKey}
        onInput={(e) => { if (!(e.nativeEvent as InputEvent).isComposing) typed(e.currentTarget) }}
        onCompositionEnd={(e) => typed(e.currentTarget)}
      />
    </div>
  )
}
