import { formatShortcut } from '../lib/shortcut'
import {
  ArrowRight,
  ArrowLeftRight,
  Bot,
  Check,
  CheckCircle2,
  Compass,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  Layers,
  Loader2,
  Lock,
  Monitor,
  QrCode,
  RefreshCw,
  Server,
  Shield,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Users,
  Wifi,
  X,
  Zap,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { openExternalUrl, rpc, subscribeEvents } from '../lib/api'
import { formatAgentJobMessage } from '../lib/agent-job-label'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpAgentInfo, AgentLifecycleSettings, MobileLinkStatus } from '../types'
import { AgentMark } from './AgentMark'
import { STARTER_PRESETS } from './HsocialComposer'

interface OnboardingModalProps {
  open: boolean
  initialStep?: number
  agents: AcpAgentInfo[]
  agentSettings: AgentLifecycleSettings
  onClose: (opts?: { completed?: boolean; dismissed?: boolean }) => void
  onSaveStep?: (step: number) => void
  onInstallAgent: (agentId: string) => Promise<void> | void
  onOneClickSetupAgents?: (agentIds?: string[]) => Promise<void> | void
  onUpdateAgent: (agentId: string) => Promise<void> | void
  onCancelAgentJob: (agentId: string) => Promise<void> | void
  onToggleAutoUpdate: (enabled: boolean) => Promise<void> | void
  onRefreshAgents: () => Promise<void> | void
  onOpenExtensions: () => void
  onOpenDevices?: () => void
  onInsertPrompt: (prompt: string) => void
}

const TOTAL_STEPS = 5

