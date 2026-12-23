import { GitBranchPicker } from '../components/GitBranchPicker'
import {
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { ConfirmRequest } from '../components/ConfirmModal'
import { isTauri, pickLocalPath, rpc, subscribeEvents } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpAgentInfo, PeerGrantMode, WorkbenchProject } from '../types'

interface Props {
  agents: AcpAgentInfo[]
  onStartProjectSession: (project: WorkbenchProject) => void
  onRequestConfirm?: (req: ConfirmRequest) => void
  onToast: (type: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

export function ProjectsView({ agents, onStartProjectSession, onRequestConfirm, onToast }: Props) {
  const { t, isEn } = useDesktopI18n()
  const [projects, setProjects] = useState<WorkbenchProject[]>([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)
  const [picking, setPicking] = useState(false)
  const [sharingId, setSharingId] = useState<string | null>(null)
  const [showManual, setShowManual] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [newName, setNewName] = useState('')
  const [newPerm, setNewPerm] = useState<PeerGrantMode>('confirm_writes')
  const [newAgent, setNewAgent] = useState('')
  const canPickNative = isTauri()

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await rpc<{ projects: WorkbenchProject[] }>('projects.list')
      setProjects(res.projects || [])
    } catch (err) {
      onToast('error', t('加载项目失败', 'Failed to load projects'), err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [onToast, t])

  useEffect(() => {
    void refresh()
    return subscribeEvents(
      (ev) => {
        if ((ev as { channel?: string }).channel === 'workbench:updated') {
          void refresh()
        }
      },
      () => {},
    )
  }, [refresh])

  const toggleSharing = async (project: WorkbenchProject, key: 'shareExports' | 'shareGit' = 'shareExports') => {
    setSharingId(project.id)
    try {
      await rpc(`projects.${key}`, { id: project.id, enabled: !project[key] })
      await refresh()
    } catch (err) {
      onToast('error', t('无法更新共享设置', 'Cannot update sharing'), err instanceof Error ? err.message : String(err))
    } finally {
      setSharingId(null)
    }
  }

  const handleQuickPickFolder = async () => {
    if (!canPickNative) {
      setShowManual(true)
      return
    }
    if (picking) return
    setPicking(true)
    try {
      const picked = await pickLocalPath({
        mode: 'directory',
        title: t('选择本地项目文件夹', 'Choose a local project folder'),
      })
      const folderPath = typeof picked === 'string' ? picked.trim() : Array.isArray(picked) ? String(picked[0] || '').trim() : ''
      if (!folderPath) return
      const res = await rpc<{ project: WorkbenchProject }>('projects.add', {
        path: folderPath,
        defaultPermission: 'confirm_writes',
      })
      await refresh()
      onToast('success', t(`已添加项目「${res.project.name}」`, `Added "${res.project.name}"`), res.project.path)
    } catch (err) {
      onToast('error', t('添加文件夹失败', 'Failed to add folder'), err instanceof Error ? err.message : String(err))
    } finally {
      setPicking(false)
    }
  }

  const handleBrowseIntoForm = async () => {
    if (!canPickNative || picking) return
    setPicking(true)
    try {
      const picked = await pickLocalPath({
        mode: 'directory',
        title: t('选择本地项目文件夹', 'Choose a local project folder'),
      })
      const folderPath = typeof picked === 'string' ? picked.trim() : Array.isArray(picked) ? String(picked[0] || '').trim() : ''
      if (folderPath) {
        setNewPath(folderPath)
      }
    } catch {} finally {
      setPicking(false)
    }
  }

  const handleAdd = async () => {
    const cleanPath = newPath.trim()
    if (!cleanPath || adding) return
    setAdding(true)
    try {
      const res = await rpc<{ project: WorkbenchProject }>('projects.add', {
        path: cleanPath,
        name: newName.trim() || undefined,
        defaultPermission: newPerm,
        defaultAgentId: newAgent || undefined,
      })
      setNewPath('')
      setNewName('')
      setShowManual(false)
      await refresh()
      onToast('success', t(`已添加项目「${res.project.name}」`, `Added "${res.project.name}"`), res.project.path)
    } catch (err) {
      onToast('error', t('添加项目失败', 'Failed to add project'), err instanceof Error ? err.message : String(err))
    } finally {
      setAdding(false)
    }
  }

  const handleRemove = (project: WorkbenchProject) => {
    const run = async () => {
      try {
        await rpc('projects.remove', { id: project.id })
        await refresh()
        onToast('info', t(`已从工作台移除「${project.name}」`, `Removed "${project.name}"`), t('本地磁盘文件未受影响', 'Local files untouched'))
      } catch (err) {
        onToast('error', t('移除失败', 'Remove failed'), err instanceof Error ? err.message : String(err))
      }
    }
    if (onRequestConfirm) {
      onRequestConfirm({
        title: t(`移除项目「${project.name}」`, `Remove "${project.name}"`),
        description: t('仅从工作台移除项目关联，绝不会删除本地磁盘上的任何文件或代码。', 'Only unlinks this folder from the workbench. Disk files are never deleted.'),
        confirmLabel: t('确认移除', 'Remove'),
        onConfirm: run,
      })
    } else {
      void run()
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-6 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[19px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            {t('项目', 'Projects')}
          </h2>
          <p className="mt-0.5 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('选择本机文件夹或 Git 仓库作为 Agent 的工作目录。开启共享后，所有已配对设备均可查看和下载该项目 exports/ 下支持的文件。', 'Choose an agent working directory. Sharing lets all paired devices view and download supported files under this project’s exports/ directory.')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void refresh()} className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]">
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
            <span>{t('刷新', 'Refresh')}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowManual((v) => !v)}
            className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
          >
            <Plus size={13} />
            <span>{t('自定义配置', 'Configure')}</span>
          </button>
          <button
            type="button"
            disabled={picking}
            onClick={() => void handleQuickPickFolder()}
            className="hs-btn-primary flex h-8 items-center gap-1.5 px-3.5 text-[12px] disabled:opacity-50"
          >
            {picking ? <Loader2 size={13} className="animate-spin" /> : <FolderPlus size={13.5} />}
            <span>{t('选择文件夹', 'Open Folder')}</span>
          </button>
        </div>
      </div>

      {showManual && (
        <div className="hs-card space-y-3 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-[12px] sm:col-span-2">
              <span style={{ color: 'var(--text-secondary)' }}>{t('本地文件夹路径', 'Local Folder Path')}</span>
              <div className="flex items-center gap-2">
                <input
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  placeholder={isEn ? '/Users/you/projects/my-app or C:\\Projects\\my-app' : '例如：C:\\Users\\you\\Desktop\\project\\my-app'}
                  className="hs-input font-mono-code h-9 min-w-0 flex-1 px-3 text-[12.5px]"
                />
                {canPickNative && (
                  <button
                    type="button"
                    disabled={picking}
                    onClick={() => void handleBrowseIntoForm()}
                    className="hs-btn-surface flex h-9 shrink-0 items-center gap-1.5 px-3 text-[12px]"
                  >
                    <FolderOpen size={13.5} />
                    <span>{t('浏览…', 'Browse…')}</span>
                  </button>
                )}
              </div>
            </label>
            <label className="space-y-1 text-[12px]">
              <span style={{ color: 'var(--text-secondary)' }}>{t('显示名称（可选）', 'Display Name (optional)')}</span>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t('留空自动取文件夹名', 'Defaults to folder name')}
                className="hs-input h-8.5 w-full px-3 text-[12.5px]"
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1 text-[12px]">
                <span style={{ color: 'var(--text-secondary)' }}>{t('默认权限层级', 'Default Permission')}</span>
                <select value={newPerm} onChange={(e) => setNewPerm(e.target.value as PeerGrantMode)} className="hs-input h-8.5 w-full px-2 text-[12px]">
                  <option value="readonly">{t('只读 / 规划', 'Read-only / Plan')}</option>
                  <option value="confirm_writes">{t('受控写入 / 审批', 'Workspace / Ask')}</option>
                  <option value="full">{t('完全访问', 'Full Access')}</option>
                </select>
              </label>
              <label className="space-y-1 text-[12px]">
                <span style={{ color: 'var(--text-secondary)' }}>{t('默认智能体', 'Agent')}</span>
                <select value={newAgent} onChange={(e) => setNewAgent(e.target.value)} className="hs-input h-8.5 w-full px-2 text-[12px]">
                  <option value="">{t('跟随全局', 'Default')}</option>
                  {agents.filter((a) => a.installed).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowManual(false)} className="hs-btn-surface h-8 px-3 text-[12px]">
              {t('取消', 'Cancel')}
            </button>
            <button type="button" disabled={adding || !newPath.trim()} onClick={() => void handleAdd()} className="hs-btn-primary flex h-8 items-center gap-1.5 px-4 text-[12px] disabled:opacity-45">
              {adding && <Loader2 size={12.5} className="animate-spin" />}
              <span>{t('确认添加', 'Add Folder')}</span>
            </button>
          </div>
        </div>
      )}

      {projects.length === 0 ? (
        <div className="hs-card flex flex-col items-center justify-center px-6 py-16 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
            <FolderOpen size={22} />
          </div>
          <div className="mt-3 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('还没有打开过项目文件夹', 'No project folders added yet')}
          </div>
          <p className="mt-1 max-w-md text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('点击下方按钮直接选择本地代码仓库或工作目录，右侧面板会自动展示文件树与 Git Diff。', 'Pick a local Git repository or folder to browse files, inspect Git diffs, and run agents directly in that directory.')}
          </p>
          <button
            type="button"
            disabled={picking}
            onClick={() => void handleQuickPickFolder()}
            className="hs-btn-primary mt-4 flex h-8.5 items-center gap-1.5 px-4 text-[12.5px]"
          >
            {picking ? <Loader2 size={13} className="animate-spin" /> : <FolderPlus size={14} />}
            <span>{t('选择本地文件夹…', 'Choose local folder…')}</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {projects.map((p) => (
            <div key={p.id} className="hs-card flex flex-col justify-between gap-3 p-4">
              <div className="space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                      {p.isGit ? <FolderGit2 size={18} /> : <FolderOpen size={18} />}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {p.name}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                        {p.isGit && <GitBranchPicker hostId="local" projectId={p.id} projectName={p.name} branch={p.branch ?? null} />}
                        {p.exists === false && (
                          <span className="rounded px-1.5 py-0.5" style={{ background: 'var(--danger-tint)', color: 'var(--danger)' }}>
                            {t('路径不可用', 'Missing')}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <button type="button" onClick={() => handleRemove(p)} className="hs-icon-btn !h-7 !w-7 shrink-0" title={t('从工作台移除', 'Remove')}>
                    <Trash2 size={13} />
                  </button>
                </div>
                <div className="truncate rounded-[8px] px-2.5 py-1.5 font-mono-code text-[11px]" style={{ background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}>
                  {p.path}
                </div>
              </div>

              <label className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                <input type="checkbox" checked={p.shareExports === true} disabled={sharingId !== null}
                  onChange={() => void toggleSharing(p)} />
                {t('与配对设备共享 exports/', 'Share exports/ with paired devices')}
              </label>
              {p.isGit && <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <input type="checkbox" checked={p.shareGit === true} disabled={sharingId !== null} onChange={() => void toggleSharing(p, 'shareGit')} />
                {t('与有写入权限的配对设备共享已跟踪文件的 Git 差异', 'Share tracked Git changes with write-enabled paired devices')}
              </label>}
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {p.defaultPermission === 'readonly'
                    ? t('只读 / 规划', 'Read-only')
                    : p.defaultPermission === 'full'
                      ? t('完全访问', 'Full Access')
                      : t('受控写入 / 审批', 'Workspace / Ask')}
                </span>
                <button
                  type="button"
                  disabled={p.exists === false}
                  onClick={() => onStartProjectSession(p)}
                  className="hs-btn-primary flex h-7.5 items-center gap-1.5 px-3 text-[11.5px] disabled:opacity-45"
                >
                  <Play size={11.5} />
                  <span>{t('在此文件夹对话', 'Open Session')}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
