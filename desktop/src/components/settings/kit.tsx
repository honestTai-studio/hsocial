import { Check, CircleHelp } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useDesktopI18n } from '../../lib/i18n'

/** Floating panel next to `anchor`; closes on outside click, scroll and Escape (without closing the settings window). */
export function Popover({ anchor, onClose, align = 'end', className = '', role, children }: {
  anchor: RefObject<HTMLElement | null>; onClose: () => void; align?: 'start' | 'end'; className?: string; role?: string; children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>()
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    const a = anchor.current?.getBoundingClientRect(), p = ref.current
    if (!a || !p) return
    const { offsetWidth: w, offsetHeight: h } = p
    const left = align === 'end' ? a.right - w : a.left - 10
    const top = a.bottom + 6 + h > window.innerHeight - 8 && a.top - h - 6 > 8 ? a.top - h - 6 : a.bottom + 6
    setPos({ left: Math.max(8, Math.min(left, window.innerWidth - w - 8)), top })
    p.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus({ preventScroll: true })
  }, [anchor, align])
  useEffect(() => {
    const outside = (e: Event) => {
      const t = e.target as Node
      if (!ref.current?.contains(t) && !anchor.current?.contains(t)) close.current()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation() }
        anchor.current?.focus()
        close.current()
      } else if (role === 'menu' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault()
        const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)') ?? [])]
        const at = items.indexOf(document.activeElement as HTMLElement)
        items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
      }
    }
    window.addEventListener('mousedown', outside)
    window.addEventListener('scroll', outside, true)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('mousedown', outside)
      window.removeEventListener('scroll', outside, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [anchor, role])
  return createPortal(
    <div ref={ref} role={role} className={`ks-picker-popover set-pop ${className}`} style={pos ? pos : { left: 0, top: 0, visibility: 'hidden' }}>{children}</div>,
    document.body,
  )
}

/** The "?" beside a title: rules and background go here, so rows stay one line. */
export function Help({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={ref} type="button" className="set-help" aria-expanded={open} aria-label={t(`${title}说明`, `About ${title}`)} onClick={() => setOpen(!open)}><CircleHelp size={15} strokeWidth={1.6} /></button>
    {open && <Popover anchor={ref} align="start" className="set-pop-help" onClose={() => setOpen(false)}><b>{title}</b>{children}</Popover>}
  </>
}

export function Block({ title, help, actions, children }: { title?: string; help?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return <section className="set-block">
    {title && <div className="set-block-head"><h3>{title}</h3>{help && <Help title={title}>{help}</Help>}{actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}</div>}
    {children}
  </section>
}

export const Card = ({ children }: { children: ReactNode }) => <div className="set-card">{children}</div>

export function Row({ title, detail, help, icon, dim, wrap, children }: {
  title: string; detail?: ReactNode; help?: ReactNode; icon?: ReactNode; dim?: boolean; wrap?: boolean; children?: ReactNode
}) {
  return <div className={`set-row ${wrap ? 'set-row-wrap' : ''}`} data-row={title}>
    {icon}
    <div className={`min-w-0 flex-1 ${dim ? 'opacity-50' : ''}`}>
      <div className="set-row-title"><span className="truncate">{title}</span>{help && <Help title={title}>{help}</Help>}</div>
      {detail && <div className="set-row-detail">{detail}</div>}
    </div>
    {children && <div className="set-row-control">{children}</div>}
  </div>
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} className="hs-switch"><span className="hs-switch-knob" /></button>
}

export function ToggleRow({ title, detail, help, checked, onChange, disabled }: {
  title: string; detail?: ReactNode; help?: ReactNode; checked: boolean; onChange: (next: boolean) => void; disabled?: boolean
}) {
  return <Row title={title} detail={detail} help={help} dim={disabled}><Toggle checked={checked} onChange={onChange} label={title} disabled={disabled} /></Row>
}

export function Segmented<T extends string>({ value, options, onChange, label, disabled }: {
  value: T; options: Array<[T, string]>; onChange: (next: T) => void; label: string; disabled?: boolean
}) {
  return <div className="hs-seg" role="group" aria-label={label}>
    {options.map(([id, text]) => <button key={id} type="button" aria-pressed={value === id} disabled={disabled} onClick={() => onChange(id)} className={`hs-seg-btn !px-3 ${value === id ? 'hs-seg-btn-active' : ''}`}>{text}</button>)}
  </div>
}

export const Good = ({ children }: { children: ReactNode }) => <span className="set-good"><Check size={14} strokeWidth={2.2} />{children}</span>

export function PageHead({ title, sub, icon, extra, children }: { title: string; sub?: string; icon?: ReactNode; extra?: ReactNode; children?: ReactNode }) {
  return <header className="set-head">
    {icon}
    <h2>{title}</h2>
    {sub && <span className="set-head-sub">{sub}</span>}
    {extra}
    <div className="ml-auto flex shrink-0 items-center gap-1.5">{children}</div>
  </header>
}
