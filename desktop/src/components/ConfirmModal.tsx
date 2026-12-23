import { AlertTriangle, X } from 'lucide-react'
import { useEffect } from 'react'

export interface ConfirmRequest {
  title: string
  description: string
  detail?: string
  confirmLabel?: string
  danger?: boolean
  onConfirm: () => Promise<void> | void
}

interface Props {
  request: ConfirmRequest | null
  busy?: boolean
  onClose: () => void
  onAccept: () => void
}

export function ConfirmModal({ request, busy, onClose, onAccept }: Props) {
  useEffect(() => {
    if (!request) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !e.isComposing && e.keyCode !== 229) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [request, busy, onClose])

  if (!request) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)', backdropFilter: 'blur(2px)' }}
      onClick={() => !busy && onClose()}
    >
      <div
        className="animate-modal max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl p-5"
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-modal)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div
            className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
            style={{
              background: request.danger ? 'var(--danger-tint)' : 'var(--warning-tint)',
              color: request.danger ? 'var(--danger)' : 'var(--warning)',
            }}
          >
            <AlertTriangle size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {request.title}
              </h3>
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-md p-1 transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <X size={15} />
              </button>
            </div>
            <p className="mt-1.5 text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {request.description}
            </p>
            {request.detail && (
              <pre
                className="font-mono-code mt-3 max-h-36 overflow-auto rounded-lg px-3 py-2 text-[11.5px] whitespace-pre-wrap break-all"
                style={{
                  background: 'var(--bg-code-block)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {request.detail}
              </pre>
            )}
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button autoFocus type="button" disabled={busy} onClick={onClose} className="paper-btn-ghost px-3.5 py-1.5 text-[13px]">
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onAccept}
            className={request.danger ? 'paper-btn-danger px-4 py-1.5 text-[13px]' : 'paper-btn-primary px-4 py-1.5 text-[13px]'}
          >
            {busy ? '执行中…' : request.confirmLabel || '确认执行'}
          </button>
        </div>
      </div>
    </div>
  )
}
