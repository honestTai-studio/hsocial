import { FolderOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import type { WorkbenchProject } from '../types'

// Browser folder pickers return handles, not a path the local Agent can use.
export function ProjectFolderDialog({ onAdd, onFinish }: {
  onAdd: (path: string) => Promise<WorkbenchProject>
  onFinish: (project: WorkbenchProject | null) => void
}) {
  const { t } = useDesktopI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const [path, setPath] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    node.querySelector('input')?.focus()
    return () => node.close()
  }, [])

  async function submit() {
    if (busy) return
    const folder = path.trim()
    if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(folder)) {
      setError(t('请输入完整的绝对路径。', 'Enter an absolute path.'))
      return
    }
    setBusy(true)
    try {
      onFinish(await onAdd(folder))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return <dialog ref={dialog} aria-labelledby="folder-title"
    className="m-auto w-[460px] max-w-[92vw] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] shadow-xl backdrop:bg-black/25"
    onKeyDown={(e) => e.stopPropagation()}
    onCancel={(e) => { e.preventDefault(); if (!busy) onFinish(null) }}>
    <form onSubmit={(e) => { e.preventDefault(); void submit() }}>
      <h2 id="folder-title" className="mb-3 flex items-center gap-2 text-[15px] font-semibold">
        <FolderOpen size={17} />{t('打开本地项目文件夹', 'Open a local project')}
      </h2>
      <label className="text-[12px] text-[var(--text-secondary)]">
        {t('项目的完整路径', 'Absolute project path')}
        <input className="hs-input font-mono-code mt-2 h-9 w-full px-3 text-[13px]"
          value={path} maxLength={500} disabled={busy} spellCheck={false} autoComplete="off"
          placeholder={/Win/i.test(navigator.platform) ? 'C:\\Projects\\my-app' : '/Users/you/projects/my-app'}
          onChange={(e) => { setPath(e.target.value); setError('') }} />
      </label>
      <p className="mt-2 text-xs text-[var(--text-tertiary)]">
        {/Mac/i.test(navigator.platform)
          ? t('在 Finder 选中文件夹，按 ⌥⌘C 复制路径。', 'Select a folder in Finder and press ⌥⌘C to copy the path.')
          : t('请选择运行工作台的电脑上的文件夹。', 'Use a folder on the computer running hsocial.')}
      </p>
      {error && <p role="alert" className="mt-2 text-xs text-[var(--danger)]">{error}</p>}
      <div className="mt-4 flex justify-end gap-2 text-[13px]">
        <button type="button" disabled={busy} className="hs-btn-surface h-8 px-3" onClick={() => onFinish(null)}>{t('取消', 'Cancel')}</button>
        <button type="submit" disabled={busy || !path.trim()} className="hs-btn-primary h-8 px-4 disabled:opacity-50">
          {busy ? t('正在打开…', 'Opening…') : t('打开项目', 'Open project')}
        </button>
      </div>
    </form>
  </dialog>
}
