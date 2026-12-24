import { Check, ChevronDown, Download, ExternalLink, Loader2, RefreshCw, Search, Sparkles, Terminal } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { openExternalUrl } from '../lib/api'
import { workspaceRpc } from '../lib/execution'
import { formatAgentJobMessage } from '../lib/agent-job-label'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpAgentInfo, AcpEffortOption, AcpModelOption } from '../types'
import { AgentMark } from './AgentMark'
import type { AgentProviders, ProvidersState } from './settings/ProvidersPage'

export const EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  off: '关闭',
  on: '开启',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极高',
  ultra: '极限',
}

/**
 * Resolves the REAL AI supported efforts & defaultEffort for a specific (agent, modelId) pair.
 * Never returns fake fallback efforts if the model's real AI schema reports `efforts: []`.
 */
export function getModelEffortInfo(
  agent: AcpAgentInfo | null | undefined,
  modelId: string | null | undefined,
): {
  model: AcpModelOption | null
  efforts: string[]
  effortOptions: AcpEffortOption[]
  defaultEffort: string | null
} {
  if (!agent) {
    return { model: null, efforts: [], effortOptions: [], defaultEffort: null }
  }
  const model =
    agent.models.find((m) => m.id === modelId) ??
    agent.models.find((m) => m.id === agent.defaultModel) ??
    agent.models[0] ??
    null

  if (model && Array.isArray(model.efforts)) {
    const efforts = model.efforts
    const effortOptions =
      Array.isArray(model.effortOptions) && model.effortOptions.length > 0
        ? model.effortOptions
        : efforts.map((id) => ({ id, label: EFFORT_LABELS[id] || id }))
    const defaultEffort =
      model.defaultEffort && efforts.includes(model.defaultEffort)
        ? model.defaultEffort
        : efforts[0] ?? null
    return { model, efforts, effortOptions, defaultEffort }
  }

  const fallback = Array.isArray(agent.efforts) ? agent.efforts : []
  return {
    model,
    efforts: fallback,
    effortOptions: fallback.map((id) => ({ id, label: EFFORT_LABELS[id] || id })),
    defaultEffort:
      agent.defaultEffort && fallback.includes(agent.defaultEffort)
        ? agent.defaultEffort
        : fallback[0] ?? null,
  }
}

export function formatEffortLabel(id: string, options?: AcpEffortOption[]): string {
  if (EFFORT_LABELS[id]) return EFFORT_LABELS[id]
  const found = options?.find((o) => o.id === id)
  if (found?.label) return found.label.replace(/^Thinking\s+/i, '')
  return id
}

