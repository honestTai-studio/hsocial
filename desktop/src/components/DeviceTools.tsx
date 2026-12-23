import { Check, ChevronRight, CircleDashed, Minus, Plus, RefreshCw, SquarePen } from 'lucide-react'
import { useEffect, useState } from 'react'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type { AcpAgentInfo, AcpAgentsResponse, RemotePeerSummary } from '../types'
import { AgentMark } from './AgentMark'
import { OsGlyph, peerTransportLabel } from './OsGlyph'

interface Props {
  peers: RemotePeerSummary[]
  initialHost: string
  platform?: string
  onNew: (hostId: string, agent?: AcpAgentInfo) => void
  onManage: () => void
}

export function DeviceTools({ peers, initialHost, platform, onNew, onManage }: Props) {
  const { t, isEn } = useDesktopI18n()
  const [host, setHost] = useState(initialHost)
  const [catalog, setCatalog] = useState<AcpAgentsResponse>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const local = host === 'local'
  const selected = peers.find((p) => p.hostId === host && !p.revoked)
  const online = local || !!selected?.online
  useEffect(() => {
    let live = true
    setCatalog(undefined)
    setError('')
    if (online) void rpc<AcpAgentsResponse>(local ? 'acp.agents' : 'peers.agents', { hostId: host, refresh: revision > 0 })
      .then((data) => { if (live) setCatalog(data) })
      .catch((err) => { if (live) setError(err.message) })
    return () => { live = false }
  }, [host, local, online, revision])
  const labels = {
    attachments: t('文件引用', 'File references'), mcp: t('自动挂载工具', 'Managed tools'),
    delegation: t('委派任务', 'Delegation'), steering: t('运行中实时追问', 'Live steering'),
    resume: t('原生恢复上下文', 'Native resume'), reasoning: t('调整思考强度', 'Reasoning effort'),
  }
  const devices = [{ hostId: 'local', name: t('本机', 'This device'), platform: platform || 'darwin', online: true, headless: false }, ...peers.filter((p) => !p.revoked)]
  return <div className="min-h-0 flex-1 overflow-y-auto px-2 text-[12px] text-[var(--text-primary)]">
    {devices.map((device) => <div key={device.hostId} className={`mb-1 flex items-center rounded-lg px-2 hover:bg-[var(--bg-hover)] ${device.hostId === host ? 'bg-[var(--bg-selected)]' : ''}`}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left" onClick={() => { setHost(device.hostId); setRevision(0) }}>
        <OsGlyph size={15} platform={device.platform} headless={device.headless} />
        <span className="truncate">{device.name}</span><span className={`ml-auto h-1.5 w-1.5 shrink-0 rounded-full ${device.online ? 'bg-[var(--success)]' : 'bg-[var(--text-disabled)]'}`} />
      </button>
      <button className="hs-icon-btn !h-6 !w-6" title={t('在此设备发起会话', 'New session here')} onClick={() => onNew(device.hostId)}><SquarePen size={13} /></button>
    </div>)}
    <button className="flex items-center gap-2 px-2 py-1.5 text-[var(--text-secondary)] hover:text-[var(--accent)]" onClick={onManage}><Plus size={14} />{t('配对与管理设备', 'Pair & manage devices')}</button>
    <div className="mt-3 flex items-center justify-between border-t border-[var(--border-subtle)] px-2 pt-3 font-semibold">
      {t('可用 Agent', 'Available agents')}
      <button disabled={!online} title={t('刷新 Agent', 'Refresh agents')} className="hs-icon-btn !h-6 !w-6" onClick={() => setRevision((n) => n + 1)}><RefreshCw size={12} /></button>
    </div>
    {selected && <p className="px-2 pb-2 text-[11px] text-[var(--text-tertiary)]">{peerTransportLabel(selected, isEn)}{selected.latencyMs != null ? ` · ${selected.latencyMs} ms` : ''} · {selected.grant === 'readonly' ? t('只读', 'Read only') : selected.grant === 'full' ? t('完全访问', 'Full access') : t('写入确认', 'Ask on write')}</p>}
    {!online || error || !catalog || !catalog.agents.some((ag) => ag.installed)
      ? <p className="p-2 text-[var(--text-tertiary)]">{!online ? t('设备离线', 'Offline') : error || (!catalog ? t('正在读取…', 'Loading…') : t('未发现已安装的 Agent', 'No installed agents'))}</p>
      : catalog.agents.filter((ag) => ag.installed).map((ag) => <details key={ag.id} className="group mb-1 rounded-lg open:bg-[var(--bg-subtle)]">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 py-2 hover:bg-[var(--bg-hover)]">
          <ChevronRight size={11} className="group-open:rotate-90" /><AgentMark agentId={ag.id} size={14} /><span className="min-w-0 flex-1 truncate">{ag.name}</span>
          <span className="text-[10px] uppercase text-[var(--text-tertiary)]">{ag.protocol}</span>
        </summary>
        <div className="space-y-1 px-3 pb-2 text-[11px] text-[var(--text-secondary)]">
          {!!ag.defaultModel && <div className="truncate pb-1">{ag.defaultModel}</div>}
          {ag.capabilities && (Object.keys(labels) as Array<keyof typeof labels>).map((key) => {
            const status = ag.capabilities?.[key]
            const Icon = status === 'supported' ? Check : status === 'partial' ? CircleDashed : Minus
            return <div key={key} className="flex items-center justify-between"><span>{labels[key]}</span><span className="inline-flex items-center gap-1"><Icon size={11} />{status === 'partial' ? t('依适配器', 'Adapter') : status === 'supported' ? t('支持', 'Yes') : t('未接入', 'No')}</span></div>
          })}
          <button type="button" onClick={() => onNew(host, ag)} className="hs-btn-surface mt-2 h-7 w-full text-[11.5px]">{t('用此 Agent 新建会话', 'Start session with this agent')}</button>
        </div>
      </details>)}
  </div>
}
