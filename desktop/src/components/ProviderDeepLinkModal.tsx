import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Link2,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BridgeError, openExternalUrl, rpc, type DeepLinkPreview } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type { RemotePeerSummary } from '../types'
import { AgentMark } from './AgentMark'
import { AGENT_LABELS, PROVIDER_AGENTS, buildRedactedPreview } from './settings/ProvidersPage'

type ClaudeModels = { sonnet: string; opus: string; haiku: string }
type Models = string | ClaudeModels
type Protocol = 'anthropic' | 'openai'
type TestResult = {
  base?: string
  status: 'ok' | 'auth' | 'reachable' | 'error' | 'unreachable'
  code?: number
  ms: number
  models: string[]
}

const ROLES = ['sonnet', 'opus', 'haiku'] as const
const isMapped = (m: Models): m is ClaudeModels => typeof m === 'object'

const AGENT_CONFIG_FILES: Record<string, string> = {
  'claude-code': '~/.claude/settings.json',
  codex: '~/.codex/config.toml',
  kimi: '~/.kimi-code/config.toml',
  gemini: '~/.gemini/.env + settings.json',
  qwen: '~/.qwen/settings.json',
  opencode: '~/.config/opencode/opencode.json',
}

function normalizeModelsForAgent(agentId: string, current: Models): Models {
  if (agentId === 'claude-code') {
    if (isMapped(current)) return current
    const s = current.trim()
    return { sonnet: s, opus: s, haiku: s }
  }
  if (!isMapped(current)) return current
  return current.sonnet || current.opus || current.haiku || ''
}

