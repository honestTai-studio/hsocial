import { AlertCircle, BellRing, CheckCircle2, Info, X } from 'lucide-react'

export interface ToastItem {
  id: string
  kind: 'success' | 'error' | 'info' | 'attention'
  title: string
  detail?: string
  /** Primary action, e.g. jump to the session that is waiting. */
  action?: { label: string; onClick: () => void }
}

interface Props {
  toasts: ToastItem[]
  onDismiss: (id: string) => void
}

export function ToastStack({ toasts, onDismiss }: Props) {
  if (!toasts.length) return null
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2">
      {toasts.map((t) => {
        const icon =
          t.kind === 'success' ? (
            <CheckCircle2 size={15} style={{ color: 'var(--success)' }} />
          ) : t.kind === 'error' ? (
            <AlertCircle size={15} style={{ color: 'var(--danger)' }} />
          ) : t.kind === 'attention' ? (
            <BellRing size={15} style={{ color: 'var(--fox)' }} />
          ) : (
            <Info size={15} style={{ color: 'var(--info)' }} />
          )
        return (
          <div
            key={t.id}
            className="animate-modal pointer-events-auto flex items-start gap-2.5 rounded-xl px-3.5 py-2.5"
            style={{
              background: 'var(--bg-surface)',
              border: `1px solid ${t.kind === 'error' ? 'var(--danger-border)' : t.kind === 'attention' ? 'var(--fox-border)' : 'var(--border-default)'}`,
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div className="mt-0.5 shrink-0">{icon}</div>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {t.title}
              </div>
              {t.detail && (
                <div className="mt-0.5 line-clamp-3 break-words text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {t.detail}
                </div>
              )}
              {t.action && (
                <button
                  type="button"
                  onClick={() => {
                    t.action?.onClick()
                    onDismiss(t.id)
                  }}
                  className="mt-1.5 rounded-[7px] px-2.5 py-1 text-[12px] font-semibold transition hover:brightness-105"
                  style={{ background: 'var(--fill-ink)', color: 'var(--on-fill)' }}
                >
                  {t.action.label}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              className="rounded p-0.5 transition hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              <X size={13} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
