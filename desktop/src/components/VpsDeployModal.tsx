import {
  Activity,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  KeyRound,
  Loader2,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { pickLocalPath, rpc, subscribeEvents } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type { PeerGrantMode } from '../types'
import { AgentMark } from './AgentMark'

export type VpsDeployRole = 'both' | 'relay' | 'node' | 'agents'

interface LocalSshKey {
  name: string
  path: string
}

interface DeployableAgent {
  id: string
  name: string
  npmPackage: string
  binary: string
}

interface VpsProbeResult {
  ok: boolean
  host: string
  os: string
  arch: string
  cpus: number
  memGb: number | null
  nodeVersion: string | null
  nodeOk: boolean
  hasDocker: boolean
  hasCaddy: boolean
  hasGit: boolean
  installedAgents: string[]
  latencyMs: number
}

export interface VpsDeployJobSnapshot {
  id: string
  role: VpsDeployRole
  host: string
  nodeName: string
  status: 'running' | 'done' | 'error'
  stepIndex: number
  steps: string[]
  logs: string[]
  error: string | null
  result: {
    role: VpsDeployRole
    host: string
    nodeName: string
    relaySaved: boolean
    relayActivated: boolean
    relayUrl: string | null
    relayLatencyMs: number | null
    paired: boolean
    installedAgents: string[]
  } | null
}

const DEFAULT_AGENTS: DeployableAgent[] = [
  { id: 'claude-code', name: 'Claude Code', npmPackage: '@anthropic-ai/claude-code', binary: 'claude' },
  { id: 'codex', name: 'Codex', npmPackage: '@openai/codex', binary: 'codex' },
  { id: 'gemini', name: 'Gemini', npmPackage: '@google/gemini-cli', binary: 'gemini' },
  { id: 'qwen', name: 'Qwen Code', npmPackage: '@qwen-code/qwen-code', binary: 'qwen' },
  { id: 'opencode', name: 'OpenCode', npmPackage: 'opencode-ai', binary: 'opencode' },
]

export function VpsDeployModal({
  open,
  initialRole = 'both',
  onClose,
  onCompleted,
  onToast,
}: {
  open: boolean
  initialRole?: VpsDeployRole
  onClose: () => void
  onCompleted: (role: VpsDeployRole) => Promise<void> | void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}) {
  const { t } = useDesktopI18n()
  const [role, setRole] = useState<VpsDeployRole>(initialRole)
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('root')
  const [authMode, setAuthMode] = useState<'keyfile' | 'agent' | 'keytext' | 'password'>('keyfile')
  const [localKeys, setLocalKeys] = useState<LocalSshKey[]>([])
  const [keyPath, setKeyPath] = useState('')
  const [privateKey, setPrivateKey] = useState('')
  const [password, setPassword] = useState('')

  const [agentsCatalog, setAgentsCatalog] = useState<DeployableAgent[]>(DEFAULT_AGENTS)
  const [selectedAgents, setSelectedAgents] = useState<string[]>(['claude-code', 'codex'])

  const [nodeName, setNodeName] = useState('my-vps')
  const [runtime, setRuntime] = useState<'systemd' | 'docker'>('systemd')
  const [grant, setGrant] = useState<PeerGrantMode>('full')
  const [relayExpose, setRelayExpose] = useState<'auto' | 'ip' | 'domain'>('auto')
  const [relayDomain, setRelayDomain] = useState('')
  const [relayPort, setRelayPort] = useState('18640')
  const [relayName, setRelayName] = useState('')
  const [autoActivateRelay, setAutoActivateRelay] = useState(true)
  const [autoPairNode, setAutoPairNode] = useState(true)
  const [hardenSandbox, setHardenSandbox] = useState(true)
  const [hardenFirewall, setHardenFirewall] = useState(true)
  const [autoInstallCaddy, setAutoInstallCaddy] = useState(true)
  const [lockAllowedHosts, setLockAllowedHosts] = useState(false)
  const [allowedHostsInput, setAllowedHostsInput] = useState('')
  const [localHostId, setLocalHostId] = useState<string | null>(null)

  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<VpsProbeResult | null>(null)
  const [probeError, setProbeError] = useState('')

  const [showScript, setShowScript] = useState(false)
  const [scriptText, setScriptText] = useState('')
  const [scriptLoading, setScriptLoading] = useState(false)

  const [job, setJob] = useState<VpsDeployJobSnapshot | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const logBoxRef = useRef<HTMLDivElement>(null)
  const jobIdRef = useRef<string | null>(null)
  const completedRef = useRef(false)

  // Reset modal view when reopened
  useEffect(() => {
    if (!open) return
    setRole(initialRole)
    setError('')
    setProbeError('')
    setJob(null)
    jobIdRef.current = null
    completedRef.current = false
    void rpc<{ keys: LocalSshKey[]; agents: DeployableAgent[]; localHostId?: string | null }>('vps.localKeys')
      .then((res) => {
        const list = res.keys || []
        setLocalKeys(list)
        if (res.agents?.length) setAgentsCatalog(res.agents)
        if (res.localHostId) {
          setLocalHostId(res.localHostId)
          setAllowedHostsInput((cur) => cur || res.localHostId || '')
        }
        setKeyPath((cur) => cur || list[0]?.path || '')
        if (!list.length) setAuthMode((cur) => (cur === 'keyfile' ? 'password' : cur))
      })
      .catch(() => {})
  }, [open, initialRole])

  // Subscribe to live deploy SSE events
  useEffect(() => {
    if (!open) return
    return subscribeEvents((ev) => {
      if (ev?.channel !== 'vps:deploy' || !ev.job) return
      const snap = ev.job as VpsDeployJobSnapshot
      if (jobIdRef.current && snap.id !== jobIdRef.current) return
      setJob(snap)
      if (snap.status === 'done' && !completedRef.current) {
        completedRef.current = true
        void onCompleted(snap.role)
      }
    }, () => {})
  }, [open, onCompleted])

  // Auto-scroll terminal log
  useEffect(() => {
    const el = logBoxRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [job?.logs.length])

  const buildPayload = useCallback(
    () => ({
      role,
      host: host.trim(),
      port: Number(port) || 22,
      username: username.trim() || 'root',
      authMode,
      keyPath: keyPath.trim(),
      privateKey,
      password,
      nodeName: nodeName.trim(),
      runtime,
      grant,
      relayExpose,
      relayDomain: relayDomain.trim(),
      relayPort: Number(relayPort) || 18640,
      relayName: relayName.trim(),
      autoActivateRelay,
      autoPairNode,
      installAgents: role === 'relay' ? [] : selectedAgents,
      hardenSandbox,
      hardenFirewall,
      autoInstallCaddy,
      allowedHosts: lockAllowedHosts ? allowedHostsInput : '',
    }),
    [
      allowedHostsInput,
      authMode,
      autoActivateRelay,
      autoInstallCaddy,
      autoPairNode,
      grant,
      hardenFirewall,
      hardenSandbox,
      host,
      keyPath,
      lockAllowedHosts,
      nodeName,
      password,
      port,
      privateKey,
      relayDomain,
      relayExpose,
      relayName,
      relayPort,
      role,
      runtime,
      selectedAgents,
      username,
    ],
  )

  // Refresh script preview when toggled open
  useEffect(() => {
    if (!open || !showScript) return
    let live = true
    setScriptLoading(true)
    const previewParams = {
      ...buildPayload(),
      host: host.trim() || 'your-vps-ip',
      authMode: 'agent',
      relayDomain: relayDomain.trim() || 'https://relay.yourdomain.com',
    }
    void rpc<{ script: string }>('vps.previewScript', previewParams)
      .then((res) => {
        if (live) setScriptText(res.script || '')
      })
      .catch((err) => {
        if (live) setScriptText(`# ${err instanceof Error ? err.message : String(err)}`)
      })
      .finally(() => {
        if (live) setScriptLoading(false)
      })
    return () => {
      live = false
    }
  }, [open, showScript, buildPayload, host, relayDomain])

  if (!open) return null

  const parseHostInput = (raw: string) => {
    const trimmed = raw.trim()
    const sshCmd = trimmed.match(/^ssh\s+(?:.*?-p\s*(\d+)\s+)?([a-zA-Z0-9._-]+)@([a-zA-Z0-9._:-]+)/)
    if (sshCmd) {
      if (sshCmd[1]) setPort(sshCmd[1])
      setUsername(sshCmd[2])
      setHost(sshCmd[3])
      return
    }
    const userHost = trimmed.match(/^([a-zA-Z0-9._-]+)@([a-zA-Z0-9.-]+)(?::(\d+))?$/)
    if (userHost) {
      setUsername(userHost[1])
      setHost(userHost[2])
      if (userHost[3]) setPort(userHost[3])
      return
    }
    setHost(raw)
  }

  const toggleAgent = (id: string) => {
    setSelectedAgents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleProbe = async () => {
    setProbeError('')
    setProbe(null)
    setProbing(true)
    try {
      const res = await rpc<VpsProbeResult>('vps.probe', buildPayload())
      setProbe(res)
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing(false)
    }
  }

  const handleStartDeploy = async () => {
    setError('')
    setStarting(true)
    try {
      const res = await rpc<{ jobId: string; job: VpsDeployJobSnapshot }>('vps.deploy', buildPayload())
      jobIdRef.current = res.jobId
      setJob(res.job)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(false)
    }
  }

  const handleCancelOrClose = async () => {
    if (job?.status === 'running') {
      await rpc('vps.cancel', { jobId: job.id }).catch(() => {})
      return
    }
    onClose()
  }

  const includeRelay = role === 'relay' || role === 'both'
  const includeNode = role === 'node' || role === 'both'
  const includeAgents = role === 'both' || role === 'node' || role === 'agents'

  const roles: Array<{ id: VpsDeployRole; title: string; badge?: string; desc: string }> = [
    {
      id: 'both',
      title: t('一机两用（节点 + 中继）', 'All-in-One (Node + Relay)'),
      badge: t('推荐', 'Recommended'),
      desc: t('同一台 VPS 同时运行远程 Agent 节点、私有中继与 AI 工具。', 'Run remote agent node, private relay, and AI CLIs on one VPS.'),
    },
    {
      id: 'relay',
      title: t('仅私有中继服务器', 'Private Relay Only'),
      desc: t('轻量零知识密文转发服务，让手机与跨网电脑随时互连。', 'Lightweight zero-knowledge relay for cross-network access.'),
    },
    {
      id: 'node',
      title: t('仅远程 VPS 节点', 'Remote VPS Node Only'),
      desc: t('7×24 运行远程会话、项目与 Bot，装完自动连上，只由你控制它。', '24/7 headless Linux node. Connects by itself; only you control it.'),
    },
    {
      id: 'agents',
      title: t('仅给 VPS 一键装 AI', 'Install AI CLIs Only'),
      desc: t('在已有 VPS 上一键安装 Claude Code / Codex / Gemini 等 CLI。', 'One-click install Claude Code, Codex, Gemini, Qwen, or OpenCode.'),
    },
  ]

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-[2px]"
      style={{ background: 'rgba(0, 0, 0, 0.36)' }}
      onClick={() => {
        if (job?.status !== 'running') onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('SSH 一键部署 VPS', 'SSH One-Click VPS Deploy')}
        className="flex max-h-[90vh] w-full max-w-[680px] flex-col overflow-hidden rounded-[16px] border"
        style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-default)', boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center gap-2">
            <span className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}>
              SSH {t('一键部署', '1-Click Deploy')}
            </span>
            <h2 className="text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('Linux VPS / 中继 / AI 一键安装', 'Linux VPS / Relay / AI Installer')}
            </h2>
          </div>
          <button
            type="button"
            disabled={job?.status === 'running'}
            onClick={onClose}
            aria-label={t('关闭', 'Close')}
            className="hs-icon-btn !h-7 !w-7 disabled:opacity-40"
          >
            <X size={14} />
          </button>
        </div>

        {/* Body */}
        {!job ? (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
            {/* 1. Role picker */}
            <div>
              <div className="mb-2 text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                {t('1. 选择部署目标', '1. Choose Deployment Target')}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup">
                {roles.map((r) => {
                  const selected = role === r.id
                  return (
                    <button
                      key={r.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setRole(r.id)}
                      className="rounded-[11px] border p-3 text-left transition hover:bg-[var(--bg-hover)]"
                      style={{
                        borderColor: selected ? 'var(--fox)' : 'var(--border-default)',
                        background: selected ? 'var(--fox-soft)' : 'var(--bg-card)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-1.5 text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        <span>{r.title}</span>
                        {r.badge && (
                          <span className="rounded-full px-1.5 py-0.2 text-[9.5px] font-semibold" style={{ background: 'var(--fox)', color: '#fff' }}>
                            {r.badge}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-[11.5px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                        {r.desc}
                      </p>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* 2. SSH Connection */}
            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                <span className="font-semibold uppercase tracking-wide">{t('2. SSH 连接信息', '2. SSH Connection')}</span>
                <span>{t('可直接粘贴 ssh -p 22 root@ip 自动拆分', 'Paste "ssh -p 22 root@ip" to auto-fill')}</span>
              </div>

              <div className="grid grid-cols-12 gap-2.5">
                <div className="col-span-12 sm:col-span-6">
                  <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('服务器 IP / 域名', 'Host IP / Domain')}
                  </label>
                  <input
                    value={host}
                    onChange={(e) => parseHostInput(e.target.value)}
                    placeholder="43.132.x.x"
                    spellCheck={false}
                    className="hs-input font-mono-code h-8.5 w-full px-2.5 text-[12px]"
                  />
                </div>
                <div className="col-span-5 sm:col-span-3">
                  <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('端口', 'Port')}
                  </label>
                  <input
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    placeholder="22"
                    className="hs-input font-mono-code h-8.5 w-full px-2.5 text-[12px]"
                  />
                </div>
                <div className="col-span-7 sm:col-span-3">
                  <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {t('登录用户', 'Username')}
                  </label>
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="root"
                    spellCheck={false}
                    className="hs-input font-mono-code h-8.5 w-full px-2.5 text-[12px]"
                  />
                </div>

                <div className="col-span-12">
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1">
                    <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      {t('认证方式（凭证仅本次内存使用，绝不落盘明文）', 'Auth (ephemeral in memory, never saved to disk)')}
                    </span>
                  </div>
                  <div className="hs-seg inline-flex flex-wrap">
                    {([
                      ['keyfile', t('本机 SSH 密钥', 'Local Key')],
                      ['agent', 'SSH Agent'],
                      ['keytext', t('粘贴私钥', 'Paste Key')],
                      ['password', t('SSH 密码', 'Password')],
                    ] as const).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setAuthMode(mode)}
                        className={`hs-seg-btn !h-[24px] !px-2.5 !text-[11.5px] ${authMode === mode ? 'hs-seg-btn-active' : ''}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {authMode === 'keyfile' && (
                  <div className="col-span-12">
                    <div className="flex items-center gap-1.5">
                      {localKeys.length > 0 ? (
                        <select
                          value={keyPath}
                          onChange={(e) => setKeyPath(e.target.value)}
                          className="hs-input font-mono-code h-8.5 min-w-0 flex-1 px-2.5 text-[12px]"
                        >
                          {localKeys.map((k) => (
                            <option key={k.path} value={k.path}>
                              {k.path}
                            </option>
                          ))}
                          {keyPath && !localKeys.some((k) => k.path === keyPath) && <option value={keyPath}>{keyPath}</option>}
                        </select>
                      ) : (
                        <input
                          value={keyPath}
                          onChange={(e) => setKeyPath(e.target.value)}
                          placeholder="~/.ssh/id_ed25519"
                          spellCheck={false}
                          className="hs-input font-mono-code h-8.5 min-w-0 flex-1 px-2.5 text-[12px]"
                        />
                      )}
                      <button
                        type="button"
                        onClick={async () => {
                          const picked = await pickLocalPath({ mode: 'file' }).catch(() => null)
                          const p = Array.isArray(picked) ? picked[0] : picked
                          if (p) setKeyPath(p)
                        }}
                        className="hs-btn-surface inline-flex h-8.5 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
                      >
                        <FolderOpen size={12.5} />
                        <span>{t('选择文件', 'Browse')}</span>
                      </button>
                    </div>
                  </div>
                )}

                {authMode === 'keytext' && (
                  <div className="col-span-12">
                    <textarea
                      value={privateKey}
                      onChange={(e) => setPrivateKey(e.target.value)}
                      rows={3}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      spellCheck={false}
                      className="hs-input font-mono-code w-full p-2 text-[11.5px]"
                    />
                  </div>
                )}

                {authMode === 'password' && (
                  <div className="col-span-12">
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={t('输入 VPS SSH 登录密码（仅本次部署使用）', 'Enter VPS SSH password (one-time use)')}
                      autoComplete="off"
                      className="hs-input h-8.5 w-full px-2.5 text-[12px]"
                    />
                  </div>
                )}
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={!host.trim() || probing}
                  onClick={() => void handleProbe()}
                  className="hs-btn-surface inline-flex h-7.5 items-center gap-1.5 px-2.5 text-[11.5px] disabled:opacity-45"
                >
                  {probing ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
                  <span>{probing ? t('正在测试 SSH…', 'Testing SSH…') : t('测试 SSH 连接与环境', 'Test SSH & Environment')}</span>
                </button>
                <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {t('自动检测系统、内存、Node 与已装 AI', 'Checks OS, RAM, Node & installed AIs')}
                </span>
              </div>

              {probe && (
                <div
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[9px] border px-3 py-2 text-[11.5px]"
                  style={{ background: 'var(--success-soft)', borderColor: 'rgba(21,128,61,0.25)', color: 'var(--success)' }}
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 size={13} />
                    {probe.os} ({probe.arch}) · {probe.cpus}C {probe.memGb ? `${probe.memGb}GB` : ''} ·{' '}
                    {probe.nodeOk
                      ? `Node ${probe.nodeVersion}`
                      : probe.nodeVersion
                        ? `Node ${probe.nodeVersion} (${t('将自动升级至 v24', 'will upgrade to v24')})`
                        : t('未装 Node（将自动安装 v24）', 'Node missing (will auto-install v24)')}
                  </span>
                  <span className="tabular font-mono-code text-[11px]">{probe.latencyMs} ms</span>
                </div>
              )}
              {probeError && (
                <div
                  role="alert"
                  className="mt-2 rounded-[9px] border px-3 py-2 text-[11.5px]"
                  style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
                >
                  {probeError}
                </div>
              )}
            </div>

            {/* 3. AI Agents One-Click Install */}
            {includeAgents && (
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                    <Bot size={13} style={{ color: 'var(--fox)' }} />
                    <span>{t('3. AI 智能体一键安装（可选）', '3. One-Click AI CLI Install (Optional)')}</span>
                  </span>
                  <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {t(`已选 ${selectedAgents.length} 个`, `${selectedAgents.length} selected`)}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {agentsCatalog.map((a) => {
                    const checked = selectedAgents.includes(a.id)
                    const already = probe?.installedAgents.includes(a.id)
                    return (
                      <button
                        key={a.id}
                        type="button"
                        aria-pressed={checked}
                        onClick={() => toggleAgent(a.id)}
                        className="flex items-center gap-2 rounded-[10px] border px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                        style={{
                          borderColor: checked ? 'var(--fox)' : 'var(--border-default)',
                          background: checked ? 'var(--fox-soft)' : 'var(--bg-card)',
                        }}
                      >
                        <AgentMark agentId={a.id} size={16} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1 text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                            <span className="truncate">{a.name}</span>
                            {already && (
                              <span className="rounded px-1 text-[9.5px]" style={{ background: 'var(--success-soft)', color: 'var(--success)' }}>
                                {t('已有', 'Found')}
                              </span>
                            )}
                          </div>
                          <div className="font-mono-code truncate text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                            {a.npmPackage}
                          </div>
                        </div>
                        <span
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border"
                          style={
                            checked
                              ? { background: 'var(--fox)', borderColor: 'var(--fox)', color: '#fff' }
                              : { borderColor: 'var(--border-strong)' }
                          }
                        >
                          {checked && <Check size={10.5} strokeWidth={2.8} />}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* 4. Service & Relay Configuration */}
            {(includeRelay || includeNode) && (
              <div>
                <div className="mb-2 text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
                  {includeAgents ? t('4. 服务与接入配置', '4. Service & Connection Settings') : t('3. 中继服务配置', '3. Relay Settings')}
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {includeNode && (
                    <>
                      <div>
                        <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                          {t('VPS 节点名称', 'Node Name')}
                        </label>
                        <input
                          value={nodeName}
                          onChange={(e) => setNodeName(e.target.value)}
                          placeholder="my-vps"
                          className="hs-input h-8.5 w-full px-2.5 text-[12px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                          {t('部署方式', 'Runtime')}
                        </label>
                        <select
                          value={runtime}
                          onChange={(e) => setRuntime(e.target.value as 'systemd' | 'docker')}
                          className="hs-input h-8.5 w-full px-2.5 text-[12px]"
                        >
                          <option value="systemd">{t('systemd 原生服务（推荐）', 'systemd native service (Recommended)')}</option>
                          <option value="docker">Docker Compose</option>
                        </select>
                      </div>
                      <div>
                        <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                          {t('默认授权级别', 'Default Permission')}
                        </label>
                        <select
                          value={grant}
                          onChange={(e) => setGrant(e.target.value as PeerGrantMode)}
                          className="hs-input h-8.5 w-full px-2.5 text-[12px]"
                        >
                          <option value="full">{t('完全访问（个人测试 VPS 推荐）', 'Full Access')}</option>
                          <option value="confirm_writes">{t('写入确认', 'Confirm Writes')}</option>
                          <option value="readonly">{t('只读', 'Read-only')}</option>
                        </select>
                      </div>
                    </>
                  )}

                  {includeRelay && (
                    <>
                      <div>
                        <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                          {t('中继访问方式', 'Relay Exposure')}
                        </label>
                        <select
                          value={relayExpose}
                          onChange={(e) => setRelayExpose(e.target.value as 'auto' | 'ip' | 'domain')}
                          className="hs-input h-8.5 w-full px-2.5 text-[12px]"
                        >
                          <option value="auto">{t('自动 HTTPS（推荐，不用域名）', 'Automatic HTTPS (recommended, no domain needed)')}</option>
                          <option value="domain">{t('绑定域名 + HTTPS (Caddy 反代)', 'Custom Domain + HTTPS (Caddy)')}</option>
                          <option value="ip">{t('IP + 端口（仅局域网服务器）', 'IP + port (local network servers only)')}</option>
                        </select>
                      </div>
                      {relayExpose === 'domain' ? (
                        <div>
                          <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                            {t('中继公开域名', 'Relay Public Origin')}
                          </label>
                          <input
                            value={relayDomain}
                            onChange={(e) => setRelayDomain(e.target.value)}
                            placeholder="https://relay.yourdomain.com"
                            spellCheck={false}
                            className="hs-input font-mono-code h-8.5 w-full px-2.5 text-[12px]"
                          />
                        </div>
                      ) : (
                        <div>
                          <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                            {t('中继监听端口', 'Relay Port')}
                          </label>
                          <input
                            value={relayPort}
                            onChange={(e) => setRelayPort(e.target.value)}
                            placeholder="18640"
                            className="hs-input font-mono-code h-8.5 w-full px-2.5 text-[12px]"
                          />
                        </div>
                      )}
                      {role === 'relay' && (
                        <div>
                          <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                            {t('中继显示名称（可选）', 'Relay Display Name (Optional)')}
                          </label>
                          <input
                            value={relayName}
                            onChange={(e) => setRelayName(e.target.value)}
                            placeholder={t('例如：香港测试 VPS 中继', 'e.g. HK Test VPS Relay')}
                            className="hs-input h-8.5 w-full px-2.5 text-[12px]"
                          />
                        </div>
                      )}
                    </>
                  )}

                  <div className="space-y-1.5 sm:col-span-2">
                    {includeRelay && (
                      <label className="flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        <input
                          type="checkbox"
                          checked={autoActivateRelay}
                          onChange={(e) => setAutoActivateRelay(e.target.checked)}
                          className="accent-[var(--fox)]"
                        />
                        <span>{t('部署完成后自动加入中继列表', 'Add it to the relay list automatically')}</span>
                      </label>
                    )}
                    {includeNode && (
                      <label className="flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        <input
                          type="checkbox"
                          checked={autoPairNode}
                          onChange={(e) => setAutoPairNode(e.target.checked)}
                          className="accent-[var(--fox)]"
                        />
                        <span>{t('部署完成后通过同通道自动加密配对（跳过手工 6 位确认码）', 'Auto-pair over SSH (skip manual 6-digit PIN)')}</span>
                      </label>
                    )}
                  </div>

                  {/* Built-in Security Hardening Pipeline */}
                  <div
                    className="space-y-2 rounded-[11px] border p-3 sm:col-span-2"
                    style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      <ShieldCheck size={14} style={{ color: 'var(--success)' }} />
                      <span>{t('安全加固流程（默认自动执行）', 'Built-in Security Hardening')}</span>
                    </div>
                    <div className="space-y-1.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                      {role === 'relay' && (
                        <label className="flex cursor-pointer items-start gap-2">
                          <input
                            type="checkbox"
                            checked={hardenSandbox}
                            onChange={(e) => setHardenSandbox(e.target.checked)}
                            className="mt-0.5 accent-[var(--success)]"
                          />
                          <span>
                            {t(
                              '独立非 root 账号（hsocial-relay）+ systemd 严格只读沙盒（禁提权、禁访问 /home、512MB 内存上限）',
                              'Dedicated non-root user (hsocial-relay) + strict systemd sandbox (read-only FS, 512MB RAM cap)',
                            )}
                          </span>
                        </label>
                      )}
                      {includeRelay && relayExpose !== 'ip' && (
                        <label className="flex cursor-pointer items-start gap-2">
                          <input
                            type="checkbox"
                            checked={autoInstallCaddy}
                            onChange={(e) => setAutoInstallCaddy(e.target.checked)}
                            className="mt-0.5 accent-[var(--success)]"
                          />
                          <span>
                            {t(
                              '自动配置 Caddy HTTPS 反代（仅监听 127.0.0.1、只放行 /v1* 最小路径、屏蔽 /healthz；若已有 Nginx 则自动跳过不冲突）',
                              'Auto-install Caddy HTTPS reverse proxy (127.0.0.1 only, /v1* allowlist, hide /healthz; skips if Nginx owns 443)',
                            )}
                          </span>
                        </label>
                      )}
                      <label className="flex cursor-pointer items-start gap-2">
                        <input
                          type="checkbox"
                          checked={hardenFirewall}
                          onChange={(e) => setHardenFirewall(e.target.checked)}
                          className="mt-0.5 accent-[var(--success)]"
                        />
                        <span>
                          {t(
                            'UFW 防火墙最小端口放行（先强制放行当前 SSH 端口防锁死，再仅放行必要服务端口）',
                            'UFW minimal port firewall (allows current SSH port first to prevent lockout, then only required service ports)',
                          )}
                        </span>
                      </label>
                      {includeRelay && (
                        <div className="space-y-1.5">
                          <label className="flex cursor-pointer items-start gap-2">
                            <input
                              type="checkbox"
                              checked={lockAllowedHosts}
                              onChange={(e) => setLockAllowedHosts(e.target.checked)}
                              className="mt-0.5 accent-[var(--success)]"
                            />
                            <span>
                              {t(
                                '锁定设备白名单（RELAY_ALLOWED_HOSTS）：仅允许指定 hostId 主机注册，防止密钥外泄后被他人蹭用',
                                'Lock host allowlist (RELAY_ALLOWED_HOSTS): only listed hostIds may register',
                              )}
                            </span>
                          </label>
                          {lockAllowedHosts && (
                            <input
                              value={allowedHostsInput}
                              onChange={(e) => setAllowedHostsInput(e.target.value)}
                              placeholder={localHostId || t('多个 26 位 hostId 用逗号分隔', 'Comma-separated 26-char hostIds')}
                              spellCheck={false}
                              className="hs-input font-mono-code h-8 w-full px-2.5 text-[11.5px]"
                            />
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Script preview accordion */}
            <div>
              <button
                type="button"
                onClick={() => setShowScript((v) => !v)}
                className="inline-flex items-center gap-1 text-[12px] font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                {showScript ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{t('查看将要执行的安装脚本（透明可审计，支持复制手动跑）', 'Preview installation script (auditable & copyable)')}</span>
              </button>
              {showScript && (
                <div className="mt-2 space-y-1.5">
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(scriptText).catch(() => {})
                        onToast('success', t('已复制安装脚本', 'Copied installation script'))
                      }}
                      className="hs-btn-surface inline-flex h-6.5 items-center gap-1 px-2 text-[11px]"
                    >
                      <Copy size={11} />
                      <span>{t('复制脚本', 'Copy')}</span>
                    </button>
                  </div>
                  <pre
                    className="font-mono-code max-h-[200px] overflow-auto rounded-[10px] border p-2.5 text-[11px] leading-relaxed"
                    style={{ background: 'var(--bg-code-block)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  >
                    {scriptLoading ? t('正在生成脚本…', 'Generating script…') : scriptText}
                  </pre>
                </div>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-[9px] border px-3 py-2 text-[12px]"
                style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                {error}
              </div>
            )}
          </div>
        ) : (
          /* Live Execution Stepper & Log View */
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
            <div className="space-y-1.5">
              {job.steps.map((label, i) => {
                const done = i < job.stepIndex || job.status === 'done'
                const active = job.status === 'running' && i === job.stepIndex
                return (
                  <div
                    key={label}
                    className="flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-[12px]"
                    style={{
                      background: active ? 'var(--fox-soft)' : 'var(--bg-card-soft)',
                      color: done ? 'var(--success)' : active ? 'var(--fox-ink)' : 'var(--text-tertiary)',
                      fontWeight: active || done ? 600 : 400,
                    }}
                  >
                    {done ? (
                      <CheckCircle2 size={13.5} className="shrink-0" />
                    ) : active ? (
                      <Loader2 size={13.5} className="shrink-0 animate-spin" />
                    ) : (
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-current opacity-50" />
                    )}
                    <span>{label}</span>
                  </div>
                )
              })}
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                <span className="flex items-center gap-1 font-medium">
                  <Terminal size={12} />
                  <span>{t('实时 SSH 部署日志（已自动脱敏）', 'Live SSH deploy logs (redacted)')}</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(job.logs.join('\n')).catch(() => {})
                    onToast('success', t('已复制日志', 'Copied logs'))
                  }}
                  className="text-[11px] hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  {t('复制日志', 'Copy')}
                </button>
              </div>
              <div
                ref={logBoxRef}
                className="font-mono-code max-h-[220px] overflow-y-auto rounded-[10px] bg-[#121216] p-3 text-[11px] leading-relaxed text-[#d4d4dc] whitespace-pre-wrap break-all"
              >
                {job.logs.length ? job.logs.join('\n') : t('正在建立 SSH 连接…', 'Connecting via SSH…')}
              </div>
            </div>

            {job.status === 'done' && job.result && (
              <div
                className="space-y-1.5 rounded-[10px] border p-3 text-[12px]"
                style={{ background: 'var(--success-soft)', borderColor: 'rgba(21,128,61,0.25)', color: 'var(--text-primary)' }}
              >
                <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--success)' }}>
                  <CheckCircle2 size={14} />
                  <span>{t('一键部署完成', 'Deployment complete')}</span>
                </div>
                {job.result.relayUrl && (
                  <div>
                    {t('私有中继：', 'Relay: ')}
                    <code className="font-mono-code">{job.result.relayUrl}</code>
                    {job.result.relayLatencyMs != null ? ` (${job.result.relayLatencyMs} ms)` : ''}
                    {job.result.relayActivated ? ` · ${t('已启用', 'Active')}` : ''}
                  </div>
                )}
                {job.result.paired && (
                  <div>
                    {t(`远程节点「${job.result.nodeName}」已完成双向配对并接入。`, `Remote node "${job.result.nodeName}" paired & connected.`)}
                  </div>
                )}
                {job.result.installedAgents.length > 0 && (
                  <div>
                    {t('已安装 AI CLI：', 'Installed AI CLIs: ')}
                    <span className="font-mono-code">{job.result.installedAgents.join(', ')}</span>
                  </div>
                )}
              </div>
            )}

            {job.status === 'error' && job.error && (
              <div
                role="alert"
                className="rounded-[10px] border p-3 text-[12px]"
                style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                {job.error}
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
        >
          <span className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            <KeyRound size={11.5} />
            <span>{t('全程本机 OpenSSH 直连，凭证不上传任何第三方', 'Direct local OpenSSH; credentials stay on this Mac')}</span>
          </span>
          <div className="flex items-center gap-2">
            {job?.status === 'error' && (
              <button
                type="button"
                onClick={() => {
                  setJob(null)
                  jobIdRef.current = null
                }}
                className="hs-btn-surface h-8 px-3 text-[12px]"
              >
                {t('返回修改参数', 'Edit & Retry')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCancelOrClose()}
              className="hs-btn-surface h-8 px-3 text-[12px]"
            >
              {job?.status === 'running' ? t('中止部署', 'Abort') : job ? t('关闭', 'Close') : t('取消', 'Cancel')}
            </button>
            {!job && (
              <button
                type="button"
                disabled={starting || !host.trim()}
                onClick={() => void handleStartDeploy()}
                className="inline-flex h-8 items-center gap-1.5 rounded-[9px] px-3.5 text-[12px] font-medium text-white transition hover:opacity-92 disabled:opacity-45"
                style={{ background: 'var(--fox)' }}
              >
                {starting ? <Loader2 size={12.5} className="animate-spin" /> : <Sparkles size={12.5} />}
                <span>{t('一键 SSH 部署并接入', 'Deploy & Connect via SSH')}</span>
              </button>
            )}
            {job?.status === 'done' && (
              <button type="button" onClick={onClose} className="hs-btn-primary h-8 px-3.5 text-[12px]">
                {t('完成并查看', 'Done')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
