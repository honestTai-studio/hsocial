import { ArrowLeft, Check, ChevronDown, ChevronRight, Download, Ellipsis, Eye, EyeOff, Link2, Loader2, Pencil, Plus, Search, Settings2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import presetData from '../../lib/provider-presets.json'
import { dispatchDeepLinkPreview, openExternalUrl, rpc, type DeepLinkPreview } from '../../lib/api'
import { workspaceRpc } from '../../lib/execution'
import { useDesktopI18n } from '../../lib/i18n'
import { usageCache } from '../../lib/usage-cache'
import type { AcpAgentInfo, OAuthProviderQuota, OAuthQuotasResponse, RemotePeerSummary } from '../../types'
import { AgentMark } from '../AgentMark'
import { AgentAccount } from './AgentSettings'
import { Help, PageHead, Popover, Segmented } from './kit'

type ClaudeModels = { sonnet: string; opus: string; haiku: string }
type Models = string | ClaudeModels
type Protocol = 'anthropic' | 'openai'
export type ProviderSource = 'manual' | 'adopted' | 'cc-switch' | 'deeplink'
export interface Provider {
  id: string; name: string; note: string; web: string; icon: string; base: string; models: Models
  keyTail: string; protocol?: Protocol; keyField?: string; custom?: boolean; source?: ProviderSource
}
export interface AgentProviders {
  file: string
  current: string | null
  unsaved: string | null
  unsavedTail?: string
  unsavedBase?: string
  items: Provider[]
  error?: string
}
/** Agents whose provider can be switched. */
export const PROVIDER_AGENTS = ['claude-code', 'codex', 'kimi', 'gemini', 'qwen', 'opencode']
export interface ProvidersState { agents: Record<string, AgentProviders>; ccSwitch: boolean }
type TestResult = { base?: string; status: 'ok' | 'auth' | 'reachable' | 'error' | 'unreachable'; code?: number; ms: number; models: string[] }
type Version = { l?: string; base: string; models: Models; protocol?: Protocol; keyField?: string }
type Preset = { name: string; zh?: string; web: string; icon: string; group: 'vendor' | 'platform' | 'local'; agents: Record<string, Version[]> }
type Form = Omit<Provider, 'id' | 'keyTail'> & { id?: string; key: string; keyTail?: string; versions?: Version[]; version: number }
type CcSwitchPreviewItem = {
  id: string
  agentId: string
  name: string
  base: string
  keyTail: string
  models: Models
  note: string
  compatible: boolean
  imported: boolean
}
type SwitchReceipt = {
  name: string
  file: string
  at: string
  preview: string
}

const PRESETS = presetData as unknown as Preset[]
const ICONS = import.meta.glob<string>('../../assets/provider-icons/*.svg', { query: '?raw', import: 'default', eager: true })
const iconSvg = (id: string) => ICONS[`../../assets/provider-icons/${id}.svg`]

const ROLES = ['sonnet', 'opus', 'haiku'] as const
export const AGENT_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi Code',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  opencode: 'OpenCode',
}
const QUOTA_AGENTS = new Set(['antigravity', 'claude-code', 'codex', 'kimi'])
const isMapped = (m: Models): m is ClaudeModels => typeof m === 'object'
export const providerModels = (m: Models) => (isMapped(m) ? [...new Set(ROLES.map((r) => m[r]).filter(Boolean))] : [m]).join(' · ')
const VERSION_EN: Array<[string, string]> = [['按量付费', 'Pay as you go'], ['编程订阅', 'Coding plan'], ['企业', 'Enterprise'], ['国内', 'China'], ['海外', 'Global']]
const versionEn = (label: string) => VERSION_EN.reduce((text, [zh, en]) => text.replace(zh, en), label)
const presetsFor = (agentId: string) => PRESETS.flatMap((p) => {
  const versions = p.agents[agentId === 'qwen' ? 'opencode' : agentId]
  return versions ? [{ ...p, versions }] : []
})

function hostLabel(url: string) {
  try { return new URL(url).host } catch { return url }
}

function maskKeyPreview(rawKey: string, tail?: string) {
  const clean = rawKey.trim()
  if (clean.length >= 4) return `••••${clean.slice(-4)}`
  if (tail) return `••••${tail}`
  return '••••'
}

