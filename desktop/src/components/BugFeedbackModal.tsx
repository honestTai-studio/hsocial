import { Bug, Check, ChevronDown, ChevronRight, Copy, Download, ExternalLink, Loader2, ShieldCheck, X } from 'lucide-react'
import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { openExternalUrl, openIssueDraft, rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpSessionDetail, CrashLogEntry, DiagnosticIssuePreview, DoctorCheck, GhAuthStatus } from '../types'

export type FeedbackKind = 'bug' | 'crash' | 'agent' | 'feature'

interface BugFeedbackModalProps {
  open: boolean
  initialKind?: FeedbackKind
  initialCrash?: CrashLogEntry | null
  activeSession?: AcpSessionDetail | null
  doctorChecks?: DoctorCheck[]
  onClose: () => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

export function BugFeedbackModal(props: BugFeedbackModalProps) {
  if (!props.open) return null
  return <FeedbackForm key={props.initialCrash?.id ?? props.initialKind} {...props} />
}

function FeedbackForm({
  initialKind = 'bug',
  initialCrash = null,
  activeSession = null,
  doctorChecks = [],
  onClose,
  onToast,
}: BugFeedbackModalProps) {
  const { t } = useDesktopI18n()
  const [kind, setKind] = useState<FeedbackKind>(initialCrash ? 'crash' : initialKind)
  const [title, setTitle] = useState(() => initialCrash?.title.slice(0, 100) ?? '')
  const [description, setDescription] = useState(() => initialCrash ? t(
    `触发时间：${new Date(initialCrash.at).toLocaleString()}\n来源层级：${initialCrash.layer}\n\n复现步骤：\n1. `,
    `Occurred at: ${new Date(initialCrash.at).toLocaleString()}\nLayer: ${initialCrash.layer}\n\nSteps to reproduce:\n1. `,
  ) : '')
  const [includeEnv, setIncludeEnv] = useState(true)
  const [includeCrashes, setIncludeCrashes] = useState(true)
  const [includeSession, setIncludeSession] = useState(false)
  const [includeDoctor, setIncludeDoctor] = useState(true)
  const [showPreview, setShowPreview] = useState(true)

  const [ghStatus, setGhStatus] = useState<GhAuthStatus | null>(null)
  const [submittingGh, setSubmittingGh] = useState(false)
  const [confirmed, setConfirmed] = useState<DiagnosticIssuePreview | null>(null)
  const [submittedIssue, setSubmittedIssue] = useState<{ url: string; number: number | null } | null>(null)
  const [retry, setRetry] = useState(0)

  // Only fields included in the report should invalidate the preview as a session streams.
  const crashId = includeCrashes ? initialCrash?.id : undefined
  const session = includeSession ? activeSession : null
  const sessionId = session?.id
  const remoteSessionId = session?.remoteSessionId
  const agentId = session?.agentId
  const modelId = session?.modelId
  const doctorKey = JSON.stringify(includeDoctor ? doctorChecks.map(({ name, ok }) => ({ name, ok })) : [])
  const request = useMemo(() => ({
    kind, title, description, includeEnv, includeCrashes, includeDoctor,
    crashIds: crashId ? [crashId] : null,
    includeSession: Boolean(sessionId),
    sessionInfo: sessionId ? { sessionId, remoteSessionId, agentId, modelId } : null,
    doctorChecks: JSON.parse(doctorKey),
  }), [kind, title, description, includeEnv, includeCrashes, includeDoctor, crashId,
    sessionId, remoteSessionId, agentId, modelId, doctorKey])
  const deferred = useDeferredValue(request)
  const [result, setResult] = useState<{
    request: typeof request
    preview?: DiagnosticIssuePreview
    error?: string
  } | null>(null)
  // Keep the previous text on screen during edits, but never copy or submit it.
  const current = result?.request === request ? result : null
  const preview = current?.preview
  const previewError = current?.error
  const loadingPreview = !current
  const confirmDirect = !!preview && confirmed === preview

  useEffect(() => {
    const controller = new AbortController()
    void rpc<DiagnosticIssuePreview>('diagnostics.previewIssue', deferred, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setResult({ request: deferred, preview: value })
      })
      .catch((err) => {
        if (!controller.signal.aborted) setResult({ request: deferred, error: err instanceof Error ? err.message : String(err) })
      })
    return () => controller.abort()
  }, [deferred, retry])

