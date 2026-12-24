import { ArrowLeft, Download, Ellipsis, Eye, EyeOff, Loader2, Pencil, Play, Plus, Search, Settings2 } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import presetData from '../../lib/provider-presets.json'
import { openExternalUrl, rpc } from '../../lib/api'
import { workspaceRpc } from '../../lib/execution'
import { useDesktopI18n } from '../../lib/i18n'
import type { AcpAgentInfo, RemotePeerSummary } from '../../types'
import { AgentMark } from '../AgentMark'
import { Help, PageHead, Popover, Segmented } from './kit'

type ClaudeModels = { sonnet: string; opus: string; haiku: string }
type Models = string | ClaudeModels
type Protocol = 'anthropic' | 'openai'
export interface Provider {
  id: string; name: string; note: string; web: string; icon: string; base: string; models: Models
  keyTail: string; protocol?: Protocol; keyField?: string; custom?: boolean
}
export interface AgentProviders { file: string; current: string | null; unsaved: string | null; items: Provider[]; error?: string }
/** Agents whose provider can be switched. */
export const PROVIDER_AGENTS = ['claude-code', 'codex', 'kimi', 'gemini', 'qwen', 'opencode']
export interface ProvidersState { agents: Record<string, AgentProviders>; ccSwitch: boolean }
type TestResult = { base?: string; status: 'ok' | 'auth' | 'reachable' | 'error' | 'unreachable'; code?: number; ms: number; models: string[] }
type Version = { l?: string; base: string; models: Models; protocol?: Protocol; keyField?: string }
type Preset = { name: string; zh?: string; web: string; icon: string; group: 'vendor' | 'platform' | 'local'; agents: Record<string, Version[]> }
type Form = Omit<Provider, 'id' | 'keyTail'> & { id?: string; key: string; keyTail?: string; versions?: Version[]; version: number }

const PRESETS = presetData as unknown as Preset[]
const ICONS = import.meta.glob<string>('../../assets/provider-icons/*.svg', { query: '?raw', import: 'default', eager: true })
const iconSvg = (id: string) => ICONS[`../../assets/provider-icons/${id}.svg`]

const ROLES = ['sonnet', 'opus', 'haiku'] as const
const isMapped = (m: Models): m is ClaudeModels => typeof m === 'object'
export const providerModels = (m: Models) => (isMapped(m) ? [...new Set(ROLES.map((r) => m[r]).filter(Boolean))] : [m]).join(' · ')
const VERSION_EN: Array<[string, string]> = [['按量付费', 'Pay as you go'], ['编程订阅', 'Coding plan'], ['企业', 'Enterprise'], ['国内', 'China'], ['海外', 'Global']]
const versionEn = (label: string) => VERSION_EN.reduce((text, [zh, en]) => text.replace(zh, en), label)
const presetsFor = (agentId: string) => PRESETS.flatMap((p) => {
  const versions = p.agents[agentId === 'qwen' ? 'opencode' : agentId]
  return versions ? [{ ...p, versions }] : []
})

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
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onOpenUsage?: () => void
  /** Other devices a provider can be copied to. */
  devices?: RemotePeerSummary[]
  /** Sign-in and behaviour, shown above the providers. */
  top?: ReactNode
  closeButton: ReactNode
}

