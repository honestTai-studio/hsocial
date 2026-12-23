import { Check, ChevronDown, GitBranch, GitCommitHorizontal, Loader2, Plus, RefreshCw, Search } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { branchChangeEvent, notifyProjectChange, workspaceRpc } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'

interface Branches {
  projectId: string
  isGit: boolean
  branch: string | null
  head: string | null
  local: string[]
  remote: string[]
  occupied: string[]
}

interface Props {
  hostId: string
  projectId: string
  projectName: string
  hostName?: string
  branch?: string | null
  readOnly?: boolean
  offline?: boolean
  running?: boolean
  compact?: boolean
}

type Choice = { kind: 'local' | 'remote' | 'create'; name: string }

export function GitBranchPicker(props: Props) {
  return <Picker key={`${props.hostId}:${props.projectId}`} {...props} />
}

function Picker({ hostId, projectId, hostName, projectName, branch, readOnly, offline, running, compact }: Props) {
  const { t } = useDesktopI18n()
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<CSSProperties>()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [state, setState] = useState<Branches>()
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [choice, setChoice] = useState<Choice>()
  const [revision, setRevision] = useState(0)
  const event = branchChangeEvent(hostId, projectId)

  useEffect(() => {
    const refresh = () => { setChoice(undefined); setRevision((n) => n + 1) }
    const onFocus = () => { if (!loading && !busy && !open && !compact && !error) refresh() }
    window.addEventListener('focus', onFocus)
    window.addEventListener(event, refresh)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener(event, refresh)
    }
  }, [event, open, compact, error, busy, loading])

  useEffect(() => {
    if (offline) { setOpen(false); return }
    // Project lists already carry the current branch. Read the full list only on demand.
    if (!open && (compact || (branch && !revision && !state))) return
    let current = true
    setLoading(true)
    setError('')
    void workspaceRpc<Branches>(hostId, 'projects.gitBranches', { projectId, summaryOnly: !open })
      .then((data) => {
        if (current && data.projectId === projectId) {
          setState(data)
          setError('')
        }
      })
      .catch((err) => { if (current) setError(err.message) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [hostId, projectId, branch, running, open, revision, offline, compact])

  useLayoutEffect(() => {
    if (!open) return
    const align = () => {
      const rect = trigger.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(320, window.innerWidth - 24)
      const above = rect.top > window.innerHeight - rect.bottom
      const room = (above ? rect.top : window.innerHeight - rect.bottom) - 18
      setPosition({
        position: 'fixed', zIndex: 9999, width, maxHeight: Math.min(380, room),
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        ...(above ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
      })
    }
    align()
    const outside = (e: PointerEvent) => {
      if (!busy && !trigger.current?.contains(e.target as Node) && !popup.current?.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('resize', align)
    window.addEventListener('scroll', align, true)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('resize', align)
      window.removeEventListener('scroll', align, true)
    }
  }, [open, busy])

  const disabled = readOnly || running || offline
  const current = state && (open || !compact) ? state.branch ?? state.head?.slice(0, 8) : branch
  if (state?.isGit === false || (!state && branch === undefined && !error)) return null
  const label = current || t('Git 分支', 'Git branch')
  const typed = query.trim()
  const matches = (name: string) => name.toLowerCase().includes(typed.toLowerCase())
  const blocked = readOnly ? t('设备仅授予只读权限', 'Read-only device access')
    : running ? t('任务结束后可切换分支', 'Wait for the task to finish before switching') : ''

  async function apply() {
    if (!choice || !state || busy || disabled || loading) return
    setBusy(true)
    try {
      const next = await workspaceRpc<Branches>(hostId, 'projects.gitSwitch', {
        projectId, ...choice, confirmed: true, expectedBranch: state.branch, expectedHead: state.head,
      })
      setState(next)
      setOpen(false)
      notifyProjectChange(hostId, projectId)
      trigger.current?.focus()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setChoice(undefined)
    } finally {
      setBusy(false)
    }
  }

  function group(kind: 'local' | 'remote', title: string) {
    const names = state?.[kind].filter(matches)
    if (!names?.length) return null
    return <div>
      <p className="px-2 py-1 text-[11px] font-medium text-[var(--text-tertiary)]">{title}</p>
      {names.map((name) => {
        const active = kind === 'local' && name === state?.branch
        const occupied = kind === 'local' && state?.occupied.includes(name)
        const exists = kind === 'remote' && state?.local.includes(name.slice(name.indexOf('/') + 1))
        return <button key={name} type="button" disabled={active || occupied || exists || disabled}
          onClick={() => setChoice({ kind, name })} title={name}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left enabled:hover:bg-[var(--bg-hover)] disabled:text-[var(--text-tertiary)]">
          <GitBranch size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {active && <Check size={14} className="text-[var(--control-on)]" />}
          {occupied && <small>{t('其他工作树占用', 'In another worktree')}</small>}
          {exists && <small>{t('本地已存在', 'Already local')}</small>}
        </button>
      })}
    </div>
  }

  return <>
    <button type="button" ref={trigger} disabled={offline || busy} aria-haspopup="dialog" aria-expanded={open}
      aria-label={`${t('切换 Git 分支', 'Switch Git branch')} · ${label}`} title={`${projectName} · ${label}`}
      onClick={() => { setQuery(''); setChoice(undefined); setError(''); setOpen(!open) }}
      className={compact
        ? 'inline-flex h-5 min-w-0 max-w-[38%] items-center gap-1 rounded px-1 text-[10px] text-[var(--text-tertiary)] hover:bg-[var(--bg-selected)] hover:text-[var(--text-primary)]'
        : 'inline-flex h-[26px] min-w-0 items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}>
      {state && !state.branch ? <GitCommitHorizontal className="shrink-0" size={compact ? 11 : 14} /> : <GitBranch className="shrink-0" size={compact ? 10 : 13} />}
      <span className="max-w-[155px] truncate font-mono-code">{label}</span>
      {!compact && <ChevronDown size={11} className="shrink-0 text-[var(--text-tertiary)]" />}
    </button>
    {open && createPortal(
      <div role="dialog" aria-label={t('Git 分支', 'Git branches')} ref={popup} style={position}
        className="ks-picker-popover overflow-auto p-1.5 text-[12.5px] text-[var(--text-primary)]">
        {choice ? <div className="space-y-3 p-2">
          <p className="truncate font-medium">{hostName || t('本机', 'This device')} · {projectName}</p>
          <p className="break-all">{t(`从 ${label} 切换到 ${choice.name}`, `Switch from ${label} to ${choice.name}`)}</p>
          <p className="text-[12px] text-[var(--text-secondary)]">
            {t('这会更改此工作目录，使用它的其他会话也会看到新分支。', 'This changes the working directory for every session using it.')}
          </p>
          {blocked && <p>{blocked}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="hs-btn-ghost px-3 py-1" disabled={busy}
              onClick={() => setChoice(undefined)}>{t('取消', 'Cancel')}</button>
            <button type="button" disabled={busy || disabled || loading} className="hs-btn-primary flex items-center gap-1 px-3 py-1"
              onClick={() => void apply()}>
              {busy && <Loader2 size={13} className="animate-spin" />}
              {choice.kind === 'local' ? t('切换分支', 'Switch branch') : choice.kind === 'remote'
                ? t('跟踪并切换', 'Track and switch') : t('创建并切换', 'Create and switch')}
            </button>
          </div>
        </div> : <>
          <div className="sticky top-0 z-10 mb-1 flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
            <Search size={14} className="text-[var(--text-tertiary)]" />
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder={t('搜索或新建分支', 'Find or create a branch')}
              className="min-w-0 flex-1 bg-transparent outline-none" />
            <button type="button" title={t('刷新分支', 'Refresh branches')} className="hs-icon-btn" disabled={loading}
              onClick={() => notifyProjectChange(hostId, projectId)}><RefreshCw size={13} className={loading ? 'animate-spin' : ''} /></button>
          </div>
          {blocked && <p className="px-2 py-1 text-[var(--text-secondary)]">{blocked}</p>}
          {error && <p role="alert" className="px-2 py-2 text-[var(--danger)]">{error}</p>}
          {!loading && state && !error && <>
            {group('local', t('本地分支', 'Local branches'))}
            {group('remote', t('远程分支', 'Remote branches'))}
            {!disabled && typed && !state.local.includes(typed) && !state.remote.includes(typed) && (
              <button type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-[var(--control-on)] hover:bg-[var(--bg-hover)]"
                onClick={() => setChoice({ kind: 'create', name: typed })}>
                <Plus size={14} /><span className="truncate">{t(`新建分支「${typed}」`, `Create branch “${typed}”`)}</span>
              </button>
            )}
            {!state.local.some(matches) && !state.remote.some(matches) && (!typed || disabled) &&
              <p className="p-2 text-[var(--text-secondary)]">{t('没有匹配的分支', 'No matching branches')}</p>}
          </>}
        </>}
      </div>, document.body)}
  </>
}