/** Builds a safe, redacted preview of what will be written to the CLI's own config file. Never emits plaintext keys. */
export function buildRedactedPreview(agentId: string, item: { name?: string; base?: string; keyTail?: string; key?: string; models?: Models; protocol?: Protocol; keyField?: string } | null): string {
  if (!item) {
    if (agentId === 'claude-code') return '{\n  "env": { /* 移除自定义 ANTHROPIC_*，使用官方 OAuth 登录 */ }\n}'
    if (agentId === 'codex') return '# 移除 model_provider = "custom" 与 [model_providers.custom]，恢复官方 OpenAI 登录'
    return '# 移除 hsocial 自定义通道字段，恢复智能体官方配置'
  }
  const masked = maskKeyPreview(item.key || '', item.keyTail)
  const base = (item.base || '').trim() || '<base_url>'
  if (agentId === 'claude-code') {
    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: base,
      [item.keyField || 'ANTHROPIC_AUTH_TOKEN']: masked,
    }
    const m = item.models && isMapped(item.models) ? item.models : null
    if (m?.sonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = m.sonnet
    if (m?.opus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = m.opus
    if (m?.haiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = m.haiku
    return JSON.stringify({ env }, null, 2)
  }
  if (agentId === 'codex') {
    const model = typeof item.models === 'string' && item.models ? item.models : '<auto>'
    return [
      `model_provider = "custom"`,
      `model = ${JSON.stringify(model)}`,
      '',
      '[model_providers.custom]',
      `name = ${JSON.stringify(item.name || 'custom')}`,
      `base_url = ${JSON.stringify(base)}`,
      'wire_api = "responses"',
      `experimental_bearer_token = ${JSON.stringify(masked)}`,
    ].join('\n')
  }
  if (agentId === 'kimi') {
    const model = typeof item.models === 'string' && item.models ? item.models : '<auto>'
    return [
      `default_model = "hsocial/${model}"`,
      '',
      '[providers.hsocial]',
      `type = ${JSON.stringify(item.protocol || 'openai')}`,
      `base_url = ${JSON.stringify(base)}`,
      `api_key = ${JSON.stringify(masked)}`,
    ].join('\n')
  }
  if (agentId === 'gemini') {
    const model = typeof item.models === 'string' ? item.models : ''
    return [
      `GOOGLE_GEMINI_BASE_URL=${base}`,
      `GEMINI_API_KEY=${masked}`,
      ...(model ? [`GEMINI_MODEL=${model}`] : []),
    ].join('\n')
  }
  const model = typeof item.models === 'string' && item.models ? item.models : '<auto>'
  return JSON.stringify({ baseURL: base, apiKey: masked, model }, null, 2)
}

function sourceLabel(p: Provider, t: (zh: string, en: string) => string) {
  if (p.source === 'deeplink') return t('来自一键导入', 'From deep link')
  if (p.source === 'cc-switch') return t('来自本机 CC Switch', 'From local CC Switch')
  if (p.source === 'adopted' || p.custom) return t('读取自本机配置', 'Read from local config')
  return t('手动添加', 'Added manually')
}

function ProviderIcon({ icon, name }: { icon: string; name: string }) {
  const svg = iconSvg(icon)
  // The markup is a file bundled with the app, never user input.
  return svg ? <span className="prov-icon" aria-hidden dangerouslySetInnerHTML={{ __html: svg }} /> : <span className="prov-icon" aria-hidden>{name.slice(0, 1).toUpperCase()}</span>
}

interface Props {
  agent: AcpAgentInfo
  /** The computer being set up: 'local' or a paired one, which needs to have granted full access. */
  hostId: string
  hostName?: string
  locked?: boolean
  error?: string
  notice?: string
  hostSelect?: ReactNode
  state: ProvidersState | null
  onState: (next: ProvidersState) => void
  onSwitched: () => void
  onReloadProviders?: () => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onOpenUsage?: () => void
  /** Other devices a provider can be copied to. */
  devices?: RemotePeerSummary[]
  /** Optional content above the provider list. */
  top?: ReactNode
  /** Behaviour & model defaults rendered below the provider list. */
  bottom?: ReactNode
  closeButton: ReactNode
}

export function ProvidersPage({
  agent, hostId, hostName, locked = false, error, notice, hostSelect, state, onState, onSwitched, onReloadProviders,
  onToast, onOpenUsage, devices = [], top, bottom, closeButton,
}: Props) {
  const { t } = useDesktopI18n()
  const [view, setView] = useState<'list' | 'pick'>('list')
  const [form, setForm] = useState<Form | null>(null)
  const [busy, setBusy] = useState('')
  const [testMap, setTestMap] = useState<Record<string, TestResult>>({})
  const [receipt, setReceipt] = useState<SwitchReceipt | null>(null)
  const [showReceiptPreview, setShowReceiptPreview] = useState(false)
  const [ccModal, setCcModal] = useState<{ open: boolean; loading: boolean; items: CcSwitchPreviewItem[]; selected: Set<string>; error: string }>({
    open: false, loading: false, items: [], selected: new Set(), error: '',
  })
  const [linkModal, setLinkModal] = useState<{ open: boolean; raw: string; show: boolean; busy: boolean; error: string }>({
    open: false, raw: '', show: false, busy: false, error: '',
  })
  const [quota, setQuota] = useState<OAuthProviderQuota | null>(() => {
    const key = hostId === 'local' ? 'quotas' : `quotas:${hostId}`
    return usageCache.peek<OAuthQuotasResponse>(key)?.value.providers.find((p) => p.agentId === agent.id) ?? null
  })

  const mine = state?.agents[agent.id]
  const switchable = PROVIDER_AGENTS.includes(agent.id)
  const activeItem = mine?.current && mine.current !== 'official' ? mine.items.find((x) => x.id === mine.current) ?? null : null

  // Lazily load official quota snippet for supported agents without blocking page render.
  useEffect(() => {
    if (!QUOTA_AGENTS.has(agent.id) || locked) return
    let live = true
    const cacheKey = hostId === 'local' ? 'quotas' : `quotas:${hostId}`
    const cached = usageCache.peek<OAuthQuotasResponse>(cacheKey)?.value.providers.find((p) => p.agentId === agent.id) ?? null
    setQuota(cached)
    void workspaceRpc<OAuthQuotasResponse>(hostId, 'usage.quotas', { forceRefresh: false })
      .then((res) => {
        if (!live) return
        usageCache.put(cacheKey, res)
        setQuota(res.providers.find((p) => p.agentId === agent.id) ?? null)
      })
      .catch(() => {})
    return () => { live = false }
  }, [agent.id, hostId, locked, mine?.current])

  const call = useCallback(async <T extends ProvidersState>(method: string, params: Record<string, unknown> = {}, tag = method) => {
    setBusy(tag)
    try {
      const next = await workspaceRpc<T>(hostId, method, { agentId: agent.id, ...params })
      onState(next)
      return next
    } catch (err) {
      onToast('error', t('没有完成', 'Not done'), err instanceof Error ? err.message : String(err))
      return null
    } finally { setBusy('') }
  }, [agent.id, hostId, onState, onToast, t])

  const invalidateQuotaCache = useCallback(() => {
    usageCache.clear(hostId === 'local' ? 'quotas' : `quotas:${hostId}`)
  }, [hostId])

  const use = async (id: string, name: string) => {
    const next = await call('providers.use', { id }, `use:${id}`)
    if (!next) return
    invalidateQuotaCache()
    onSwitched()
    const nextMine = next.agents[agent.id]
    const nextItem = id === 'official' ? null : nextMine?.items.find((x) => x.id === id) ?? null
    setReceipt({
      name,
      file: nextMine?.file || mine?.file || '',
      at: new Date().toLocaleTimeString(),
      preview: buildRedactedPreview(agent.id, nextItem),
    })
    setShowReceiptPreview(false)
    onToast('success', t(`${hostName ? `${hostName} 的 ` : ''}${agent.name} 已切换到 ${name}`, `${agent.name}${hostName ? ` on ${hostName}` : ''} now uses ${name}`))
  }

  const copyTo = async (p: Provider, peer: RemotePeerSummary) => {
    setBusy(`use:${p.id}`)
    try {
      await rpc('providers.copyTo', { hostId: peer.hostId, agentId: agent.id, id: p.id })
      onToast('success', t(`${peer.name} 的 ${agent.name} 已接入 ${p.name}`, `${agent.name} on ${peer.name} now uses ${p.name}`))
    } catch (err) { onToast('error', t('没有复制成功', 'Not copied'), err instanceof Error ? err.message : String(err)) }
    finally { setBusy('') }
  }

  const openCcImport = async () => {
    setCcModal({ open: true, loading: true, items: [], selected: new Set(), error: '' })
    try {
      const res = await workspaceRpc<{ items: CcSwitchPreviewItem[] }>(hostId, 'providers.previewCcSwitch', {})
      const items = Array.isArray(res?.items) ? res.items : []
      const defaultSelected = new Set(items.filter((x) => x.compatible && !x.imported).map((x) => x.id))
      setCcModal({ open: true, loading: false, items, selected: defaultSelected, error: '' })
    } catch (err) {
      setCcModal({ open: true, loading: false, items: [], selected: new Set(), error: err instanceof Error ? err.message : String(err) })
    }
  }

  const confirmCcImport = async () => {
    const ids = [...ccModal.selected]
    if (!ids.length) return
    const res = await call<ProvidersState & { added: number; skipped: number; agentsAdded?: string[] }>('providers.importCcSwitch', { ids }, 'cc-import')
    if (res) {
      setCcModal((old) => ({ ...old, open: false }))
      const affected = (res.agentsAdded || []).map((id) => AGENT_LABELS[id] || id).join('、')
      onToast(
        'success',
        t(`已导入 ${res.added} 个供应商`, `Imported ${res.added} providers`),
        [affected ? t(`涉及：${affected}`, `Agents: ${affected}`) : '', res.skipped ? t(`${res.skipped} 个不兼容项已跳过`, `${res.skipped} incompatible skipped`) : ''].filter(Boolean).join(' · ') || undefined,
      )
    }
  }

  const test = async (p: Provider) => {
    setBusy(`test:${p.id}`)
    try {
      const res = await workspaceRpc<TestResult>(hostId, 'providers.test', { agentId: agent.id, provider: { id: p.id } })
      setTestMap((old) => ({ ...old, [p.id]: res }))
      reportTest(res, p.name, onToast, t)
    } catch (err) {
      onToast('error', t('检测失败', 'Check failed'), err instanceof Error ? err.message : String(err))
    } finally { setBusy('') }
  }

  const openLinkImport = () => {
    setLinkModal({ open: true, raw: '', show: false, busy: false, error: '' })
  }

  const submitLinkImport = async () => {
    const raw = linkModal.raw.trim()
    if (!raw) {
      setLinkModal((o) => ({ ...o, error: t('请粘贴 hsocial:// 或 ccswitch:// 导入链接', 'Paste an hsocial:// or ccswitch:// import link') }))
      return
    }
    setLinkModal((o) => ({ ...o, busy: true, error: '' }))
    try {
      const preview = await rpc<DeepLinkPreview>('providers.stageDeepLink', { url: raw, allowCompatSchemes: true })
      setLinkModal({ open: false, raw: '', show: false, busy: false, error: '' })
      setView('list')
      dispatchDeepLinkPreview(preview, hostId)
    } catch (err) {
      setLinkModal((o) => ({ ...o, busy: false, error: err instanceof Error ? err.message : String(err) }))
    }
  }

  if (form) {
    return <ProviderForm agent={agent} hostId={hostId} hostName={hostName} initial={form} inUse={Boolean(form.id) && mine?.current === form.id} file={mine?.file ?? ''} closeButton={closeButton} onToast={onToast}
      onBack={() => { setForm(null); if (form.id) setView('list') }}
      onSave={async (provider) => {
        const next = await call(form.id ? 'providers.save' : 'providers.connect', { provider })
        if (!next) return
        setForm(null); setView('list')
        const applied = !form.id || mine?.current === form.id
        if (applied) {
          invalidateQuotaCache()
          onSwitched()
          setReceipt({
            name: provider.name || hostLabel(provider.base),
            file: next.agents[agent.id]?.file || mine?.file || '',
            at: new Date().toLocaleTimeString(),
            preview: buildRedactedPreview(agent.id, provider),
          })
          setShowReceiptPreview(false)
        }
        onToast('success', form.id ? t(`已保存 ${provider.name}`, `Saved ${provider.name}`) : t(`已接入，${agent.name} 现在用它`, `Connected. ${agent.name} uses it now.`))
      }} />
  }
  if (view === 'pick') return <>
    <PresetPicker agent={agent} closeButton={closeButton} onBack={() => setView('list')} onPick={setForm} onPasteLink={openLinkImport} />
    {linkModal.open && <PasteLinkModal state={linkModal} setState={setLinkModal} onSubmit={() => void submitLinkImport()} />}
  </>

  const edit = ({ id, ...p }: Provider) => setForm({ ...p, id, key: '', version: 0 })

  const activeRouteName = mine?.current === 'official'
    ? t('官方账号', 'Official account')
    : activeItem
      ? activeItem.name
      : mine?.unsaved || t('未检测', 'Unknown')
  const activeCredText = mine?.current === 'official'
    ? t('官方订阅登录', 'Official sign-in')
    : activeItem?.keyTail
      ? `Key ••••${activeItem.keyTail}`
      : mine?.unsavedTail
        ? `Key ••••${mine.unsavedTail}`
        : t('本机配置凭证', 'Local credential')
  const activeModelText = activeItem
    ? (providerModels(activeItem.models) || agent.prefs?.modelId || agent.defaultModel || t('默认路由', 'Default'))
    : (agent.prefs?.modelId || agent.defaultModel || t('跟随智能体', 'Agent decides'))

  const selectableCcIds = ccModal.items.filter((x) => x.compatible && !x.imported).map((x) => x.id)

  return <>
    <PageHead icon={<AgentMark agentId={agent.id} size={20} />} title={agent.name} sub={switchable ? t('模型与供应商配置', 'Model & provider config') : t('账号与模型偏好', 'Account & model prefs')}
      extra={<Help title={t('切换如何生效', 'How switching applies')}>{t(`切换会原子写入 ${mine?.file ?? '配置文件'} 的地址、Key 与模型字段，不改其他设置，终端与工作台同步生效。正在进行的回复不受影响，空闲进程自动重置，下一轮对话立即走新通道。`, `Switching atomically rewrites only the address, key and model in ${mine?.file ?? 'the config file'}, keeping terminal and desktop in sync. Replies in progress finish normally; the next turn uses the new route.`)}</Help>}>
      {hostSelect}
      {switchable && <button type="button" className="set-btn-main" disabled={!mine || locked} onClick={() => setView('pick')}><Plus size={15} />{t('添加供应商', 'Add provider')}</button>}
      {switchable && ((!locked) || onOpenUsage) && <Menu label={t('更多操作', 'More actions')} items={[
        ...(!locked ? [{ label: t('粘贴导入链接…', 'Import from link…'), detail: t('兼容 hsocial:// 与 ccswitch://', 'Supports hsocial:// & ccswitch://'), onSelect: openLinkImport }] : []),
        ...(state?.ccSwitch && !locked ? [{ label: t('从 CC Switch 选择导入…', 'Import from CC Switch…'), onSelect: () => void openCcImport() }] : []),
        ...(onOpenUsage ? [{ label: t('查看用量与额度', 'Usage & quotas'), onSelect: onOpenUsage }] : []),
      ]} />}
      {closeButton}
    </PageHead>

    <div className="set-scroll"><div className="set-body-wide">
      {top}
      {error && <p role="alert" className="set-note-bad">{error}</p>}
      {notice && <p className="set-note">{notice}</p>}
      {mine?.error && <p role="alert" className="set-note-bad">{mine.error}</p>}

      {switchable && mine && (
        <div className="prov-summary" aria-label={t('当前生效路由摘要', 'Active route summary')}>
          <div className="prov-summary-cell">
            <div className="prov-summary-k">{t('当前生效通道', 'Active route')}</div>
            <div className="prov-summary-v flex items-center gap-1.5" title={activeRouteName}>
              <span className="inline-block size-1.5 shrink-0 rounded-full bg-[var(--control-on)]" />
              <span className="truncate">{activeRouteName}</span>
            </div>
          </div>
          <div className="prov-summary-cell">
            <div className="prov-summary-k">{t('凭证归属（本机）', 'Credential (local)')}</div>
            <div className="prov-summary-v font-mono-code text-[12.5px]" title={activeCredText}>{activeCredText}</div>
          </div>
          <div className="prov-summary-cell">
            <div className="prov-summary-k">{t('写入配置文件', 'Config file')}</div>
            <div className="prov-summary-v font-mono-code text-[12.5px]" title={mine.file}>{mine.file}</div>
          </div>
          <div className="prov-summary-cell">
            <div className="prov-summary-k">{t('生效模型 / 映射', 'Effective model')}</div>
            <div className="prov-summary-v font-mono-code text-[12.5px]" title={activeModelText}>{activeModelText}</div>
          </div>
        </div>
      )}

      {receipt && (
        <div className="prov-receipt" role="status">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Check size={14} className="text-[var(--success)]" />
              {t(`已生效：${receipt.name}`, `Active: ${receipt.name}`)}
            </span>
            <span className="text-[var(--text-secondary)]">
              {t(`已写入 ${receipt.file}（${receipt.at}），空闲进程已重置，新会话与终端同步生效。`, `Wrote ${receipt.file} (${receipt.at}). Idle processes reset; new turns & terminal use it.`)}
            </span>
            <div className="ml-auto flex items-center gap-2.5">
              <button type="button" className="set-link inline-flex items-center gap-0.5" onClick={() => setShowReceiptPreview((v) => !v)}>
                {showReceiptPreview ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {t('脱敏配置预览', 'Redacted preview')}
              </button>
              {onOpenUsage && <button type="button" className="set-link" onClick={onOpenUsage}>{t('去用量页核对 →', 'Verify in Usage →')}</button>}
              <button type="button" className="hs-icon-btn !h-6 !w-6" aria-label={t('关闭提示', 'Dismiss')} onClick={() => setReceipt(null)}><X size={13} /></button>
            </div>
          </div>
          {showReceiptPreview && <pre className="prov-code font-mono-code">{receipt.preview}</pre>}
        </div>
      )}

      {mine?.unsaved && <div className="set-note"><span className="flex-1">
        {t(`检测到当前配置「${mine.unsaved}」读取自本机外部文件`, `Detected "${mine.unsaved}" from local config outside hsocial`)}
        {mine.unsavedTail ? <span className="font-mono-code ml-1.5 text-[12px] text-[var(--text-secondary)]">Key ••••{mine.unsavedTail}</span> : null}
        {mine.unsavedBase ? <span className="font-mono-code ml-1.5 text-[12px] text-[var(--text-tertiary)]">({hostLabel(mine.unsavedBase)})</span> : null}
      </span>
        <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" disabled={Boolean(busy) || locked} onClick={() => void call('providers.adopt')}>{t('保存为卡片', 'Save as card')}</button></div>}

      {!switchable ? (
        <AgentAccount
          agent={agent}
          hostId={hostId}
          hostName={hostName}
          usesProvider={false}
          locked={locked}
          onToast={onToast}
          onChanged={() => { invalidateQuotaCache(); onReloadProviders?.(); onSwitched() }}
          quota={quota}
          onOpenUsage={onOpenUsage}
        />
      ) : !mine ? (!error && <Loader2 size={18} className="mx-auto mt-16 animate-spin text-[var(--text-tertiary)]" />) : (
        <ul className="prov-list">
          <AgentAccount
            key={`${hostId}:${agent.id}:${mine.current}`}
            agent={agent}
            hostId={hostId}
            hostName={hostName}
            usesProvider={mine.current !== 'official'}
            locked={locked}
            onToast={onToast}
            onChanged={() => { invalidateQuotaCache(); onReloadProviders?.(); onSwitched() }}
            switchable
            isOfficialActive={mine.current === 'official'}
            switching={busy === 'use:official'}
            onUseOfficial={() => void use('official', t('官方账号', 'the official account'))}
            quota={quota}
            onOpenUsage={onOpenUsage}
          />
          {mine.items.map((p, i) => (
            <ProviderCard
              key={p.id}
              provider={p}
              testResult={testMap[p.id]}
              icon={<ProviderIcon icon={p.icon} name={p.name} />}
              current={mine.current === p.id}
              busy={busy === `use:${p.id}` || busy === `test:${p.id}`}
              disabled={Boolean(busy) || locked}
              onUse={() => void use(p.id, p.name)}
              onEdit={locked ? undefined : () => edit(p)}
              menu={locked ? undefined : [
                { label: t('检测连通与延迟', 'Test connection'), onSelect: () => void test(p) },
                ...(p.custom ? [] : devices.map((d) => ({ label: t(`用到 ${d.name}`, `Use on ${d.name}`), detail: t('连同 Key 加密发过去', 'Sent encrypted, with its key'), onSelect: () => void copyTo(p, d) }))),
                { label: t('上移', 'Move up'), disabled: i === 0, onSelect: () => void call('providers.move', { id: p.id, delta: -1 }) },
                { label: t('下移', 'Move down'), disabled: i === mine.items.length - 1, onSelect: () => void call('providers.move', { id: p.id, delta: 1 }) },
                { label: t('删除', 'Delete'), danger: true, disabled: mine.current === p.id, detail: mine.current === p.id ? t('正在使用，先切到别家', 'In use. Switch away first') : undefined, onSelect: () => void call('providers.remove', { id: p.id }) },
              ]}
            />
          ))}
        </ul>
      )}

      {mine && !mine.items.length && state?.ccSwitch && !locked && <div className="set-note mt-3"><span className="flex-1">{t('检测到本机装有 CC Switch，可预览并勾选要复制过来的供应商（不改动原库）。', 'CC Switch detected locally. Preview and pick providers to copy (read-only).')}</span>
        <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" disabled={Boolean(busy)} onClick={() => void openCcImport()}>{t('预览并导入', 'Preview & import')}</button></div>}

      {bottom}
    </div></div>

    {ccModal.open && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4" role="dialog" aria-modal="true" aria-label={t('从 CC Switch 选择导入', 'Import from CC Switch')}>
        <div className="hs-sheet flex max-h-[82vh] w-full max-w-[580px] flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
            <div>
              <h3 className="text-[14.5px] font-semibold">{t('从本机 CC Switch 选择导入', 'Select providers from local CC Switch')}</h3>
              <p className="text-[12px] text-[var(--text-secondary)]">{t('仅只读复制你勾选的条目，密钥仅保留在本机 ~/.hsocial/providers。', 'Read-only copy of selected entries; keys stay encrypted/local in ~/.hsocial/providers.')}</p>
            </div>
            <button type="button" className="hs-icon-btn" onClick={() => setCcModal((o) => ({ ...o, open: false }))} aria-label={t('关闭', 'Close')}><X size={16} /></button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {ccModal.loading ? (
              <div className="flex justify-center py-12"><Loader2 size={18} className="animate-spin text-[var(--text-tertiary)]" /></div>
            ) : ccModal.error ? (
              <p role="alert" className="set-note-bad">{ccModal.error}</p>
            ) : !ccModal.items.length ? (
              <p className="py-10 text-center text-[13px] text-[var(--text-secondary)]">{t('CC Switch 里没有可导入的第三方供应商条目。', 'No third-party providers found in CC Switch.')}</p>
            ) : (
              <div className="space-y-2">
                {selectableCcIds.length > 0 && (
                  <div className="flex items-center justify-between pb-1 text-[12px] text-[var(--text-secondary)]">
                    <span>{t(`共发现 ${ccModal.items.length} 条，可新导入 ${selectableCcIds.length} 条`, `${ccModal.items.length} found, ${selectableCcIds.length} importable`)}</span>
                    <button type="button" className="set-link" onClick={() => setCcModal((o) => ({
                      ...o,
                      selected: o.selected.size === selectableCcIds.length ? new Set() : new Set(selectableCcIds),
                    }))}>
                      {ccModal.selected.size === selectableCcIds.length ? t('取消全选', 'Deselect all') : t('全选可导入项', 'Select all')}
                    </button>
                  </div>
                )}
                {ccModal.items.map((item) => {
                  const disabled = !item.compatible || item.imported
                  const checked = ccModal.selected.has(item.id)
                  const modelsSummary = providerModels(item.models)
                  return (
                    <label key={item.id} className={`flex items-start gap-3 rounded-[10px] border border-[var(--border-default)] px-3 py-2.5 ${disabled ? 'opacity-60' : 'cursor-pointer hover:bg-[var(--bg-hover)]'}`}>
                      <input
                        type="checkbox"
                        className="mt-1"
                        disabled={disabled}
                        checked={checked}
                        onChange={() => setCcModal((o) => {
                          const next = new Set(o.selected)
                          if (next.has(item.id)) next.delete(item.id)
                          else next.add(item.id)
                          return { ...o, selected: next }
                        })}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                          <span className="font-medium">{item.name}</span>
                          <span className="prov-tag">{AGENT_LABELS[item.agentId] || item.agentId}</span>
                          {item.keyTail && <span className="prov-tag font-mono-code">••••{item.keyTail}</span>}
                          {item.imported && <span className="prov-tag prov-tag-ok">{t('已导入', 'Imported')}</span>}
                          {!item.compatible && <span className="prov-tag">{t('依赖本地路由，不支持', 'Needs CC Switch routing')}</span>}
                        </div>
                        <div className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]">
                          {item.base ? hostLabel(item.base) : t('无独立地址', 'No standalone URL')}
                          {modelsSummary ? ` · ${modelsSummary}` : ''}
                        </div>
                      </div>
                    </label>
                  )
                })}
              </div>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-4 py-3">
            <button type="button" className="hs-btn-surface h-8 px-3.5 text-[12.5px]" onClick={() => setCcModal((o) => ({ ...o, open: false }))}>{t('取消', 'Cancel')}</button>
            <button type="button" className="set-btn-main" disabled={busy === 'cc-import' || ccModal.selected.size === 0} onClick={() => void confirmCcImport()}>
              {busy === 'cc-import' && <Loader2 size={13} className="animate-spin" />}
              {t(`导入已选（${ccModal.selected.size}）`, `Import selected (${ccModal.selected.size})`)}
            </button>
          </div>
        </div>
      </div>
    )}

    {linkModal.open && <PasteLinkModal state={linkModal} setState={setLinkModal} onSubmit={() => void submitLinkImport()} />}
  </>
}

function PasteLinkModal({
  state,
  setState,
  onSubmit,
}: {
  state: { open: boolean; raw: string; show: boolean; busy: boolean; error: string }
  setState: React.Dispatch<React.SetStateAction<{ open: boolean; raw: string; show: boolean; busy: boolean; error: string }>>
  onSubmit: () => void
}) {
  const { t } = useDesktopI18n()
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('从导入链接导入供应商', 'Import provider from link')}
      onClick={() => !state.busy && setState({ open: false, raw: '', show: false, busy: false, error: '' })}
    >
      <form
        className="hs-sheet w-full max-w-[520px] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit()
        }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div>
            <h3 className="text-[14.5px] font-semibold">{t('粘贴一键导入链接', 'Paste one-click import link')}</h3>
            <p className="text-[12px] text-[var(--text-secondary)]">
              {t('支持 hsocial://、ccswitch:// 与 hrouter:// 协议链接，解析后仍需人工核对才写入。', 'Accepts hsocial://, ccswitch:// and hrouter:// links. You will review all fields before saving.')}
            </p>
          </div>
          <button
            type="button"
            className="hs-icon-btn"
            disabled={state.busy}
            onClick={() => setState({ open: false, raw: '', show: false, busy: false, error: '' })}
            aria-label={t('关闭', 'Close')}
          >
            <X size={16} />
          </button>
        </div>
        <div className="space-y-3 p-4">
          <div className="relative">
            <input
              autoFocus
              type={state.show ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              value={state.raw}
              disabled={state.busy}
              onChange={(e) => setState((o) => ({ ...o, raw: e.target.value, error: '' }))}
              placeholder="hsocial://v1/import?resource=provider&app=..."
              className="hs-input font-mono-code h-9.5 w-full pr-10 pl-3 text-[12.5px]"
            />
            <button
              type="button"
              className="hs-icon-btn !absolute top-1 right-1"
              onClick={() => setState((o) => ({ ...o, show: !o.show }))}
              aria-label={state.show ? t('隐藏链接', 'Hide link') : t('显示链接', 'Show link')}
            >
              {state.show ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          {state.error && <p role="alert" className="set-note-bad !mb-0">{state.error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-4 py-3">
          <button
            type="button"
            className="hs-btn-surface h-8 px-3.5 text-[12.5px]"
            disabled={state.busy}
            onClick={() => setState({ open: false, raw: '', show: false, busy: false, error: '' })}
          >
            {t('取消', 'Cancel')}
          </button>
          <button type="submit" className="set-btn-main" disabled={state.busy || !state.raw.trim()}>
            {state.busy && <Loader2 size={13} className="animate-spin" />}
            {t('解析并核对', 'Parse & review')}
          </button>
        </div>
      </form>
    </div>
  )
}

type Item = { label: string; detail?: string; danger?: boolean; disabled?: boolean; onSelect: () => void }
function Menu({ label, items, busy }: { label: string; items: Item[]; busy?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={ref} type="button" className="hs-icon-btn" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{busy ? <Loader2 size={16} className="animate-spin" /> : <Ellipsis size={16} />}</button>
    {open && <Popover anchor={ref} role="menu" onClose={() => setOpen(false)}>
      {items.map((item) => <button key={item.label} type="button" role="menuitem" disabled={item.disabled} className={`set-menu-item ${item.danger ? 'set-menu-danger' : ''}`} onClick={() => { setOpen(false); item.onSelect() }}>{item.label}{item.detail && <small>{item.detail}</small>}</button>)}
    </Popover>}
  </>
}

function ProviderCard({ provider: p, testResult, icon, current, busy, disabled, onUse, onEdit, menu }: {
  provider: Provider; testResult?: TestResult; icon: ReactNode; current: boolean; busy: boolean; disabled: boolean; onUse: () => void; onEdit?: () => void; menu?: Item[]
}) {
  const { t } = useDesktopI18n()
  const mappedModels = isMapped(p.models) ? p.models : null
  const rolePairs = mappedModels ? ROLES.map((r) => [r[0].toUpperCase() + r.slice(1), mappedModels[r]] as const).filter(([, v]) => Boolean(v)) : []
  const singleModel = mappedModels ? '' : (p.models as string)
  const detail = [p.note, p.base ? hostLabel(p.base) : p.web].filter(Boolean).join(' · ') || p.base

  return <li className={`prov-card ${current ? 'prov-card-on' : ''}`}>
    <div className="prov-card-main">
      {icon}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-medium">{p.name}</span>
          <span className="prov-tag">{sourceLabel(p, t)}</span>
          {p.keyTail && <span className="prov-tag font-mono-code">Key ••••{p.keyTail}</span>}
          {testResult && (
            <span className={`prov-tag tabular-nums ${testResult.status === 'ok' ? 'prov-tag-ok' : testResult.status === 'auth' || testResult.status === 'error' || testResult.status === 'unreachable' ? 'prov-tag-bad' : ''}`}>
              {testResult.status === 'ok'
                ? `${testResult.ms} ms${testResult.models.length ? ` · ${testResult.models.length} ${t('模型', 'models')}` : ''}`
                : testResult.status === 'auth'
                  ? t('Key 无效', 'Invalid key')
                  : testResult.status === 'reachable'
                    ? `${testResult.ms} ms`
                    : t('连接失败', 'Unreachable')}
            </span>
          )}
        </div>
        <div className="prov-detail" title={p.base || detail}>{detail}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {current ? <span className="prov-using"><i />{t('使用中', 'In use')}</span>
          : <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" disabled={disabled} onClick={onUse}>
              {busy ? <Loader2 size={13} className="animate-spin" /> : t('启用', 'Use')}
            </button>}
        {onEdit && <button type="button" className="hs-icon-btn" onClick={onEdit} title={t('编辑', 'Edit')} aria-label={t(`编辑 ${p.name}`, `Edit ${p.name}`)}><Pencil size={15} /></button>}
        {menu && <Menu label={t(`${p.name} 的更多操作`, `More actions for ${p.name}`)} items={menu} />}
      </div>
    </div>
    {(rolePairs.length > 0 || singleModel) && (
      <div className="prov-card-foot font-mono-code">
        {rolePairs.length > 0
          ? rolePairs.map(([role, model]) => <span key={role}><span className="text-[var(--text-tertiary)]">{role} → </span>{model}</span>)
          : <span><span className="text-[var(--text-tertiary)]">{t('模型：', 'Model: ')}</span>{singleModel}</span>}
      </div>
    )}
  </li>
}

function PresetPicker({ agent, closeButton, onBack, onPick, onPasteLink }: { agent: AcpAgentInfo; closeButton: ReactNode; onBack: () => void; onPick: (form: Form) => void; onPasteLink?: () => void }) {
  const { t } = useDesktopI18n()
  const [query, setQuery] = useState('')
  const all = useMemo(() => presetsFor(agent.id), [agent.id])
  const label = (p: Preset) => t(p.zh ?? p.name, p.name)
  const q = query.trim().toLowerCase()
  const shown = all.filter((p) => !q || `${p.name} ${p.zh ?? ''} ${p.web} ${p.icon} ${p.versions.map((v) => `${v.l ?? ''} ${v.base}`).join(' ')}`.toLowerCase().includes(q))
  const start = (p?: Preset & { versions: Version[] }) => {
    const v = p?.versions[0]
    onPick({
      name: p ? label(p) : '', note: '', web: p?.web ?? '', icon: p?.icon ?? '', base: v?.base ?? '', key: '',
      models: v?.models ?? (agent.id === 'claude-code' ? { sonnet: '', opus: '', haiku: '' } : ''),
      protocol: v?.protocol, keyField: v?.keyField, versions: p?.versions, version: 0,
    })
  }
  const groups: Array<[Preset['group'], string]> = [['vendor', t('模型厂商', 'Model vendors')], ['platform', t('聚合平台', 'Platforms')], ['local', t('本地', 'Local')]]
  return <>
    <PageHead icon={<Back onClick={onBack} />} title={t(`添加 ${agent.name} 供应商`, `Add a provider for ${agent.name}`)}>{closeButton}</PageHead>
    <div className="set-scroll"><div className="set-body-wide">
      <div className="relative mb-4"><Search size={15} className="pointer-events-none absolute top-2.5 left-3 text-[var(--text-tertiary)]" />
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} aria-label={t('搜索供应商', 'Search providers')} placeholder={t('搜索名称或网址，例如 kimi、智谱、openrouter', 'Search by name or address')} className="hs-input h-9 w-full pr-3 pl-9 text-[13.5px]" /></div>
      <div className="prov-grid">
        <button type="button" className="prov-preset" onClick={() => start()}><span className="prov-icon"><Settings2 size={17} /></span><span className="min-w-0"><b>{t('自定义配置', 'Custom')}</b><small>{t('手动填写地址和 API Key', 'Enter an address and API key')}</small></span></button>
        {onPasteLink && <button type="button" className="prov-preset" onClick={onPasteLink}><span className="prov-icon"><Link2 size={17} /></span><span className="min-w-0"><b>{t('粘贴导入链接', 'Import from link')}</b><small>{t('兼容 hsocial:// 与 ccswitch://', 'Supports hsocial:// & ccswitch://')}</small></span></button>}
      </div>
      {groups.map(([id, title]) => {
        const list = shown.filter((p) => p.group === id)
        return list.length > 0 && <section key={id}><h3 className="prov-group">{title}</h3><div className="prov-grid">
          {list.map((p) => <button key={p.name} type="button" className="prov-preset" onClick={() => start(p)}><ProviderIcon icon={p.icon} name={label(p)} />
            <span className="min-w-0"><b>{label(p)}</b><small>{p.web.replace(/^https?:\/\/(www\.)?/, '').split('/')[0]}{p.versions.length > 1 && t(` · ${p.versions.length} 个版本`, ` · ${p.versions.length} versions`)}</small></span></button>)}
        </div></section>
      })}
      {!shown.length && <p className="set-row-detail mt-6 text-center">{t(`没有找到「${query}」，可以用自定义配置。`, `Nothing matches "${query}". Use a custom one.`)}</p>}
    </div></div>
  </>
}

const Back = ({ onClick }: { onClick: () => void }) => {
  const { t } = useDesktopI18n()
  return <button type="button" className="hs-icon-btn -ml-2" onClick={onClick} aria-label={t('返回', 'Back')} title={t('返回', 'Back')}><ArrowLeft size={17} /></button>
}

function reportTest(res: TestResult, name: string, onToast: Props['onToast'], t: (zh: string, en: string) => string) {
  if (res.status === 'ok') onToast('success', t(`${name} 连接正常`, `${name} is reachable`), `${res.ms} ms${res.models.length ? ` · ${res.models.length} ${t('个模型', 'models')}` : ''}`)
  else if (res.status === 'auth') onToast('error', t(`${name} 不接受这个 Key`, `${name} rejected this key`), t('检查是否复制完整，或到官网重新生成。', 'Check it was copied in full, or create a new one.'))
  else if (res.status === 'reachable') onToast('info', t(`能连上 ${name}，但它没有提供模型列表`, `${name} answers but offers no model list`), t(`HTTP ${res.code}，无法确认 Key 是否有效`, `HTTP ${res.code}. The key could not be checked`))
  else onToast('error', t(`连不上 ${name}`, `Could not reach ${name}`), res.code ? `HTTP ${res.code}` : t('检查地址和网络代理。', 'Check the address and your proxy.'))
}

function ProviderForm({ agent, hostId, hostName, initial, inUse, file, closeButton, onToast, onBack, onSave }: {
  agent: AcpAgentInfo; hostId: string; hostName?: string; initial: Form; inUse: boolean; file: string; closeButton: ReactNode; onToast: Props['onToast']; onBack: () => void; onSave: (provider: Form) => Promise<void>
}) {
  const { t } = useDesktopI18n()
  const [f, setF] = useState(initial)
  const [show, setShow] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const [busy, setBusy] = useState('')
  const [tried, setTried] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const set = (patch: Partial<Form>) => setF((old) => ({ ...old, ...patch }))
  const needKey = !f.id || (!f.custom && f.base !== initial.base)
  const wrong = {
    name: Boolean(f.id) && !f.name.trim(),
    key: needKey && !f.key.trim(),
    base: !f.custom && !/^https?:\/\/[^\s/]+/.test(f.base.trim()),
    models: Boolean(f.id) && !isMapped(f.models) && !f.models.trim(),
  }
  const fetchModels = async () => {
    setBusy('models')
    try {
      const res = await workspaceRpc<TestResult>(hostId, 'providers.test', { agentId: agent.id, provider: { id: f.id, base: f.base, key: f.key, protocol: f.protocol } })
      setModels(res.models)
      if (res.base) set({ base: res.base })
      if (res.status === 'ok' && res.models.length) onToast('success', t(`读到 ${res.models.length} 个模型`, `Found ${res.models.length} models`), t('在模型输入框里选择。', 'Pick one in the model field.'))
      else reportTest(res, f.name || t('供应商', 'The provider'), onToast, t)
    } catch (err) { onToast('error', t('获取失败', 'Could not load models'), err instanceof Error ? err.message : String(err)) }
    finally { setBusy('') }
  }
  const submit = async () => {
    setTried(true)
    if (Object.values(wrong).some(Boolean)) return
    setBusy('save')
    try { await onSave(f) } finally { setBusy('') }
  }
  const input = (key: 'name' | 'note' | 'web' | 'base', label: string, placeholder = '', error?: string) => <label className="set-field"><span>{label}</span>
    <input value={f[key]} onChange={(e) => set({ [key]: e.target.value })} placeholder={placeholder} aria-invalid={Boolean(tried && error)} className={`hs-input h-9 w-full px-3 text-[13.5px] ${key === 'base' ? 'font-mono-code' : ''}`} />
    {tried && error && <em role="alert">{error}</em>}</label>
  const modelInput = (value: string, onChange: (v: string) => void, label: string) => <input value={value} list="provider-models" aria-label={label} onChange={(e) => onChange(e.target.value)} className="hs-input font-mono-code h-9 w-full px-3 text-[13px]" />

  const redactedPreview = useMemo(() => buildRedactedPreview(agent.id, f), [agent.id, f])

  return <form className="contents" onSubmit={(e) => { e.preventDefault(); void submit() }}>
    <PageHead icon={<Back onClick={onBack} />} title={f.id ? t(`编辑 ${initial.name}`, `Edit ${initial.name}`) : t(`添加 ${agent.name} 供应商`, `Add a provider for ${agent.name}`)}>{closeButton}</PageHead>
    <div className="set-scroll"><div className="set-body">
      {f.versions && f.versions.length > 1 && <label className="set-field"><span>{t('版本', 'Version')}</span>
        <select value={f.version} className="hs-input h-9 w-full px-2.5 text-[13.5px]" onChange={(e) => { const v = f.versions![Number(e.target.value)]; set({ version: Number(e.target.value), base: v.base, models: v.models, protocol: v.protocol, keyField: v.keyField }) }}>
          {f.versions.map((v, i) => <option key={v.l} value={i}>{t(v.l ?? '', versionEn(v.l ?? ''))}</option>)}</select></label>}
      <div className="grid gap-x-4 sm:grid-cols-2">
        {input('name', t('名称', 'Name'), t('可留空', 'Optional'), wrong.name ? t('请填写名称', 'Enter a name') : undefined)}
        {input('note', t('备注', 'Note'), t('可选', 'Optional'))}
      </div>
      <div className="set-field"><span><label htmlFor="provider-key">API Key</label>
        {f.web && <button type="button" className="set-link" onClick={() => void openExternalUrl(f.web)}>{t('打开官网', 'Open website')}</button>}</span>
        <div className="relative"><input id="provider-key" type={show ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={f.key} onChange={(e) => set({ key: e.target.value })} aria-invalid={tried && wrong.key}
          placeholder={f.id && f.keyTail ? t(`已保存，尾号 ${f.keyTail}。不改就留空`, `Saved, ends in ${f.keyTail}. Leave blank to keep`) : ''} className="hs-input font-mono-code h-9 w-full pr-10 pl-3 text-[13px]" />
          <button type="button" className="hs-icon-btn !absolute top-1 right-1" onClick={() => setShow(!show)} aria-label={show ? t('隐藏 Key', 'Hide key') : t('显示 Key', 'Show key')}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</button></div>
        {tried && wrong.key ? <em role="alert">{f.id ? t('改了地址后，请重新填写 API Key', 'The address changed, so enter the key again') : t('请填写 API Key', 'Enter an API key')}</em> : <small>{hostName ? t(`加密发送，只保存在「${hostName}」上`, `Sent encrypted and stored only on ${hostName}`) : t('只保存在这台电脑上（0600 权限）', 'Stored only on this computer (0600)')}</small>}</div>
      {input('base', t('请求地址', 'Address'), 'https://', wrong.base ? t('要以 http:// 或 https:// 开头', 'Must start with http:// or https://') : undefined)}
      {agent.id === 'kimi' && <div className="set-field"><span>{t('接口', 'API format')}</span><Segmented<Protocol> label={t('接口', 'API format')} value={f.protocol ?? 'openai'} onChange={(protocol) => set({ protocol })} options={[['openai', 'OpenAI Chat'], ['anthropic', 'Anthropic']]} /></div>}
      <div className="set-field"><span>{isMapped(f.models) ? t('模型映射', 'Model mapping') : t('模型', 'Model')}
        {isMapped(f.models) && <Help title={t('模型映射', 'Model mapping')}>{t('Claude Code 按 Sonnet、Opus、Haiku 三档请求模型，这里决定每一档实际用哪个。留空就用原来的名字。模型支持 100 万上下文时，在名字后面加 [1m]。', 'Claude Code asks for Sonnet, Opus or Haiku. Choose the model each one really uses, or leave blank to keep the name. Add [1m] to a model with a 1M context.')}</Help>}
        <button type="button" className="set-link inline-flex items-center gap-1" disabled={Boolean(busy)} onClick={() => void fetchModels()}>{busy === 'models' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}{t('获取模型列表', 'Load models')}</button></span>
        {isMapped(f.models) ? <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 text-[13px]">
          {ROLES.map((role) => { const map = f.models as ClaudeModels, label = role[0].toUpperCase() + role.slice(1); return <div key={role} className="contents"><span className="text-[var(--text-secondary)]">{label}</span>{modelInput(map[role], (v) => set({ models: { ...map, [role]: v } }), label)}</div> })}
        </div> : modelInput(f.models, (v) => set({ models: v }), t('模型', 'Model'))}
        {tried && wrong.models && <em role="alert">{t('请填写模型', 'Enter a model')}</em>}
        {!f.id && !isMapped(f.models) && !f.models && <small>{t('可以留空，接入时自动选。地址带不带 /v1 都行。', 'Leave blank to have one picked. The address works with or without /v1.')}</small>}
        <datalist id="provider-models">{models.map((m) => <option key={m} value={m} />)}</datalist></div>

      {file && (
        <div className="mb-3 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12.5px]">
          <button type="button" className="flex w-full items-center justify-between text-left text-[var(--text-secondary)]" onClick={() => setShowPreview((v) => !v)}>
            <span>{t(`将写入 ${file}（脱敏预览）`, `Will write to ${file} (redacted preview)`)}</span>
            {showPreview ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          {showPreview && <pre className="prov-code font-mono-code">{redactedPreview}</pre>}
        </div>
      )}
      {inUse && <p className="set-row-detail">{t(`正在使用，保存后会立即写入 ${file}。`, `In use. Saving updates ${file} right away.`)}</p>}
    </div></div>
    <footer className="set-foot"><button type="button" className="hs-btn-surface h-8 px-3.5 text-[13px]" onClick={onBack}>{t('取消', 'Cancel')}</button>
      <button type="submit" className="set-btn-main" disabled={Boolean(busy)}>{busy === 'save' && <Loader2 size={14} className="animate-spin" />}{f.id ? t('保存', 'Save') : t('接入', 'Connect')}</button></footer>
  </form>
}