export function OnboardingModal({
  open,
  initialStep = 0,
  agents,
  agentSettings,
  onClose,
  onSaveStep,
  onInstallAgent,
  onOneClickSetupAgents,
  onUpdateAgent,
  onCancelAgentJob,
  onToggleAutoUpdate,
  onRefreshAgents,
  onOpenExtensions,
  onOpenDevices,
  onInsertPrompt,
}: OnboardingModalProps) {
  const { isEn, t } = useDesktopI18n()
  const [step, setStep] = useState(() => Math.max(0, Math.min(TOTAL_STEPS - 1, initialStep)))
  const [rescanning, setRescanning] = useState(false)
  const [autoSettingUp, setAutoSettingUp] = useState(false)

  // Step 3: 设备互联一键配置与内联配对二维码
  const [deviceStatus, setDeviceStatus] = useState<MobileLinkStatus | null>(null)
  const [deviceQuickBusy, setDeviceQuickBusy] = useState(false)
  const [deviceQuickError, setDeviceQuickError] = useState<string | null>(null)
  const [quickQr, setQuickQr] = useState<{ pairingId?: string; expiresAt: number; qr: string; shortCode: string | null; lanAddress: string | null } | null>(null)
  const lifecycleGenRef = useRef(0)
  const statusSeqRef = useRef(0)
  const openStepRef = useRef({ open, step })
  const latestPairingIdRef = useRef<string | null>(null)

  useEffect(() => {
    openStepRef.current = { open, step }
    if (!open || step !== 2) {
      lifecycleGenRef.current += 1
      setQuickQr(null)
    }
  }, [open, step])

  useEffect(() => {
    if (open) {
      setStep(Math.max(0, Math.min(TOTAL_STEPS - 1, initialStep)))
      setDeviceQuickError(null)
    } else {
      lifecycleGenRef.current += 1
      latestPairingIdRef.current = null
      setQuickQr(null)
    }
  }, [open, initialStep])

  useEffect(() => {
    if (!open || step !== 2) return
    let active = true
    const seqAtInit = statusSeqRef.current
    void rpc<MobileLinkStatus>('mobile.status')
      .then((s) => {
        if (!active || statusSeqRef.current !== seqAtInit) return
        latestPairingIdRef.current = s.pairing?.pairingId ?? null
        setDeviceStatus(s)
      })
      .catch(() => {})
    const unsub = subscribeEvents(
      (ev) => {
        if (!active) return
        if (ev.channel === 'mobile:status') {
          statusSeqRef.current += 1
          const nextPid = ev.status.pairing?.pairingId ?? null
          if (nextPid !== latestPairingIdRef.current) {
            latestPairingIdRef.current = nextPid
            if (!nextPid) lifecycleGenRef.current += 1
          }
          setDeviceStatus(ev.status)
          setQuickQr((cur) => {
            if (!cur) return null
            if (!ev.status.pairing || (cur.pairingId && ev.status.pairing.pairingId && ev.status.pairing.pairingId !== cur.pairingId)) {
              return null
            }
            return cur
          })
        }
      },
      () => {},
    )
    return () => {
      active = false
      lifecycleGenRef.current += 1
      unsub()
    }
  }, [open, step])

  useEffect(() => {
    if (!quickQr) return
    const ms = Math.max(200, quickQr.expiresAt - Date.now())
    const timer = window.setTimeout(() => setQuickQr(null), ms)
    return () => window.clearTimeout(timer)
  }, [quickQr])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose({ dismissed: true })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents])
  const autoInstallAgents = useMemo(() => agents.filter((a) => a.supportsAutoInstall), [agents])
  const manualAgents = useMemo(() => agents.filter((a) => !a.supportsAutoInstall), [agents])
  const anyJobRunning = useMemo(() => agents.some((a) => a.job?.status === 'running'), [agents])
  const hasMissingRecommended = useMemo(
    () => autoInstallAgents.some((a) => !a.installed && (a.id === 'codex' || a.id === 'claude-code')),
    [autoInstallAgents],
  )

  if (!open) return null

  const stepsMeta = [
    { id: 0, label: t('1. 配置 Agent', '1. Agents'), icon: Bot },
    { id: 1, label: t('2. 项目与扩展', '2. Extensions'), icon: ShieldCheck },
    { id: 2, label: t('3. 设备互联', '3. Devices'), icon: Smartphone },
    { id: 3, label: t('4. 权限与上手', '4. First Task'), icon: Sparkles },
    { id: 4, label: t('5. 工具与文件', '5. Workspace'), icon: Layers },
  ]

  function goToStep(next: number) {
    const clamped = Math.max(0, Math.min(TOTAL_STEPS - 1, next))
    setStep(clamped)
    onSaveStep?.(clamped)
  }

  async function handleRescan() {
    setRescanning(true)
    try {
      await onRefreshAgents()
    } finally {
      setRescanning(false)
    }
  }

  async function handleOneClickAgents() {
    if (!onOneClickSetupAgents || autoSettingUp || anyJobRunning) return
    setAutoSettingUp(true)
    try {
      await onOneClickSetupAgents()
    } finally {
      setAutoSettingUp(false)
    }
  }

  async function handleQuickPairDevice() {
    if (deviceQuickBusy) return
    const myLifecycleGen = ++lifecycleGenRef.current
    const seqBefore = statusSeqRef.current
    setDeviceQuickBusy(true)
    setDeviceQuickError(null)
    const isStillValid = (pairingId?: string, expiresAt?: number) => {
      if (lifecycleGenRef.current !== myLifecycleGen) return false
      if (!openStepRef.current.open || openStepRef.current.step !== 2) return false
      if (typeof expiresAt === 'number' && Date.now() >= expiresAt) return false
      const livePid = latestPairingIdRef.current
      if (pairingId && livePid !== null && livePid !== pairingId) return false
      return true
    }
    try {
      // P1-N06: 已启用时直接创建配对码；未启用时使用 mode:'keep' 保留既有私有中继设置，并严格绑定弹窗/步骤生命周期代际防止切换或关闭后异步回写
      if (deviceStatus?.enabled) {
        const pair = await rpc<{ pairingId?: string; link: string; shortCode: string | null; expiresAt: number }>('mobile.createPairing')
        if (!isStillValid(pair.pairingId, pair.expiresAt)) return
        const qr = await QRCode.toDataURL(pair.link, { margin: 1, width: 320, errorCorrectionLevel: 'M' })
        if (!isStillValid(pair.pairingId, pair.expiresAt)) return
        latestPairingIdRef.current = pair.pairingId ?? null
        setQuickQr({
          pairingId: pair.pairingId,
          expiresAt: pair.expiresAt,
          qr,
          shortCode: pair.shortCode,
          lanAddress: deviceStatus.lanAddresses?.[0] ?? null,
        })
      } else {
        const res = await rpc<{
          status: MobileLinkStatus
          pairing: { pairingId?: string; link: string; shortCode: string | null; expiresAt: number } | null
        }>('mobile.quickSetup', { mode: 'keep', createPairing: true })
        if (lifecycleGenRef.current !== myLifecycleGen || !openStepRef.current.open || openStepRef.current.step !== 2) return
        if (statusSeqRef.current === seqBefore) {
          setDeviceStatus(res.status)
        }
        if (res.pairing?.link) {
          if (!isStillValid(res.pairing.pairingId, res.pairing.expiresAt)) return
          const qr = await QRCode.toDataURL(res.pairing.link, { margin: 1, width: 320, errorCorrectionLevel: 'M' })
          if (!isStillValid(res.pairing.pairingId, res.pairing.expiresAt)) return
          latestPairingIdRef.current = res.pairing.pairingId ?? null
          setQuickQr({
            pairingId: res.pairing.pairingId,
            expiresAt: res.pairing.expiresAt,
            qr,
            shortCode: res.pairing.shortCode,
            lanAddress: res.status.lanAddresses?.[0] ?? null,
          })
        }
      }
    } catch (err) {
      if (lifecycleGenRef.current === myLifecycleGen && openStepRef.current.open && openStepRef.current.step === 2) {
        setDeviceQuickError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setDeviceQuickBusy(false)
    }
  }

  const starterCards = [
    ...STARTER_PRESETS.map((p) => ({
      id: p.id, icon: p.icon, title: t(p.label, p.enLabel),
      desc: t(p.hint, p.enHint), prompt: t(p.prompt, p.enPrompt),
    })),
    {
      id: 'collab',
      icon: Users,
      title: t('跨设备协作', 'Work across devices'),
      desc: t('查看在线设备和可用 Agent，确认后再委派复核任务', 'Check available devices and agents before delegating a review'),
      prompt: t(
        '请查看已配对的在线设备及其可用 Agent，建议由哪台设备复核当前工作，并说明需要共享哪些资料。等我确认后再派发任务。',
        'Check online paired devices and available agents. Recommend a device for reviewing this work and explain which files it needs. Wait for my approval before delegating.',
      ),
    },
  ]

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
      style={{ background: 'var(--scrim)', backdropFilter: 'blur(2.5px)' }}
      onClick={() => onClose({ dismissed: true })}
    >
      <div
        className="animate-modal flex max-h-[88vh] w-[780px] max-w-[95vw] flex-col overflow-hidden rounded-[16px]"
        style={{
          background: 'var(--bg-app)',
          boxShadow: 'var(--shadow-modal)',
          border: '1px solid var(--border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-subtle)' }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-[10px]"
              style={{ background: 'var(--fill-ink)', color: 'var(--on-fill)' }}
            >
              <Compass size={16} />
            </span>
            <div>
              <div className="text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('开始使用个人 Agent 工作台', 'Get started with your personal agent workspace')}
              </div>
              <div className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {t(
                  '选择执行设备和 Agent，连接项目与扩展，用电脑或手机跟进任务、收发文件。',
                  'Choose a device and agent, connect projects and extensions, then follow tasks and share files from desktop or phone.',
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onClose({ dismissed: true })}
            className="hs-icon-btn"
            title={t('关闭引导 (Esc)', 'Close guide (Esc)')}
          >
            <X size={15} />
          </button>
        </div>

        {/* Stepper Pills */}
        <div
          className="grid shrink-0 grid-cols-2 gap-1.5 border-b px-5 py-2.5 sm:grid-cols-5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {stepsMeta.map((s) => {
            const Icon = s.icon
            const active = step === s.id
            const done =
              (s.id === 0 && installedAgents.length > 0) ||
              (s.id === 2 && Boolean(deviceStatus?.enabled)) ||
              s.id < step
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => goToStep(s.id)}
                className="flex items-center gap-1.5 rounded-[9px] px-2 py-2 text-left text-[11.5px] transition"
                style={{
                  background: active ? 'var(--bg-raised)' : 'transparent',
                  boxShadow: active ? 'var(--segment-thumb-shadow)' : undefined,
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  fontWeight: active ? 600 : 460,
                }}
              >
                <span
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                  style={{
                    background: done
                      ? 'var(--success-tint)'
                      : active
                        ? 'var(--fill-ink)'
                        : 'var(--bg-subtle)',
                    color: done
                      ? 'var(--success)'
                      : active
                        ? 'var(--on-fill)'
                        : 'var(--text-tertiary)',
                  }}
                >
                  {done && !active ? <Check size={11} /> : <Icon size={11} />}
                </span>
                <span className="truncate">{s.label}</span>
              </button>
            )
          })}
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {step === 0 && (
            <div className="space-y-3.5">
              {/* One-Click Agent Setup Hero Banner */}
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-[11px] px-3.5 py-3"
                style={{
                  background: installedAgents.length > 0 ? 'var(--success-tint)' : 'var(--warning-tint, rgba(217,119,6,0.1))',
                  border: `1px solid ${installedAgents.length > 0 ? 'rgba(16,185,129,0.22)' : 'rgba(217,119,6,0.25)'}`,
                }}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2 text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {installedAgents.length > 0 ? (
                    <CheckCircle2 size={16} className="shrink-0" style={{ color: 'var(--success)' }} />
                  ) : (
                    <Bot size={16} className="shrink-0" style={{ color: 'var(--warning)' }} />
                  )}
                  <span>
                    {installedAgents.length > 0
                      ? t(
                          `本机已安装 ${installedAgents.length} 个 Agent。新建会话时可切换到已配对电脑或服务器上的 Agent。`,
                          `${installedAgents.length} local agent(s) installed. You can also choose an agent on a paired computer or server.`,
                        )
                      : t(
                          '尚未检测到本机 Agent。可以在下方安装，或跳到「设备互联」连接已有 Agent 的设备。',
                          'No local agents found. Install one below or use Devices to pair a computer that already has an agent.',
                        )}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {onOneClickSetupAgents && hasMissingRecommended && (
                    <button
                      type="button"
                      disabled={autoSettingUp || anyJobRunning}
                      onClick={() => void handleOneClickAgents()}
                      className="hs-btn-primary flex h-7.5 items-center gap-1.5 px-3 text-[11.5px] disabled:opacity-50"
                    >
                      {autoSettingUp ? <Loader2 size={11.5} className="animate-spin" /> : <Sparkles size={11.5} />}
                      <span>{autoSettingUp ? t('配置中…', 'Setting up…') : t('一键配置推荐引擎', '1-Click Auto Setup')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={rescanning}
                    onClick={() => void handleRescan()}
                    className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]"
                  >
                    <RefreshCw size={11.5} className={rescanning ? 'animate-spin' : ''} />
                    <span>{t('重新探测', 'Rescan')}</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {autoInstallAgents.map((ag, idx) => {
                  const job = ag.job && ag.job.status === 'running' ? ag.job : null
                  const spanFull = autoInstallAgents.length % 2 === 1 && idx === autoInstallAgents.length - 1
                  return (
                    <div key={ag.id} className={`hs-card flex flex-col justify-between gap-2.5 p-3 ${spanFull ? 'sm:col-span-2' : ''}`}>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px]"
                            style={{ background: 'var(--bg-subtle)' }}
                          >
                            <AgentMark agentId={ag.id} size={18} />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                                {ag.name}
                              </span>
                              {ag.installedVersion && (
                                <span
                                  className="font-mono-code rounded px-1 py-0.2 text-[10px]"
                                  style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                                >
                                  v{ag.installedVersion}
                                </span>
                              )}
                            </div>
                            <div className="truncate text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                              {ag.vendor} · {ag.installed ? t('已就绪', 'Ready') : t('支持一键安装与自动更新', '1-click install & auto-update')}
                            </div>
                          </div>
                        </div>

                        {job ? (
                          <button
                            type="button"
                            onClick={() => void onCancelAgentJob(ag.id)}
                            className="hs-btn-ghost h-7 shrink-0 px-2 text-[11.5px]"
                            style={{ color: 'var(--danger)' }}
                          >
                            {t('取消', 'Cancel')}
                          </button>
                        ) : ag.installed ? (
                          ag.updateAvailable ? (
                            <button
                              type="button"
                              onClick={() => void onUpdateAgent(ag.id)}
                              className="hs-btn-primary flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
                            >
                              <Download size={11.5} />
                              <span>{t('更新', 'Update')}</span>
                            </button>
                          ) : (
                            <span
                              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                              style={{ background: 'var(--success-tint)', color: 'var(--success)' }}
                            >
                              <Check size={11} />
                              <span>{t('已安装', 'Ready')}</span>
                            </span>
                          )
                        ) : (
                          <button
                            type="button"
                            onClick={() => void onInstallAgent(ag.id)}
                            className="hs-btn-primary flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
                          >
                            <Download size={11.5} />
                            <span>{t('一键安装', 'Install')}</span>
                          </button>
                        )}
                      </div>

                      {job && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                            <span className="flex items-center gap-1 truncate">
                              <Loader2 size={11} className="shrink-0 animate-spin" />
                              <span className="truncate">{formatAgentJobMessage(job, isEn)}</span>
                            </span>
                            <span className="font-mono-code shrink-0">{job.progress}%</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{ width: `${Math.max(8, job.progress)}%`, background: 'var(--control-on)' }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {manualAgents.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 pt-1 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  <span>{t('独立客户端智能体：', 'Standalone engines:')}</span>
                  {manualAgents.map((ag) => (
                    <button
                      key={ag.id}
                      type="button"
                      onClick={() => ag.homepage && void openExternalUrl(ag.homepage)}
                      className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                    >
                      <AgentMark agentId={ag.id} size={12} />
                      <span>{ag.name}</span>
                      {ag.installed ? (
                        <Check size={10.5} style={{ color: 'var(--success)' }} />
                      ) : (
                        <ExternalLink size={10} />
                      )}
                    </button>
                  ))}
                </div>
              )}

              <label
                className="flex cursor-pointer items-center justify-between gap-3 rounded-[10px] border px-3.5 py-2.5 text-[12px]"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
              >
                <div>
                  <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                    {t('开启智能体空闲时自动更新', 'Enable background auto-updates when idle')}
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t(
                      '后台定期检测新版并在智能体空闲时自动平滑升级，绝不打断正在运行的任务。',
                      'Periodically checks for releases and updates idle managed agents automatically without interrupting active tasks.',
                    )}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={agentSettings.autoUpdateEnabled}
                  onChange={(e) => void onToggleAutoUpdate(e.target.checked)}
                  className="h-4 w-4 accent-[var(--control-on)]"
                />
              </label>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-4">
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-[11px] px-3.5 py-2.5"
                style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)' }}
              >
                <div className="flex items-center gap-2 text-[12.5px]" style={{ color: 'var(--text-primary)' }}>
                  <ShieldCheck size={15} style={{ color: 'var(--success)' }} />
                  <span>
                    {t(
                      '每台执行设备使用自己的项目、Agent 和已启用的工具。',
                      'Each device uses its own projects, agents and enabled tools.',
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose({ dismissed: true })
                    onOpenExtensions()
                  }}
                  className="hs-btn-primary flex h-7.5 items-center gap-1.5 px-3 text-[12px]"
                >
                  <span>{t('打开扩展与 MCP', 'Open Extensions')}</span>
                  <ArrowRight size={12.5} />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="hs-card space-y-2 p-4">
                  <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <Layers size={15} style={{ color: 'var(--send)' }} />
                    <span>{t('选择任务在哪里运行', 'Choose where the task runs')}</span>
                  </div>
                  <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    {t(
                      '在新会话输入框下方选设备，再选这台设备上的项目。留空时使用该设备的默认工作区。项目文件保留在原设备上。',
                      'Choose a device below the composer, then a project on it. Leave the project blank to use its default workspace. Files stay on the selected device.',
                    )}
                  </p>
                </div>

                <div className="hs-card space-y-2 p-4">
                  <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <Shield size={15} style={{ color: 'var(--success)' }} />
                    <span>{t('让 Agent 按任务调用工具', 'Let agents use connected tools')}</span>
                  </div>
                  <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    {t(
                      '在执行设备上启用自媒体等第三方 MCP，可按项目和 Agent 限定范围。新会话自动接入匹配的工具，直接说出任务即可。',
                      'Enable third-party MCP servers on the execution device, optionally scoped by project and agent. New sessions automatically connect matching tools.',
                    )}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* NEW Step 3: Devices & Remote Mesh 1-Click Guided Pairing */}
          {step === 2 && (
            <div className="space-y-3.5">
              <div
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[11px] px-3.5 py-3"
                style={{
                  background: deviceStatus?.enabled ? 'var(--success-tint)' : 'var(--bg-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2 text-[12.5px]" style={{ color: 'var(--text-primary)' }}>
                  <Wifi size={15} style={{ color: deviceStatus?.enabled ? 'var(--success)' : 'var(--text-tertiary)' }} />
                  <span>
                    {deviceStatus?.enabled
                      ? t(
                          `本机互联已开启${deviceStatus.lanAddresses?.[0] ? `（局域网 ${deviceStatus.lanAddresses[0]}）` : ''}，已配对 ${deviceStatus.devices.length} 台设备。`,
                          `Host link enabled${deviceStatus.lanAddresses?.[0] ? ` (LAN ${deviceStatus.lanAddresses[0]})` : ''} · ${deviceStatus.devices.length} paired device(s).`,
                        )
                      : t(
                          '一键开启局域网 / Tailscale 端到端加密直连，立即用 iPhone 扫码遥控电脑或接入 Linux 节点。',
                          'Enable LAN / Tailscale Noise E2E direct link in one click to scan from iPhone or pair Linux nodes.',
                        )}
                  </span>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={deviceQuickBusy}
                    onClick={() => void handleQuickPairDevice()}
                    className="hs-btn-primary flex h-7.5 items-center gap-1.5 px-3 text-[12px]"
                  >
                    {deviceQuickBusy ? <Loader2 size={12} className="animate-spin" /> : <QrCode size={12} />}
                    <span>{quickQr ? t('刷新二维码', 'Refresh QR') : t('一键开启并扫码配对', '1-Click Enable & QR')}</span>
                  </button>
                  {onOpenDevices && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose({ dismissed: true })
                        onOpenDevices()
                      }}
                      className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[12px]"
                    >
                      <span>{t('设备中心', 'Devices Hub')}</span>
                      <ArrowRight size={12} />
                    </button>
                  )}
                </div>
              </div>

              {deviceQuickError && (
                <div className="rounded-[9px] border px-3 py-2 text-[12px]" style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}>
                  {deviceQuickError}
                </div>
              )}

              {quickQr && (
                <div className="hs-card flex flex-wrap items-center gap-4 p-3.5">
                  <img
                    src={quickQr.qr}
                    alt={t('配对二维码', 'Pairing QR code')}
                    className="h-[144px] w-[144px] rounded-[10px] border bg-white p-1.5"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                  <div className="min-w-[200px] flex-1 space-y-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {t('用 iPhone 配套客户端扫码即可秒连', 'Scan with iPhone Companion App')}
                    </div>
                    <p>{t('确保手机与电脑连接在同一 Wi-Fi / Tailscale，扫码后在弹出的 6 位确认码窗口点击「允许」即可完成配对。', 'Stay on the same Wi-Fi/Tailscale, scan the QR code, and approve the matching 6-digit code.')}</p>
                    {quickQr.lanAddress && (
                      <div className="font-mono-code text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                        {t('局域网地址：', 'LAN: ')}
                        {quickQr.lanAddress}
                      </div>
                    )}
                    {quickQr.shortCode && (
                      <div className="font-mono-code text-[16px] font-semibold tracking-[0.12em]" style={{ color: 'var(--text-primary)' }}>
                        {quickQr.shortCode}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="hs-card space-y-1.5 p-3.5">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <Smartphone size={14} style={{ color: 'var(--control-on)' }} />
                    <span>{t('iPhone 随时审批', 'iPhone Remote Control')}</span>
                  </div>
                  <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                    {t('实时查看会话进展、一键审批写入操作并随时下达新任务。', 'Track live sessions, approve writes, and send tasks from your pocket.')}
                  </p>
                </div>

                <div className="hs-card space-y-1.5 p-3.5">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <Monitor size={14} style={{ color: 'var(--success)' }} />
                    <span>{t('多台电脑跨机协同', 'Multi-Computer Mesh')}</span>
                  </div>
                  <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                    {t('在 Windows 与 Mac 之间建立端到端加密连接，本机智能体可直接跨机派发任务。', 'Link Windows & macOS desktops with Noise E2E encryption for cross-host agent tasks.')}
                  </p>
                </div>

                <div className="hs-card space-y-1.5 p-3.5">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    <Server size={14} style={{ color: 'var(--send)' }} />
                    <span>{t('Linux 7×24 + 私有中继', 'Linux 24/7 + Relay')}</span>
                  </div>
                  <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                    {t('在 Linux 服务器上运行 Agent 节点。优先局域网直连，跨网可使用自己的虚拟局域网或自建中继。', 'Run agents on your Linux server. Use a direct LAN connection first, then a private network or self-hosted relay when away.')}
                  </p>
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div>
                <div className="mb-2 text-[12px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  {t('在输入框选择权限，可用选项取决于设备授权和 Agent', 'Available permission modes depend on the device and agent')}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="hs-card p-3">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--success)' }}>
                      <Shield size={13.5} />
                      <span>{t('只读 / 规划模式', 'Read-Only / Plan')}</span>
                    </div>
                    <p className="mt-1 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t('映射到各智能体原生只读/规划档位（如 Claude Plan、Codex Read-only），仅分析不改文件。', 'Maps to each agent’s native plan/read-only mode (Claude Plan, Codex Read-only).')}
                    </p>
                  </div>
                  <div className="hs-card p-3">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--warning)' }}>
                      <Lock size={13.5} />
                      <span>{t('按智能体原生审批', 'Native Approval')}</span>
                    </div>
                    <p className="mt-1 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t('支持 Claude 默认/自动编辑、Codex 工作区写入/Full Auto 等原生权限档位，敏感写入弹窗确认。', 'Maps to Claude Default/Accept Edits, Codex Workspace Write/Full Auto with approval prompts.')}
                    </p>
                  </div>
                  <div className="hs-card p-3">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--send)' }}>
                      <Zap size={13.5} />
                      <span>{t('完全自治模式', 'Full / YOLO Mode')}</span>
                    </div>
                    <p className="mt-1 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {t('映射到原生全自动权限（Bypass / Danger Full Access / YOLO），适合受信任的本地编码工作流。', 'Maps to native full-access modes for trusted local coding workflows.')}
                    </p>
                  </div>
                </div>
              </div>

              <div>
                <div className="mb-2 text-[12px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  {t('选择场景填入草稿，确认后再发送', 'Choose a starter to edit before sending')}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {starterCards.map((card) => {
                    const Icon = card.icon
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => {
                          onClose({ completed: true })
                          onInsertPrompt(card.prompt)
                        }}
                        className="hs-card group flex w-full items-center justify-between gap-3 p-3 text-left transition hover:bg-[var(--bg-hover)]"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
                            style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)' }}
                          >
                            <Icon size={16} />
                          </span>
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                              {card.title}
                            </div>
                            <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                              {card.desc}
                            </div>
                          </div>
                        </div>
                        <ArrowRight
                          size={15}
                          className="shrink-0 transition-transform group-hover:translate-x-0.5"
                          style={{ color: 'var(--text-tertiary)' }}
                        />
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="hs-card space-y-1.5 p-4">
                <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <GitBranch size={15} style={{ color: 'var(--control-on)' }} />
                  <span>{t('在项目旁切换 Git 分支', 'Switch branches next to a project')}</span>
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {t(
                    '在左侧「会话」展开「设备与项目」，点击项目名选中设备和目录。点击分支名可切换或新建分支。右侧面板可查看文件和改动。',
                    'Expand Devices & projects in Sessions. Pick a project to select its device and folder. Click the branch name to switch or create a branch. Inspect files and changes on the right.',
                  )}
                </p>
              </div>

              <div className="hs-card space-y-1.5 p-4">
                <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <FileText size={15} style={{ color: 'var(--send)' }} />
                  <span>{t('预览和共享交付文件', 'Preview and share deliverables')}</span>
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {t(
                    '让 Agent 把演示文稿、表格或报告保存到 exports/，点击回复中的文件即可预览。在「项目」开启共享后，所有配对设备都能查看该目录中的受支持文件。',
                    'Ask the agent to save decks, spreadsheets or reports in exports/. Click a file in its reply to preview it. Sharing in Projects makes supported files in that folder visible to all paired devices.',
                  )}
                </p>
              </div>

              <div className="hs-card space-y-1.5 p-4">
                <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <ArrowLeftRight size={15} style={{ color: 'var(--success)' }} />
                  <span>{t('在设备间收发文件', 'Transfer files between devices')}</span>
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {t(
                    '在左侧「文件互传」选择目标电脑，或选择「本机」再指定接收手机。输入框的「＋」可添加文件、图片或引用收件箱中的文件。',
                    'In Transfers, choose a computer or select This device and a recipient phone. Use + in the composer to attach files, images or items from the inbox.',
                  )}
                </p>
              </div>

              <div className="hs-card space-y-1.5 p-4">
                <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  <Compass size={15} style={{ color: 'var(--text-primary)' }} />
                  <span>{t('切换工具，保留对话', 'Switch tools without leaving chat')}</span>
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {t(
                    `左栏切换会话与项目，右侧工具栏打开文件、预览、浏览器和终端；再点一次图标收起面板，拖动边缘调整宽度。按 ${formatShortcut('mod+k')} 查找指令。`,
                    `Use the left sidebar for sessions and projects, and the right tool rail for files, preview, browser and terminal. Click an icon again to collapse it or drag its edge to resize. Press ${formatShortcut('mod+k')} to find commands.`,
                  )}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-t px-5 py-3"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-subtle)' }}
        >
          <button
            type="button"
            onClick={() => onClose({ dismissed: true })}
            className="text-[12px] transition hover:underline"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {t('跳过引导（不再自动弹出）', 'Skip for now')}
          </button>

          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => goToStep(step - 1)}
                className="hs-btn-surface h-8 px-3 text-[12.5px]"
              >
                {t('上一步', 'Back')}
              </button>
            )}
            {step < TOTAL_STEPS - 1 ? (
              <button
                type="button"
                onClick={() => goToStep(step + 1)}
                className="hs-btn-primary flex h-8 items-center gap-1 px-3.5 text-[12.5px]"
              >
                <span>{t('下一步', 'Next')}</span>
                <ArrowRight size={13} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onClose({ completed: true })}
                className="hs-btn-primary flex h-8 items-center gap-1.5 px-4 text-[12.5px]"
              >
                <Check size={13.5} />
                <span>{t('开始使用', 'Get Started')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
