import { GitBranchPicker } from '../components/GitBranchPicker'
import { draftKey } from '../lib/composer-drafts'
import { projectsEvent, workspaceRpc, type ExecutionWorkspace, type SendPrompt } from '../lib/execution'
import {
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  Compass,
  Download,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Loader2,
  MessageSquare,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatAgentJobMessage } from '../lib/agent-job-label'
import { useDesktopI18n } from '../lib/i18n'
import type {
  AcpAgentInfo,
  AcpPermissionMode,
  AcpSessionSummary,
  NavTab,
  RemotePeerSummary,
  WorkbenchProject,
} from '../types'
import { AgentMark } from '../components/AgentMark'
import { HsocialComposer } from '../components/HsocialComposer'
import { OsGlyph, peerTransportLabel } from '../components/OsGlyph'

function formatCompletedAgo(iso: string, isRunning: boolean, isEn: boolean): string {
  if (isRunning) return isEn ? 'Running…' : '运行中…'
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diffSec < 60) return isEn ? 'Just now' : '刚刚完成'
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60)
    return isEn ? `${mins}m ago` : `${mins} 分钟前完成`
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600)
    return isEn ? `${hrs}h ago` : `${hrs} 小时前完成`
  }
  const days = Math.floor(diffSec / 86400)
  return isEn ? `${days}d ago` : `${days} 天前完成`
}

interface NewSessionViewProps {
  agents: AcpAgentInfo[]
  selectedAgentId: string
  selectedModelId: string
  selectedEffort: string | null
  fastMode?: boolean
  onChangeFastMode?: (fastMode: boolean) => void
  onOpenUsage?: () => void
  onOpenAgentSettings?: (hostId: string, agentId: string) => void
  permissionMode: AcpPermissionMode
  agentPermissionMode?: string | null
  running: boolean
  draftPrompt?: string
  onConsumeDraftPrompt?: () => void
  onSelectAgentModel: (agentId: string, modelId: string, effort?: string | null) => void
  onChangeEffort: (effort: string | null) => void
  onChangePermissionMode: (mode: AcpPermissionMode, nativeModeId?: string) => void
  onSendPrompt: SendPrompt
  onCancelPrompt: () => void
  onRefreshAgents: (discoverModels?: boolean) => Promise<void> | void
  onInstallAgent?: (agentId: string) => void
  onUpdateAgent?: (agentId: string) => void
  onCancelAgentJob?: (agentId: string) => void
  onCopyInstallCmd: (cmd: string) => void
  onNavigate: (tab: NavTab) => void
  onOpenOnboarding?: () => void
  localPlatform?: string
  selectedHostId?: string
  onSelectHostId?: (hostId: string) => void
  remotePeers?: RemotePeerSummary[]
  recentSessions?: AcpSessionSummary[]
  recentRunningIds?: Set<string>
  onOpenSession?: (sessionId: string) => void
  projects?: WorkbenchProject[]
  selectedProjectId?: string | null
  onSelectProjectId?: (projectId: string | null) => void
  onPickProjectFolder?: () => Promise<WorkbenchProject | null>
  onDeleteProject?: (projectId: string) => void
  onOpenUrl?: (url: string) => void
  onPreviewFile?: (target: string) => void
}

