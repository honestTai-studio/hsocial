import { ExternalLink, KeyRound, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { openExternalUrl, subscribeEvents } from '../../lib/api'
import { workspaceRpc, type ExecutionWorkspace } from '../../lib/execution'
import { useDesktopI18n } from '../../lib/i18n'
import type { AcpAgentInfo, AgentPrefs, OAuthProviderQuota } from '../../types'
import { AgentMark } from '../AgentMark'
import { Block, Card, Row, Segmented, Toggle } from './kit'

type Toast = (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
type Login = { state: 'idle' | 'waiting' | 'done' | 'error'; url?: string | null; code?: string | null; paste?: boolean; error?: string | null; supported?: boolean; signedIn?: boolean | null; account?: string | null }
const text = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Signs an agent in to its official account — and doubles as the unified Official Route card when switchable. */
export function AgentAccount({
  agent, hostId, hostName, usesProvider, locked, onChanged, onToast,
  switchable = false, isOfficialActive = false, switching = false, onUseOfficial,
  quota, onOpenUsage,
}: {
  agent: AcpAgentInfo
  hostId: string
  hostName?: string
  usesProvider: boolean
  locked: boolean
  onChanged: () => void
  onToast: Toast
  switchable?: boolean
  isOfficialActive?: boolean
  switching?: boolean
  onUseOfficial?: () => void
  quota?: OAuthProviderQuota | null
  onOpenUsage?: () => void
}) {
  const { t, isEn } = useDesktopI18n()
  const [login, setLogin] = useState<Login | null>(null)
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState('')
  const call = useCallback((step: string, params = {}) => workspaceRpc<Login>(hostId, `agentLogin.${step}`, { agentId: agent.id, ...params }), [agent.id, hostId])

  useEffect(() => {
    if (locked) return
    let live = true
    void call('status').then((next) => { if (live) setLogin(next) }).catch(() => {})
    return () => { live = false }
  }, [call, locked])

  const waiting = login?.state === 'waiting'
  useEffect(() => {
    if (!waiting) return
    let live = true
    const timer = setInterval(() => void call('status').then((next) => {
      if (!live) return
      setLogin(next)
      if (next.state === 'done') {
        onToast('success', t(`${agent.name} 已登录`, `${agent.name} is signed in`))
        onChanged()
      }
    }).catch(() => {}), 1500)
    return () => { live = false; clearInterval(timer) }
  }, [waiting, call, agent.name, onChanged, onToast, t])

  const canLogin = Boolean(login?.supported)
  const windows = quota?.windows ?? []
  const isSignedIn = Boolean(login?.signedIn || (quota?.authMode === 'oauth' && (quota?.status === 'ok' || quota?.status === 'connected_no_window')))
  const accountLabel = isSignedIn ? (login?.account?.trim() || null) : null
  const refreshedForQuotaRef = useRef('')

  useEffect(() => {
    const key = `${hostId}:${agent.id}`
    if (locked || !isSignedIn || login === null || login.signedIn === true || refreshedForQuotaRef.current === key) return
    refreshedForQuotaRef.current = key
    let live = true
    void call('status').then((next) => { if (live) setLogin(next) }).catch(() => {})
    return () => { live = false }
  }, [agent.id, call, hostId, isSignedIn, locked, login])

  if (!switchable && !canLogin && !windows.length) return null

  const run = async (work: () => Promise<Login>) => {
    setBusy(true)
    try { setLogin({ ...(login ?? { state: 'idle' }), ...await work() }) } catch (err) { onToast('error', t('登录没有完成', 'Not signed in'), text(err)) } finally { setBusy(false) }
  }
  const start = () => run(async () => {
    const next = await call('start')
    if (next.url) void openExternalUrl(next.url)
    return next
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => { const next = await call('submit', { code }); setCode(''); return next })
  }

  const detail = login?.state === 'error'
    ? (login.error || t('登录失败', 'Sign-in failed'))
    : waiting
      ? t('在打开的网页里登录，完成后这里会自动更新。', 'Sign in on the page that opened. This updates by itself.')
      : isSignedIn
        ? (usesProvider
          ? t('官方账号已登录（当前走下方供应商，不消耗官方额度）', 'Signed in (a provider below is active; official quota is unused)')
          : t('官方账号已登录，直接使用智能体自带订阅与额度', 'Signed in with your official subscription and quota'))
        : canLogin
          ? (hostName ? t(`在你这里登录，账号只保存在「${hostName}」上`, `Sign in here. The account is stored only on ${hostName}`) : t('使用智能体官方订阅登录与额度', 'Sign in with your official subscription'))
          : t('用智能体自己的登录和额度', "Uses the agent's own sign-in and quota")

  const quotaStrip = (windows.length > 0 || onOpenUsage) && (
    <div className="prov-card-foot">
      {windows.slice(0, 3).map((w) => {
        const left = Math.round(w.remainingPercent ?? 100 - (w.usedPercent ?? 0))
        const tone = left <= 5 ? 'var(--danger)' : left <= 25 ? 'var(--warning)' : 'var(--success)'
        return (
          <span key={w.id} className="inline-flex items-center gap-1.5 tabular-nums">
            <span className="text-[var(--text-tertiary)]">{(isEn && w.enLabel) || w.label}</span>
            <span className="inline-block h-1.5 w-10 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
              <span className="block h-full rounded-full" style={{ width: `${Math.max(0, Math.min(100, left))}%`, background: tone }} />
            </span>
            <span className="font-medium text-[var(--text-primary)]">{left}%</span>
          </span>
        )
      })}
      {quota?.planLabel && <span className="prov-tag">{quota.planLabel}</span>}
      {onOpenUsage && (
        <button type="button" className="set-link ml-auto" onClick={onOpenUsage}>
          {t('查看完整用量 →', 'Full usage →')}
        </button>
      )}
    </div>
  )

  const waitingPanel = waiting && (
    <div className="border-t border-[var(--border-subtle)] px-3.5 py-3 text-[13px] space-y-2.5">
      {login?.code && <p>{t('网页要求输入时，填这个码：', 'When the page asks for a code, enter:')} <b className="font-mono-code ml-1 text-[15px] tracking-wider select-all">{login.code}</b></p>}
      {login?.paste && <form onSubmit={submit} className="flex gap-2"><input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} aria-label={t('登录码', 'Sign-in code')} placeholder={t('登录后网页会给一段码，粘贴到这里', 'Paste the code the page shows after signing in')} className="hs-input font-mono-code h-8 min-w-0 flex-1 px-2.5 text-[12.5px]" />
        <button type="submit" className="hs-btn-primary h-8 px-3.5 text-[12.5px] disabled:opacity-45" disabled={!code.trim() || busy}>{t('完成', 'Done')}</button></form>}
      {login?.url && <button type="button" className="set-link inline-flex items-center gap-1" onClick={() => void openExternalUrl(login.url!)}><ExternalLink size={12} />{t('重新打开登录页', 'Open the page again')}</button>}
    </div>
  )

  if (switchable) {
    return (
      <li className={`prov-card ${isOfficialActive ? 'prov-card-on' : ''}`}>
        <div className="prov-card-main">
          <span className="prov-icon"><AgentMark agentId={agent.id} size={20} /></span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-medium">{t('官方账号', 'Official account')}</span>
              {canLogin && (
                <span className={`prov-tag ${isSignedIn ? 'prov-tag-ok' : ''}`}>
                  {isSignedIn ? t('已登录', 'Signed in') : t('未登录', 'Not signed in')}
                </span>
              )}
              {accountLabel && <span className="font-mono-code truncate text-[12px] text-[var(--text-secondary)]">{accountLabel}</span>}
            </div>
            <div className="prov-detail">{detail}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canLogin && (waiting
              ? <button type="button" className="hs-btn-surface h-7.5 px-2.5 text-[12px]" onClick={() => void run(() => call('cancel'))}>{t('取消', 'Cancel')}</button>
              : <button type="button" className={`${isSignedIn ? 'hs-btn-surface' : 'hs-btn-primary'} inline-flex h-7.5 items-center gap-1 px-2.5 text-[12px]`} disabled={busy || locked} onClick={() => void start()}>
                  {busy && <Loader2 size={12} className="animate-spin" />}
                  {isSignedIn ? t('换号', 'Switch') : t('登录', 'Sign in')}
                </button>
            )}
            {isOfficialActive ? (
              <span className="prov-using"><i />{t('使用中', 'In use')}</span>
            ) : onUseOfficial && (
              <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" disabled={switching || locked} onClick={onUseOfficial}>
                {switching ? <Loader2 size={13} className="animate-spin" /> : t('切回官方', 'Use official')}
              </button>
            )}
          </div>
        </div>
        {waitingPanel}
        {quotaStrip}
      </li>
    )
  }

  return <div className="mb-3.5"><Card>
    <Row title={isSignedIn ? (accountLabel ? t(`官方账号 · ${accountLabel}`, `Official account · ${accountLabel}`) : t('官方账号已登录', 'Official account signed in')) : t('登录官方账号', 'Sign in to the official account')} icon={<KeyRound size={16} className="text-[var(--icon-default)]" />} detail={detail}>
      {canLogin && (waiting ? <button type="button" className="hs-btn-surface h-7.5 px-3 text-[12.5px]" onClick={() => void run(() => call('cancel'))}>{t('取消', 'Cancel')}</button>
        : <button type="button" className={`${isSignedIn ? 'hs-btn-surface' : 'hs-btn-primary'} inline-flex h-7.5 items-center gap-1.5 px-3 text-[12.5px]`} disabled={busy || locked} onClick={() => void start()}>
          {busy && <Loader2 size={13} className="animate-spin" />}{isSignedIn ? t('换个账号', 'Switch account') : t('登录', 'Sign in')}</button>)}
    </Row>
    {waitingPanel}
    {quotaStrip}
  </Card></div>
}

