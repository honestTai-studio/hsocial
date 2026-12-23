import { CircleHelp, MessageCircle, ShieldAlert, TriangleAlert } from 'lucide-react'
import { useDesktopI18n } from '../lib/i18n'
import type { AttentionKind, NeedsYouItem } from '../lib/session-attention'
import { AgentMark } from './AgentMark'

const ICONS = { question: CircleHelp, approval: ShieldAlert, reply: MessageCircle, error: TriangleAlert }

/** Sessions waiting on the user, from every device regardless of the current device scope. */
export function NeedsYou({ items, onOpen }: { items: NeedsYouItem[]; onOpen: (item: NeedsYouItem) => void }) {
  const { t } = useDesktopI18n()
  if (items.length === 0) return null
  const labels: Record<AttentionKind, string> = {
    question: t('等你回答', 'Waiting for your answer'),
    approval: t('等你审批', 'Waiting for approval'),
    reply: t('等你回复', 'Waiting for your reply'),
    error: t('运行出错', 'Failed'),
  }
  return (
    <section aria-label={t('需要你', 'Needs you')} className="mb-2 shrink-0 px-2">
      <div className="flex h-7 items-center px-2 text-[11px] font-semibold text-[var(--text-tertiary)]">
        {t('需要你', 'Needs you')}
        <span className="tabular ml-auto text-[10.5px] font-medium">{items.length}</span>
      </div>
      <div className="max-h-[232px] space-y-1 overflow-y-auto">
        {items.map((item) => {
          const Icon = ICONS[item.kind]
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onOpen(item)}
              className="flex w-full items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-left transition hover:brightness-[0.98]"
              style={{ background: item.kind === 'error' ? 'var(--danger-soft)' : 'var(--fox-soft)' }}
            >
              <Icon size={14} className="shrink-0" style={{ color: item.kind === 'error' ? 'var(--danger)' : 'var(--fox)' }} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-[12.3px] font-medium text-[var(--text-primary)]">
                  <AgentMark agentId={item.agentId} size={12.5} />
                  <span className="truncate">{item.title}</span>
                </span>
                <span className="block truncate text-[10.8px] text-[var(--text-secondary)]">
                  {item.hostName} · {labels[item.kind]}
                </span>
              </span>
              <span className="shrink-0 text-[11px] font-semibold" style={{ color: item.kind === 'error' ? 'var(--danger)' : 'var(--fox-ink)' }}>
                {item.kind === 'error' ? t('查看', 'View') : t('处理', 'Review')}
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