function parseOrigin(url: string): { origin: string; protocol: string } | null {
  try {
    const u = new URL(url.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return { origin: u.origin, protocol: u.protocol }
  } catch {
    return null
  }
}

interface Props {
  preview: DeepLinkPreview | null
  initialHostId?: string
  queueCount?: number
  peers: RemotePeerSummary[]
  onClose: () => void
  onCommitted: (info: { agentId: string; hostId: string; hostName: string; name: string; applied: boolean }) => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

export function ProviderDeepLinkModal({
  preview,
  initialHostId = 'local',
  queueCount = 0,
  peers,
  onClose,
  onCommitted,
  onToast,
}: Props) {
  const { t } = useDesktopI18n()
  const eligiblePeers = useMemo(
    () => peers.filter((p) => p.online && !p.revoked && p.grant === 'full'),
    [peers],
  )
  const peersRef = useRef(peers)
  peersRef.current = peers

  const [hostId, setHostId] = useState('local')
  const [pinnedRemoteNames, setPinnedRemoteNames] = useState<Record<string, string>>({})
  const [agentId, setAgentId] = useState(preview?.agentId || 'claude-code')
  const [name, setName] = useState(preview?.name || '')
  const [note, setNote] = useState(preview?.note || '')
  const [base, setBase] = useState(preview?.base || '')
  const [protocol, setProtocol] = useState<Protocol>(preview?.protocol || 'openai')
  const [models, setModels] = useState<Models>(preview?.models ?? '')
  const [replaceId, setReplaceId] = useState<string>('')
  const [confirmAltOrigin, setConfirmAltOrigin] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const [busy, setBusy] = useState<'' | 'test' | 'save' | 'connect' | 'apply'>('')
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [probedModels, setProbedModels] = useState<string[]>([])
  const [commitError, setCommitError] = useState('')
  const [canBypassProbe, setCanBypassProbe] = useState(false)

  // Initialize form state strictly ONCE per ticketId so peer heartbeat updates NEVER overwrite
  // user edits, clear busy state, or silently fall back a remote target to local.
  const ticketId = preview?.ticketId ?? ''
  useEffect(() => {
    if (!preview) return
    const currentPeers = peersRef.current
    const initialPeer = initialHostId !== 'local' ? currentPeers.find((p) => p.hostId === initialHostId) : null
    setHostId(initialHostId || 'local')
    setPinnedRemoteNames(initialPeer ? { [initialPeer.hostId]: initialPeer.name } : {})
    setAgentId(preview.agentId)
    setName(preview.name)
    setNote(preview.note)
    setBase(preview.base)
    setProtocol(preview.protocol || 'openai')
    setModels(preview.models)
    // Never auto-select overwriting an actively used card so "Save card only" stays safe by default.
    setReplaceId(preview.duplicate && !preview.duplicate.active ? preview.duplicate.id : '')
    setConfirmAltOrigin(false)
    setShowPreview(false)
    setBusy('')
    setTestResult(null)
    setProbedModels([])
    setCommitError('')
    setCanBypassProbe(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticketId])

  // Clear stale probe state whenever any key target/endpoint parameter changes.
  const probeIdentity = `${ticketId}|${hostId}|${agentId}|${base.trim()}|${agentId === 'kimi' ? protocol : ''}`
  const prevProbeIdentityRef = useRef(probeIdentity)
  useEffect(() => {
    if (prevProbeIdentityRef.current === probeIdentity) return
    prevProbeIdentityRef.current = probeIdentity
    setTestResult(null)
    setProbedModels([])
    setCommitError('')
    setCanBypassProbe(false)
  }, [probeIdentity])

  // Reset cross-origin confirmation whenever the chosen endpoint's origin changes.
  const activeEndpointInfo = useMemo(() => parseOrigin(base), [base])
  const primaryOrigin = preview?.sourceOrigin || parseOrigin(preview?.base || '')?.origin || ''
  const isCrossOriginAlt = Boolean(activeEndpointInfo && primaryOrigin && activeEndpointInfo.origin !== primaryOrigin)
  const activeOriginKey = activeEndpointInfo?.origin || ''
  useEffect(() => {
    setConfirmAltOrigin(false)
  }, [activeOriginKey, ticketId])

  const handleCancel = useCallback(() => {
    if (busy || !preview) return
    void rpc('providers.discardDeepLink', { ticketId: preview.ticketId }).catch(() => {})
    onClose()
  }, [busy, preview, onClose])

  useEffect(() => {
    if (!preview) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault()
        handleCancel()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview, busy, handleCancel])

  if (!preview) return null

  const allEndpoints = [preview.base, ...preview.alternateEndpoints]
  const selectedEligiblePeer = hostId === 'local' ? null : eligiblePeers.find((p) => p.hostId === hostId) ?? null
  const knownPeer = hostId === 'local' ? null : peers.find((p) => p.hostId === hostId) ?? null
  const remoteTargetUnavailable = hostId !== 'local' && !selectedEligiblePeer
  const hostName =
    hostId === 'local'
      ? t('本机', 'This device')
      : selectedEligiblePeer?.name || knownPeer?.name || pinnedRemoteNames[hostId] || hostId

  const canReplace = hostId === 'local' && agentId === preview.agentId
  const replaceTarget = canReplace
    ? (preview.duplicate?.id === replaceId ? preview.duplicate : preview.existingByHost?.id === replaceId ? preview.existingByHost : null)
    : null
  const overwritingActiveCard = Boolean(replaceTarget?.active)

  const targetConfigFile =
    hostId === 'local' && agentId === preview.agentId
      ? (agentId === 'gemini' ? '~/.gemini/.env + settings.json' : preview.file)
      : AGENT_CONFIG_FILES[agentId] || '~/.hsocial/providers'
  const showDeviceSelect = eligiblePeers.length > 0 || hostId !== 'local'
  const isPlaintextHttp = activeEndpointInfo?.protocol === 'http:'
  const crossOriginBlocked = isCrossOriginAlt && !confirmAltOrigin
  const actionsDisabled = Boolean(busy) || remoteTargetUnavailable || crossOriginBlocked

  const redactedPreview = buildRedactedPreview(agentId, {
    name: name.trim() || preview.name,
    base: base.trim() || preview.base,
    keyTail: preview.keyTail,
    models,
    protocol: agentId === 'kimi' ? protocol : undefined,
    keyField: agentId === 'claude-code' ? preview.keyField : undefined,
  })

  const handleAgentChange = (nextAgent: string) => {
    setAgentId(nextAgent)
    setModels((cur) => normalizeModelsForAgent(nextAgent, cur))
    if (nextAgent !== preview.agentId) setReplaceId('')
    else if (preview.duplicate && !preview.duplicate.active) setReplaceId(preview.duplicate.id)
    else setReplaceId('')
  }

  const handleHostChange = (nextHostId: string) => {
    setHostId(nextHostId)
    if (nextHostId !== 'local') {
      const peer = peers.find((p) => p.hostId === nextHostId)
      if (peer) setPinnedRemoteNames((prev) => ({ ...prev, [peer.hostId]: peer.name }))
      setReplaceId('')
    }
  }

  const handleTest = async () => {
    if (actionsDisabled) return
    setBusy('test')
    setCommitError('')
    try {
      const res = await rpc<TestResult>('providers.testDeepLink', {
        ticketId: preview.ticketId,
        hostId,
        agentId,
        base: base.trim(),
        protocol: agentId === 'kimi' ? protocol : undefined,
        confirmAlternateOrigin: confirmAltOrigin,
      })
      setTestResult(res)
      if (res.base && res.base !== base.trim()) {
        // Keep testResult aligned after auto-discovered /v1 path adjustment.
        prevProbeIdentityRef.current = `${ticketId}|${hostId}|${agentId}|${res.base}|${agentId === 'kimi' ? protocol : ''}`
        setBase(res.base)
      }
      if (Array.isArray(res.models) && res.models.length) {
        setProbedModels(res.models)
        if (!isMapped(models) && !models.trim()) {
          setModels(res.models[0])
        }
      }
      if (res.status === 'ok') {
        onToast(
          'success',
          t(`${name || preview.name} 连接正常`, `${name || preview.name} is reachable`),
          `${res.ms} ms${res.models.length ? ` · ${res.models.length} ${t('个模型', 'models')}` : ''}`,
        )
      } else if (res.status === 'auth') {
        onToast('error', t('API Key 被拒绝', 'API key rejected'), t('请确认导入链接里的 Key 有效且未过期。', 'Check the API key in the link is active.'))
      } else if (res.status === 'reachable') {
        onToast('info', t('地址可连通，但未返回标准模型列表', 'Reachable, but no standard model list returned'), `HTTP ${res.code ?? ''}`)
      } else {
        onToast('error', t('连接失败', 'Connection failed'), res.code ? `HTTP ${res.code}` : t('请检查地址或代理设置。', 'Check endpoint or proxy.'))
      }
    } catch (err) {
      onToast('error', t('检测失败', 'Check failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const handleCommit = async (mode: 'connect' | 'save' | 'apply') => {
    if (actionsDisabled) return
    if (mode === 'save' && overwritingActiveCard) {
      setCommitError(t('正在使用的卡片不能通过「仅保存」覆盖，请取消勾选覆盖以另存为新卡片，或直接点击「检测并立即启用」。', 'Active card cannot be overwritten in save-only mode. Uncheck overwrite or choose Test & activate.'))
      return
    }
    if (mode !== 'connect' && agentId !== 'claude-code' && !isMapped(models) && !models.trim()) {
      setCommitError(t('请填写默认模型名，或使用「检测并立即启用」自动选择模型。', 'Enter a model name, or use "Test & activate" to pick one automatically.'))
      return
    }
    setBusy(mode)
    setCommitError('')
    setCanBypassProbe(false)
    try {
      const res = await rpc<{ agentId: string; applied: boolean }>('providers.commitDeepLink', {
        ticketId: preview.ticketId,
        hostId,
        agentId,
        name: name.trim() || preview.name,
        note: note.trim(),
        web: preview.web,
        base: base.trim() || preview.base,
        models,
        protocol: agentId === 'kimi' ? protocol : undefined,
        keyField: agentId === 'claude-code' ? preview.keyField : undefined,
        replaceId: canReplace && replaceId ? replaceId : undefined,
        confirmAlternateOrigin: confirmAltOrigin,
        mode,
      })
      onCommitted({
        agentId: res?.agentId || agentId,
        hostId,
        hostName,
        name: name.trim() || preview.name,
        applied: res?.applied ?? mode !== 'save',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code = err instanceof BridgeError ? err.code : ''
      setCommitError(msg)
      // Structured probe failure codes decide whether manual bypass is offered.
      if (mode === 'connect' && (code === 'PROBE_NO_MODELS' || code === 'PROBE_UNREACHABLE')) {
        setCanBypassProbe(true)
      }
    } finally {
      setBusy('')
    }
  }

  return (
    <div
      className="fixed inset-0 z-55 flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)', backdropFilter: 'blur(2px)' }}
      onClick={handleCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('一键导入 API 供应商', 'Import API provider')}
        className="hs-sheet animate-modal flex max-h-[88vh] w-full max-w-[600px] flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header — dynamically reflects the active target endpoint's real origin */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="prov-icon mt-0.5 shrink-0">
              <Link2 size={16} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                  {t('一键导入 API 供应商', 'Import API provider')}
                </h3>
                <span className="prov-tag font-mono-code">{preview.scheme}://</span>
                {isPlaintextHttp && (
                  <span className="prov-tag prov-tag-bad">HTTP</span>
                )}
                {queueCount > 1 && (
                  <span className="prov-tag">
                    {t(`还有 ${queueCount - 1} 条待确认`, `${queueCount - 1} more queued`)}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                <span className="truncate font-mono-code" title={activeEndpointInfo?.origin || preview.sourceOrigin}>
                  {activeEndpointInfo?.origin || preview.sourceOrigin || preview.sourceHost}
                </span>
                <span>·</span>
                <span className="font-mono-code">
                  {preview.keyTail ? `Key ••••${preview.keyTail}` : 'Key ••••'}
                </span>
                {preview.web && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      className="set-link inline-flex items-center gap-0.5"
                      onClick={() => void openExternalUrl(preview.web)}
                    >
                      {t('官网', 'Website')}
                      <ExternalLink size={11} />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="hs-icon-btn shrink-0"
            disabled={Boolean(busy)}
            onClick={handleCancel}
            aria-label={t('关闭', 'Close')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
          {/* Security assurance strip */}
          <div className="flex items-start gap-2 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--text-secondary)]">
            <ShieldCheck size={15} className="mt-0.5 shrink-0 text-[var(--success)]" />
            <div className="min-w-0 space-y-1">
              <p>
                {t(
                  '请核对当前目标地址与智能体。确认前不会改动任何配置；密钥仅暂存在本机内存，确认后写入受保护目录（~/.hsocial/providers）或加密发往所选设备。',
                  'Verify the active endpoint and target agent. Nothing is written until confirmed; the key stays in local memory and is stored under ~/.hsocial/providers or sent encrypted to the selected device.',
                )}
              </p>
              {preview.ignoredFields.length > 0 && (
                <p className="text-[11.5px] text-[var(--text-tertiary)]">
                  {t('已按安全策略忽略：', 'Ignored for safety: ')}
                  {preview.ignoredFields.join('、')}
                </p>
              )}
            </div>
          </div>

          {/* Remote target lost / downgraded guard (never auto-falls back to local) */}
          {remoteTargetUnavailable && (
            <div role="alert" className="set-note-bad !mb-0 flex items-start gap-2">
              <ShieldAlert size={15} className="mt-0.5 shrink-0" />
              <span>
                {t(
                  `目标设备「${hostName}」当前已离线或未授予完全访问权限。为防止误写入本机，已暂停导入；请等待其重新在线或手动切换目标设备。`,
                  `Target device "${hostName}" is offline or lacks full-access grant. Import is paused rather than falling back to this device; wait for it to reconnect or pick another device explicitly.`,
                )}
              </span>
            </div>
          )}

          {/* Plaintext HTTP warning */}
          {isPlaintextHttp && (
            <div className="flex items-start gap-2 rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[12px] text-[var(--text-secondary)]">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" />
              <span>
                {t(
                  '当前请求地址使用明文 HTTP，API Key 在网络传输中未加密，仅建议用于本机或受信任内网服务。',
                  'This endpoint uses plaintext HTTP. Only use it for localhost or trusted LAN relays.',
                )}
              </span>
            </div>
          )}

          {/* Duplicate / same-host alert */}
          {canReplace && (preview.duplicate || preview.existingByHost) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[12px]">
              <div className="flex min-w-0 items-center gap-2 text-[var(--text-primary)]">
                <AlertTriangle size={14} className="shrink-0 text-[var(--warning)]" />
                <span className="truncate">
                  {preview.duplicate
                    ? t(
                        `已有相同地址与密钥的卡片「${preview.duplicate.name}」${preview.duplicate.active ? '（使用中）' : ''}`,
                        `Card "${preview.duplicate.name}" already has this endpoint & key${preview.duplicate.active ? ' (in use)' : ''}`,
                      )
                    : t(
                        `已有同域名卡片「${preview.existingByHost!.name}」${preview.existingByHost!.keyTail ? `（••••${preview.existingByHost!.keyTail}）` : ''}${preview.existingByHost!.active ? '（使用中）' : ''}`,
                        `Existing card "${preview.existingByHost!.name}" uses this host${preview.existingByHost!.active ? ' (in use)' : ''}`,
                      )}
                </span>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={Boolean(replaceId)}
                  onChange={(e) => setReplaceId(e.target.checked ? (preview.duplicate?.id || preview.existingByHost?.id || '') : '')}
                />
                {t('覆盖更新该卡片', 'Update existing card')}
              </label>
            </div>
          )}

          {/* Target host + Target agent */}
          <div className={`grid gap-3 ${showDeviceSelect ? 'sm:grid-cols-2' : ''}`}>
            {showDeviceSelect && (
              <label className="set-field !mb-0">
                <span>{t('导入到设备', 'Target device')}</span>
                <select
                  value={hostId}
                  disabled={Boolean(busy)}
                  onChange={(e) => handleHostChange(e.target.value)}
                  className="hs-input h-9 w-full px-2.5 text-[13px]"
                >
                  <option value="local">{t('本机', 'This device')}</option>
                  {remoteTargetUnavailable && (
                    <option value={hostId} disabled>
                      {hostName} ({t('已离线或权限不足', 'Offline or insufficient grant')})
                    </option>
                  )}
                  {eligiblePeers.map((peer) => (
                    <option key={peer.hostId} value={peer.hostId}>
                      {peer.name} ({peer.headless ? 'Linux' : peer.platform})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="set-field !mb-0">
              <span>{t('目标智能体', 'Target agent')}</span>
              <div className="relative flex items-center">
                <span className="pointer-events-none absolute left-2.5 flex items-center">
                  <AgentMark agentId={agentId} size={16} />
                </span>
                <select
                  value={agentId}
                  disabled={Boolean(busy)}
                  onChange={(e) => handleAgentChange(e.target.value)}
                  className="hs-input h-9 w-full pr-2.5 pl-8 text-[13px]"
                >
                  {PROVIDER_AGENTS.map((id) => (
                    <option key={id} value={id}>
                      {AGENT_LABELS[id] || id}
                    </option>
                  ))}
                </select>
              </div>
            </label>
          </div>

          {/* Name & Note */}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="set-field !mb-0">
              <span>{t('名称', 'Name')}</span>
              <input
                value={name}
                disabled={Boolean(busy)}
                onChange={(e) => setName(e.target.value)}
                placeholder={preview.name}
                className="hs-input h-9 w-full px-3 text-[13px]"
              />
            </label>
            <label className="set-field !mb-0">
              <span>{t('备注', 'Note')}</span>
              <input
                value={note}
                disabled={Boolean(busy)}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('可选', 'Optional')}
                className="hs-input h-9 w-full px-3 text-[13px]"
              />
            </label>
          </div>

          {/* Endpoint (with alternate endpoints quick pills if provided) */}
          <div className="set-field !mb-0">
            <span>
              <label htmlFor="deeplink-base">{t('请求地址', 'Endpoint')}</label>
              <span className="text-[11.5px] font-normal text-[var(--text-tertiary)]">
                {allEndpoints.length > 1
                  ? t('仅限链接声明的线路及同源路径', 'Declared endpoints & same-origin paths only')
                  : t('仅限当前同源路径调整', 'Same-origin paths only')}
              </span>
            </span>
            <input
              id="deeplink-base"
              value={base}
              disabled={Boolean(busy)}
              onChange={(e) => setBase(e.target.value)}
              className="hs-input font-mono-code h-9 w-full px-3 text-[12.5px]"
            />
            {allEndpoints.length > 1 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {allEndpoints.map((ep, idx) => {
                  const epOrigin = parseOrigin(ep)?.origin || ''
                  const cross = Boolean(epOrigin && primaryOrigin && epOrigin !== primaryOrigin)
                  return (
                    <button
                      key={ep}
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => setBase(ep)}
                      className={`rounded-md border px-2 py-0.5 font-mono-code text-[11px] transition-colors ${
                        base.trim() === ep
                          ? 'border-[var(--control-on)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {idx === 0 ? t('主线路', 'Primary') : `${t('备用', 'Backup')} ${idx}`}
                      {cross ? ` · ${t('跨域名', 'cross-origin')}` : ''}: {ep.replace(/^https?:\/\//, '')}
                    </button>
                  )
                })}
              </div>
            )}
            {isCrossOriginAlt && activeEndpointInfo && (
              <label className="mt-2 flex cursor-pointer items-start gap-2 rounded-[8px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px] text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={confirmAltOrigin}
                  disabled={Boolean(busy)}
                  onChange={(e) => setConfirmAltOrigin(e.target.checked)}
                />
                <span>
                  {t(
                    `确认将 API Key 发送到备用域名 ${activeEndpointInfo.origin}（与主线路 ${primaryOrigin} 不同）`,
                    `Confirm sending the API key to alternate origin ${activeEndpointInfo.origin} (differs from primary ${primaryOrigin})`,
                  )}
                </span>
              </label>
            )}
          </div>

          {/* Kimi protocol toggle */}
          {agentId === 'kimi' && (
            <div className="set-field !mb-0">
              <span>{t('接口协议', 'API protocol')}</span>
              <div className="flex gap-2">
                {(['openai', 'anthropic'] as const).map((proto) => (
                  <button
                    key={proto}
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => setProtocol(proto)}
                    className={`h-8 rounded-lg border px-3 text-[12.5px] transition-colors ${
                      protocol === proto
                        ? 'border-[var(--control-on)] bg-[var(--accent-soft)] font-medium text-[var(--text-primary)]'
                        : 'border-[var(--border-default)] bg-[var(--bg-card)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {proto === 'openai' ? 'OpenAI Chat' : 'Anthropic'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Models + Live probe */}
          <div className="set-field !mb-0">
            <span>
              {isMapped(models) ? t('模型映射（可留空）', 'Model mapping (optional)') : t('默认模型', 'Default model')}
              <button
                type="button"
                className="set-link inline-flex items-center gap-1"
                disabled={actionsDisabled}
                onClick={() => void handleTest()}
              >
                {busy === 'test' ? <Loader2 size={12.5} className="animate-spin" /> : <Download size={12.5} />}
                {t('检测连通与拉取模型', 'Test & load models')}
              </button>
            </span>

            {isMapped(models) ? (
              <div className="grid grid-cols-[62px_minmax(0,1fr)] items-center gap-2 text-[12.5px]">
                {ROLES.map((role) => (
                  <div key={role} className="contents">
                    <span className="text-[var(--text-secondary)]">{role[0].toUpperCase() + role.slice(1)}</span>
                    <input
                      value={models[role]}
                      disabled={Boolean(busy)}
                      list="deeplink-probed-models"
                      placeholder={t('留空使用默认', 'Leave blank for default')}
                      onChange={(e) => setModels({ ...models, [role]: e.target.value })}
                      className="hs-input font-mono-code h-8.5 w-full px-2.5 text-[12.5px]"
                    />
                  </div>
                ))}
              </div>
            ) : (
              <input
                value={models}
                disabled={Boolean(busy)}
                list="deeplink-probed-models"
                placeholder={t('留空将在「检测并立即启用」时自动选择', 'Leave blank to auto-pick on connect')}
                onChange={(e) => setModels(e.target.value)}
                className="hs-input font-mono-code h-9 w-full px-3 text-[12.5px]"
              />
            )}
            <datalist id="deeplink-probed-models">
              {probedModels.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>

            {testResult && (
              <div className="mt-1.5 flex items-center gap-1.5 text-[12px]">
                <span
                  className={`prov-tag tabular-nums ${
                    testResult.status === 'ok'
                      ? 'prov-tag-ok'
                      : testResult.status === 'reachable'
                        ? ''
                        : 'prov-tag-bad'
                  }`}
                >
                  {testResult.status === 'ok' && <Check size={11} />}
                  {testResult.status === 'ok'
                    ? `${testResult.ms} ms · ${testResult.models.length} ${t('个模型', 'models')}`
                    : testResult.status === 'auth'
                      ? t('Key 无效 (401/403)', 'Invalid key (401/403)')
                      : testResult.status === 'reachable'
                        ? `${testResult.ms} ms · HTTP ${testResult.code}`
                        : t('连接失败', 'Unreachable')}
                </span>
              </div>
            )}
          </div>

          {/* Redacted config summary */}
          <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px]">
            <button
              type="button"
              className="flex w-full items-center justify-between text-left text-[var(--text-secondary)]"
              onClick={() => setShowPreview((v) => !v)}
            >
              <span>
                {hostId === 'local'
                  ? t(`启用后将写入 ${targetConfigFile}（脱敏摘要）`, `Will write ${targetConfigFile} on activate (redacted)`)
                  : t(`启用后将写入「${hostName}」对应 CLI 配置（脱敏摘要）`, `Will write target CLI config on ${hostName} (redacted)`)}
              </span>
              {showPreview ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            {showPreview && <pre className="prov-code font-mono-code">{redactedPreview}</pre>}
          </div>

          {/* Commit error + optional probe bypass */}
          {commitError && (
            <div role="alert" className="set-note-bad !mb-0 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1">{commitError}</span>
              {canBypassProbe && (
                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => void handleCommit('apply')}
                  className="hs-btn-surface h-7 shrink-0 px-2.5 text-[12px]"
                >
                  {busy === 'apply' && <Loader2 size={12} className="animate-spin" />}
                  {t('跳过检测直接启用', 'Activate without probe')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={handleCancel}
            className="hs-btn-surface h-8.5 px-3.5 text-[13px]"
          >
            {t('取消', 'Cancel')}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={actionsDisabled || overwritingActiveCard}
              title={
                overwritingActiveCard
                  ? t('正在使用的卡片不能在「仅保存」模式下覆盖；请取消勾选覆盖或直接启用', 'Cannot overwrite an active card in save-only mode')
                  : undefined
              }
              onClick={() => void handleCommit('save')}
              className="hs-btn-surface h-8.5 px-3.5 text-[13px]"
            >
              {busy === 'save' && <Loader2 size={13} className="animate-spin" />}
              {t('仅保存卡片', 'Save card only')}
            </button>
            <button
              type="button"
              disabled={actionsDisabled}
              onClick={() => void handleCommit('connect')}
              className="set-btn-main h-8.5"
            >
              {busy === 'connect' && <Loader2 size={13} className="animate-spin" />}
              {t('检测并立即启用', 'Test & activate')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