export function ProvidersPage({ agent, hostId, hostName, locked = false, error, notice, hostSelect, state, onState, onSwitched, onToast, onOpenUsage, devices = [], top, closeButton }: Props) {
  const { t } = useDesktopI18n()
  const [view, setView] = useState<'list' | 'pick'>('list')
  const [form, setForm] = useState<Form | null>(null)
  const [busy, setBusy] = useState('')
  const mine = state?.agents[agent.id]
  const switchable = PROVIDER_AGENTS.includes(agent.id)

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

  const use = async (id: string, name: string) => {
    if (!await call('providers.use', { id }, `use:${id}`)) return
    onSwitched()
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
  const importCc = async () => {
    const res = await call<ProvidersState & { added: number; skipped: number }>('providers.importCcSwitch')
    if (res) onToast('success', t(`已导入 ${res.added} 个供应商`, `Imported ${res.added} providers`), res.skipped ? t(`${res.skipped} 个需要 CC Switch 的路由或账号，没有导入`, `${res.skipped} need CC Switch routing or accounts and were skipped`) : undefined)
  }
  const test = async (p: Provider) => {
    setBusy(`test:${p.id}`)
    try { reportTest(await workspaceRpc<TestResult>(hostId, 'providers.test', { agentId: agent.id, provider: { id: p.id } }), p.name, onToast, t) }
    catch (err) { onToast('error', t('检测失败', 'Check failed'), err instanceof Error ? err.message : String(err)) }
    finally { setBusy('') }
  }

  if (form) {
    return <ProviderForm agent={agent} hostId={hostId} hostName={hostName} initial={form} inUse={Boolean(form.id) && mine?.current === form.id} file={mine?.file ?? ''} closeButton={closeButton} onToast={onToast}
      onBack={() => { setForm(null); if (form.id) setView('list') }}
      onSave={async (provider) => {
        const next = await call(form.id ? 'providers.save' : 'providers.connect', { provider })
        if (!next) return
        setForm(null); setView('list')
        if (!form.id || mine?.current === form.id) onSwitched()
        onToast('success', form.id ? t(`已保存 ${provider.name}`, `Saved ${provider.name}`) : t(`已接入，${agent.name} 现在用它`, `Connected. ${agent.name} uses it now.`))
      }} />
  }
  if (view === 'pick') return <PresetPicker agent={agent} closeButton={closeButton} onBack={() => setView('list')} onPick={setForm} />

  const edit = ({ id, ...p }: Provider) => setForm({ ...p, id, key: '', version: 0 })
  return <>
    <PageHead icon={<AgentMark agentId={agent.id} size={20} />} title={agent.name} sub={switchable ? t('账号和供应商', 'Account and providers') : t('账号', 'Account')}
      extra={<Help title={t('怎么生效', 'How it applies')}>{t(`切换会改写 ${mine?.file ?? '配置文件'} 里的地址、Key 和模型，其他内容不动，终端里会一起换。正在进行的回复不受影响，下一条消息开始用新的供应商。`, `Switching rewrites only the address, key and model in ${mine?.file ?? 'the config file'}, so the terminal follows too. A reply in progress is not affected; the next message uses the new provider.`)}</Help>}>
      {hostSelect}
      {switchable && <button type="button" className="set-btn-main" disabled={!mine || locked} onClick={() => setView('pick')}><Plus size={15} />{t('添加供应商', 'Add provider')}</button>}
      {switchable && ((state?.ccSwitch && !locked) || onOpenUsage) && <Menu label={t('更多操作', 'More actions')} items={[
        ...(state?.ccSwitch && !locked ? [{ label: t('从 CC Switch 导入', 'Import from CC Switch'), onSelect: () => void importCc() }] : []),
        ...(onOpenUsage ? [{ label: t('查看官方额度', 'Official quota'), onSelect: onOpenUsage }] : []),
      ]} />}
      {closeButton}
    </PageHead>
    <div className="set-scroll"><div className="set-body-wide">
      {top}
      {error && <p role="alert" className="set-note-bad">{error}</p>}
      {notice && <p className="set-note">{notice}</p>}
      {mine?.error && <p role="alert" className="set-note-bad">{mine.error}</p>}
      {mine?.unsaved && <div className="set-note"><span className="flex-1">{t(`正在用「${mine.unsaved}」，它是在别处配置的。`, `Using "${mine.unsaved}", configured elsewhere.`)}</span>
        <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" disabled={Boolean(busy) || locked} onClick={() => void call('providers.adopt')}>{t('保存到列表', 'Save to list')}</button></div>}
      {!switchable ? null : !mine ? !error && <Loader2 size={18} className="mx-auto mt-16 animate-spin text-[var(--text-tertiary)]" /> : <ul className="prov-list">
        <ProviderCard name={t('官方账号', 'Official account')} detail={t('用智能体自己的登录和额度', "The agent's own sign-in and quota")} icon={<span className="prov-icon"><AgentMark agentId={agent.id} size={20} /></span>}
          current={mine.current === 'official'} busy={busy === 'use:official'} disabled={Boolean(busy) || locked} onUse={() => void use('official', t('官方账号', 'the official account'))} />
        {mine.items.map((p, i) => <ProviderCard key={p.id} name={p.name} detail={p.note || p.web || p.base} models={providerModels(p.models)} icon={<ProviderIcon icon={p.icon} name={p.name} />}
          current={mine.current === p.id} busy={busy === `use:${p.id}` || busy === `test:${p.id}`} disabled={Boolean(busy) || locked} onUse={() => void use(p.id, p.name)} onEdit={locked ? undefined : () => edit(p)}
          menu={locked ? undefined : [
            { label: t('检测连通', 'Check connection'), onSelect: () => void test(p) },
            ...(p.custom ? [] : devices.map((d) => ({ label: t(`用到 ${d.name}`, `Use on ${d.name}`), detail: t('连同 Key 加密发过去', 'Sent encrypted, with its key'), onSelect: () => void copyTo(p, d) }))),
            { label: t('上移', 'Move up'), disabled: i === 0, onSelect: () => void call('providers.move', { id: p.id, delta: -1 }) },
            { label: t('下移', 'Move down'), disabled: i === mine.items.length - 1, onSelect: () => void call('providers.move', { id: p.id, delta: 1 }) },
            { label: t('删除', 'Delete'), danger: true, disabled: mine.current === p.id, detail: mine.current === p.id ? t('正在使用，先切到别家', 'In use. Switch away first') : undefined, onSelect: () => void call('providers.remove', { id: p.id }) },
          ]} />)}
      </ul>}
      {mine && !mine.items.length && state?.ccSwitch && !locked && <div className="set-note mt-3"><span className="flex-1">{t('检测到 CC Switch，可以把里面的供应商复制过来。', 'CC Switch is installed. Its providers can be copied over.')}</span>
        <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" disabled={Boolean(busy)} onClick={() => void importCc()}>{t('导入', 'Import')}</button></div>}
    </div></div>
  </>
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

function ProviderCard({ name, detail, models, icon, current, busy, disabled, onUse, onEdit, menu }: {
  name: string; detail: string; models?: string; icon: ReactNode; current: boolean; busy: boolean; disabled: boolean; onUse: () => void; onEdit?: () => void; menu?: Item[]
}) {
  const { t } = useDesktopI18n()
  return <li className={`prov-card ${current ? 'prov-card-on' : ''}`}>
    {icon}
    <div className="min-w-0 flex-1"><div className="truncate font-medium">{name}</div><div className="prov-detail">{detail}</div></div>
    {models && <span className="prov-models">{models}</span>}
    <div className="flex shrink-0 items-center gap-0.5">
      {current ? <span className="prov-using"><i />{t('使用中', 'In use')}</span>
        : <button type="button" className="hs-icon-btn" disabled={disabled} onClick={onUse} title={t('切换', 'Switch')} aria-label={t(`切换到 ${name}`, `Switch to ${name}`)}>{busy ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}</button>}
      {onEdit && <button type="button" className="hs-icon-btn" onClick={onEdit} title={t('编辑', 'Edit')} aria-label={t(`编辑 ${name}`, `Edit ${name}`)}><Pencil size={15} /></button>}
      {menu && <Menu label={t(`${name} 的更多操作`, `More actions for ${name}`)} items={menu} />}
    </div>
  </li>
}

function PresetPicker({ agent, closeButton, onBack, onPick }: { agent: AcpAgentInfo; closeButton: ReactNode; onBack: () => void; onPick: (form: Form) => void }) {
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
      <div className="prov-grid"><button type="button" className="prov-preset" onClick={() => start()}><span className="prov-icon"><Settings2 size={17} /></span><span className="min-w-0"><b>{t('自定义配置', 'Custom')}</b><small>{t('手动填写地址和 API Key', 'Enter an address and API key')}</small></span></button></div>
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
  if (res.status === 'ok') onToast('success', t(`${name} 连接正常`, `${name} is reachable`), `${res.ms} ms`)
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
        {tried && wrong.key ? <em role="alert">{f.id ? t('改了地址后，请重新填写 API Key', 'The address changed, so enter the key again') : t('请填写 API Key', 'Enter an API key')}</em> : <small>{hostName ? t(`加密发送，只保存在「${hostName}」上`, `Sent encrypted and stored only on ${hostName}`) : t('只保存在这台电脑上', 'Stored only on this computer')}</small>}</div>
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
      {inUse && <p className="set-row-detail">{t(`正在使用，保存后会立即写入 ${file}。`, `In use. Saving updates ${file} right away.`)}</p>}
    </div></div>
    <footer className="set-foot"><button type="button" className="hs-btn-surface h-8 px-3.5 text-[13px]" onClick={onBack}>{t('取消', 'Cancel')}</button>
      <button type="submit" className="set-btn-main" disabled={Boolean(busy)}>{busy === 'save' && <Loader2 size={14} className="animate-spin" />}{f.id ? t('保存', 'Save') : t('接入', 'Connect')}</button></footer>
  </form>
}
