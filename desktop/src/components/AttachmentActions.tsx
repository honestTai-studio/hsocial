import { Inbox, Paperclip } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { PromptAttachment } from '../types'
import { inboxChanged, listInbox, type InboxFile } from '../lib/transfers'
import { useDesktopI18n } from '../lib/i18n'

interface Props {
  hostId: string
  attachments: PromptAttachment[]
  busy: boolean
  writable: boolean
  onUpload: () => void
  onChoose: (file: InboxFile) => void
}

// Mount inside the + menu so closing it or changing devices discards stale results.
export function AttachmentActions({ hostId, attachments, busy, writable, onUpload, onChoose }: Props) {
  const { t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<InboxFile[]>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!open) return
    let current = true
    setError('')
    setFiles(undefined)
    void listInbox(hostId).then((inbox) => { if (current) setFiles(inbox.files) })
      .catch((err) => { if (current) setError(err.message) })
    const refresh = () => setRevision((n) => n + 1)
    if (hostId === 'local') window.addEventListener(inboxChanged, refresh)
    return () => { current = false; window.removeEventListener(inboxChanged, refresh) }
  }, [open, hostId, revision])
  const button = 'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50'
  return <>
    <button type="button" className={button} disabled={busy || !writable || attachments.length >= 6} onClick={onUpload}>
      <Paperclip size={14} className="text-[var(--accent)]" />
      {writable ? t('添加文件或图片…', 'Attach files or images…') : t('只读设备无法上传', 'Read-only device')}
    </button>
    <button type="button" className={button} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      <Inbox size={14} />{t('从设备收件箱选择', 'Choose from device inbox')}
    </button>
    {open && <div className="max-h-32 overflow-auto pl-5 text-xs">
      {error ? <div className="p-2 text-[var(--danger)]">{error}</div> : !files?.length && <div className="p-2 opacity-60">
        {files ? t('收件箱为空', 'Inbox is empty') : t('正在读取…', 'Loading…')}</div>}
      {files?.map((file) => <button key={file.id} type="button" disabled={busy || attachments.length >= 6 || attachments.some((a) => a.id === file.id)}
        className="block w-full truncate rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-40"
        onClick={() => onChoose({ ...file, hostId })}>{file.name}</button>)}
    </div>}
  </>
}