export function NewSessionView({
  agents,
  selectedAgentId,
  selectedModelId,
  selectedEffort,
  fastMode = false,
  onChangeFastMode,
  onOpenUsage,
  onOpenAgentSettings,
  permissionMode,
  agentPermissionMode,
  running,
  draftPrompt,
  onConsumeDraftPrompt,
  onSelectAgentModel,
  onChangeEffort,
  onChangePermissionMode,
  onSendPrompt,
  onCancelPrompt,
  onRefreshAgents,
  onInstallAgent,
  onUpdateAgent,
  onCancelAgentJob,
  onCopyInstallCmd,
  onNavigate,
  onOpenOnboarding,
  localPlatform,
  selectedHostId = 'local',
  onSelectHostId,
  remotePeers = [],
  recentSessions = [],
  recentRunningIds,
  onOpenSession,
  projects: localProjects = [],
  selectedProjectId = null,
  onSelectProjectId,
  onPickProjectFolder,
  onDeleteProject,
  onOpenUrl,
  onPreviewFile,
}: NewSessionViewProps) {
  const { isEn, t } = useDesktopI18n()
  const [hostMenuOpen, setHostMenuOpen] = useState(false)
  const hostMenuRef = useRef<HTMLDivElement | null>(null)
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const projectMenuRef = useRef<HTMLDivElement | null>(null)
  const [pickingFolder, setPickingFolder] = useState(false)
  const [recentScope, setRecentScope] = useState<'project' | 'all'>('project')

  useEffect(() => {
    if (!hostMenuOpen && !projectMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (hostMenuOpen && hostMenuRef.current && !hostMenuRef.current.contains(e.target as Node)) {
        setHostMenuOpen(false)
      }
      if (projectMenuOpen && projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setHostMenuOpen(false)
        setProjectMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [hostMenuOpen, projectMenuOpen])

  const visiblePeers = useMemo(() => remotePeers.filter((p) => !p.revoked), [remotePeers])
  const activePeer = useMemo(
    () => (selectedHostId !== 'local' ? visiblePeers.find((p) => p.hostId === selectedHostId) ?? null : null),
    [selectedHostId, visiblePeers],
  )
  const isRemoteHost = selectedHostId !== 'local'
  const online = !isRemoteHost || Boolean(activePeer?.online)
  const [reload, setReload] = useState(0)
  const scope = JSON.stringify([selectedHostId, selectedProjectId])
  const draftId = draftKey(selectedHostId, 'project', selectedProjectId)
  const [snapshot, setSnapshot] = useState<{ scope: string; data?: ExecutionWorkspace; error?: string }>()
  const workspace = snapshot?.scope === scope ? snapshot.data : snapshot?.data
  const projects = isRemoteHost ? workspace?.projects ?? [] : localProjects
  useEffect(() => {
    if (!isRemoteHost || !online) { setSnapshot(undefined); return }
    let current = true
    void workspaceRpc<ExecutionWorkspace>(selectedHostId, 'acp.workspace', { agentId: selectedAgentId, projectId: selectedProjectId })
      .then((data) => { if (current) setSnapshot({ scope, data }) })
      .catch((error) => { if (current) setSnapshot((prev) => ({ scope, data: prev?.data, error: String(error) })) })
    return () => { current = false }
  }, [isRemoteHost, online, selectedHostId, selectedAgentId, selectedProjectId, scope, reload])
  useEffect(() => {
    if (!isRemoteHost) return
    const event = projectsEvent(selectedHostId)
    const refresh = () => setReload((n) => n + 1)
    window.addEventListener(event, refresh)
    return () => window.removeEventListener(event, refresh)
  }, [isRemoteHost, selectedHostId])

  const activeProject = useMemo(
    () => (selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId],
  )
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of projects) map.set(p.id, p.name)
    return map
  }, [projects])

  const triggerPickFolder = async () => {
    if (!onPickProjectFolder || pickingFolder) return
    setPickingFolder(true)
    setProjectMenuOpen(false)
    try {
      const created = await onPickProjectFolder()
      if (created) onSelectProjectId?.(created.id)
    } finally {
      setPickingFolder(false)
    }
  }

  const greetingTitle = useMemo(() => {
    if (isEn) return activePeer ? `On ${activePeer.name}, what's next?` : 'What would you like to do next?'
    const h = new Date().getHours()
    const day = new Date().getDay()
    if (day === 1 && h < 12) return '新的一周，先做什么？'
    if (h < 12) return '早上好，先做什么？'
    if (h < 18) return '下午好，先做什么？'
    return '晚上好，先做什么？'
  }, [activePeer, isEn])

  const installedCount = useMemo(() => agents.filter((a) => a.installed).length, [agents])
  const recommendedInstallAgent = useMemo(
    () =>
      agents.find((a) => !a.installed && a.id === 'codex' && a.supportsAutoInstall) ??
      agents.find((a) => !a.installed && a.supportsAutoInstall) ??
      null,
    [agents],
  )
  const activeInstallJob = useMemo(
    () => agents.find((a) => a.job && a.job.status === 'running')?.job ?? null,
    [agents],
  )

  const blockedReason = !online ? t('所选设备已离线，重连后可继续，或选择其他设备。', 'Selected device offline. Reconnect or select another device.')
    : isRemoteHost && !workspace ? (snapshot?.scope === scope && snapshot.error
      ? t('无法读取所选设备的工作区，请检查主机版本并刷新。', 'Cannot load workspace. Check the host version and refresh.')
      : t('正在读取项目…', 'Loading projects…'))
    : selectedProjectId && (!activeProject || activeProject.exists === false) ? t('所选项目在该设备上不可用，请重新选择。', 'Choose an available project on this device.')
    : !agents.some((a) => a.installed && a.id === selectedAgentId) ? t('请选择该设备已安装的 Agent。', 'Select an installed agent on this device.')
    : undefined
  return (
    <div className="studio-hero-ambient flex min-h-full flex-col items-center justify-center px-4 py-6 @[760px]:px-6 @[760px]:py-10">
      <div className="w-full max-w-[740px]">
        {/* Studio Clean Centered Greeting + Workspace Context Eyebrow */}
        <div className="mb-6 flex flex-col items-center text-center">
          <div
            className="mb-3 inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11.5px]"
            style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: online ? 'var(--success)' : 'var(--text-disabled)' }}
            />
            <span>{activePeer ? activePeer.name : t('本机', 'This device')}</span>
            {activeProject && (
              <>
                <span className="opacity-35">·</span>
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>{activeProject.name}</span>
                {activeProject.branch && (
                  <span className="font-mono-code text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    {activeProject.branch}
                  </span>
                )}
              </>
            )}
          </div>
          <h2 className="text-[28px] font-semibold tracking-tight sm:text-[31px]" style={{ color: 'var(--text-primary)' }}>
            {greetingTitle}
          </h2>
        </div>

        {/* First-time Zero-Agent Setup Banner */}
        {!isRemoteHost && installedCount === 0 && (
          <div
            className="mb-4 rounded-[12px] border px-3.5 py-3"
            style={{
              background: 'var(--fox-soft)',
              borderColor: 'rgba(250, 86, 21, 0.25)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Compass size={14.5} style={{ color: 'var(--send)' }} />
                <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('首次使用：先一键安装一个本机 AI 智能体', 'First-time setup: Install a local AI agent in one click')}
                </span>
              </div>
              {onOpenOnboarding && (
                <button
                  type="button"
                  onClick={onOpenOnboarding}
                  className="hs-btn-surface h-6.5 px-2.5 text-[11.5px]"
                >
                  {t('查看引导', 'Open Guide')}
                </button>
              )}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {activeInstallJob
                  ? `${formatAgentJobMessage(activeInstallJob, isEn)} (${activeInstallJob.progress}%)`
                  : t(
                      '当前未检测到已安装的 AI 引擎，点击即可自动安装到隔离目录。',
                      'No local AI agent detected yet. Click to install automatically into an isolated runtime.',
                    )}
              </span>
              <div className="flex items-center gap-1.5">
                {activeInstallJob ? (
                  onCancelAgentJob && (
                    <button
                      type="button"
                      onClick={() => onCancelAgentJob(activeInstallJob.agentId)}
                      className="hs-btn-ghost flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]"
                      style={{ color: 'var(--danger)' }}
                    >
                      <Loader2 size={11.5} className="animate-spin" />
                      <span>{t('取消', 'Cancel')}</span>
                    </button>
                  )
                ) : recommendedInstallAgent && onInstallAgent ? (
                  <button
                    type="button"
                    onClick={() => onInstallAgent(recommendedInstallAgent.id)}
                    className="hs-btn-primary flex h-7.5 items-center gap-1.5 px-3 text-[12px]"
                  >
                    <Download size={12} />
                    <span>{t(`一键安装 ${recommendedInstallAgent.name}`, `Install ${recommendedInstallAgent.name}`)}</span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        )}

        {/* Centered Hero Composer */}
        <HsocialComposer
          key={draftId}
          variant="hero"
          blockedReason={blockedReason}
          deniedFolder={isRemoteHost ? undefined : activeProject?.deniedFolder}
          hostId={selectedHostId}
          remote={isRemoteHost}
          draftId={draftId}
          permissionCeiling={isRemoteHost ? activePeer?.grant ?? 'readonly' : 'full'}
          placeholder={
            activePeer
              ? t(`描述一个任务…（将在「${activePeer.name}」上执行）`, `Describe a task… (runs on ${activePeer.name})`)
              : activeProject
                ? t(`在「${activeProject.name}」中描述一个任务…`, `Describe a task in ${activeProject.name}…`)
                : t('描述一个任务…', 'Describe a task…')
          }
          agents={agents}
          selectedAgentId={selectedAgentId}
          selectedModelId={selectedModelId}
          selectedEffort={selectedEffort}
          fastMode={fastMode}
          onChangeFastMode={onChangeFastMode}
          onOpenUsage={onOpenUsage}
          onOpenAgentSettings={onOpenAgentSettings}
          permissionMode={permissionMode}
          agentPermissionMode={agentPermissionMode}
          running={running}
          draftPrompt={draftPrompt}
          onConsumeDraftPrompt={onConsumeDraftPrompt}
          onSelectAgentModel={onSelectAgentModel}
          onChangeEffort={onChangeEffort}
          onChangePermissionMode={onChangePermissionMode}
          onPickProjectFolder={!isRemoteHost && onPickProjectFolder ? () => void triggerPickFolder() : undefined}
          onSend={onSendPrompt}
          onCancel={onCancelPrompt}
          onOpenUrl={onOpenUrl}
          onPreviewFile={onPreviewFile}
          onRefreshAgents={onRefreshAgents}
          onInstallAgent={onInstallAgent}
          onUpdateAgent={onUpdateAgent}
          onCancelAgentJob={onCancelAgentJob}
          onCopyInstallCmd={onCopyInstallCmd}
          footerLeft={
            <>
              {/* Device / Host Picker */}
              <div ref={hostMenuRef} className="@[540px]:relative">
                <button
                  type="button"
                  onClick={() => {
                    setProjectMenuOpen(false)
                    setHostMenuOpen((v) => !v)
                  }}
                  className="flex h-[26px] items-center gap-1.5 rounded-[7px] px-2 text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                  aria-label={activePeer?.name ?? (isRemoteHost ? t('设备不可用', 'Unavailable device') : t('本机', 'This device'))}
                  title={activePeer?.name || t('选择任务执行设备', 'Select execution device')}
                >
                  <OsGlyph
                    platform={activePeer ? activePeer.platform : localPlatform || 'win32'}
                    headless={activePeer?.headless}
                    size={13}
                    style={{ color: 'var(--text-secondary)' }}
                  />
                  <span className="hidden max-w-[150px] truncate @[480px]:inline">
                    {activePeer?.name ?? (isRemoteHost ? t('设备不可用', 'Unavailable device') : t('本机', 'This device'))}
                  </span>
                  {activePeer && (
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: activePeer.online ? 'var(--success)' : 'var(--text-disabled)' }}
                    />
                  )}
                  <ChevronDown size={11.5} style={{ color: 'var(--text-tertiary)' }} />
                </button>

                {hostMenuOpen && (
                  <div className="ks-picker-popover absolute top-[calc(100%+6px)] left-0 z-50 max-h-[min(320px,36vh)] w-[236px] max-w-[calc(100cqw-48px)] overflow-y-auto p-1.5">
                    <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      {t('执行设备', 'Run on device')}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectHostId?.('local')
                        setHostMenuOpen(false)
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                      style={{
                        background: !isRemoteHost ? 'var(--bg-selected)' : undefined,
                        color: 'var(--text-primary)',
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <OsGlyph platform={localPlatform || 'win32'} size={13} />
                        <span className="truncate font-medium">{t('本机', 'This device')}</span>
                      </span>
                      {!isRemoteHost && <Check size={13} style={{ color: 'var(--control-on)' }} />}
                    </button>

                    {visiblePeers.map((peer) => {
                      const active = activePeer?.hostId === peer.hostId
                      return (
                        <button
                          key={peer.hostId}
                          type="button"
                          onClick={() => {
                            onSelectHostId?.(peer.hostId)
                            setHostMenuOpen(false)
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                          style={{
                            background: active ? 'var(--bg-selected)' : undefined,
                            color: peer.online ? 'var(--text-primary)' : 'var(--text-tertiary)',
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <OsGlyph platform={peer.platform} headless={peer.headless} size={13} />
                            <span className="truncate font-medium">{peer.name}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ background: peer.online ? 'var(--success)' : 'var(--text-disabled)' }}
                            />
                            <span>{peerTransportLabel(peer, isEn)}</span>
                          </span>
                        </button>
                      )
                    })}

                    <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
                    <button
                      type="button"
                      onClick={() => {
                        setHostMenuOpen(false)
                        onNavigate('mobile')
                      }}
                      className="flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span>{t('管理设备互联…', 'Manage devices…')}</span>
                      <ArrowUpRight size={12.5} />
                    </button>
                  </div>
                )}
              </div>

              {/* Registered projects on the execution device */}
                <div ref={projectMenuRef} className="@[660px]:relative">
                  <button
                    type="button"
                    onClick={() => {
                      setHostMenuOpen(false)
                      if (!projectMenuOpen && isRemoteHost) setReload((n) => n + 1)
                      setProjectMenuOpen((v) => !v)
                    }}
                    className="flex h-[26px] items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ color: activeProject ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
                    title={activeProject?.path || t('选择此设备上的项目', 'Choose a project on this device')}
                  >
                    {pickingFolder ? (
                      <Loader2 size={12.5} className="animate-spin" />
                    ) : activeProject?.isGit ? (
                      <FolderGit2 size={12.5} style={{ color: 'var(--accent)' }} />
                    ) : (
                      <Folder size={12.5} style={activeProject ? { color: 'var(--accent)' } : { strokeDasharray: '2 2' }} />
                    )}
                    <span className="max-w-[110px] truncate @[580px]:max-w-[160px]">{activeProject?.name ?? (selectedProjectId ? t('项目不可用', 'Unavailable project') : t('选择项目', 'Select project'))}</span>
                    <ChevronDown size={11} style={{ color: 'var(--text-tertiary)' }} />
                  </button>

                  {projectMenuOpen && (
                    <div className="ks-picker-popover absolute top-[calc(100%+6px)] left-0 z-50 max-h-[min(420px,36vh)] w-[308px] max-w-[calc(100cqw-48px)] overflow-y-auto p-1.5">
                      <div className="flex items-center justify-between px-2.5 py-1">
                        <span className="text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                          {t('工作项目文件夹', 'Project Folder')}
                        </span>
                        {onPickProjectFolder && (
                          <button
                            type="button"
                            onClick={() => void triggerPickFolder()}
                            className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
                            style={{ color: 'var(--control-on)' }}
                          >
                            <FolderPlus size={11.5} />
                            <span>{t('选择文件夹…', 'Open folder…')}</span>
                          </button>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          onSelectProjectId?.(null)
                          setProjectMenuOpen(false)
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
                        style={{
                          background: !activeProject ? 'var(--bg-selected)' : undefined,
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Folder size={13} style={{ strokeDasharray: '2 2' }} />
                          <span className="truncate">{t('无项目（默认工作区）', 'No project (default workspace)')}</span>
                        </span>
                        {!activeProject && <Check size={13} style={{ color: 'var(--control-on)' }} />}
                      </button>

                      {projects.length > 0 && (
                        <div className="mt-0.5 max-h-[220px] space-y-0.5 overflow-y-auto">
                          {projects.map((proj) => {
                            const active = activeProject?.id === proj.id
                            return (
                              <div
                                key={proj.id}
                                className="group flex items-center gap-1 rounded-[8px] px-2.5 py-1.5 transition hover:bg-[var(--bg-hover)]"
                                style={{ background: active ? 'var(--bg-selected)' : undefined }}
                              >
                                <button
                                  type="button"
                                  disabled={proj.exists === false}
                                  onClick={() => {
                                    onSelectProjectId?.(proj.id)
                                    setProjectMenuOpen(false)
                                  }}
                                  className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12.5px]"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {proj.isGit ? (
                                    <FolderGit2 size={13.5} className="shrink-0" style={{ color: 'var(--control-on)' }} />
                                  ) : (
                                    <FolderOpen size={13.5} className="shrink-0" style={{ color: 'var(--control-on)' }} />
                                  )}
                                  <span className="min-w-0 flex-1">
                                    <span className="flex items-center gap-1.5">
                                      <span className="truncate font-medium">{proj.name}</span>
                                      {proj.branch && (
                                        <span
                                          className="max-w-[110px] truncate rounded px-1 py-0.2 font-mono-code text-[10px]"
                                          style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                                        >
                                          {proj.branch}
                                        </span>
                                      )}
                                    </span>
                                    <span className="block truncate font-mono-code text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                                      {proj.path || (proj.exists === false ? t('目录不可用', 'Unavailable') : activePeer?.name)}
                                    </span>
                                  </span>
                                </button>
                                {active && <Check size={13} className="shrink-0" style={{ color: 'var(--control-on)' }} />}
                                {onDeleteProject && (
                                  <button
                                    type="button"
                                    title={t('从列表移除（不删本地文件）', 'Unlink project')}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onDeleteProject(proj.id)
                                    }}
                                    className="rounded p-1 opacity-0 transition group-hover:opacity-100 hover:bg-[var(--bg-subtle)]"
                                    style={{ color: 'var(--text-tertiary)' }}
                                  >
                                    <Trash2 size={11.5} />
                                  </button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}

                      <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />

                      {onPickProjectFolder && (
                        <button
                          type="button"
                          onClick={() => void triggerPickFolder()}
                          className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--control-on)' }}
                        >
                          <FolderPlus size={13.5} />
                          <span>{t('从本机选择文件夹…', 'Choose folder from disk…')}</span>
                        </button>
                      )}
                      {isRemoteHost ? (
                        <p className="px-2.5 py-1.5 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                          {t('在目标电脑添加项目，或在服务器上运行 projects add 注册目录。', 'Register a project on the host or use projects add on a server.')}
                        </p>
                      ) : (
                        <button type="button" onClick={() => onNavigate('projects')}
                          className="flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left text-[12px] hover:bg-[var(--bg-hover)]">
                          <span>{t('管理全部项目…', 'Manage all projects…')}</span><ArrowUpRight size={12.5} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              {activeProject?.isGit && (
                <GitBranchPicker hostId={selectedHostId} hostName={activePeer?.name} projectId={activeProject.id}
                  projectName={activeProject.name} branch={activeProject.branch ?? null}
                  readOnly={isRemoteHost && (!activePeer?.grant || activePeer.grant === 'readonly')} offline={!online} />
              )}
            </>
          }
          footerRight={
            <div
              className="hidden items-center rounded-full p-0.5 @[645px]:inline-flex"
              style={{ background: 'var(--bg-subtle)' }}
            >
              <span
                className="inline-flex h-[24px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
                style={{
                  background: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.06)',
                }}
              >
                <MessageSquare size={12} />
                <span>{t('对话', 'Chat')}</span>
              </span>
              <button
                type="button"
                onClick={() => onNavigate('bots')}
                className="inline-flex h-[24px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition hover:text-[var(--text-primary)]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <Bot size={12} />
                <span>{t('助理', 'Assistants')}</span>
              </button>
            </div>
          }
        />

        {/* "接着上次继续" Recent Sessions */}
        {recentSessions.length > 0 && onOpenSession && (() => {
          const projectScoped = activeProject
            ? recentSessions.filter((s) => s.projectId === activeProject.id)
            : []
          const canFilterByProject = Boolean(activeProject && projectScoped.length > 0)
          const effectiveScope = canFilterByProject ? recentScope : 'all'
          const displayRecent = effectiveScope === 'project' ? projectScoped : recentSessions
          return (
            <div className="mt-8 px-1">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="text-[12.5px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  {t('接着上次继续', 'Continue where you left off')}
                </div>
                {canFilterByProject && (
                  <div className="inline-flex items-center rounded-full p-0.5 text-[11px]" style={{ background: 'var(--bg-subtle)' }}>
                    <button
                      type="button"
                      onClick={() => setRecentScope('project')}
                      className="rounded-full px-2.5 py-0.5 font-medium transition"
                      style={{
                        background: effectiveScope === 'project' ? 'var(--bg-surface)' : 'transparent',
                        color: effectiveScope === 'project' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                      }}
                    >
                      {activeProject!.name} ({projectScoped.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setRecentScope('all')}
                      className="rounded-full px-2.5 py-0.5 font-medium transition"
                      style={{
                        background: effectiveScope === 'all' ? 'var(--bg-surface)' : 'transparent',
                        color: effectiveScope === 'all' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                      }}
                    >
                      {t('全部', 'All')} ({recentSessions.length})
                    </button>
                  </div>
                )}
              </div>
              <div className="space-y-0.5">
                {displayRecent.slice(0, 6).map((s) => {
                  const isRun = recentRunningIds?.has(s.id) ?? false
                  const projLabel =
                    s.projectName ||
                    (s.projectId ? projectNameById.get(s.projectId) : null) ||
                    s.delegateRole ||
                    (activePeer ? activePeer.name : t('无项目', 'No project'))
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => onOpenSession(s.id)}
                      className="group flex h-[38px] w-full items-center justify-between gap-4 rounded-[9px] px-2.5 text-left transition hover:bg-[var(--bg-hover)]"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2.5">
                        <AgentMark agentId={s.agentId} size={16} />
                        <span
                          className="truncate text-[13.5px] font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {s.title}
                        </span>
                      </span>
                      <span
                        className="shrink-0 text-[12px] tabular"
                        style={{ color: isRun ? 'var(--attention-dot)' : 'var(--text-tertiary)' }}
                      >
                        {formatCompletedAgo(s.updatedAt, isRun, isEn)}
                      </span>
                      <span
                        className="hidden w-[112px] shrink-0 truncate text-right text-[12px] sm:inline"
                        style={{ color: s.projectId ? 'var(--text-secondary)' : 'var(--text-tertiary)' }}
                      >
                        {projLabel}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })()}
      </div>
    </div>
  )
}
