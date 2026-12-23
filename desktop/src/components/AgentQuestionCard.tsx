import { Check, CheckCircle2, Circle, HelpCircle, Send, Sparkles } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpQuestionEntry, QuestionItem } from '../types'

interface ProtocolQuestionCardProps {
  entry: AcpQuestionEntry
  disabled?: boolean
  onSubmit: (questionId: string, action: 'accept' | 'decline' | 'cancel', answers?: Record<string, unknown>) => void
}

/**
 * Interactive multi-choice / form card for structured protocol questions
 * (ACP `elicitation/create`, Claude Code `AskUserQuestion`, Codex `requestUserInput`).
 * Only questions an agent asks through its protocol get a card; reply text is never parsed for choices.
 */
export function AgentQuestionCard({ entry, disabled = false, onSubmit }: ProtocolQuestionCardProps) {
  const { t } = useDesktopI18n()
  const isPending = entry.status === 'pending'
  const questions = entry.questions ?? []
  const [activeIdx, setActiveIdx] = useState(0)

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {}
    for (const q of questions) {
      if (entry.answers && q.id in entry.answers) {
        init[q.id] = entry.answers[q.id]
      } else if (q.defaultValue !== undefined && q.defaultValue !== null) {
        init[q.id] = q.defaultValue
      } else if (q.kind === 'multi') {
        const rec = (q.options || []).filter((o) => o.recommended).map((o) => o.id)
        init[q.id] = rec
      } else if (q.kind === 'single') {
        const rec = (q.options || []).find((o) => o.recommended)
        init[q.id] = rec ? rec.id : ''
      } else if (q.kind === 'boolean') {
        init[q.id] = true
      } else {
        init[q.id] = ''
      }
    }
    return init
  })
  const [otherText, setOtherText] = useState<Record<string, string>>({})

  const currentQuestion: QuestionItem | undefined = questions[Math.min(activeIdx, Math.max(0, questions.length - 1))]

  const isQuestionAnswered = (q: QuestionItem): boolean => {
    const v = values[q.id]
    const custom = (otherText[q.id] || '').trim()
    if (q.kind === 'multi') {
      return (Array.isArray(v) && v.length > 0) || Boolean(custom)
    }
    if (q.kind === 'boolean') return typeof v === 'boolean'
    if (q.kind === 'number') return v !== '' && v !== undefined && v !== null && !Number.isNaN(Number(v))
    return Boolean(String(v ?? '').trim() || custom)
  }

  const allRequiredAnswered = useMemo(
    () => questions.every((q) => !q.required || isQuestionAnswered(q)),
    [questions, values, otherText],
  )

  function toggleMulti(qId: string, optId: string) {
    setValues((prev) => {
      const arr = Array.isArray(prev[qId]) ? [...(prev[qId] as string[])] : []
      const idx = arr.indexOf(optId)
      if (idx >= 0) arr.splice(idx, 1)
      else arr.push(optId)
      return { ...prev, [qId]: arr }
    })
  }

  function selectSingle(qId: string, optId: string) {
    setValues((prev) => ({ ...prev, [qId]: optId }))
    if (questions.length > 1 && activeIdx < questions.length - 1) {
      window.setTimeout(() => setActiveIdx((idx) => Math.min(questions.length - 1, idx + 1)), 120)
    }
  }

  function handleConfirm() {
    if (!isPending || disabled) return
    const payload: Record<string, unknown> = {}
    for (const q of questions) {
      const raw = values[q.id]
      const custom = (otherText[q.id] || '').trim()
      if (q.kind === 'multi') {
        const list = Array.isArray(raw) ? [...(raw as string[])] : []
        if (custom) list.push(custom)
        payload[q.id] = list
      } else if (q.kind === 'single') {
        payload[q.id] = custom ? (raw ? `${String(raw)} (${custom})` : custom) : String(raw ?? '')
      } else if (q.kind === 'number') {
        payload[q.id] = Number(raw)
      } else if (q.kind === 'boolean') {
        payload[q.id] = Boolean(raw)
      } else {
        payload[q.id] = String(raw ?? '')
      }
    }
    onSubmit(entry.id, 'accept', payload)
  }

  return (
    <div
      className="overflow-hidden rounded-[14px] border"
      style={{
        background: 'var(--bg-card)',
        borderColor: isPending ? 'var(--fox-border)' : 'var(--border-default)',
        boxShadow: isPending
          ? '0 10px 28px -14px rgb(242 88 27 / 24%), var(--shadow-card)'
          : 'var(--shadow-card)',
      }}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
        style={{
          background: isPending ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
          borderColor: isPending ? 'var(--fox-border)' : 'var(--border-subtle)',
        }}
      >
        <div className="flex min-w-0 items-center gap-2 text-[12.8px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          <HelpCircle size={15} className="shrink-0" style={{ color: isPending ? 'var(--fox)' : 'var(--text-tertiary)' }} />
          <span className="truncate">{entry.title || t('请选择偏好以继续', 'Select options to continue')}</span>
        </div>
        <span
          className="shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold"
          style={{
            background: 'var(--bg-surface)',
            borderColor: isPending ? 'var(--fox-border)' : 'var(--border-subtle)',
            color: isPending ? 'var(--fox-ink)' : entry.status === 'answered' ? 'var(--success)' : 'var(--text-tertiary)',
          }}
        >
          {isPending
            ? t('等待选择', 'Awaiting choice')
            : entry.status === 'answered'
              ? t('已提交', 'Submitted')
              : entry.status === 'declined'
                ? t('已跳过', 'Skipped')
                : t('已取消', 'Cancelled')}
        </span>
      </div>

      {/* Answered compact summary */}
      {!isPending && (
        <div className="space-y-1.5 px-3.5 py-3 text-[12.2px]">
          {questions.map((q, idx) => {
            const ans = entry.answers?.[q.id]
            const formatAns = Array.isArray(ans)
              ? ans
                  .map((id) => q.options?.find((o) => o.id === id)?.label || String(id))
                  .join('、')
              : typeof ans === 'boolean'
                ? ans
                  ? t('是', 'Yes')
                  : t('否', 'No')
                : q.options?.find((o) => o.id === String(ans))?.label || String(ans ?? '—')
            return (
              <div key={q.id} className="flex items-start gap-2">
                <CheckCircle2 size={13.5} className="mt-0.5 shrink-0" style={{ color: 'var(--success)' }} />
                <div className="min-w-0 flex-1">
                  <span style={{ color: 'var(--text-tertiary)' }}>
                    {q.header || `${idx + 1}. ${q.prompt}`}:{' '}
                  </span>
                  <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                    {q.isSecret ? '••••••' : formatAns}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Pending interactive selector */}
      {isPending && currentQuestion && (
        <div className="p-3.5">
          {entry.message && entry.message !== currentQuestion.prompt && (
            <p className="mb-2.5 text-[12.2px]" style={{ color: 'var(--text-secondary)' }}>
              {entry.message}
            </p>
          )}

          {/* Multi-question step tabs */}
          {questions.length > 1 && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5">
              {questions.map((q, idx) => {
                const active = idx === activeIdx
                const answered = isQuestionAnswered(q)
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => setActiveIdx(idx)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-[8px] border px-2.5 text-[11.5px] font-medium transition"
                    style={{
                      background: active ? 'var(--bg-selected)' : 'var(--bg-card-soft)',
                      borderColor: active ? 'var(--fox-border)' : 'var(--border-subtle)',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    <span
                      className="flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-semibold"
                      style={{
                        background: answered ? 'var(--success)' : active ? 'var(--fox)' : 'var(--bg-subtle)',
                        color: answered || active ? '#fff' : 'var(--text-tertiary)',
                      }}
                    >
                      {answered ? <Check size={10} /> : idx + 1}
                    </span>
                    <span className="max-w-[140px] truncate">{q.header || `${t('问题', 'Q')} ${idx + 1}`}</span>
                  </button>
                )
              })}
            </div>
          )}

          {/* Active Question Body */}
          <div className="mb-2.5 flex items-baseline justify-between gap-2">
            <div className="text-[13px] font-semibold leading-snug" style={{ color: 'var(--text-primary)' }}>
              {currentQuestion.prompt}
            </div>
            <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
              {currentQuestion.kind === 'multi'
                ? t('可多选', 'Multi-select')
                : currentQuestion.kind === 'single'
                  ? t('单选', 'Single')
                  : currentQuestion.kind === 'boolean'
                    ? t('确认', 'Yes / No')
                    : t('输入', 'Input')}
            </span>
          </div>

          {(currentQuestion.kind === 'single' || currentQuestion.kind === 'multi') && (
            <div className="space-y-1.5">
              {(currentQuestion.options || []).map((opt, optIdx) => {
                const selected =
                  currentQuestion.kind === 'multi'
                    ? Array.isArray(values[currentQuestion.id]) && (values[currentQuestion.id] as string[]).includes(opt.id)
                    : values[currentQuestion.id] === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      currentQuestion.kind === 'multi'
                        ? toggleMulti(currentQuestion.id, opt.id)
                        : selectSingle(currentQuestion.id, opt.id)
                    }
                    className="group flex w-full items-start gap-2.5 rounded-[10px] border px-3 py-2 text-left transition"
                    style={{
                      background: selected ? 'var(--fox-soft)' : 'var(--bg-surface)',
                      borderColor: selected ? 'var(--fox-border)' : 'var(--border-default)',
                    }}
                  >
                    <span
                      className="mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border text-[10.5px] font-semibold transition"
                      style={{
                        borderRadius: currentQuestion.kind === 'multi' ? '5px' : '999px',
                        background: selected ? 'var(--fox)' : 'transparent',
                        borderColor: selected ? 'var(--fox)' : 'var(--border-strong)',
                        color: selected ? '#fff' : 'var(--text-tertiary)',
                      }}
                    >
                      {selected ? <Check size={11} /> : optIdx + 1}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                        <span>{opt.label}</span>
                        {opt.recommended && (
                          <span
                            className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.2 text-[10px] font-semibold"
                            style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                          >
                            <Sparkles size={9.5} />
                            {t('推荐', 'Recommended')}
                          </span>
                        )}
                      </span>
                      {opt.description && (
                        <span className="mt-0.5 block text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                          {opt.description}
                        </span>
                      )}
                    </span>
                  </button>
                )
              })}

              {currentQuestion.allowOther !== false && (
                <div className="pt-1">
                  <input
                    type={currentQuestion.isSecret ? 'password' : 'text'}
                    value={otherText[currentQuestion.id] || ''}
                    onChange={(e) => setOtherText((prev) => ({ ...prev, [currentQuestion.id]: e.target.value }))}
                    placeholder={t('其他想法或补充说明（可选）…', 'Other option or extra note (optional)…')}
                    className="hs-input h-8.5 w-full px-3 text-[12.2px]"
                  />
                </div>
              )}
            </div>
          )}

          {currentQuestion.kind === 'boolean' && (
            <div className="flex items-center gap-2">
              {[
                { val: true, label: t('是 / 同意', 'Yes') },
                { val: false, label: t('否 / 不需要', 'No') },
              ].map((item) => {
                const selected = values[currentQuestion.id] === item.val
                return (
                  <button
                    key={String(item.val)}
                    type="button"
                    onClick={() => setValues((prev) => ({ ...prev, [currentQuestion.id]: item.val }))}
                    className="flex h-8.5 flex-1 items-center justify-center gap-1.5 rounded-[9px] border text-[12.5px] font-medium transition"
                    style={{
                      background: selected ? 'var(--fox-soft)' : 'var(--bg-surface)',
                      borderColor: selected ? 'var(--fox-border)' : 'var(--border-default)',
                      color: selected ? 'var(--fox-ink)' : 'var(--text-primary)',
                    }}
                  >
                    {selected ? <CheckCircle2 size={13.5} /> : <Circle size={13.5} />}
                    <span>{item.label}</span>
                  </button>
                )
              })}
            </div>
          )}

          {(currentQuestion.kind === 'text' || currentQuestion.kind === 'number') && (
            <input
              type={currentQuestion.isSecret ? 'password' : currentQuestion.kind === 'number' ? 'number' : 'text'}
              value={String(values[currentQuestion.id] ?? '')}
              onChange={(e) => setValues((prev) => ({ ...prev, [currentQuestion.id]: e.target.value }))}
              placeholder={t('请输入回答…', 'Type your answer…')}
              className="hs-input h-9 w-full px-3 text-[12.5px]"
            />
          )}

          {/* Action bar */}
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-center gap-1.5">
              {questions.length > 1 && (
                <>
                  <button
                    type="button"
                    disabled={activeIdx === 0}
                    onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
                    className="hs-btn-surface h-7.5 px-2.5 text-[11.5px] disabled:opacity-45"
                  >
                    {t('上一题', 'Prev')}
                  </button>
                  <button
                    type="button"
                    disabled={activeIdx >= questions.length - 1}
                    onClick={() => setActiveIdx((i) => Math.min(questions.length - 1, i + 1))}
                    className="hs-btn-surface h-7.5 px-2.5 text-[11.5px] disabled:opacity-45"
                  >
                    {t('下一题', 'Next')}
                  </button>
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSubmit(entry.id, 'decline')}
                className="hs-btn-surface h-7.5 px-3 text-[12px]"
              >
                {t('跳过', 'Skip')}
              </button>
              <button
                type="button"
                disabled={disabled || !allRequiredAnswered}
                onClick={handleConfirm}
                className="flex h-7.5 items-center gap-1.5 rounded-[8px] px-3.5 text-[12px] font-semibold text-white transition hover:brightness-95 disabled:opacity-45"
                style={{ background: 'var(--fox)' }}
              >
                <Send size={11.5} />
                <span>{t('确认并发送', 'Confirm & Send')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