  useEffect(() => {
    void rpc<GhAuthStatus>('diagnostics.ghStatus', {})
      .then(setGhStatus)
      .catch(() => setGhStatus({ installed: false, authenticated: false, account: null }))
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const copyMarkdown = async () => {
    if (!preview?.body) return
    try {
      await navigator.clipboard.writeText(preview.body)
      onToast('success', t('已复制完整脱敏诊断 Markdown', 'Copied redacted diagnostics Markdown'))
    } catch {
      onToast('error', t('复制失败', 'Copy failed'))
    }
  }

  const exportMarkdown = () => {
    if (!preview?.body) return
    const stamp = new Date().toISOString().slice(0, 10)
    const content = `# ${preview.title}\n\n${preview.body}\n`
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `hsocial-diagnostic-${stamp}.md`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    onToast('success', t('已导出本地脱敏诊断包 (.md)', 'Exported redacted diagnostic bundle (.md)'))
  }

  const openGitHubWeb = async () => {
    if (!preview) return
    const { copied, opened } = openIssueDraft(preview.webUrl, preview.body)
    if (!(await opened)) return
    if (preview.truncatedForUrl && !(await copied)) {
      onToast('error', t('已打开 GitHub，但正文较长且复制失败，请手动复制完整预览。', 'GitHub opened, but copying failed. Copy the full preview manually.'))
      return
    }
    onToast(
      'success',
      t('已打开 GitHub Issue 提交页', 'Opened GitHub Issue form'),
      preview.truncatedForUrl
        ? t('完整脱敏日志已复制到剪贴板，在网页正文区按 ⌘V/Ctrl+V 即可粘贴。', 'Full redacted logs copied to clipboard; paste with Cmd/Ctrl+V.')
        : t('标题与脱敏信息已自动预填，确认后直接点击 Submit 即可。', 'Title and redacted details pre-filled; review and submit.'),
    )
  }

  const submitDirectGh = async () => {
    if (!preview) return
    if (!title.trim()) {
      onToast('error', t('请先填写简短的问题标题', 'Please enter a short issue title'))
      return
    }
    if (!confirmDirect) {
      setConfirmed(preview)
      return
    }
    setSubmittingGh(true)
    try {
      const res = await rpc<{ ok: boolean; url: string; number: number | null }>('diagnostics.submitIssue', {
        title: preview.title,
        body: preview.body,
        labels: preview.labels,
        confirm: true,
      })
      setSubmittedIssue({ url: res.url, number: res.number })
      setConfirmed(null)
      onToast(
        'success',
        res.number ? t(`已创建 GitHub Issue #${res.number}`, `Created GitHub Issue #${res.number}`) : t('已提交 GitHub Issue', 'GitHub Issue created'),
      )
    } catch (err) {
      onToast('error', t('直接提交失败，可改用浏览器打开提交', 'Direct submit failed; try browser flow'), err instanceof Error ? err.message : String(err))
    } finally {
      setSubmittingGh(false)
    }
  }

  const kinds: Array<[FeedbackKind, string]> = [
    ['bug', t('Bug 缺陷', 'Bug')],
    ['crash', t('崩溃 / 白屏', 'Crash')],
    ['agent', t('Agent 兼容', 'Agent / CLI')],
    ['feature', t('功能建议', 'Feature')],
  ]

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('问题反馈与崩溃日志提交', 'Bug feedback & crash diagnostics')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="hs-sheet flex max-h-[88vh] w-full max-w-[660px] flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Bug size={17} className="shrink-0 text-[var(--accent)]" />
            <div className="min-w-0">
              <h2 className="truncate text-[14.5px] font-semibold">{t('反馈问题 / 提交 GitHub Issue', 'Report Bug / Submit GitHub Issue')}</h2>
              <p className="truncate text-[12px] text-[var(--text-tertiary)]">
                {t('目标仓库 honestTai/hsocial · 日志仅在本地自动脱敏，提交前由你亲自确认', 'Repo honestTai/hsocial · Logs are redacted locally before you submit')}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="hs-icon-btn" aria-label={t('关闭', 'Close')}>
            <X size={16} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13px]">
          {submittedIssue && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-[12.5px]">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Check size={14} className="text-[var(--success)]" />
                {submittedIssue.number
                  ? t(`Issue #${submittedIssue.number} 已成功提交至 honestTai/hsocial`, `Issue #${submittedIssue.number} created on honestTai/hsocial`)
                  : t('Issue 已成功提交至 honestTai/hsocial', 'Issue created on honestTai/hsocial')}
              </span>
              <button type="button" className="set-link inline-flex items-center gap-1" onClick={() => void openExternalUrl(submittedIssue.url)}>
                <span>{t('在 GitHub 查看', 'View on GitHub')}</span>
                <ExternalLink size={12} />
              </button>
            </div>
          )}

