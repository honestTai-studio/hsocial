import { formatShortcut } from '../lib/shortcut'
import {
  Activity,
  ArrowLeftRight,
  BarChart3,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderGit2,
  Globe2,
  Minimize2,
  PanelLeft,
  PanelRight,
  SquarePen,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { isMacDesktop } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import {
  formatCompactTokens,
  type SessionTelemetrySnapshot,
} from '../lib/session-telemetry'
import type { AcpAgentInfo, AcpSessionDetail, NavTab, RemotePeerSummary } from '../types'
import { AgentMark } from './AgentMark'
import { OsGlyph, peerTransportLabel } from './OsGlyph'
import { SystemMemoryPill } from './SystemMemoryPopover'

interface TopBarProps {
  sidebarCollapsed: boolean
  onExpandSidebar: () => void
  canBack: boolean
  canForward: boolean
  onBack: () => void
  onForward: () => void
  activeTab: NavTab
  activeSession: AcpSessionDetail | null
  activeSessionHost?: RemotePeerSummary | null
  remotePeers?: RemotePeerSummary[]
  running: boolean
  agents: AcpAgentInfo[]
  telemetry?: SessionTelemetrySnapshot | null
  memoryOpenSignal?: number
  onOpenUsage?: () => void
  onOpenDiagnostics?: () => void
  onCopyText?: (text: string, label: string) => void
  onCompactContext?: () => Promise<void> | void
  compacting?: boolean
  onOpenTransfers?: () => void
  activeTransferCount?: number
  onBrowser?: () => void
  boardOpen: boolean
  onToggleBoard?: () => void
  onOpenProjectFiles?: () => void
  onRenameSession: (sessionId: string, title: string) => void
  onNewSession: () => void
  onOpenOnboarding?: () => void
}

const TAB_TITLES: Record<NavTab, { title: string; enTitle: string; subtitle?: string; enSubtitle?: string }> = {
  'new-session': {
    title: '新建会话',
    enTitle: 'New Session',
  },
  session: { title: '会话', enTitle: 'Session' },
  bots: {
    title: '个人助理',
    enTitle: 'Assistants',
  },
  schedules: {
    title: '定时任务',
    enTitle: 'Schedules',
    subtitle: '本机与 7×24 服务器统一调度引擎',
    enSubtitle: 'Unified scheduler across this device and 24/7 servers',
  },
  artifacts: { title: 'Artifact', enTitle: 'Artifacts' },
  projects: {
    title: '项目',
    enTitle: 'Projects',
    subtitle: '管理本地代码仓库与工作文件夹',
    enSubtitle: 'Manage local Git repositories & workspace folders',
  },
  marketplace: {
    title: '市场',
    enTitle: 'Marketplace',
    subtitle: '添加一次，所有助理和智能体都能用',
    enSubtitle: 'Add once, use with every assistant and agent',
  },
  usage: {
    title: '用量',
    enTitle: 'Usage',
    subtitle: '只在你的设备上统计，不上传',
    enSubtitle: 'Direct local token usage analytics',
  },
  mobile: {
    title: '设备互联',
    enTitle: 'Devices & Nodes',
  },
  settings: {
    title: '设置',
    enTitle: 'Settings',
    subtitle: '外观、通知、AI 智能体、市场源、网络代理与诊断',
    enSubtitle: 'Appearance, notifications, AI agents, marketplace, proxy & diagnostics',
  },
}

export function TopBar({
  sidebarCollapsed,
  onExpandSidebar,
  canBack,
  canForward,
  onBack,
  onForward,
  activeTab,
  activeSession,
  activeSessionHost = null,
  remotePeers = [],
  running,
  agents,
  telemetry = null,
  memoryOpenSignal = 0,
  onOpenUsage,
  onOpenDiagnostics,
  onCopyText,
  onCompactContext,
  compacting = false,
  onOpenTransfers,
  activeTransferCount = 0,
  onBrowser,
  boardOpen,
  onToggleBoard,
  onOpenProjectFiles,
  onRenameSession,
  onNewSession,
}: TopBarProps) {
  const { isEn, t } = useDesktopI18n()
  const [editingTitle, setEditingTitle] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [telemetryOpen, setTelemetryOpen] = useState(false)
  const [openCtxCat, setOpenCtxCat] = useState<string | null>('skills')
  const inputRef = useRef<HTMLInputElement | null>(null)
  const telemetryRef = useRef<HTMLDivElement | null>(null)
  const isMacNative = isMacDesktop()

  const sessionAgent = activeSession ? agents.find((a) => a.id === activeSession.agentId) : null
  const sessionModelName =
    sessionAgent?.models.find((m) => m.id === activeSession?.modelId)?.name || activeSession?.modelId || ''

  useEffect(() => {
    setEditingTitle(false)
    setTelemetryOpen(false)
  }, [activeSession?.id, activeTab])

  useEffect(() => {
    if (editingTitle) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editingTitle])

  useEffect(() => {
    if (!telemetryOpen) return
    const onDown = (e: MouseEvent) => {
      if (telemetryRef.current && !telemetryRef.current.contains(e.target as Node)) {
        setTelemetryOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTelemetryOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [telemetryOpen])

  function commitRename() {
    if (activeSession && draftTitle.trim() && draftTitle.trim() !== activeSession.title) {
      onRenameSession(activeSession.id, draftTitle.trim())
    }
    setEditingTitle(false)
  }

  const meta = TAB_TITLES[activeTab] || { title: '工作台', enTitle: 'Workbench' }
  const showBoardToggle = activeTab === 'session' || activeTab === 'new-session'
  const liveSpeed = telemetry?.live?.tokPerSec ?? telemetry?.avgTokPerSec ?? null

  return (
    <header
      data-tauri-drag-region
      className={`flex h-[46px] shrink-0 items-center justify-between gap-2 border-b px-3.5 ${
        sidebarCollapsed && isMacNative ? 'pl-[76px]' : ''
      }`}
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex min-w-0 items-center gap-2">
        {sidebarCollapsed && (
          <div className="mr-1 flex shrink-0 items-center gap-0.5">
            <button type="button" onClick={onExpandSidebar} title={`${t('展开侧边栏', 'Expand sidebar')} (${formatShortcut('mod+b')})`} className="hs-icon-btn">
              <PanelLeft size={15} />
            </button>
            <button type="button" onClick={onBack} disabled={!canBack} title={t('后退', 'Back')} className="hs-icon-btn !hidden @[460px]:!inline-flex">
              <ChevronLeft size={15} />
            </button>
            <button type="button" onClick={onForward} disabled={!canForward} title={t('前进', 'Forward')} className="hs-icon-btn !hidden @[460px]:!inline-flex">
              <ChevronRight size={15} />
            </button>
            <button type="button" onClick={onNewSession} title={`${t('新建会话', 'New session')} (${formatShortcut('mod+n')})`} className="hs-icon-btn">
              <SquarePen size={14.5} />
            </button>
          </div>
        )}

        {activeTab === 'session' && activeSession ? (
          <div className="flex min-w-0 items-center gap-2">
            <AgentMark agentId={activeSession.agentId} size={16} />
            {editingTitle ? (
              <input
                ref={inputRef}
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename()
                  else if (e.key === 'Escape') setEditingTitle(false)
                }}
                className="h-7 w-[260px] min-w-0 rounded-[6px] bg-[var(--bg-surface)] px-2 text-[13.5px] font-medium outline-none"
                style={{
                  color: 'var(--text-primary)',
                  boxShadow: '0 0 0 1.5px var(--send)',
                }}
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setDraftTitle(activeSession.title)
                  setEditingTitle(true)
                }}
                title={t('点击重命名会话', 'Click to rename session')}
                className="max-w-[280px] truncate rounded-[6px] px-1.5 py-0.5 text-left text-[13.5px] font-semibold transition hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                {activeSession.title}
              </button>
            )}

            {activeSession.projectName && (
              <button
                type="button"
                onClick={onOpenProjectFiles}
                title={activeSession.projectPath || activeSession.projectName}
                className="hidden max-w-[148px] items-center gap-1 truncate rounded-full px-2 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)] @[600px]:inline-flex"
                style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
              >
                <FolderGit2 size={11.5} className="shrink-0" style={{ color: 'var(--accent)' }} />
                <span className="truncate">{activeSession.projectName}</span>
              </button>
            )}

            {sessionModelName && (
              <span
                className="hidden max-w-[150px] truncate rounded-full px-2 py-0.5 text-[11px] @[820px]:inline-block"
                style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
              >
                {sessionModelName}
              </span>
            )}

            {activeSessionHost && (
              <span
                className="hidden min-w-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium @[520px]:inline-flex"
                style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
              >
                <OsGlyph platform={activeSessionHost.platform} headless={activeSessionHost.headless} size={11.5} />
                <span className="max-w-[130px] truncate">{activeSessionHost.name}</span>
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ background: activeSessionHost.online ? 'var(--success)' : 'var(--text-disabled)' }}
                />
                <span className="hidden whitespace-nowrap @[720px]:inline" style={{ color: 'var(--text-tertiary)' }}>
                  {peerTransportLabel(activeSessionHost, isEn)}
                </span>
              </span>
            )}

            {running && (
              <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                style={{ background: 'var(--fox-soft)', borderColor: 'var(--fox-border)', color: 'var(--fox-ink)' }}
              >
                <span className="ks-turn-dot h-1.5 w-1.5 rounded-full" style={{ background: 'var(--attention-dot)' }} />
                <span className="tabular whitespace-nowrap">
                  {telemetry?.live?.tokPerSec
                    ? `${telemetry.live.tokPerSec} tok/s`
                    : t('运行中', 'Running')}
                </span>
              </span>
            )}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2.5">
            <h1 className="shrink-0 whitespace-nowrap text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {isEn ? meta.enTitle : meta.title}
            </h1>
            {(isEn ? meta.enSubtitle : meta.subtitle) && (
              <span className="hidden min-w-0 truncate text-[12px] @[760px]:inline" style={{ color: 'var(--text-tertiary)' }}>
                {isEn ? meta.enSubtitle : meta.subtitle}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {/* Live Workspace Token & Output Speed Telemetry Pill */}
        {activeTab === 'session' && telemetry && telemetry.totalTokens > 0 && (
          <div ref={telemetryRef} className="relative hidden @[560px]:block">
            <button
              type="button"
              onClick={() => setTelemetryOpen((v) => !v)}
              aria-expanded={telemetryOpen}
              title={t('查看工作区实时 Token、6 类上下文构成与会话 ID', 'Inspect live tokens, 6-part context breakdown & session ID')}
              className="flex h-[27px] items-center gap-1.5 rounded-full border px-2.5 text-[11px] transition hover:border-[var(--border-strong)]"
              style={{
                background: telemetryOpen ? 'var(--bg-selected)' : 'var(--bg-card-soft)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-secondary)',
              }}
            >
              <Activity size={12} style={{ color: running ? 'var(--fox)' : 'var(--text-tertiary)' }} />
              <span className="tabular font-semibold" style={{ color: 'var(--text-primary)' }}>
                {formatCompactTokens(telemetry.totalTokens)} tok
              </span>
              <span className="opacity-35">|</span>
              <span className="h-[5px] w-7 overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                {telemetry.breakdown && telemetry.breakdown.length > 0 ? (
                  <span
                    className="flex h-full overflow-hidden rounded-full transition-all"
                    style={{ width: `${Math.max(6, telemetry.contextPct)}%` }}
                  >
                    {telemetry.breakdown.filter((c) => c.tokens > 0).map((cat) => (
                      <span key={cat.id} style={{ flexGrow: cat.tokens, flexBasis: 0, background: cat.color }} />
                    ))}
                  </span>
                ) : (
                  <span
                    className="block h-full rounded-full transition-all"
                    style={{
                      width: `${Math.max(4, telemetry.contextPct)}%`,
                      background: telemetry.contextPct > 80 ? 'var(--fox)' : 'var(--accent)',
                    }}
                  />
                )}
              </span>
              <span className="tabular text-[10.5px]">{telemetry.contextPct}%</span>
            </button>

            {telemetryOpen && (
              <div className="ks-picker-popover absolute top-[calc(100%+7px)] right-0 z-50 max-h-[80vh] w-[min(380px,calc(100vw-24px))] overflow-y-auto p-3 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {telemetry.contextReported
                      ? t('工作区实时上下文（Agent 上报）', 'Live Context (Agent-reported)')
                      : t('工作区实时上下文（估算）', 'Live Context (Estimated)')}
                  </span>
                  <span
                    className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{
                      background: running ? 'var(--fox-soft)' : 'var(--bg-subtle)',
                      color: running ? 'var(--fox-ink)' : 'var(--text-secondary)',
                    }}
                  >
                    {running ? t('实时流式采集中', 'Streaming') : t(`${telemetry.turnCount} 轮对话`, `${telemetry.turnCount} turns`)}
                  </span>
                </div>

                <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                  <div className="rounded-[8px] border px-2.5 py-1.5" style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}>
                    <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {running ? t('实时输出速度', 'Live Speed') : t('平均输出速度', 'Avg Speed')}
                    </div>
                    <div className="tabular mt-0.5 text-[13px] font-semibold" style={{ color: 'var(--success)' }}>
                      {liveSpeed !== null ? `${liveSpeed} tok/s` : '—'}
                    </div>
                  </div>
                  <div className="rounded-[8px] border px-2.5 py-1.5" style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}>
                    <div className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t('输入 / 输出累计', 'Session In / Out')}
                    </div>
                    <div className="tabular font-mono-code mt-0.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {formatCompactTokens(telemetry.inputTokens)} / {formatCompactTokens(telemetry.outputTokens)}
                    </div>
                  </div>
                </div>

                {/* Context Window & 6-Category Composition */}
                <div className="mt-2.5">
                  <div className="mb-1 flex items-center justify-between text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    <span>{t('上下文窗口占比与构成', 'Context window & breakdown')}</span>
                    <span className="tabular font-mono-code font-medium" style={{ color: 'var(--text-primary)' }}>
                      {formatCompactTokens(telemetry.totalTokens)} / {formatCompactTokens(telemetry.contextWindow)} ({telemetry.contextPct}%)
                    </span>
                  </div>
                  {telemetry.breakdown && telemetry.breakdown.length > 0 ? (
                    <div className="flex h-2 w-full gap-px overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                      {telemetry.breakdown.filter((c) => c.tokens > 0).map((cat) => (
                        <div
                          key={cat.id}
                          style={{ flexGrow: cat.tokens, flexBasis: 0, background: cat.color }}
                          title={`${isEn ? cat.enLabel : cat.label}: ${formatCompactTokens(cat.tokens)}`}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.max(4, telemetry.contextPct)}%`,
                          background: telemetry.contextPct > 80 ? 'var(--fox)' : 'linear-gradient(90deg, var(--accent), var(--fox))',
                        }}
                      />
                    </div>
                  )}
                </div>

                {telemetry.breakdown && telemetry.breakdown.length > 0 && (() => {
                  const denom = Math.max(1, telemetry.breakdown.reduce((sum, c) => sum + c.tokens, 0))
                  return (
                    <div className="mt-2 overflow-hidden rounded-[9px] border" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>
                      {telemetry.breakdown.map((cat) => {
                        const expanded = openCtxCat === cat.id
                        const share = Math.round((cat.tokens / denom) * 100)
                        const hasDetail = cat.items.length > 0
                        return (
                          <div key={cat.id} className="border-b last:border-b-0" style={{ borderColor: 'var(--border-subtle)' }}>
                            <button
                              type="button"
                              disabled={!hasDetail}
                              onClick={() => hasDetail && setOpenCtxCat(expanded ? null : cat.id)}
                              aria-expanded={hasDetail ? expanded : undefined}
                              className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11.5px] transition hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:hover:bg-transparent"
                            >
                              <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ background: cat.color }} />
                              <span className="min-w-0 flex-1 truncate">
                                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{isEn ? cat.enLabel : cat.label}</span>
                                <span className="ml-1.5 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{isEn ? cat.enSummary : cat.summary}</span>
                              </span>
                              <span className="font-mono-code shrink-0 text-[11px] tabular" style={{ color: 'var(--text-primary)' }}>{formatCompactTokens(cat.tokens)}</span>
                              <span className="font-mono-code w-7 shrink-0 text-right text-[10.5px] tabular" style={{ color: 'var(--text-tertiary)' }}>{share}%</span>
                              {hasDetail && (expanded ? <ChevronDown size={11} style={{ color: 'var(--text-tertiary)' }} /> : <ChevronRight size={11} style={{ color: 'var(--text-tertiary)' }} />)}
                            </button>
                            {expanded && hasDetail && (
                              <div className="space-y-1 border-t px-3 py-1.5 pl-6 text-[11px]" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
                                {cat.items.map((item, idx) => (
                                  <div key={idx} className="flex items-center justify-between gap-2">
                                    <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-secondary)' }} title={isEn && item.enLabel ? item.enLabel : item.label}>
                                      {isEn && item.enLabel ? item.enLabel : item.label}
                                    </span>
                                    <span className="font-mono-code shrink-0 tabular" style={{ color: 'var(--text-primary)' }}>
                                      {formatCompactTokens(item.tokens)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )
                })()}

                {/* Dual Session ID Quick Copy */}
                {activeSession && (
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-[11px]" style={{ background: 'var(--bg-card-soft)', color: 'var(--text-tertiary)' }}>
                    <span className="font-mono-code truncate" title={`${activeSession.id}${activeSession.remoteSessionId ? ` · ${activeSession.remoteSessionId}` : ''}`}>
                      ID: {activeSession.id.slice(0, 12)}{activeSession.remoteSessionId ? ` · CLI: ${activeSession.remoteSessionId.slice(0, 8)}` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const text = activeSession.remoteSessionId
                          ? `sessionId=${activeSession.id} cliSessionId=${activeSession.remoteSessionId}`
                          : activeSession.id
                        if (onCopyText) onCopyText(text, t('会话 ID', 'Session ID'))
                        else void navigator.clipboard?.writeText(text)
                      }}
                      className="inline-flex shrink-0 items-center gap-1 font-medium hover:underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      <Copy size={11} />
                      <span>{t('复制 ID', 'Copy ID')}</span>
                    </button>
                  </div>
                )}

                <div className="mt-2.5 flex items-center gap-1.5">
                  {onCompactContext && (
                    <button
                      type="button"
                      disabled={running || compacting || telemetry.turnCount < 2}
                      onClick={() => {
                        setTelemetryOpen(false)
                        void onCompactContext()
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded-[8px] border px-2.5 py-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)] disabled:opacity-45"
                      style={{ borderColor: 'var(--fox-border)', color: 'var(--fox-ink)', background: 'var(--fox-soft)' }}
                    >
                      <Minimize2 size={12} />
                      <span>{compacting ? t('压缩中…', 'Compacting…') : t('压缩历史（保留原文）', 'Compact (keep archive)')}</span>
                    </button>
                  )}
                  {onOpenUsage && (
                    <button
                      type="button"
                      onClick={() => {
                        setTelemetryOpen(false)
                        onOpenUsage()
                      }}
                      className="inline-flex items-center justify-center gap-1 rounded-[8px] border px-2.5 py-1.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                    >
                      <BarChart3 size={12} />
                      <span>{t('用量账单 →', 'Usage →')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {onOpenTransfers && activeTransferCount > 0 && (
          <button
            type="button"
            onClick={onOpenTransfers}
            title={t('查看正在进行的跨设备传输', 'Inspect active file transfers')}
            className="relative flex h-[27px] items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--accent-soft)',
              borderColor: 'var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            <ArrowLeftRight size={12.5} />
            <span className="tabular">{t(`传输中 ${activeTransferCount}`, `Transferring ${activeTransferCount}`)}</span>
          </button>
        )}
        <SystemMemoryPill
          peers={remotePeers}
          openSignal={memoryOpenSignal}
          onCopyText={onCopyText}
          onOpenDiagnostics={onOpenDiagnostics}
        />
        {onBrowser && (
          <button
            type="button"
            className="hs-icon-btn !size-7"
            title={t('打开工作区浏览器', 'Open workspace browser')}
            onClick={onBrowser}
          >
            <Globe2 size={15} />
          </button>
        )}
        {showBoardToggle && onToggleBoard && (
          <button
            type="button"
            onClick={onToggleBoard}
            aria-label={t('侧边面板', 'Side Panel')}
            aria-pressed={boardOpen}
            title={`${boardOpen ? t('收起右侧面板', 'Hide side panel') : t('展开右侧面板', 'Show side panel')} (${formatShortcut('mod+j')})`}
            className="hs-icon-btn !size-7"
            style={{
              background: boardOpen ? 'var(--bg-selected)' : 'transparent',
              color: boardOpen ? 'var(--text-primary)' : 'var(--icon-default)',
            }}
          >
            <PanelRight size={14.5} />
          </button>
        )}
      </div>
    </header>
  )
}