/** What this agent does with a message sent while it works, and the model it starts with. */
export function AgentBehaviour({ agent, locked, onSave, mappingNote }: { agent: AcpAgentInfo; locked: boolean; onSave: (prefs: Partial<AgentPrefs>) => void; mappingNote?: string }) {
  const { t } = useDesktopI18n()
  const prefs = agent.prefs
  if (!prefs) return null
  const canSteer = agent.capabilities?.steering === 'supported'
  const model = agent.models.find((m) => m.id === prefs.modelId)
  const efforts = model?.efforts ?? []
  return <div className="mt-5">
    <h3 className="mb-2 px-1 text-[12.5px] font-medium text-[var(--text-secondary)]">{t('运行与模型偏好', 'Model & runtime behaviour')}</h3>
    <Card>
      <Row wrap title={t('默认模型', 'Default model')} detail={mappingNote || t('新会话从它开始，会话里随时能换。', 'New sessions start with it. You can still change it in a session.')}>
        <select aria-label={t('默认模型', 'Default model')} disabled={locked} value={model ? prefs.modelId ?? '' : ''} onChange={(e) => onSave({ modelId: e.target.value || null, effort: null })} className="hs-input h-7.5 max-w-[220px] px-2 text-[12.5px]">
          <option value="">{t('跟随智能体', 'Agent decides')}</option>
          {agent.models.map((m) => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
        </select>
        {efforts.length > 0 && <select aria-label={t('思考强度', 'Effort')} disabled={locked} value={prefs.effort ?? ''} onChange={(e) => onSave({ effort: e.target.value || null })} className="hs-input h-7.5 px-2 text-[12.5px]">
          <option value="">{t('默认强度', 'Default effort')}</option>
          {efforts.map((e) => <option key={e} value={e}>{e}</option>)}
        </select>}
      </Row>
      <Row wrap title={t('运行时再发消息', 'Messages while it works')} help={t('引导：马上告诉它，它会边做边调整。排队：等这一轮做完再处理。', 'Steer: it hears you at once and adjusts. Queue: handled after the current turn.')}
        detail={canSteer ? undefined : t('这个智能体只支持排队', 'This agent can only queue')}>
        {canSteer && <Segmented<'steer' | 'queue'> label={t('运行时再发消息', 'Messages while it works')} value={prefs.followUp ?? 'steer'} onChange={(followUp) => !locked && onSave({ followUp })} options={[['steer', t('引导', 'Steer')], ['queue', t('排队', 'Queue')]]} />}
      </Row>
    </Card>
  </div>
}

type Memory = { id: string; text: string; projectId: string | null; at: string }
type MemoryState = { enabled: boolean; items: Memory[] }

/** What all agents on one device remember about the user. */
export function MemoryPage({ hostId, locked, onToast }: { hostId: string; locked: boolean; onToast: Toast }) {
  const { t } = useDesktopI18n()
  const [state, setState] = useState<MemoryState | null>(null)
  const [projects, setProjects] = useState<ExecutionWorkspace['projects']>([])
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  useEffect(() => {
    let live = true
    setState(null); setError('')
    void workspaceRpc<MemoryState>(hostId, 'memory.list').then((next) => { if (live) setState(next) }).catch((err) => { if (live) setError(text(err)) })
    void workspaceRpc<ExecutionWorkspace>(hostId, 'acp.workspace').then((w) => { if (live) setProjects(w.projects ?? []) }).catch(() => {})
    const stop = subscribeEvents((raw) => {
      const ev = hostId === 'local' ? raw : raw?.channel === 'peer:event' && raw.hostId === hostId ? raw.event : null
      if (live && ev?.channel === 'memory:updated') setState(ev.memory as MemoryState)
    }, () => {})
    return () => { live = false; stop() }
  }, [hostId])
  const call = async (method: string, params: Record<string, unknown>) => {
    try { setState(await workspaceRpc<MemoryState>(hostId, method, params)); return true } catch (err) { onToast('error', t('没有保存', 'Not saved'), text(err)); return false }
  }
  const add = async (e: FormEvent) => { e.preventDefault(); if (draft.trim() && await call('memory.save', { text: draft })) setDraft('') }
  const commit = async () => {
    const old = editing && state?.items.find((x) => x.id === editing.id)
    if (editing && old && editing.text.trim() && editing.text.trim() !== old.text) await call('memory.save', { id: editing.id, text: editing.text })
    setEditing(null)
  }
  if (error) return <p role="alert" className="set-note-bad">{t(`读取失败：${error}`, `Could not load: ${error}`)}</p>
  if (!state) return <Loader2 size={18} className="mx-auto mt-16 animate-spin text-[var(--text-tertiary)]" />
  return <>
    <Card><Row title={t('记住我的偏好', 'Remember my preferences')} detail={t('对任何一个智能体说“记住……”，其他智能体也会知道。新会话生效。', 'Tell any agent to remember something and all of them know it, from the next session on.')}>
      <Toggle checked={state.enabled} disabled={locked} label={t('记住我的偏好', 'Remember my preferences')} onChange={(enabled) => void call('memory.enable', { enabled })} /></Row></Card>
    <div className="h-5" />
    <Block title={t(`记住的内容（${state.items.length}）`, `Remembered (${state.items.length})`)}><Card>
      <form onSubmit={(e) => void add(e)} className="set-extra relative flex gap-2">
        <input value={draft} maxLength={400} disabled={locked} onChange={(e) => setDraft(e.target.value)} aria-label={t('添加一条', 'Add one')} placeholder={t('添加一条，例如：默认用中文回复', 'Add one, e.g. answer in English')} className="hs-input h-8 min-w-0 flex-1 px-2.5 text-[13px]" />
        <button type="submit" disabled={locked || !draft.trim()} className="hs-btn-surface h-8 px-3.5 text-[12.5px]">{t('添加', 'Add')}</button>
      </form>
      {state.items.map((x) => <div key={x.id} className="set-row group">
        <div className="min-w-0 flex-1">
          {editing?.id === x.id ? <input autoFocus value={editing.text} maxLength={400} aria-label={t('修改这条记忆', 'Edit this memory')} className="hs-input h-8 w-full px-2.5 text-[13px]" onChange={(e) => setEditing({ id: x.id, text: e.target.value })}
            onBlur={() => void commit()} onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') void commit(); if (e.key === 'Escape') { e.stopPropagation(); setEditing(null) } }} />
            : <button type="button" disabled={locked} title={t('点击修改', 'Click to edit')} className="w-full text-left text-[13.5px] break-words" onClick={() => setEditing({ id: x.id, text: x.text })}>{x.text}</button>}
          {x.projectId && <div className="set-row-detail">{t('只用于 ', 'Only for ')}{projects.find((p) => p.id === x.projectId)?.name ?? t('一个项目', 'one project')}</div>}
        </div>
        <button type="button" className="hs-icon-btn" disabled={locked} onClick={() => void call('memory.remove', { id: x.id })} aria-label={t(`删除：${x.text}`, `Remove: ${x.text}`)} title={t('删除', 'Remove')}><Trash2 size={14} /></button>
      </div>)}
      {!state.items.length && <p className="set-row-detail px-4 pb-4">{t('还没有内容。', 'Nothing yet.')}</p>}
    </Card></Block>
  </>
}