          {/* Category */}
          <div>
            <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">{t('问题类型', 'Category')}</div>
            <div className="flex flex-wrap gap-1.5">
              {kinds.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={kind === id}
                  onClick={() => setKind(id)}
                  className="h-[30px] rounded-[8px] border px-3 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{
                    borderColor: kind === id ? 'var(--control-on)' : 'var(--border-default)',
                    background: kind === id ? 'var(--bg-selected)' : 'var(--bg-surface)',
                    color: kind === id ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Title */}
          <div>
            <label htmlFor="bug-title" className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
              {t('问题标题', 'Title')}
            </label>
            <input
              id="bug-title"
              value={title}
              maxLength={140}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('用一句话描述现象，例如：切换 Codex 供应商后用量页未刷新', 'One-line summary of the problem')}
              className="hs-input h-9 w-full px-3 text-[13px]"
            />
          </div>

          {/* Description */}
          <div>
            <label htmlFor="bug-desc" className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
              {t('现象与复现步骤（支持 Markdown）', 'Description & reproduction steps (Markdown)')}
            </label>
            <textarea
              id="bug-desc"
              rows={3}
              value={description}
              maxLength={6000}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('1. 打开了哪个页面或执行了什么操作\n2. 实际发生了什么\n3. 期望的表现是什么', '1. What you did\n2. What happened\n3. What you expected')}
              className="hs-input w-full resize-y px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>

          {/* Diagnostics & Redaction Preview */}
          <div className="overflow-hidden rounded-[11px] border border-[var(--border-default)] bg-[var(--bg-surface)]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldCheck size={14} className="text-[var(--success)]" />
                <span className="text-[12.5px] font-medium">{t('附带脱敏诊断信息', 'Redacted diagnostics')}</span>
                {result?.preview && (
                  <span className="prov-tag">
                    {t(
                      `已擦除 ${result.preview.redactionStats.pathsScrubbed} 处路径 · ${result.preview.redactionStats.secretsScrubbed} 处敏感词`,
                      `Scrubbed ${result.preview.redactionStats.pathsScrubbed} paths · ${result.preview.redactionStats.secretsScrubbed} secrets`,
                    )}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setShowPreview((v) => !v)}
                className="set-link inline-flex items-center gap-0.5 text-[12px]"
              >
                {showPreview ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{showPreview ? t('收起预览', 'Hide preview') : t('预览即将提交的内容', 'Preview redacted body')}</span>
              </button>
            </div>

            <div className="grid gap-2 p-3 sm:grid-cols-2">
              <label className="flex cursor-pointer items-start gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-[12px]">
                <input type="checkbox" className="mt-0.5" checked={includeEnv} onChange={(e) => setIncludeEnv(e.target.checked)} />
                <span>
                  <span className="font-medium">{t('基础环境快照', 'Environment snapshot')}</span>
                  <span className="block text-[11px] text-[var(--text-tertiary)]">{t('版本、OS/架构、已装智能体版本', 'Version, OS/arch, installed agents')}</span>
                </span>
              </label>

              <label className="flex cursor-pointer items-start gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-[12px]">
                <input type="checkbox" className="mt-0.5" checked={includeCrashes} onChange={(e) => setIncludeCrashes(e.target.checked)} />
                <span>
                  <span className="font-medium">
                    {t('近期崩溃与异常堆栈', 'Recent crash & error logs')}
                    {result?.preview && result.preview.attachedCrashCount > 0 ? ` (${result.preview.attachedCrashCount})` : ''}
                  </span>
                  <span className="block text-[11px] text-[var(--text-tertiary)]">{t('已自动去除本机路径、密钥与 Cookie', 'Paths, keys & cookies stripped')}</span>
                </span>
              </label>

              <label className={`flex items-start gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-[12px] ${activeSession ? 'cursor-pointer' : 'opacity-50'}`}>
                <input
                  type="checkbox"
                  className="mt-0.5"
                  disabled={!activeSession}
                  checked={includeSession && Boolean(activeSession)}
                  onChange={(e) => setIncludeSession(e.target.checked)}
                />
                <span>
                  <span className="font-medium">{t('当前会话 ID（不含聊天内容）', 'Current session ID (no chat text)')}</span>
                  <span className="block truncate text-[11px] text-[var(--text-tertiary)]">
                    {activeSession ? activeSession.id : t('当前无打开的会话', 'No active session')}
                  </span>
                </span>
              </label>

              <label className="flex cursor-pointer items-start gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-[12px]">
                <input type="checkbox" className="mt-0.5" checked={includeDoctor} onChange={(e) => setIncludeDoctor(e.target.checked)} />
                <span>
                  <span className="font-medium">{t('运行环境自检状态', 'Doctor check status')}</span>
                  <span className="block text-[11px] text-[var(--text-tertiary)]">{t('仅保留各检查项 OK / WARN', 'OK / WARN status only')}</span>
                </span>
              </label>
            </div>

            {showPreview && (
              <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-card-soft)] px-3.5 py-2.5">
                <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-tertiary)]">
                  <span>{t('即将提交的脱敏正文预览', 'Redacted Issue Markdown preview')}</span>
                  {loadingPreview && <Loader2 size={11} className="animate-spin" />}
                </div>
                {result?.preview?.body ? (
                  <pre className="font-mono-code max-h-[180px] overflow-auto text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-secondary)]">
                    {result.preview.body}
                  </pre>
                ) : previewError ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--danger)]">
                    <span className="min-w-0 flex-1 break-words">
                      {t(`生成脱敏预览失败：${previewError}`, `Failed to generate preview: ${previewError}`)}
                    </span>
                    <button
                      type="button"
                      onClick={() => { setResult(null); setRetry((n) => n + 1) }}
                      className="hs-btn-surface h-7 shrink-0 px-2.5 text-[11.5px]"
                    >
                      {t('重试生成', 'Retry')}
                    </button>
                  </div>
                ) : (
                  <pre className="font-mono-code max-h-[180px] overflow-auto text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-secondary)]">
                    {t('正在生成脱敏预览…', 'Generating preview…')}
                  </pre>
                )}
              </div>
            )}
          </div>

          {/* GitHub Auth Channel Hint */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-card-soft)] px-3.5 py-2 text-[12px] text-[var(--text-secondary)]">
            <span>
              {!ghStatus ? t('可以直接用浏览器提交，正在后台检查本机 gh 登录状态。', 'The browser form is ready. Checking local gh sign-in in the background.')
                : ghStatus.authenticated ? t(
                    `已检测到本机 gh 登录态（${ghStatus.account ? `@${ghStatus.account}` : '已认证'}，绝不读取 Token），可直接一键创建 Issue。`,
                    `Local gh CLI authenticated${ghStatus.account ? ` (@${ghStatus.account})` : ''} — direct Issue creation ready.`,
                  )
                : t(
                    '点击「在浏览器打开 GitHub 提交」将自动复制完整脱敏日志并预填 Issue 表单，复用你浏览器的 GitHub 登录态。',
                    'Browser submit copies full redacted logs and opens a pre-filled GitHub Issue using your browser login.',
                  )}
            </span>
          </div>

          {confirmDirect && (
            <div className="rounded-[10px] border border-[var(--fox-border)] bg-[var(--fox-soft)] px-3.5 py-2 text-[12px] text-[var(--fox-ink)]">
              {t(
                '即将使用本机 gh 向公开仓库 honestTai/hsocial 创建 Issue。请确认上方脱敏预览无敏感信息后，再次点击「确认直接提 Issue」。',
                'About to create a public Issue on honestTai/hsocial via local gh CLI. Verify the redacted preview above and click Confirm.',
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={exportMarkdown} disabled={!preview} className="hs-btn-surface inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]">
              <Download size={13} />
              <span>{t('导出诊断包', 'Export .md')}</span>
            </button>
            <button type="button" onClick={() => void copyMarkdown()} disabled={!preview} className="hs-btn-surface inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]">
              <Copy size={13} />
              <span>{t('复制正文', 'Copy')}</span>
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!preview}
              onClick={() => void openGitHubWeb()}
              className={`${ghStatus?.authenticated ? 'hs-btn-surface' : 'hs-btn-primary'} inline-flex h-8 items-center gap-1.5 px-3 text-[12.5px]`}
            >
              <span>{t('在浏览器打开 GitHub 提交', 'Open GitHub Issue')}</span>
              <ExternalLink size={12.5} />
            </button>
            {ghStatus?.authenticated && (
              <button
                type="button"
                disabled={!preview || submittingGh}
                onClick={() => void submitDirectGh()}
                className="hs-btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-[12.5px]"
              >
                {submittingGh && <Loader2 size={13} className="animate-spin" />}
                <span>{confirmDirect ? t('确认直接提 Issue', 'Confirm & create') : t('本机 gh 直接提 Issue', 'Submit via gh')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
