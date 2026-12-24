import { formatShortcut } from '../lib/shortcut'
import { BrowserPane } from './BrowserPane'
import { ComputerPane } from './ComputerPane'
import { SimulatorPane } from './SimulatorPane'
import {
  ChevronRight,
  Code2,
  Eye,
  Folder,
  FolderPlus,
  Globe2,
  Laptop,
  Maximize2,
  Minimize2,
  Monitor,
  PanelBottom,
  RefreshCw,
  Server,
  Smartphone,
  SquareTerminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useDesktopI18n } from '../lib/i18n'
import { notifyProjectChange, projectsEvent, workspaceRpc, type ExecutionProject } from '../lib/execution'
import {
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_STANDARD_WIDTH,
  RAIL_TOOL_ORDER,
  isWideWidth,
  snapPanelWidth,
  togglePanelWidth,
  type RailToolId,
  type ToolActivity,
  type ToolAvailability,
} from '../lib/panel-tools'
import type { AcpSessionDetail, WorkbenchProject } from '../types'
import { FilePreviewPane, type PanelArtifact } from './FilePreviewPane'
import { GitBranchPicker } from './GitBranchPicker'
import { ProjectInspectorPane } from './ProjectInspectorPane'
import { TerminalDock } from './TerminalDock'

export type SidePanelTab = 'files' | 'changes' | 'preview' | 'browser' | 'computer' | 'simulator' | 'terminal'

/** Files and Changes share one "Code" slot on the rail. */
export function railToolForTab(tab: SidePanelTab): RailToolId {
  return tab === 'files' || tab === 'changes' ? 'code' : tab
}

const POPOVER_SHADOW = '0 12px 32px -8px rgb(0 0 0 / 22%)'

interface RightToolRailProps {
  open: boolean
  /** Docked next to an open panel: rail and panel read as one card. */
  attached?: boolean
  activeTab: SidePanelTab
  availability: Record<RailToolId, ToolAvailability>
  activity: ToolActivity
  terminalSplit?: boolean
  onToggleTerminalSplit?: () => void
  previewOnly?: boolean
  /** Assistants: a conversation is running on this computer, so its browser can be shown. */
  previewBrowser?: boolean
  changedCount?: number
  terminalCount?: number
  hasPreviewTarget?: boolean
  onSelectTool: (tool: RailToolId) => void
}

/**
 * Fixed tool slots: Code / Preview | Browser / Terminal.
 * Icons never appear or vanish with the host; unavailable ones are greyed out with a slash
 * and explain why when clicked.
 */
