import { ChevronDown, ChevronRight, FolderGit2, FolderOpen, GitBranch, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { workspaceRpc, projectsEvent, type ExecutionProject, type ExecutionWorkspace } from '../lib/execution'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpSessionSummary, RemotePeerSummary } from '../types'

export interface RenderSessionsOptions {
  groupKey: string
  forceExpanded?: boolean
  showTimeGroups?: boolean
  onArchiveOlder?: () => void
}

interface Props {
  peer?: RemotePeerSummary
  projects?: ExecutionProject[]
  sessions: AcpSessionSummary[]
  running: Set<string>
  selectedId?: string | null
  filtering?: boolean
  onStart: (id: string) => void
  onArchiveProjectOlder?: (projectId: string | null) => void
  renderSessions: (list: AcpSessionSummary[], opts: RenderSessionsOptions) => ReactNode
}

// Mounted only for expanded devices. A failed or older peer can still show
// its conversations without borrowing a project from the local computer.
export function HostProjects({
  peer,
  projects,
  sessions,
  running,
  selectedId,
  filtering = false,
  onStart,
  onArchiveProjectOlder,
  renderSessions,
}: Props) {
  const { t } = useDesktopI18n()
  const hostId = peer?.hostId ?? 'local'
  const remote = !!peer
  const online = !peer || peer.online
  const [remoteProjects, setRemoteProjects] = useState<ExecutionProject[]>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [generalOpen, setGeneralOpen] = useState(true)
  const [folded, setFolded] = useState<Set<string>>(() => {
    try {
      const ids = JSON.parse(localStorage.getItem(`hsocial-folded-projects-${hostId}`) ?? '[]')
      return new Set(Array.isArray(ids) ? ids : [])
    } catch { return new Set() }
  })
  useEffect(() => {
    localStorage.setItem(`hsocial-folded-projects-${hostId}`, JSON.stringify([...folded]))
  }, [hostId, folded])
  useEffect(() => {
    if (selectedId) setFolded((prev) => {
      if (!prev.has(selectedId)) return prev
      const next = new Set(prev)
      next.delete(selectedId)
      return next
    })
  }, [selectedId])
  useEffect(() => {
    if (!remote || !online) return
    const reload = () => setRevision((n) => n + 1)
    const event = projectsEvent(hostId)
    window.addEventListener(event, reload)
    window.addEventListener('focus', reload)
    return () => {
      window.removeEventListener(event, reload)
      window.removeEventListener('focus', reload)
    }
  }, [hostId, online, remote])
  useEffect(() => {
    if (!remote || !online) return
    let current = true
    setFailed(false)
    void workspaceRpc<ExecutionWorkspace>(hostId, 'acp.workspace').then(({ projects }) => {
      if (!current) return
      if (!Array.isArray(projects)) throw new Error('Invalid workspace')
      setRemoteProjects(projects)
    }).catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [hostId, online, remote, revision])

  const list = remote ? remoteProjects : projects
  const groups = new Map<string, AcpSessionSummary[]>()
  for (const project of list ?? []) groups.set(project.id, [])
  const general: AcpSessionSummary[] = []
  for (const s of sessions) (groups.get(s.projectId || '') ?? general).push(s)
  function toggle(id: string) {
    setFolded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const visibleProjects = filtering
    ? (list ?? []).filter((project) => (groups.get(project.id)?.length ?? 0) > 0)
    : list

  return <div className="mt-0.5 space-y-1">
    {remote && online && failed && <button className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--text-tertiary)]" onClick={() => setRevision((n) => n + 1)}>
      <RefreshCw size={11} />{t('重新读取项目', 'Retry loading projects')}
    </button>}
    {remote && online && !failed && !list && <p className="px-2 py-1 text-[11px] text-[var(--text-tertiary)]">{t('正在读取项目…', 'Loading projects…')}</p>}
    {visibleProjects?.map((project) => {
      const items = groups.get(project.id) ?? []
      const open = filtering || !folded.has(project.id)
      const missing = project.exists === false
      const Folder = project.isGit ? FolderGit2 : FolderOpen
      const hasRunning = items.some((s) => running.has(s.id))
      return <div key={project.id} className="space-y-0.5">
        <div className={`group/proj flex h-7 items-center gap-1 rounded-[7px] pr-1 pl-1.5 hover:bg-[var(--bg-hover)] ${selectedId === project.id ? 'bg-[var(--bg-selected)]' : ''}`}>
          <button type="button" className="hs-icon-btn !h-5 !w-4 shrink-0" aria-expanded={open} onClick={() => toggle(project.id)}
            title={open ? t(`收起「${project.name}」`, `Collapse ${project.name}`) : t(`展开「${project.name}」`, `Expand ${project.name}`)}>
            {open ? <ChevronDown size={11.5} /> : <ChevronRight size={11.5} />}
          </button>
          <button type="button" onClick={() => toggle(project.id)} aria-expanded={open}
            className={`flex h-full min-w-0 flex-1 items-center gap-1.5 text-left text-[12.2px] font-medium text-[var(--text-primary)] ${missing ? 'opacity-50' : ''}`}
            title={missing ? t('项目目录不存在', 'Project directory unavailable') : peer ? `${peer.name} · ${project.name}` : project.path}>
            <Folder size={13} className="shrink-0 text-[var(--accent)]" /><span className="truncate">{project.name}</span>
          </button>
          {hasRunning && !open && (
            <span className="ks-turn-dot h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: 'var(--attention-dot)' }} />
          )}
          {project.isGit && project.branch && <span className="flex max-w-[78px] shrink-0 items-center gap-0.5 font-mono-code text-[10.5px] text-[var(--text-tertiary)]"
            title={t('分支（在右侧「代码」面板中切换）', 'Branch (switch it from the Code panel on the right)')}>
            <GitBranch size={10.5} className="shrink-0" /><span className="truncate">{project.branch}</span></span>}
          {items.length > 0 && <span className="text-[10px] text-[var(--text-disabled)] tabular-nums">{items.length}</span>}
          {!missing && <button type="button" onClick={() => onStart(project.id)} title={t(`在「${project.name}」新建会话`, `New session in ${project.name}`)}
            className="hs-icon-btn !h-5 !w-5 shrink-0"><Plus size={12} /></button>}
        </div>
        {open && <div className="pl-2.5">
          {items.length ? renderSessions(items, {
            groupKey: `${hostId}:proj:${project.id}`,
            forceExpanded: filtering,
            onArchiveOlder: onArchiveProjectOlder ? () => onArchiveProjectOlder(project.id) : undefined,
          }) : !missing && <button type="button" onClick={() => onStart(project.id)} className="flex h-[26px] w-full items-center gap-1.5 rounded-[7px] px-2.5 text-[11.5px] text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)]">
            <Plus size={11} />{t('在此项目中发起对话', 'New chat in folder')}
          </button>}
        </div>}
      </div>
    })}
    {!list?.length
      ? (list || failed || !online || general.length > 0) &&
        (!filtering || general.length > 0) &&
        renderSessions(general, {
          groupKey: `${hostId}:all`,
          forceExpanded: filtering,
          showTimeGroups: true,
          onArchiveOlder: onArchiveProjectOlder ? () => onArchiveProjectOlder(null) : undefined,
        })
      : general.length > 0 && <div className="pt-1">
          <button type="button" className="flex h-[26px] w-full items-center gap-1.5 rounded-[7px] px-2 text-[11px] font-medium text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)]"
            aria-expanded={filtering || generalOpen} onClick={() => setGeneralOpen((v) => !v)}>
            {filtering || generalOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}{t('通用会话', 'General')}
            <span className="ml-auto tabular-nums">{general.length}</span>
          </button>
          {(filtering || generalOpen) && <div className="mt-0.5 pl-1">{renderSessions(general, {
            groupKey: `${hostId}:general`,
            forceExpanded: filtering,
            onArchiveOlder: onArchiveProjectOlder ? () => onArchiveProjectOlder(null) : undefined,
          })}</div>}
        </div>}
  </div>
}