/** Switches an agent's API provider on the computer it runs on; hidden until one has been added in Settings. */
function ProviderSelect({ hostId, agentId, onSwitched }: { hostId: string; agentId: string; onSwitched: () => Promise<void> | void }) {
  const { t } = useDesktopI18n()
  const [mine, setMine] = useState<AgentProviders | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setMine(null)
    setError('')
    void workspaceRpc<ProvidersState>(hostId, 'providers.list').then((s) => { if (live) setMine(s.agents[agentId] ?? null) }).catch(() => {})
    return () => { live = false }
  }, [hostId, agentId])
  if (!mine?.items.length) return null
  const change = async (id: string) => {
    setBusy(true)
    setError('')
    try {
      setMine((await workspaceRpc<ProvidersState>(hostId, 'providers.use', { agentId, id })).agents[agentId] ?? null)
      await onSwitched()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }
  return <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[12.5px] text-[var(--text-secondary)]">
    <label className="flex min-w-0 flex-1 items-center gap-2"><span className="shrink-0">{t('供应商', 'Provider')}</span>
      <select value={mine.current ?? ''} disabled={busy} onChange={(e) => void change(e.target.value)} className="hs-input h-7 min-w-0 flex-1 px-2 text-[12.5px]">
        {!mine.current && <option value="" disabled>{mine.unsaved ?? t('当前配置', 'Current configuration')}</option>}
        <option value="official">{t('官方账号', 'Official account')}</option>
        {mine.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>
    {busy && <Loader2 size={13} className="animate-spin" />}
    {error && <span role="alert" className="w-full text-[var(--danger)]">{error}</span>}
  </div>
}

interface AgentModelPickerProps {
  /** Computer the agents run on ('local' or a paired one); lets the provider be switched here. */
  providerHostId?: string
  agents: AcpAgentInfo[]
  selectedAgentId: string
  selectedModelId: string
  selectedEffort: string | null
  disabled?: boolean
  placement?: 'top' | 'bottom'
  onSelectAgentModel: (agentId: string, modelId: string, effort?: string | null) => void
  onChangeEffort: (effort: string | null) => void
  onRefreshAgents?: (discoverModels?: boolean) => Promise<void> | void
  onInstallAgent?: (agentId: string) => void
  onUpdateAgent?: (agentId: string) => void
  onCancelAgentJob?: (agentId: string) => void
  onCopyInstallCmd?: (cmd: string) => void
  /** Adds an "automatic" choice above the agents. on: it is the one in use. */
  auto?: { on: boolean; onSelect: () => void }
  /** Says what is being chosen, in front of the current choice. */
  label?: string
}

function splitModelLabel(name: string, id: string): { primary: string; provider: string | null } {
  if (name.includes(' · ')) {
    const [p, ...rest] = name.split(' · ')
    return { primary: p.trim(), provider: rest.join(' · ').trim() || null }
  }
  if (id.includes('/')) {
    const [prefix] = id.split('/')
    return { primary: name, provider: prefix }
  }
  return { primary: name, provider: null }
}

export function AgentModelPicker({
  agents,
  selectedAgentId,
  selectedModelId,
  selectedEffort,
  disabled = false,
  placement = 'top',
  onSelectAgentModel,
  onChangeEffort,
  onRefreshAgents,
  onInstallAgent,
  onUpdateAgent,
  onCancelAgentJob,
  providerHostId,
  auto,
  label,
}: AgentModelPickerProps) {
  const { isEn, t } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({})
  const [previewAgentId, setPreviewAgentId] = useState<string>(selectedAgentId)
  const [previewModelId, setPreviewModelId] = useState<string>(selectedModelId)
  const [scanning, setScanning] = useState(false)
  const scan = async (discover: boolean) => {
    if (scanning || !onRefreshAgents) return
    setScanning(true)
    try { await onRefreshAgents(discover) } finally { setScanning(false) }
  }
  const [query, setQuery] = useState('')
  const [highlightIdx, setHighlightIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  const currentAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) ?? agents[0] ?? null,
    [agents, selectedAgentId],
  )

  const currentModel = useMemo(
    () => currentAgent?.models.find((m) => m.id === selectedModelId) ?? currentAgent?.models[0] ?? null,
    [currentAgent, selectedModelId],
  )

  const previewAgent = useMemo(
    () => agents.find((a) => a.id === previewAgentId) ?? currentAgent,
    [agents, previewAgentId, currentAgent],
  )

  useEffect(() => {
    if (open) {
      setPreviewAgentId(selectedAgentId)
      setPreviewModelId(selectedModelId)
      setQuery('')
      setHighlightIdx(0)
      requestAnimationFrame(() => {
        searchRef.current?.focus({ preventScroll: true })
      })
    }
    // Only reset popover selection when opening, not when parent updates mid-close
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    setHighlightIdx(0)
  }, [query, previewAgentId])

  useEffect(() => {
    if (!previewAgent) return
    if (previewAgent.id === selectedAgentId && previewAgent.models.some((m) => m.id === selectedModelId)) {
      setPreviewModelId(selectedModelId)
    } else {
      setPreviewModelId(previewAgent.defaultModel || previewAgent.models[0]?.id || '')
    }
  }, [previewAgent, selectedAgentId, selectedModelId])

  useLayoutEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const btn = triggerRef.current
      if (!btn) return
      const rect = btn.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const popW = Math.min(540, vw - 24)
      const popH = vw < 640 ? 430 : 376
      let left = rect.right - popW
      if (left < 12) left = rect.left
      left = Math.max(12, Math.min(left, vw - popW - 12))
      let top = placement === 'top' ? rect.top - popH - 8 : rect.bottom + 8
      if (placement === 'top' && top < 12) {
        top = Math.min(vh - popH - 12, rect.bottom + 8)
      } else if (placement !== 'top' && top + popH > vh - 12) {
        top = Math.max(12, rect.top - popH - 8)
      }
      setPopoverStyle({
        position: 'fixed',
        left: `${Math.round(left)}px`,
        top: `${Math.round(Math.max(12, top))}px`,
        width: `${Math.round(popW)}px`,
        zIndex: 9999,
      })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        rootRef.current &&
        !rootRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, placement])

  const filteredModels = useMemo(() => {
    if (!previewAgent) return []
    const q = query.trim().toLowerCase()
    if (!q) return previewAgent.models
    return previewAgent.models.filter(
      (m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
    )
  }, [previewAgent, query])

  const previewEffortInfo = useMemo(
    () => getModelEffortInfo(previewAgent, previewModelId),
    [previewAgent, previewModelId],
  )

  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents])
  const uninstalledAgents = useMemo(() => agents.filter((a) => !a.installed), [agents])

  const activeEffort = getModelEffortInfo(currentAgent, currentModel?.id)
  const triggerLabel = currentModel
    ? splitModelLabel(currentModel.name, currentModel.id).primary
    : currentAgent?.name || '选择模型'

  function commitModel(agent: AcpAgentInfo, modelId: string) {
    const mEfforts = getModelEffortInfo(agent, modelId)
    const nextEffort =
      mEfforts.efforts.length === 0
        ? null
        : selectedEffort && mEfforts.efforts.includes(selectedEffort)
          ? selectedEffort
          : mEfforts.defaultEffort
    setOpen(false)
    onSelectAgentModel(agent.id, modelId, nextEffort)
  }

  function cycleEffortInline() {
    const list = activeEffort.efforts
    if (!currentAgent || list.length === 0) return
    const idx = selectedEffort ? list.indexOf(selectedEffort) : -1
    const next = list[(idx + 1) % list.length]
    onChangeEffort(next)
  }

  return (
    <div ref={rootRef} className="relative">
      {/* Split-Pill Agent/Model + Quick Effort Trigger */}
      <div
        className="inline-flex h-[28px] items-center overflow-hidden rounded-[8px] border transition"
        style={{
          background: open ? 'var(--bg-selected)' : 'var(--bg-card-soft)',
          borderColor: open ? 'var(--border-strong)' : 'var(--border-default)',
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-haspopup="dialog"
          title={auto?.on ? t('自动挑一个有余量的智能体', 'Picks an agent with usage left') : currentAgent ? `${currentAgent.name} · ${currentModel?.name || selectedModelId}` : t('选择 AI 代理与模型', 'Select AI agent & model')}
          className="flex h-full min-w-[132px] max-w-[176px] @[440px]:min-w-[162px] @[440px]:max-w-[236px] items-center gap-1.5 px-2 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
          style={{ color: 'var(--text-primary)' }}
        >
          {label && <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>{label}</span>}
          {auto?.on ? <Sparkles size={13} className="shrink-0" /> : <AgentMark agentId={currentAgent?.id || selectedAgentId} size={14} />}
          {currentAgent && !auto?.on && (
            <span className="hidden shrink-0 text-[11.5px] font-semibold @[520px]:inline" style={{ color: 'var(--text-primary)' }}>
              {currentAgent.name}
            </span>
          )}
          <span className="truncate" style={{ color: currentAgent ? 'var(--text-secondary)' : 'var(--text-primary)' }}>
            {auto?.on ? t('自动', 'Automatic') : triggerLabel}
          </span>
          <ChevronDown
            size={12}
            className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
            style={{ color: 'var(--text-tertiary)' }}
          />
        </button>

        {!auto?.on && activeEffort.efforts.length > 0 && (
          <>
            <span className="h-3.5 w-px shrink-0" style={{ background: 'var(--border-default)' }} />
            <button
              type="button"
              disabled={disabled}
              onClick={cycleEffortInline}
              title={t('点击或按 Alt+E 快捷切换思考强度', 'Click or press Alt+E to cycle reasoning effort')}
              className="flex h-full shrink-0 items-center px-2 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
              style={{ color: 'var(--text-secondary)' }}
            >
              {selectedEffort && activeEffort.efforts.includes(selectedEffort)
                ? formatEffortLabel(selectedEffort, activeEffort.effortOptions)
                : formatEffortLabel(activeEffort.defaultEffort || activeEffort.efforts[0], activeEffort.effortOptions)}
            </button>
          </>
        )}
      </div>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            style={popoverStyle}
            className="ks-picker-popover flex h-[430px] flex-col overflow-hidden sm:h-[376px] sm:flex-row"
          >
          {/* Left Rail: Agents List */}
          <div
            className="flex max-h-[136px] w-full shrink-0 flex-col justify-between border-b p-2 sm:max-h-none sm:w-[176px] sm:border-r sm:border-b-0"
            style={{ background: 'var(--bg-subtle)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="space-y-2 overflow-y-auto pr-0.5">
              {auto && (
                <button type="button" aria-pressed={auto.on} onClick={() => { setOpen(false); auto.onSelect() }}
                  title={t('自动挑一个有余量的智能体', 'Picks an agent with usage left')}
                  className="flex h-[32px] w-full items-center justify-between rounded-[8px] px-2 text-left text-[12.5px] font-medium transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-primary)' }}>
                  <span className="flex items-center gap-2"><Sparkles size={14} />{t('自动', 'Automatic')}</span>
                  {auto.on && <Check size={13} />}
                </button>
              )}
              <div>
                <div className="flex items-center justify-between px-2 pb-1">
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                    已就绪代理
                  </span>
                  {onRefreshAgents && (
                    <button
                      type="button"
                      disabled={scanning}
                      onClick={() => void scan(previewAgent?.id === 'antigravity')}
                      title={t('刷新设备上的 Agent 与模型', 'Refresh agents and models on this device')}
                      className="hs-icon-btn !h-5 !w-5"
                    >
                      <RefreshCw size={11} className={scanning ? 'animate-spin' : ''} />
                    </button>
                  )}
                </div>

                <div className="space-y-0.5">
                  {installedAgents.map((ag) => {
                    const isPreview = previewAgent?.id === ag.id
                    const isActive = !auto?.on && currentAgent?.id === ag.id
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={() => {
                          setPreviewAgentId(ag.id)
                          if (ag.modelsDeferred) void scan(true)
                        }}
                        className="flex h-[32px] w-full items-center justify-between rounded-[8px] px-2 text-left text-[12.5px] transition"
                        style={{
                          background: isPreview ? 'var(--bg-raised)' : 'transparent',
                          boxShadow: isPreview ? 'var(--segment-thumb-shadow)' : undefined,
                          color: isPreview ? 'var(--text-primary)' : 'var(--text-secondary)',
                          fontWeight: isPreview ? 560 : 450,
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <AgentMark agentId={ag.id} size={15} />
                          <span className="truncate">{ag.name}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {ag.updateAvailable && (
                            <span
                              title={t(`发现新版本 v${ag.latestVersion}`, `Update v${ag.latestVersion} available`)}
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ background: 'var(--send)' }}
                            />
                          )}
                          {isActive && (
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ background: 'var(--control-on)' }}
                            />
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {uninstalledAgents.length > 0 && (
                <div className="pt-1">
                  <div className="px-2 pb-1 text-[10.5px] font-medium" style={{ color: 'var(--text-disabled)' }}>
                    更多 AI 代理
                  </div>
                  <div className="space-y-0.5">
                    {uninstalledAgents.map((ag) => {
                      const isPreview = previewAgent?.id === ag.id
                      return (
                        <button
                          key={ag.id}
                          type="button"
                          onClick={() => setPreviewAgentId(ag.id)}
                          className="flex h-[30px] w-full items-center justify-between rounded-[8px] px-2 text-left text-[12px] opacity-75 transition hover:opacity-100"
                          style={{
                            background: isPreview ? 'var(--bg-raised)' : 'transparent',
                            boxShadow: isPreview ? 'var(--segment-thumb-shadow)' : undefined,
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <AgentMark agentId={ag.id} size={14} />
                            <span className="truncate">{ag.name}</span>
                          </span>
                          <span className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                            未装
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="border-t px-1.5 pt-1.5 text-[10.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}>
              AI 实时模型与强度探测
            </div>
          </div>

          {/* Right Panel: Searchable Models + Per-Model Real Effort Control */}
          <div className="flex min-w-0 flex-1 flex-col" style={{ background: 'var(--bg-surface)' }}>
            {previewAgent && !previewAgent.installed ? (
              <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-[12px]" style={{ background: 'var(--bg-subtle)' }}>
                  <AgentMark agentId={previewAgent.id} size={24} />
                </div>
                <div className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t(`尚未检测到 ${previewAgent.name}`, `${previewAgent.name} not installed`)}
                </div>
                <p className="mt-1 max-w-[280px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                  {previewAgent.supportsAutoInstall
                    ? t(
                        '支持一键自动安装到隔离目录，并可在后台自动保持最新版本。',
                        'Install with one click into an isolated local runtime with automatic updates.',
                      )
                    : (isEn ? previewAgent.manualGuide?.en : previewAgent.manualGuide?.zh) ||
                      t('安装完成后点击左侧刷新按钮即可自动接入。', 'Install from the official site, then click Rescan.')}
                </p>
                {previewAgent.job && previewAgent.job.status === 'running' ? (
                  <div className="mt-4 w-full max-w-[260px] space-y-2">
                    <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                      <span className="flex items-center gap-1.5 truncate">
                        <Loader2 size={12} className="shrink-0 animate-spin" />
                        <span className="truncate">{formatAgentJobMessage(previewAgent.job, isEn)}</span>
                      </span>
                      <span className="font-mono-code shrink-0">{previewAgent.job.progress}%</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{ width: `${Math.max(8, previewAgent.job.progress)}%`, background: 'var(--control-on)' }}
                      />
                    </div>
                    {onCancelAgentJob && (
                      <button
                        type="button"
                        onClick={() => onCancelAgentJob(previewAgent.id)}
                        className="hs-btn-ghost h-7 px-3 text-[11.5px]"
                        style={{ color: 'var(--danger)' }}
                      >
                        {t('取消安装', 'Cancel')}
                      </button>
                    )}
                  </div>
                ) : previewAgent.supportsAutoInstall && onInstallAgent ? (
                  <button
                    type="button"
                    onClick={() => onInstallAgent(previewAgent.id)}
                    className="hs-btn-primary mt-4 flex h-8.5 items-center gap-1.5 px-4 text-[12.5px]"
                  >
                    <Download size={13} />
                    <span>{t(`一键安装 ${previewAgent.name}`, `Install ${previewAgent.name}`)}</span>
                  </button>
                ) : previewAgent.homepage ? (
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(previewAgent.homepage!)}
                    className="hs-btn-surface mt-4 flex h-8.5 items-center gap-1.5 px-4 text-[12.5px]"
                  >
                    <ExternalLink size={13} />
                    <span>{t('前往官方下载', 'Official Download')}</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                {previewAgent && previewAgent.updateAvailable && onUpdateAgent && (
                  <div
                    className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-[11.5px]"
                    style={{ background: 'var(--fox-soft)', borderColor: 'var(--border-subtle)', color: 'var(--fox-ink)' }}
                  >
                    <span className="truncate">
                      {previewAgent.job?.status === 'running'
                        ? `${formatAgentJobMessage(previewAgent.job, isEn)} (${previewAgent.job.progress}%)`
                        : t(
                            `发现新版 v${previewAgent.latestVersion}${previewAgent.installedVersion ? `（当前 v${previewAgent.installedVersion}）` : ''}`,
                            `Update v${previewAgent.latestVersion} available`,
                          )}
                    </span>
                    {previewAgent.job?.status === 'running' ? (
                      onCancelAgentJob && (
                        <button
                          type="button"
                          onClick={() => onCancelAgentJob(previewAgent.id)}
                          className="shrink-0 font-medium underline"
                        >
                          {t('取消', 'Cancel')}
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        onClick={() => onUpdateAgent(previewAgent.id)}
                        className="shrink-0 rounded-[5px] px-2 py-0.5 text-[11px] font-semibold text-white"
                        style={{ background: 'var(--send)' }}
                      >
                        {t('立即更新', 'Update')}
                      </button>
                    )}
                  </div>
                )}
                {providerHostId && previewAgent && <ProviderSelect hostId={providerHostId} agentId={previewAgent.id} onSwitched={async () => { await onRefreshAgents?.() }} />}
                <div
                  className="flex h-[42px] shrink-0 items-center gap-2 border-b px-3"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <Search size={13.5} style={{ color: 'var(--text-tertiary)' }} />
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (!filteredModels.length || !previewAgent) return
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        setHighlightIdx((i) => {
                          const next = (i + 1) % filteredModels.length
                          setPreviewModelId(filteredModels[next].id)
                          return next
                        })
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault()
                        setHighlightIdx((i) => {
                          const next = (i - 1 + filteredModels.length) % filteredModels.length
                          setPreviewModelId(filteredModels[next].id)
                          return next
                        })
                      } else if (e.key === 'Enter') {
                        e.preventDefault()
                        const target = filteredModels[Math.min(highlightIdx, filteredModels.length - 1)]
                        if (target) commitModel(previewAgent, target.id)
                      }
                    }}
                    placeholder={previewAgent?.modelsDeferred
                      ? (scanning ? t('正在读取模型…', 'Loading models…') : t('当前仅显示默认模型，点击刷新获取更多', 'Refresh to fetch more models'))
                      : t(`搜索 ${previewAgent?.name || '代理'} 模型（↑/↓ 选择，Enter 确认）…`, `Search ${previewAgent?.name || 'agent'} models (↑/↓, Enter)…`)}
                    className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
                    style={{ color: 'var(--text-primary)' }}
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      className="text-[11px] hover:underline"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      清空
                    </button>
                  )}
                </div>

                {/* Agent capability strip for instant comparison */}
                {previewAgent?.capabilities && (
                  <div
                    className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-[10.5px]"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
                  >
                    {previewAgent.capabilities.steering === 'supported' && (
                      <span className="rounded px-1.5 py-0.5 font-medium" style={{ background: 'var(--success-soft)', color: 'var(--success)' }}>
                        {t('实时引导', 'Live steer')}
                      </span>
                    )}
                    {previewAgent.capabilities.resume === 'supported' && (
                      <span className="rounded px-1.5 py-0.5 font-medium" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                        {t('原生恢复', 'Native resume')}
                      </span>
                    )}
                    {previewAgent.capabilities.reasoning === 'supported' && (
                      <span className="rounded px-1.5 py-0.5" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                        {t('可调思考强度', 'Effort control')}
                      </span>
                    )}
                    {previewAgent.id !== selectedAgentId && (
                      <button
                        type="button"
                        onClick={() => commitModel(previewAgent, previewAgent.defaultModel || previewAgent.models[0]?.id || '')}
                        className="ml-auto rounded px-2 py-0.5 font-semibold transition hover:opacity-90"
                        style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                      >
                        {t('用默认模型一键切换', 'Quick switch')}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5">
                  {filteredModels.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                      <Terminal size={18} className="mb-1.5 opacity-50" />
                      <span>未找到匹配的模型</span>
                    </div>
                  ) : (
                    filteredModels.map((m, idx) => {
                      const isChosen =
                        previewAgent?.id === selectedAgentId && m.id === selectedModelId
                      const isHighlighted = idx === highlightIdx
                      const parsed = splitModelLabel(m.name, m.id)
                      const mEfforts = getModelEffortInfo(previewAgent, m.id)
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            if (!previewAgent) return
                            setPreviewModelId(m.id)
                            commitModel(previewAgent, m.id)
                          }}
                          className="flex min-h-[34px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                          style={{
                            background: isChosen
                              ? 'var(--bg-selected)'
                              : isHighlighted
                                ? 'var(--bg-card-soft)'
                                : undefined,
                            boxShadow: isHighlighted && !isChosen ? 'inset 0 0 0 1px var(--accent-border)' : undefined,
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="truncate text-[12.5px]"
                                style={{
                                  color: 'var(--text-primary)',
                                  fontWeight: isChosen ? 580 : 460,
                                }}
                              >
                                {parsed.primary}
                              </span>
                              {parsed.provider && (
                                <span
                                  className="shrink-0 rounded-[4px] px-1.5 py-0.2 text-[10px]"
                                  style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                                >
                                  {parsed.provider}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              {m.id !== parsed.primary && (
                                <span
                                  className="font-mono-code truncate text-[10.5px]"
                                  style={{ color: 'var(--text-tertiary)' }}
                                >
                                  {m.id}
                                </span>
                              )}
                              <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                                {mEfforts.efforts.length > 0
                                  ? `${mEfforts.efforts.map((e) => formatEffortLabel(e, mEfforts.effortOptions)).join('/')}`
                                  : '固定推理'}
                              </span>
                            </div>
                          </div>

                          {isChosen && (
                            <Check size={14} className="shrink-0" style={{ color: 'var(--control-on)' }} />
                          )}
                        </button>
                      )
                    })
                  )}
                </div>

                {/* Integrated Bottom Real Per-Model Effort Bar */}
                <div
                  className="flex min-h-[42px] shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
                >
                  <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    <Sparkles size={12.5} style={{ color: 'var(--text-tertiary)' }} />
                    <span>思考强度</span>
                  </span>

                  {previewEffortInfo.efforts.length === 0 ? (
                    <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      该模型无需调节思考强度（由 AI 自动托管）
                    </span>
                  ) : (
                    <div className="hs-seg flex-wrap justify-end">
                      {previewEffortInfo.efforts.map((ef) => {
                        const isSameModel =
                          previewAgent?.id === selectedAgentId && previewModelId === selectedModelId
                        const activeEffort = isSameModel
                          ? selectedEffort === ef
                          : previewEffortInfo.defaultEffort === ef
                        return (
                          <button
                            key={ef}
                            type="button"
                            onClick={() => {
                              if (!previewAgent) return
                              const targetModel =
                                previewModelId || previewAgent.defaultModel || previewAgent.models[0]?.id || ''
                              if (previewAgent.id !== selectedAgentId || targetModel !== selectedModelId) {
                                onSelectAgentModel(previewAgent.id, targetModel, ef)
                              } else {
                                onChangeEffort(ef)
                              }
                            }}
                            className={`hs-seg-btn !h-[22px] !px-1.5 !text-[10.5px] ${
                              activeEffort ? 'hs-seg-btn-active' : ''
                            }`}
                          >
                            {formatEffortLabel(ef, previewEffortInfo.effortOptions)}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>,
          document.body,
        )}
    </div>
  )
}
