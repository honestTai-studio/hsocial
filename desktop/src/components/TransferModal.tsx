import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  Check,
  FileText,
  Laptop,
  Paperclip,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import {
  downloadFile,
  inboxChanged,
  listInbox,
  transferSize,
  uploadFile,
  useTransfers,
  type Inbox,
  type InboxFile,
} from '../lib/transfers'
import type { RemotePeerSummary } from '../types'
import type { PreviewFileMeta } from './FilePreviewPane'
import { OsGlyph, peerTransportLabel } from './OsGlyph'

interface TransferModalProps {
  open: boolean
  initialHost: string
  peers: RemotePeerSummary[]
  localPlatform?: string
  onClose: () => void
  onAttachToChat?: (file: { name: string; hostId: string; id: string }) => void
}

export function TransferModal({
  open,
  initialHost,
  peers,
  localPlatform,
  onClose,
  onAttachToChat,
}: TransferModalProps) {
  const { isEn, t } = useDesktopI18n()
  const [host, setHost] = useState(initialHost || 'local')
  const [recipient, setRecipient] = useState('')
  const [tab, setTab] = useState<'inbox' | 'shared'>('inbox')
  const [inbox, setInbox] = useState<Inbox>()
  const [exports, setExports] = useState<PreviewFileMeta[]>([])
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [revision, setRevision] = useState(0)
  const jobs = useTransfers()
  const inputRef = useRef<HTMLInputElement>(null)

  const visiblePeers = peers.filter((p) => !p.revoked)
  const local = host === 'local'
  const peer = visiblePeers.find((p) => p.hostId === host)
  const online = local || Boolean(peer?.online)
  const writable = online && (local || Boolean(peer && peer.grant !== 'readonly'))
  const lastDone = jobs.find((task) => task.hostId === host && task.state === 'done')?.id

  useEffect(() => {
    if (open && initialHost) {
      setHost(initialHost)
      setRecipient('')
      setError('')
    }
  }, [open, initialHost])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const reload = useCallback(() => setRevision((n) => n + 1), [])

  useEffect(() => {
    if (!open || !local) return
    window.addEventListener(inboxChanged, reload)
    return () => window.removeEventListener(inboxChanged, reload)
  }, [open, local, reload])

  useEffect(() => {
    if (!open || !online) return
    let active = true
    const refresh = () => {
      void listInbox(host)
        .then((r) => {
          if (!active) return
          setInbox(r)
          setError('')
        })
        .catch((err) => {
          if (active) setError(err instanceof Error ? err.message : String(err))
        })
    }
    refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh()
    }, 8000)
    if (!local) {
      void workspaceRpc<{ files: PreviewFileMeta[] }>(host, 'files.list', { forceRefresh: true })
        .then((r) => {
          if (active) setExports(r.files)
        })
        .catch(() => {
          if (active) setExports([])
        })
    } else {
      setExports([])
    }
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [open, host, online, local, revision, lastDone])

  if (!open) return null

  async function handleFiles(files: File[]) {
    if (!writable || files.length === 0) return
    setError('')
    try {
      for (const file of files) {
        await uploadFile(host, file, local && recipient ? recipient : undefined)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function removeFile(file: InboxFile) {
    try {
      await workspaceRpc(host, 'transfers.remove', { id: file.id, confirmed: true })
      setConfirm('')
      reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const hostJobs = jobs.filter((job) => job.hostId === host)
  const activeTargetLabel = local
    ? recipient
      ? inbox?.recipients?.find((r) => r.deviceId === recipient)?.name || t('已配对手机', 'Paired phone')
      : t('本机收件箱', 'Local Inbox')
    : peer?.name || t('远端设备', 'Remote device')

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
      style={{ background: 'rgba(0, 0, 0, 0.34)', backdropFilter: 'blur(6px)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('跨设备文件互传中心', 'Cross-device File Transfer Center')}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-full max-w-[820px] flex-col overflow-hidden rounded-[16px] border"
        style={{
          background: 'var(--bg-surface)',
          borderColor: 'var(--border-default)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px]"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <ArrowLeftRight size={16} />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('跨设备文件互传中心', 'File Transfer Center')}
              </div>
              <div className="truncate text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {t('端到端加密传输 · 单文件上限 64 MiB · 收到后可一键引用到对话', 'E2E encrypted · 64 MiB max per file · Attach directly to chat')}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={reload}
              title={t('刷新收件箱', 'Refresh inbox')}
              className="hs-icon-btn !h-7.5 !w-7.5"
            >
              <RefreshCw size={14} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title={t('关闭 (Esc)', 'Close (Esc)')}
              className="hs-icon-btn !h-7.5 !w-7.5"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Device Selector Cards */}
        <div className="grid grid-cols-2 gap-2.5 px-5 pt-4 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => {
              setHost('local')
              setRecipient('')
              setTab('inbox')
              setError('')
            }}
            className="flex flex-col rounded-[11px] border p-2.5 text-left transition"
            style={{
              background: local && !recipient ? 'var(--accent-soft)' : 'var(--bg-card-soft)',
              borderColor: local && !recipient ? 'var(--accent)' : 'var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Laptop size={13.5} />
                <span>{t('本机收件箱', 'This Device')}</span>
              </span>
              <span className="rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: 'var(--success-soft)', color: 'var(--success)' }}>
                {t('本地', 'Local')}
              </span>
            </div>
            <div className="mt-1 truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('管理收到或本机暂存文件', 'Manage local received files')}
            </div>
          </button>

          {visiblePeers.map((p) => {
            const active = host === p.hostId
            return (
              <button
                key={p.hostId}
                type="button"
                onClick={() => {
                  setHost(p.hostId)
                  setRecipient('')
                  setTab('inbox')
                  setError('')
                }}
                className="flex flex-col rounded-[11px] border p-2.5 text-left transition"
                style={{
                  background: active ? 'var(--accent-soft)' : 'var(--bg-card-soft)',
                  borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <OsGlyph platform={p.platform} headless={p.headless} size={13.5} />
                    <span className="truncate">{p.name}</span>
                  </span>
                  <span
                    className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      background: p.online ? 'var(--success-soft)' : 'var(--bg-subtle)',
                      color: p.online ? 'var(--success)' : 'var(--text-tertiary)',
                    }}
                  >
                    {p.online ? peerTransportLabel(p, isEn) : t('离线', 'Offline')}
                  </span>
                </div>
                <div className="mt-1 truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {p.grant === 'readonly' ? t('只读 · 仅支持下载', 'Read-only · Download only') : t('双向互传与共享原件', 'Two-way transfer')}
                </div>
              </button>
            )
          })}

          {local &&
            (inbox?.recipients ?? []).map((phone) => {
              const active = local && recipient === phone.deviceId
              return (
                <button
                  key={phone.deviceId}
                  type="button"
                  onClick={() => {
                    setHost('local')
                    setRecipient(phone.deviceId)
                    setError('')
                  }}
                  className="flex flex-col rounded-[11px] border p-2.5 text-left transition"
                  style={{
                    background: active ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                    borderColor: active ? 'var(--fox)' : 'var(--border-subtle)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      <Smartphone size={13.5} />
                      <span className="truncate">{phone.name}</span>
                    </span>
                    <span className="rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
                      {t('手机端', 'Mobile')}
                    </span>
                  </div>
                  <div className="mt-1 truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t('直接投递至该手机收件箱', 'Deliver directly to phone')}
                  </div>
                </button>
              )
            })}
        </div>

        {/* Dropzone */}
        <input
          ref={inputRef}
          type="file"
          hidden
          multiple
          onChange={(e) => {
            void handleFiles(Array.from(e.target.files ?? []))
            e.target.value = ''
          }}
        />
        <div className="px-5 pt-3.5">
          <button
            type="button"
            disabled={!writable}
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault()
              if (writable) setDragOver(true)
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragOver(false)
              void handleFiles(Array.from(e.dataTransfer.files))
            }}
            className="flex w-full flex-col items-center justify-center gap-1.5 rounded-[12px] border border-dashed py-5 transition disabled:opacity-55"
            style={{
              background: dragOver ? 'var(--fox-soft)' : 'var(--bg-canvas)',
              borderColor: dragOver ? 'var(--fox)' : 'var(--border-strong)',
              color: 'var(--text-primary)',
            }}
          >
            <ArrowUpFromLine size={18} style={{ color: dragOver ? 'var(--fox)' : 'var(--accent)' }} />
            <div className="text-[13px] font-medium">
              {!online
                ? t('目标设备当前离线', 'Target device is offline')
                : !writable
                  ? t('当前设备为只读授权，仅可下载', 'Read-only access (download only)')
                  : t(`拖入文件或点击选择 → 发送到「${activeTargetLabel}」`, `Drop or browse files → Send to "${activeTargetLabel}"`)}
            </div>
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('支持代码压缩包、文档、图片、音视频与表格', 'Code archives, docs, images, media & spreadsheets')}
            </div>
          </button>
        </div>

        {error && (
          <div className="mx-5 mt-2.5 rounded-[8px] px-3 py-1.5 text-[12px]" style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}>
            {error}
          </div>
        )}

        {/* Two-column Body: Files & Live Transfer Queue */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto px-5 py-4 md:grid-cols-12">
          <div className="flex min-h-0 flex-col md:col-span-7">
            <div className="mb-2 flex items-center justify-between">
              <div className="hs-seg">
                <button
                  type="button"
                  onClick={() => setTab('inbox')}
                  className={`hs-seg-btn !h-[24px] !px-2.5 !text-[11.5px] ${tab === 'inbox' ? 'hs-seg-btn-active' : ''}`}
                >
                  {t('收件箱', 'Inbox')} ({inbox?.files.length ?? 0})
                </button>
                {!local && (
                  <button
                    type="button"
                    onClick={() => setTab('shared')}
                    className={`hs-seg-btn !h-[24px] !px-2.5 !text-[11.5px] ${tab === 'shared' ? 'hs-seg-btn-active' : ''}`}
                  >
                    {t('共享原件', 'Shared')} ({exports.length})
                  </button>
                )}
              </div>
              <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                {localPlatform === 'darwin' ? 'macOS' : ''}
              </span>
            </div>

            <div className="space-y-1.5">
              {(tab === 'inbox' ? inbox?.files ?? [] : exports).map((file) => {
                const isExport = tab === 'shared'
                return (
                  <div
                    key={file.id}
                    className="group flex items-center justify-between gap-2 rounded-[10px] border px-3 py-2 transition hover:border-[var(--border-strong)]"
                    style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <FileText size={15} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                          {file.name}
                        </div>
                        <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                          {transferSize(file.size)}
                          {'sender' in file && file.sender ? ` · ${file.sender}` : ''}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {onAttachToChat && (
                        <button
                          type="button"
                          onClick={() => {
                            onAttachToChat({ name: file.name, hostId: host, id: file.id })
                            onClose()
                          }}
                          title={t('在当前对话中引用该文件', 'Reference in current chat')}
                          className="hs-btn-ghost !h-7 !px-2 text-[11px]"
                        >
                          <Paperclip size={11.5} />
                          <span>{t('引用', 'Use')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!online}
                        onClick={() =>
                          void downloadFile(host, file, 'relPath' in file ? file.relPath : undefined).catch((err) =>
                            setError(err instanceof Error ? err.message : String(err)),
                          )
                        }
                        title={t(`下载 ${file.name}`, `Download ${file.name}`)}
                        className="hs-icon-btn !h-7 !w-7"
                      >
                        <ArrowDownToLine size={13.5} />
                      </button>
                      {!isExport && writable && 'canRemove' in file && file.canRemove && (
                        confirm === file.id ? (
                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => void removeFile(file as InboxFile)}
                              title={t('确认删除', 'Confirm delete')}
                              className="hs-icon-btn !h-7 !w-7"
                              style={{ color: 'var(--danger)' }}
                            >
                              <Check size={13.5} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirm('')}
                              title={t('取消', 'Cancel')}
                              className="hs-icon-btn !h-7 !w-7"
                            >
                              <X size={13} />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirm(file.id)}
                            title={t('删除', 'Delete')}
                            className="hs-icon-btn !h-7 !w-7 hover:text-[var(--danger)]"
                          >
                            <Trash2 size={13} />
                          </button>
                        )
                      )}
                    </div>
                  </div>
                )
              })}

              {(tab === 'inbox' ? (inbox?.files.length ?? 0) === 0 : exports.length === 0) && (
                <div
                  className="rounded-[10px] border py-8 text-center text-[12px]"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
                >
                  {tab === 'inbox' ? t('该设备收件箱为空', 'No files in inbox yet') : t('暂无共享原件', 'No shared originals')}
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Live Transfer Queue */}
          <div className="flex min-h-0 flex-col md:col-span-5">
            <div className="mb-2 text-[12px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
              {t('实时传输队列', 'Transfer Queue')} ({hostJobs.length})
            </div>
            {hostJobs.length === 0 ? (
              <div
                className="rounded-[10px] border py-8 text-center text-[12px]"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
              >
                {t('暂无进行中的传输任务', 'No active transfers')}
              </div>
            ) : (
              <div className="space-y-2">
                {hostJobs.map((job) => (
                  <div
                    key={job.id}
                    className="rounded-[10px] border p-2.5 text-[12px]"
                    style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="flex items-center gap-1.5">
                      {job.action === 'upload' ? (
                        <ArrowUpFromLine size={12.5} style={{ color: 'var(--fox)' }} />
                      ) : (
                        <ArrowDownToLine size={12.5} style={{ color: 'var(--accent)' }} />
                      )}
                      <span className="min-w-0 flex-1 truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                        {job.name}
                      </span>
                      {job.state === 'running' ? (
                        <>
                          <span className="tabular font-mono-code text-[11px]" style={{ color: 'var(--fox-ink)' }}>
                            {Math.round(job.progress * 100)}%
                          </span>
                          <button type="button" onClick={job.cancel} title={t('取消', 'Cancel')} className="hs-icon-btn !h-5 !w-5">
                            <X size={12} />
                          </button>
                        </>
                      ) : job.state === 'done' ? (
                        <Check size={13.5} style={{ color: 'var(--success)' }} />
                      ) : (
                        job.retry && (
                          <button type="button" onClick={job.retry} className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                            {t('重试', 'Retry')}
                          </button>
                        )
                      )}
                    </div>
                    {job.state === 'running' && (
                      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                        <div
                          className="h-full rounded-full transition-all"
                          style={{
                            width: `${Math.max(4, Math.round(job.progress * 100))}%`,
                            background: 'linear-gradient(90deg, var(--accent), var(--fox))',
                          }}
                        />
                      </div>
                    )}
                    {job.error && (
                      <div className="mt-1 break-words text-[11px]" style={{ color: 'var(--danger)' }}>
                        {job.error}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
