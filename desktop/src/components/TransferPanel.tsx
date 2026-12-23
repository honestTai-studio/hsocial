import { ArrowDownToLine, ArrowUpFromLine, Check, FileText, RefreshCw, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import { downloadFile, inboxChanged, listInbox, transferSize, uploadFile, useTransfers, type Inbox, type InboxFile } from '../lib/transfers'
import type { RemotePeerSummary } from '../types'
import type { PreviewFileMeta } from './FilePreviewPane'

export function TransferPanel({ initialHost, peers }: { initialHost: string; peers: RemotePeerSummary[] }) {
  const { t } = useDesktopI18n()
  const [host, setHost] = useState(initialHost)
  const [recipient, setRecipient] = useState('')
  const [inbox, setInbox] = useState<Inbox>()
  const [exports, setExports] = useState<PreviewFileMeta[]>([])
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const jobs = useTransfers()
  const lastDone = jobs.find((task) => task.hostId === host && task.state === 'done')?.id
  const input = useRef<HTMLInputElement>(null)
  const local = host === 'local'
  const peer = peers.find((p) => p.hostId === host && !p.revoked)
  const online = local || !!peer?.online
  const writable = online && (local || (peer && peer.grant !== 'readonly'))
  const reload = useCallback(() => setRevision((n) => n + 1), [])
  useEffect(() => {
    if (!local) return
    window.addEventListener(inboxChanged, reload)
    return () => window.removeEventListener(inboxChanged, reload)
  }, [local, reload])
  useEffect(() => {
    let current = true
    if (!online) return
    const refresh = () => {
      void listInbox(host).then((r) => {
        if (!current) return
        setInbox(r)
        setError('')
      }).catch((err) => { if (current) setError(err.message) })
    }
    refresh()
    const timer = window.setInterval(() => { if (!document.hidden) refresh() }, 8000)
    if (!local) void workspaceRpc<{ files: PreviewFileMeta[] }>(host, 'files.list', { forceRefresh: true })
      .then((r) => { if (current) setExports(r.files) }).catch(() => { if (current) setExports([]) })
    return () => { current = false; window.clearInterval(timer) }
  }, [host, online, local, revision, lastDone])

  async function add(files: File[]) {
    if (!writable) return
    try { for (const file of files) await uploadFile(host, file, local && recipient ? recipient : undefined) }
    catch (err) { setError((err as Error).message) }
  }
  async function remove(file: InboxFile) {
    try {
      await workspaceRpc(host, 'transfers.remove', { id: file.id, confirmed: true })
      setConfirm('')
      reload()
    } catch (err) { setError((err as Error).message) }
  }
  const row = (file: InboxFile | PreviewFileMeta, exported = false) => (
    <div key={file.id} className="group flex min-w-0 items-center gap-1 rounded-lg px-1 py-1.5 hover:bg-[var(--bg-hover)]">
      <button className="flex min-w-0 flex-1 items-center gap-2 text-left" disabled={!online} title={t(`下载 ${file.name}`, `Download ${file.name}`)}
        onClick={() => void downloadFile(host, file, 'relPath' in file ? file.relPath : undefined).catch((err) => setError(err.message))}>
        <FileText size={15} className="shrink-0 text-[var(--text-tertiary)]" />
        <span className="min-w-0 flex-1"><span className="block truncate">{file.name}</span>
          <span className="block truncate text-[10.5px] text-[var(--text-tertiary)]">{transferSize(file.size)}{'sender' in file && file.sender ? ` · ${file.sender}` : ''}</span>
        </span><ArrowDownToLine size={13} className="shrink-0" />
      </button>
      {!exported && writable && 'canRemove' in file && file.canRemove && (confirm === file.id ? <>
        <button title={t('确认从设备删除', 'Confirm removal')} className="p-1 text-[var(--danger)]" onClick={() => void remove(file as InboxFile)}><Check size={14} /></button>
        <button title={t('取消', 'Cancel')} onClick={() => setConfirm('')}><X size={13} /></button>
      </> : <button title={t('从设备删除', 'Remove from device')} className="p-1 text-[var(--text-tertiary)] hover:text-[var(--danger)]" onClick={() => setConfirm(file.id)}><Trash2 size={12} /></button>)}
    </div>
  )
  return <div className="flex min-h-0 flex-1 flex-col gap-2 px-3 pb-3 text-[12px] text-[var(--text-primary)]">
    <div className="flex items-center gap-2">
      <select aria-label={t('传输设备', 'Transfer device')} value={host} className="hs-input h-8 min-w-0 flex-1 px-2"
        onChange={(e) => { setInbox(undefined); setExports([]); setHost(e.target.value); setRecipient(''); setError(''); setConfirm('') }}>
        <option value="local">{t('本机', 'This device')}</option>
        {!local && !peer && <option value={host} disabled>{t('设备不可用', 'Unavailable')}</option>}
        {peers.filter((p) => !p.revoked).map((p) => <option key={p.hostId} value={p.hostId}>{p.name}{p.online ? '' : t(' · 离线', ' · Offline')}</option>)}
      </select>
      <button title={t('刷新收件箱', 'Refresh inbox')} onClick={reload} className="hs-icon-btn"><RefreshCw size={13} /></button>
    </div>
    {local && !!inbox?.recipients?.length && <select aria-label={t('接收手机', 'Recipient')} value={recipient} className="hs-input h-8 w-full px-2" onChange={(e) => setRecipient(e.target.value)}>
      <option value="">{t('保存到本机收件箱', 'Save to this device')}</option>
      {inbox.recipients.map((d) => <option key={d.deviceId} value={d.deviceId}>{t('发送给', 'Send to')} {d.name}</option>)}
    </select>}
    <input ref={input} type="file" hidden multiple onChange={(e) => { void add(Array.from(e.target.files ?? [])); e.target.value = '' }} />
    <button disabled={!writable} className="flex w-full shrink-0 items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--border-default)] py-3 hover:bg-[var(--bg-hover)] disabled:opacity-60"
      onClick={() => input.current?.click()} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void add(Array.from(e.dataTransfer.files)) }}>
      <ArrowUpFromLine size={14} />{!online ? t('设备离线', 'Offline') : !writable ? t('仅可下载', 'Download only') : t('发送或拖入文件', 'Send or drop files')}
    </button>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {error && <div className="break-words py-1 text-[var(--danger)]">{error}</div>}
      {jobs.filter((job) => job.hostId === host).map((job) => <div key={job.id} className="mb-2 rounded-lg bg-[var(--bg-subtle)] px-2 py-1.5">
        <div className="flex items-center gap-1.5">
          {job.action === 'upload' ? <ArrowUpFromLine size={12} /> : <ArrowDownToLine size={12} />}
          <span className="min-w-0 flex-1 truncate">{job.name}</span>
          {job.state === 'running' ? <><span>{Math.round(job.progress * 100)}%</span><button title={t('取消传输', 'Cancel transfer')} onClick={job.cancel}><X size={13} /></button></>
            : job.state === 'done' ? <Check size={13} className="text-[var(--success)]" /> : job.retry && <button onClick={job.retry}>{t('重试', 'Retry')}</button>}
        </div>
        {job.state === 'running' && <progress className="h-1 w-full" value={job.progress} />}
        {job.error && <div className="mt-1 break-words text-[11px] text-[var(--danger)]">{job.error}</div>}
      </div>)}
      <h3 className="mt-2 mb-1 text-[11.5px] font-medium text-[var(--text-tertiary)]">{t('收件箱', 'Inbox')} · {inbox?.files.length ?? 0}</h3>
      {inbox?.files.map((file) => row(file))}
      {online && inbox && !inbox.files.length && <p className="py-2 text-[var(--text-tertiary)]">{t('还没有收到文件', 'No files received')}</p>}
      {!!exports.length && <h3 className="mt-3 mb-1 text-[var(--text-tertiary)]">{t('共享原件', 'Shared originals')}</h3>}
      {exports.map((file) => row(file, true))}
    </div>
    <p className="text-[11px] text-[var(--text-tertiary)]">{t('单文件最多 64 MiB · 在会话的 ＋ 中引用', '64 MiB per file · Attach via +')}</p>
  </div>
}