export function RightToolRail({
  open,
  attached = false,
  activeTab,
  availability,
  activity,
  terminalSplit = false,
  onToggleTerminalSplit,
  previewOnly = false,
  previewBrowser = false,
  changedCount = 0,
  terminalCount = 0,
  hasPreviewTarget = false,
  onSelectTool,
}: RightToolRailProps) {
  const { t } = useDesktopI18n()
  const navRef = useRef<HTMLElement>(null)
  const [reasonFor, setReasonFor] = useState<RailToolId | null>(null)

  useEffect(() => {
    if (!reasonFor) return
    const timer = window.setTimeout(() => setReasonFor(null), 6000)
    const onDown = (e: MouseEvent) => {
      if (!navRef.current?.contains(e.target as Node)) setReasonFor(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setReasonFor(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [reasonFor])

  const meta: Record<RailToolId, { label: string; icon: LucideIcon; shortcut?: string; badge?: number; dot?: 'fox' | 'accent' }> = {
    code: { label: t('代码（文件与更改）', 'Code (files & changes)'), icon: Code2, badge: changedCount > 0 ? changedCount : undefined },
    preview: { label: t('预览与产物', 'Preview & artifacts'), icon: Eye, dot: hasPreviewTarget ? 'accent' : undefined },
    browser: { label: t('浏览器', 'Browser'), icon: Globe2 },
    computer: { label: t('软件投影（电脑控制）', 'App projection (computer)'), icon: Monitor },
    simulator: { label: t('iOS 模拟器', 'iOS Simulator'), icon: Smartphone },
    terminal: {
      label: t('终端', 'Terminal'),
      icon: SquareTerminal,
      shortcut: formatShortcut('mod+`'),
      badge: terminalCount > 0 ? terminalCount : undefined,
    },
  }
  const selectedTool = open ? railToolForTab(activeTab) : null
  const groups: RailToolId[][] = previewOnly ? [previewBrowser ? ['preview', 'browser'] : ['preview']] : RAIL_TOOL_ORDER

  return (
    <nav
      ref={navRef}
      aria-label={t('右侧工作区工具栏', 'Workspace tool rail')}
      className={`flex w-[42px] shrink-0 flex-col items-center gap-1 py-2 select-none ${
        attached ? 'rounded-r-[12px] border-l' : 'ml-1.5 rounded-[12px]'
      }`}
      style={{
        background: 'var(--bg-sheet)',
        boxShadow: 'var(--shadow-sheet)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      {groups.map((group, gi) => (
        <Fragment key={gi}>
          {gi > 0 && <span aria-hidden className="my-1 h-px w-5 shrink-0" style={{ background: 'var(--border-default)' }} />}
          {group.map((id) => {
            const { label, shortcut, icon: Icon, badge, dot } = meta[id]
            const avail = availability[id]
            const disabled = !avail.available
            const selected = !disabled && selectedTool === id
            const use = !disabled && id in activity ? activity[id as 'browser' | 'terminal' | 'computer'] : null
            const useNote =
              use === 'using'
                ? t('Agent 正在使用', 'agent is using it')
                : use === 'taken'
                  ? t('你已接管', 'you have control')
                  : ''
            const name = useNote ? `${label} · ${useNote}` : label
            return (
              <div key={id} className="relative">
                <button
                  type="button"
                  aria-label={disabled ? `${label} · ${t('不可用', 'unavailable')}` : name}
                  aria-pressed={selected}
                  aria-disabled={disabled || undefined}
                  title={disabled ? undefined : shortcut ? `${name} (${shortcut})` : name}
                  onClick={() => {
                    if (disabled) {
                      setReasonFor((cur) => (cur === id ? null : id))
                      return
                    }
                    setReasonFor(null)
                    onSelectTool(id)
                  }}
                  className={`relative flex h-8.5 w-8.5 items-center justify-center rounded-[9px] transition ${
                    disabled ? 'cursor-help' : 'hover:bg-[var(--bg-hover)]'
                  } ${
                    selected
                      ? 'bg-[var(--bg-selected)] before:absolute before:-left-[4px] before:top-2 before:bottom-2 before:w-[2.5px] before:rounded-full before:bg-[var(--fox)]'
                      : ''
                  }`}
                  style={{ color: disabled ? 'var(--text-disabled)' : selected ? 'var(--fox)' : 'var(--icon-default)' }}
                >
                  <Icon size={16.5} strokeWidth={selected ? 2.05 : 1.75} />
                  {disabled && (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute h-[1.5px] w-[22px] -rotate-45 rounded-full"
                      style={{ background: 'var(--text-disabled)', boxShadow: '0 0 0 1px var(--bg-sheet)' }}
                    />
                  )}
                  {!disabled && badge != null && badge > 0 && (
                    <span
                      className="tabular absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full px-1 text-[9px] font-semibold leading-[14px] text-white"
                      style={{
                        background: id === 'terminal' ? 'var(--success)' : 'var(--fox)',
                        boxShadow: '0 0 0 1.5px var(--bg-sheet)',
                      }}
                    >
                      {badge > 99 ? '99' : badge}
                    </span>
                  )}
                  {use && (
                    <span
                      className={`absolute right-1 bottom-1 h-2 w-2 rounded-full ${use === 'using' ? 'ks-turn-dot' : ''}`}
                      style={{
                        background: use === 'using' ? 'var(--fox)' : 'var(--accent)',
                        boxShadow: '0 0 0 1.5px var(--bg-sheet)',
                      }}
                    />
                  )}
                  {!disabled && !use && !badge && dot && (
                    <span
                      className="absolute top-1 right-1 h-2 w-2 rounded-full"
                      style={{
                        background: dot === 'fox' ? 'var(--fox)' : 'var(--accent)',
                        boxShadow: '0 0 0 1.5px var(--bg-sheet)',
                      }}
                    />
                  )}
                </button>
                {reasonFor === id && avail.reason && (
                  <div
                    role="tooltip"
                    className="absolute top-0 right-[calc(100%+10px)] z-40 w-[236px] rounded-[10px] border px-3 py-2.5 text-[11.8px] leading-relaxed"
                    style={{
                      background: 'var(--bg-card)',
                      borderColor: 'var(--border-default)',
                      boxShadow: POPOVER_SHADOW,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <div className="mb-0.5 font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {t(`${label}暂不可用`, `${label} is unavailable`)}
                    </div>
                    {avail.reason}
                  </div>
                )}
              </div>
            )
          })}
        </Fragment>
      ))}
      {!previewOnly && onToggleTerminalSplit && availability.terminal.available && (
        <>
          <span className="flex-1" />
          <button
            type="button"
            aria-pressed={open && terminalSplit}
            aria-label={t('把终端固定到下方', 'Pin terminal to the bottom')}
            title={
              open && terminalSplit && selectedTool !== 'terminal'
                ? t('取消固定下方终端', 'Unpin bottom terminal')
                : t('把终端固定到下方，和其他工具一起看', 'Pin the terminal below the current tool')
            }
            onClick={onToggleTerminalSplit}
            className={`flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-[9px] transition hover:bg-[var(--bg-hover)] ${
              open && terminalSplit ? 'bg-[var(--bg-selected)]' : ''
            }`}
            style={{ color: open && terminalSplit ? 'var(--fox)' : 'var(--icon-default)' }}
          >
            <PanelBottom size={16.5} strokeWidth={1.75} />
          </button>
        </>
      )}
    </nav>
  )
}

interface SidePanelProps {
  localProjects: WorkbenchProject[]
  availability: Record<RailToolId, ToolAvailability>
  sessionId: string | null
  agentSession?: AcpSessionDetail | null
  agentRunning?: boolean
  terminalFocusSeq?: number
  focusTerminal?: { id: string; seq: number } | null
  hostId: string
  hostName?: string
  hostHeadless?: boolean
  canInspect: boolean
  previewOnly?: boolean
  overlay: boolean
  open: boolean
  activeTab: SidePanelTab
  onChangeTab: (tab: SidePanelTab) => void
  onClose: () => void
  activeProjectId: string | null
  inspectorFileRequest?: { projectId?: string | null; sessionId?: string | null; relPath: string; seq: number } | null
  /** Link a project folder to the session shown on the left (absent when that isn't possible). */
  onBindProject?: (projectId: string) => void
  /** Why linking is temporarily blocked (e.g. the agent is mid-turn). */
  bindProjectBlockedReason?: string
  onPickFolder?: () => Promise<WorkbenchProject | null>
  previewTarget?: string | null
  /** Published by the agent in this conversation, latest first. */
  artifacts: PanelArtifact[]
  onSelectPreviewTarget: (target: string | null) => void
  onPreviewProjectFile?: (relPath: string) => void
  onGitChangedCount?: (count: number) => void
  onTerminalCountChange?: (count: number) => void
  agentName?: string
  /** Put an example task in the composer. */
  onSuggestTask?: (text: string) => void
  activity: ToolActivity
  /** Keep the terminal pinned under whichever tool is open. */
  terminalSplit?: boolean
  onUnpinTerminal?: () => void
  onToast?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

const WIDTH_KEY = 'hsocial-sidepanel-width'

export function SidePanel({
  localProjects,
  availability,
  sessionId,
  agentSession,
  agentRunning,
  terminalFocusSeq,
  focusTerminal,
  hostId,
  hostName,
  hostHeadless,
  canInspect,
  previewOnly,
  overlay,
  open,
  activeTab,
  onChangeTab,
  onClose,
  activeProjectId,
  inspectorFileRequest,
  onBindProject,
  bindProjectBlockedReason,
  onPickFolder,
  previewTarget,
  artifacts,
  onSelectPreviewTarget,
  onPreviewProjectFile,
  onGitChangedCount,
  onTerminalCountChange,
  agentName,
  onSuggestTask,
  activity,
  terminalSplit = false,
  onUnpinTerminal,
  onToast,
}: SidePanelProps) {
  const { t } = useDesktopI18n()
  const asideRef = useRef<HTMLElement>(null)
  const [dragging, setDragging] = useState(false)
  const [containerWidth, setContainerWidth] = useState(1200)
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WIDTH_KEY))
    return Number.isFinite(saved) && saved >= PANEL_MIN_WIDTH && saved <= PANEL_MAX_WIDTH ? saved : PANEL_STANDARD_WIDTH
  })
  const [changedCount, setChangedCount] = useState(0)
  const [remoteProjects, setRemoteProjects] = useState<ExecutionProject[]>([])
  const projects: ExecutionProject[] = hostId === 'local' ? localProjects : remoteProjects

  // Keep-alive set: once opened, Code, Browser, Terminal, and Preview stay mounted
  // across tool switches so scroll, PTY shells, and the live browser never reset.
  const [mountedTabs, setMountedTabs] = useState<Set<SidePanelTab>>(() => new Set([activeTab]))
  const [inspectorMode, setInspectorMode] = useState<'files' | 'changes'>(
    activeTab === 'changes' ? 'changes' : 'files',
  )

  useEffect(() => {
    if (!open) return
    setMountedTabs((prev) => (prev.has(activeTab) ? prev : new Set(prev).add(activeTab)))
    if (activeTab === 'files' || activeTab === 'changes') {
      setInspectorMode(activeTab)
    }
  }, [open, activeTab])

  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(Math.round(width)))
    } catch {}
  }, [width])

  useEffect(() => {
    const parent = asideRef.current?.parentElement
    if (!open || !parent) return
    setContainerWidth(parent.getBoundingClientRect().width)
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setContainerWidth(entry.contentRect.width)
    })
    observer.observe(parent)
    return () => observer.disconnect()
  }, [open])

  // Remote hosts report their own project list (names, Git state, current branch).
  useEffect(() => {
    if (hostId === 'local') return
    let live = true
    const load = () =>
      void workspaceRpc<{ projects: ExecutionProject[] }>(hostId, 'acp.workspace')
        .then(({ projects: list }) => {
          if (live) setRemoteProjects(list || [])
        })
        .catch(() => {})
    load()
    const event = projectsEvent(hostId)
    window.addEventListener(event, load)
    return () => {
      live = false
      window.removeEventListener(event, load)
    }
  }, [hostId])

  // A pinned terminal counts as opened, so unpinning keeps its selected tab too.
  useEffect(() => {
    if (open && terminalSplit) setMountedTabs((prev) => (prev.has('terminal') ? prev : new Set(prev).add('terminal')))
  }, [open, terminalSplit])

  const handleChangedCount = useCallback((count: number) => {
    setChangedCount(count)
    onGitChangedCount?.(count)
  }, [onGitChangedCount])

  if (!open) return null

  const tool = railToolForTab(activeTab)
  const toolMeta: Record<RailToolId, { title: string; icon: LucideIcon }> = {
    code: { title: t('代码', 'Code'), icon: Code2 },
    preview: { title: t('预览与产物', 'Preview & Artifacts'), icon: Eye },
    browser: { title: t('浏览器', 'Browser'), icon: Globe2 },
    computer: { title: t('软件投影', 'App Projection'), icon: Monitor },
    simulator: { title: t('iOS 模拟器', 'iOS Simulator'), icon: Smartphone },
    terminal: { title: t('终端', 'Terminal'), icon: SquareTerminal },
  }
  const { title, icon: ActiveIcon } = toolMeta[tool]
  const wide = isWideWidth(width, containerWidth)
  const computedWidth = overlay ? (wide ? '92cqw' : 'min(440px, 90cqw)') : `${width}px`
  const toggleWidth = () => setWidth((w) => togglePanelWidth(w, containerWidth))

  const project: ExecutionProject | null = activeProjectId
    ? projects.find((p) => p.id === activeProjectId) ?? {
        id: activeProjectId,
        name: (agentSession?.projectId === activeProjectId && agentSession.projectName) || t('项目', 'Project'),
      }
    : null
  const hostLabel = hostId === 'local' ? t('本机', 'This device') : hostName || t('远端设备', 'Remote host')
  const HostIcon = hostId === 'local' ? Laptop : hostHeadless ? Server : Monitor
  const hasInspector = mountedTabs.has('files') || mountedTabs.has('changes')
  const showCode = tool === 'code'
  const terminalUsable = availability.terminal.available && !previewOnly
  const splitShown = terminalSplit && terminalUsable && tool !== 'terminal'

  return (
    <>
      {!overlay && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('拖动调整右侧面板宽度', 'Resize side panel')}
          tabIndex={0}
          data-dragging={dragging ? 'true' : undefined}
          title={t('拖动调节宽度，双击在标准和宽之间切换', 'Drag to resize; double-click to switch standard / wide')}
          className="ks-split-handle"
          onDoubleClick={toggleWidth}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              setWidth((w) => Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, w + (e.key === 'ArrowLeft' ? 16 : -16))))
            } else if (e.key === 'Enter') {
              toggleWidth()
            }
          }}
          onPointerDown={(e) => {
            setDragging(true)
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
            const parent = e.currentTarget.parentElement
            if (!parent) return
            const rect = parent.getBoundingClientRect()
            const maxAllowed = Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, rect.width - 420))
            setWidth(Math.max(PANEL_MIN_WIDTH, Math.min(maxAllowed, rect.right - e.clientX - 46)))
          }}
          onPointerUp={() => {
            setDragging(false)
            setWidth((w) => snapPanelWidth(w, containerWidth))
          }}
          onPointerCancel={() => setDragging(false)}
        />
      )}

      <aside
        ref={asideRef}
        data-select-scope="panel"
        aria-label={t('工作区右侧面板', 'Workspace side panel')}
        className={`flex shrink-0 flex-col overflow-hidden ${
          overlay ? 'absolute inset-y-2 right-[52px] z-30 rounded-[12px] shadow-xl' : 'h-full rounded-l-[12px]'
        }`}
        style={{
          width: computedWidth,
          maxWidth: '100cqw',
          background: 'var(--bg-sheet)',
          boxShadow: 'var(--shadow-sheet)',
        }}
      >
        {/* Tool header: what you're looking at + Files/Changes switch for Code */}
        <div
          data-select-none
          className="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b px-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <ActiveIcon size={15} className="shrink-0" style={{ color: 'var(--fox)' }} />
            <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {title}
            </span>
            {showCode && !previewOnly && canInspect && project && (
              <div className="hs-seg ml-1" role="tablist" aria-label={t('代码视图', 'Code view')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'files'}
                  onClick={() => onChangeTab('files')}
                  className={`hs-seg-btn !h-[21px] !px-2 !text-[10.8px] ${activeTab === 'files' ? 'hs-seg-btn-active' : ''}`}
                >
                  {t('文件', 'Files')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'changes'}
                  onClick={() => onChangeTab('changes')}
                  className={`hs-seg-btn !h-[21px] !px-2 !text-[10.8px] ${activeTab === 'changes' ? 'hs-seg-btn-active' : ''}`}
                >
                  {t('更改', 'Changes')}
                  {changedCount > 0 && (
                    <span className="tabular ml-0.5 font-semibold" style={{ color: 'var(--fox-ink)' }}>
                      {changedCount > 99 ? '99+' : changedCount}
                    </span>
                  )}
                </button>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={toggleWidth}
              title={wide ? t('切换到标准宽度', 'Standard width') : t('切换到宽面板', 'Wide panel')}
              aria-label={wide ? t('切换到标准宽度', 'Standard width') : t('切换到宽面板', 'Wide panel')}
              className="hs-icon-btn !h-7 !w-7"
            >
              {wide ? <Minimize2 size={13.5} /> : <Maximize2 size={13.5} />}
            </button>
            <button
              type="button"
              autoFocus={overlay}
              onClick={onClose}
              title={`${t('收起右侧面板', 'Close side panel')} (${formatShortcut('mod+j')})`}
              aria-label={t('收起右侧面板', 'Close side panel')}
              className="hs-icon-btn !h-7 !w-7"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Context bar: the panel always follows the session on the left (device › project › branch) */}
        {!previewOnly && (
          <div
            data-select-none
            className="flex h-[34px] shrink-0 items-center gap-1 border-b px-3 text-[11.8px]"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-secondary)' }}
            aria-label={t('当前会话的工作位置', 'Where this session works')}
          >
            <span
              className="inline-flex min-w-0 shrink-0 items-center gap-1"
              title={hostHeadless ? t(`${hostLabel}（无头）`, `${hostLabel} (headless)`) : hostLabel}
            >
              <HostIcon size={12.5} className="shrink-0" />
              <span className="max-w-[120px] truncate">{hostLabel}</span>
              {hostHeadless && (
                <span
                  className="rounded px-1 text-[9.5px] font-semibold"
                  style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                >
                  {t('无头', 'headless')}
                </span>
              )}
            </span>
            <ChevronRight size={11} className="shrink-0" style={{ color: 'var(--text-disabled)' }} />
            {project ? (
              <span className="inline-flex min-w-0 items-center gap-1" title={project.path || project.name}>
                <Folder size={12.5} className="shrink-0" style={{ color: 'var(--accent)' }} />
                <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                  {project.name}
                </span>
              </span>
            ) : (
              <span className="truncate" style={{ color: 'var(--text-tertiary)' }}>
                {t('未绑定项目', 'No project')}
              </span>
            )}
            {project?.isGit && canInspect && (
              <>
                <ChevronRight size={11} className="shrink-0" style={{ color: 'var(--text-disabled)' }} />
                <GitBranchPicker
                  hostId={hostId}
                  hostName={hostName}
                  projectId={project.id}
                  projectName={project.name}
                  branch={project.branch ?? null}
                  running={agentRunning}
                />
              </>
            )}
            <span className="flex-1" />
            {project && canInspect && (
              <button
                type="button"
                onClick={() => notifyProjectChange(hostId, project.id)}
                className="hs-icon-btn !h-6 !w-6 shrink-0"
                title={t('重新读取项目', 'Reload project')}
                aria-label={t('重新读取项目', 'Reload project')}
              >
                <RefreshCw size={12} />
              </button>
            )}
          </div>
        )}

        {/* Keep-alive panel body */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {showCode && !availability.code.available && (
            <div className="p-6 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {availability.code.reason}
            </div>
          )}

          {showCode && availability.code.available && !project && (
            <NoProjectState
              projects={projects}
              remote={hostId !== 'local'}
              onBind={onBindProject}
              blockedReason={bindProjectBlockedReason}
              onPickFolder={onPickFolder}
            />
          )}

          {canInspect && project && hasInspector && (
            <div className={showCode ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              <ProjectInspectorPane
                projects={projects}
                hostId={hostId}
                mode={inspectorMode}
                sessionId={sessionId}
                activeProjectId={project.id}
                openFileRequest={inspectorFileRequest}
                onPreviewFile={onPreviewProjectFile}
                onGitChangedCount={handleChangedCount}
                onToast={onToast}
              />
            </div>
          )}

          {availability.browser.available && hostId === 'local' && mountedTabs.has('browser') && (
            <div className={activeTab === 'browser' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              <BrowserPane
                key={sessionId}
                sessionId={sessionId}
                projectId={activeProjectId}
                agentName={agentName}
                onSuggestTask={onSuggestTask}
              />
            </div>
          )}

          {availability.computer.available && hostId === 'local' && mountedTabs.has('computer') && (
            <div className={activeTab === 'computer' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              <ComputerPane
                key={sessionId}
                sessionId={sessionId}
                projectId={activeProjectId}
                agentName={agentName}
              />
            </div>
          )}

          {availability.simulator.available && hostId === 'local' && mountedTabs.has('simulator') && (
            <div className={activeTab === 'simulator' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              <SimulatorPane
                sessionId={sessionId}
                projectId={activeProjectId}
              />
            </div>
          )}

          {mountedTabs.has('preview') && (
            <div className={activeTab === 'preview' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              <FilePreviewPane
                remoteHostId={hostId === 'local' ? null : hostId}
                remoteHostLabel={hostName}
                previewTarget={previewTarget ?? null}
                active={activeTab === 'preview'}
                projectId={previewOnly ? null : activeProjectId}
                artifacts={artifacts}
                onSelectPreviewTarget={onSelectPreviewTarget}
                onOpenReference={onPreviewProjectFile}
                onToast={onToast}
              />
            </div>
          )}

          {/* Last in the column: pinned under any tool, or full height when selected. Same instance either way. */}
          {terminalUsable && (splitShown || tool === 'terminal' || mountedTabs.has('terminal')) && (
            <div className={tool === 'terminal' ? 'flex min-h-0 flex-1 flex-col pt-2' : splitShown ? 'contents' : 'hidden'}>
              <TerminalDock
                key={`right:${hostId}:${activeProjectId ?? ''}:${sessionId ?? ''}`}
                hostId={hostId}
                variant={splitShown ? 'dock' : 'sidebar'}
                projectId={activeProjectId}
                sessionId={sessionId}
                agentSession={agentSession}
                agentRunning={agentRunning}
                agentName={agentName}
                focusAgentSeq={terminalFocusSeq}
                focusTerminal={focusTerminal}
                onHide={() => onUnpinTerminal?.()}
                onCountChange={onTerminalCountChange}
              />
            </div>
          )}
        </div>
      </aside>
    </>
  )
}

function NoProjectState({
  projects,
  remote,
  onBind,
  blockedReason,
  onPickFolder,
}: {
  projects: ExecutionProject[]
  remote: boolean
  onBind?: (projectId: string) => void
  blockedReason?: string
  onPickFolder?: () => Promise<WorkbenchProject | null>
}) {
  const { t } = useDesktopI18n()
  const blocked = Boolean(blockedReason)
  return (
    <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center">
      <Folder size={26} style={{ color: 'var(--text-disabled)' }} />
      <div className="mt-2.5 text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
        {t('这个会话还没有项目文件夹', 'This session has no project folder')}
      </div>
      <p className="mt-1 max-w-[260px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
        {onBind
          ? t(
              '绑定一个文件夹后，Agent 会在里面工作，这里会显示它的文件和 Git 更改。',
              'Link a folder and the agent works inside it; its files and Git changes show up here.',
            )
          : remote
            ? t(
                '远端会话暂时不能在这里绑定项目，可以在新建会话时选择项目。',
                'Remote sessions cannot link a project here yet. Pick one when starting a new session.',
              )
            : t('新建会话时可以选择项目文件夹。', 'Pick a project folder when starting a new session.')}
      </p>
      {onBind && (
        <>
          {projects.length > 0 && (
            <div className="mt-4 w-full max-w-[272px] space-y-0.5 text-left" role="list">
              {projects.slice(0, 6).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="listitem"
                  disabled={blocked || p.exists === false}
                  onClick={() => onBind(p.id)}
                  className="flex h-8 w-full items-center gap-2 rounded-[8px] px-2.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)] disabled:opacity-50 disabled:hover:bg-transparent"
                  style={{ color: 'var(--text-primary)' }}
                  title={p.path || p.name}
                >
                  <Folder size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  {p.branch && (
                    <span className="font-mono-code max-w-[90px] shrink-0 truncate text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {p.branch}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
          {onPickFolder && (
            <button
              type="button"
              disabled={blocked}
              onClick={() => {
                void onPickFolder().then((proj) => {
                  if (proj) onBind(proj.id)
                })
              }}
              className="hs-btn-primary mt-3 flex h-8 items-center gap-1.5 px-3.5 text-[12px] disabled:opacity-50"
            >
              <FolderPlus size={13.5} />
              <span>{t('为这个会话选择文件夹…', 'Choose a folder for this session…')}</span>
            </button>
          )}
          {blockedReason && (
            <p className="mt-2 max-w-[260px] text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {blockedReason}
            </p>
          )}
        </>
      )}
    </div>
  )
}
