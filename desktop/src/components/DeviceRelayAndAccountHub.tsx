import {
  Activity,
  Check,
  CheckCircle2,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  KeyRound,
  Laptop,
  Loader2,
  Plus,
  Radio,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  Wifi,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type {
  MobileLinkStatus,
  RelayListResponse,
  RelayServerProfile,
  RelayTestResponse,
} from '../types'

interface RelayManagerPanelProps {
  status: MobileLinkStatus | null
  relayData: RelayListResponse | null
  onRefreshAll: () => Promise<void>
  onOpenLinuxWizard: () => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

export function RelayManagerPanel({
  status,
  relayData,
  onRefreshAll,
  onOpenLinuxWizard,
  onToast,
}: RelayManagerPanelProps) {
  const { t } = useDesktopI18n()
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [urlDraft, setUrlDraft] = useState('')
  const [keyDraft, setKeyDraft] = useState('')
  const [regionDraft, setRegionDraft] = useState('')
  const [clearKey, setClearKey] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [activatingKey, setActivatingKey] = useState<string | null>(null)
  const [testingKey, setTestingKey] = useState<string | null>(null)
  const [draftProbe, setDraftProbe] = useState<RelayTestResponse | null>(null)

  const activeMode = relayData?.activeMode ?? (status?.enabled ? (status.relayUrl ? 'custom' : 'lan') : 'off')
  const customRelays = relayData?.relays ?? []

  const openNewForm = () => {
    setEditingId(null)
    setNameDraft('')
    setUrlDraft('')
    setKeyDraft('')
    setRegionDraft('')
    setClearKey(false)
    setDraftProbe(null)
    setShowForm(true)
  }

  const openEditForm = (r: RelayServerProfile) => {
    setEditingId(r.id)
    setNameDraft(r.name)
    setUrlDraft(r.url)
    setKeyDraft('')
    setRegionDraft(r.region || '')
    setClearKey(false)
    setDraftProbe(null)
    setShowForm(true)
  }

  const handleActivate = async (mode: 'lan' | 'custom', id?: string) => {
    const k = id || mode
    setActivatingKey(k)
    try {
      await rpc('relay.activate', { mode, ...(id ? { id } : {}) })
      await onRefreshAll()
      onToast(
        'success',
        mode === 'lan'
          ? t('已切换为纯局域网直连', 'Switched to LAN Direct')
          : t('已切换至自建中继服务器', 'Custom relay server active'),
      )
    } catch (err) {
      onToast('error', t('切换中继失败', 'Failed to switch relay'), err instanceof Error ? err.message : String(err))
    } finally {
      setActivatingKey(null)
    }
  }

  const handleTest = async (opts: { id?: string; url?: string; key: string }) => {
    setTestingKey(opts.key)
    try {
      const res = await rpc<RelayTestResponse>('relay.test', { id: opts.id, url: opts.url })
      if (opts.key === 'draft') setDraftProbe(res)
      else await onRefreshAll()
      if (res.reachable) {
        onToast('success', t('中继服务器可达', 'Relay server reachable'), `${res.latencyMs ?? 0} ms`)
      } else {
        onToast('error', t('中继探测失败', 'Relay unreachable'), res.error || undefined)
      }
    } catch (err) {
      onToast('error', t('测速失败', 'Probe failed'), err instanceof Error ? err.message : String(err))
    } finally {
      setTestingKey(null)
    }
  }

  const handleSave = async (activateAfter: boolean) => {
    if (!urlDraft.trim()) {
      onToast('error', t('请填写中继服务器 URL', 'Please enter a relay server URL'))
      return
    }
    setSaving(true)
    try {
      const saved = await rpc<RelayServerProfile>('relay.save', {
        id: editingId || undefined,
        name: nameDraft.trim(),
        url: urlDraft.trim(),
        accessKey: keyDraft.trim(),
        clearAccessKey: clearKey,
        region: regionDraft.trim(),
      })
      if (activateAfter && saved?.id) {
        await rpc('relay.activate', { mode: 'custom', id: saved.id })
      }
      await onRefreshAll()
      setShowForm(false)
      onToast(
        'success',
        activateAfter ? t('已保存并启用自建中继', 'Custom relay saved & active') : t('已保存自建中继配置', 'Custom relay saved'),
        saved.url,
      )
    } catch (err) {
      onToast('error', t('保存中继失败', 'Failed to save relay'), err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (r: RelayServerProfile) => {
    try {
      await rpc('relay.delete', { id: r.id })
      await onRefreshAll()
      onToast('info', t('已移除中继服务器', 'Relay server removed'), r.name)
    } catch (err) {
      onToast('error', t('删除失败', 'Delete failed'), err instanceof Error ? err.message : String(err))
    }
  }

  const selfHostCmd = 'npx hsocial relay --port 8787'

  return (
    <div className="space-y-4">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('中继服务器与传输通道', 'Relay Servers & Transport')}
          </h3>
          <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            {t(
              '同局域网始终优先直连；跨网 / 4G/5G 时经由你自建的零知识加密中继转发密文。你可以自由添加多个自建私有中继并随时切换。',
              'LAN direct is always preferred; remote traffic uses your own zero-knowledge E2EE relay. Add and switch between self-hosted relays anytime.',
            )}
          </p>
        </div>
        <button type="button" onClick={openNewForm} className="hs-btn-primary flex h-8.5 items-center gap-1.5 px-3.5 text-[12.5px]">
          <Plus size={13.5} />
          <span>{t('添加自建中继', 'Add Custom Relay')}</span>
        </button>
      </div>

      {/* Add / Edit Custom Relay Drawer */}
      {showForm && (
        <div
          className="space-y-3.5 rounded-[14px] border p-4"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--accent)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <Server size={15} style={{ color: 'var(--accent)' }} />
              <span>{editingId ? t('编辑自建中继服务器', 'Edit Custom Relay Server') : t('添加自建中继服务器', 'Add Custom Relay Server')}</span>
            </div>
            <button type="button" onClick={() => setShowForm(false)} className="hs-icon-btn !h-7 !w-7">
              <X size={13} />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('显示名称', 'Display Name')}
              </label>
              <input
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder={t('例如：香港 VPS 私有中继 / 家里 NAS', 'e.g. HK VPS Relay / Home NAS')}
                className="hs-input h-9 w-full px-3 text-[12.5px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('节点地区 / 备注（可选）', 'Region / Note (Optional)')}
              </label>
              <input
                value={regionDraft}
                onChange={(e) => setRegionDraft(e.target.value)}
                placeholder={t('例如：香港 · 阿里云 / Tailscale', 'e.g. Singapore · Self-hosted')}
                className="hs-input h-9 w-full px-3 text-[12.5px]"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {t('中继服务器地址 (支持直接粘贴含 #key= 的完整链接)', 'Relay Server URL (supports full URL with #key=)')}
              </label>
              <input
                value={urlDraft}
                onChange={(e) => {
                  setUrlDraft(e.target.value)
                  setDraftProbe(null)
                }}
                placeholder="https://relay.yourdomain.com"
                spellCheck={false}
                className="hs-input font-mono-code h-9 w-full px-3 text-[12.5px]"
              />
            </div>
            <div className="sm:col-span-2">
              <div className="mb-1 flex items-center justify-between">
                <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {t('访问密钥 Access Key（可选，仅存本机 0600 加密文件）', 'Access Key (Optional, stored locally with 0600 permissions)')}
                </label>
                {editingId && (
                  <label className="flex cursor-pointer items-center gap-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    <input type="checkbox" checked={clearKey} onChange={(e) => setClearKey(e.target.checked)} />
                    <span>{t('清除已保存密钥', 'Clear saved key')}</span>
                  </label>
                )}
              </div>
              <div className="relative flex items-center">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={keyDraft}
                  disabled={clearKey}
                  onChange={(e) => setKeyDraft(e.target.value)}
                  placeholder={editingId ? t('留空保持原密钥不变；填写则更新', 'Leave blank to keep existing key') : 'hrk_…'}
                  autoComplete="off"
                  spellCheck={false}
                  className="hs-input font-mono-code h-9 w-full pr-9 pl-3 text-[12.5px] disabled:opacity-45"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2 flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {showKey ? <EyeOff size={13.5} /> : <Eye size={13.5} />}
                </button>
              </div>
            </div>
          </div>

          {draftProbe && (
            <div
              className="flex items-center justify-between rounded-[9px] border px-3 py-2 text-[12px]"
              style={{
                background: draftProbe.reachable ? 'var(--success-tint)' : 'var(--danger-tint)',
                borderColor: draftProbe.reachable ? 'rgba(16, 185, 129, 0.3)' : 'var(--danger-border)',
                color: draftProbe.reachable ? 'var(--success)' : 'var(--danger)',
              }}
            >
              <span className="flex items-center gap-1.5 font-medium">
                <CheckCircle2 size={13.5} />
                {draftProbe.reachable
                  ? t(`连接正常 · 延迟 ${draftProbe.latencyMs ?? 0} ms${draftProbe.version ? ` · v${draftProbe.version}` : ''}`, `Reachable · ${draftProbe.latencyMs ?? 0} ms`)
                  : t(`探测失败：${draftProbe.error || '无法连接'}`, `Failed: ${draftProbe.error || 'Unreachable'}`)}
              </span>
              <span className="font-mono-code text-[11px]">{draftProbe.url}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
            <button
              type="button"
              disabled={!urlDraft.trim() || testingKey === 'draft'}
              onClick={() => void handleTest({ url: urlDraft.trim(), key: 'draft' })}
              className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px] disabled:opacity-45"
            >
              {testingKey === 'draft' ? <Loader2 size={12.5} className="animate-spin" /> : <Activity size={12.5} />}
              <span>{t('测试连通性', 'Test Connection')}</span>
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving || !urlDraft.trim()}
                onClick={() => void handleSave(false)}
                className="hs-btn-surface h-8 px-3 text-[12px] disabled:opacity-45"
              >
                {t('仅保存', 'Save Only')}
              </button>
              <button
                type="button"
                disabled={saving || !urlDraft.trim()}
                onClick={() => void handleSave(true)}
                className="hs-btn-primary flex h-8 items-center gap-1.5 px-3.5 text-[12px] disabled:opacity-45"
              >
                {saving ? <Loader2 size={12.5} className="animate-spin" /> : <Check size={12.5} />}
                <span>{t('保存并立即启用', 'Save & Activate')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Built-in Preset: Pure LAN / Tailscale Direct */}
      <div
        className="flex flex-col justify-between gap-3 rounded-[14px] border p-4 transition"
        style={{
          background: 'var(--bg-surface)',
          borderColor: activeMode === 'lan' ? 'var(--success)' : 'var(--border-default)',
          boxShadow: activeMode === 'lan' ? '0 0 0 1px var(--success)' : undefined,
        }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
              <Wifi size={17} />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('纯局域网 / Tailscale 直连', 'LAN / Tailscale Direct Only')}
                </span>
                {activeMode === 'lan' && (
                  <span className="rounded-full px-2 py-0.2 text-[10px] font-semibold" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                    {t('当前使用', 'Active')}
                  </span>
                )}
              </div>
              <div className="font-mono-code mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {status?.lanAddresses?.[0] || t('零外部服务器依赖', 'Zero external servers')}
              </div>
            </div>
          </div>
        </div>
        <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {t('所有流量仅在家庭/办公 Wi-Fi 或 Tailscale 私有组网内点对点加密直传，彻底不经过任何公网中继。', 'Strictly peer-to-peer over your local Wi-Fi or Tailscale VPN with zero public relay hops.')}
        </p>
        <div className="flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            <ShieldCheck size={12} style={{ color: 'var(--success)' }} />
            <span>{t('最低延迟 · 绝对内网', 'Lowest latency')}</span>
          </span>
          <button
            type="button"
            disabled={activeMode === 'lan' || activatingKey === 'lan'}
            onClick={() => void handleActivate('lan')}
            className={`${activeMode === 'lan' ? 'hs-btn-surface' : 'hs-btn-primary'} flex h-7.5 items-center gap-1 px-3 text-[11.5px] disabled:opacity-65`}
          >
            {activatingKey === 'lan' ? <Loader2 size={11.5} className="animate-spin" /> : activeMode === 'lan' ? <Check size={11.5} /> : null}
            <span>{activeMode === 'lan' ? t('已启用', 'Active') : t('切换纯直连', 'Use LAN Only')}</span>
          </button>
        </div>
      </div>

      {/* Saved Custom Self-Hosted Relays */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h4 className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            <Radio size={14} style={{ color: 'var(--accent)' }} />
            <span>{t('我的自建私有中继服务器', 'My Self-Hosted Relay Servers')} ({customRelays.length})</span>
          </h4>
        </div>

        {customRelays.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center rounded-[14px] border border-dashed px-4 py-7 text-center"
            style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-default)' }}
          >
            <Server size={20} style={{ color: 'var(--text-tertiary)' }} />
            <div className="mt-2 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('尚未添加自定义中继服务器', 'No custom relay servers saved yet')}
            </div>
            <p className="mt-1 max-w-[460px] text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
              {t(
                '开源版支持随时部署你自己的轻量级零知识中继（单条 Docker 或 Node 命令），添加后支持一键测速、保存多个节点与秒切。',
                'Deploy your own lightweight zero-knowledge relay with a single Docker or CLI command, then add it here for 1-click ping and switching.',
              )}
            </p>
            <button type="button" onClick={openNewForm} className="hs-btn-primary mt-3 flex h-8 items-center gap-1.5 px-3.5 text-[12px]">
              <Plus size={13} />
              <span>{t('添加第一个自建中继', 'Add Your First Relay')}</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {customRelays.map((r) => (
              <div
                key={r.id}
                className="flex flex-col justify-between gap-3 rounded-[14px] border p-4 transition"
                style={{
                  background: 'var(--bg-surface)',
                  borderColor: r.isActive ? 'var(--success)' : 'var(--border-default)',
                  boxShadow: r.isActive ? '0 0 0 1px var(--success)' : undefined,
                }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {r.name}
                      </span>
                      {r.region && (
                        <span className="rounded px-1.5 py-0.2 text-[10px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                          {r.region}
                        </span>
                      )}
                      {r.isActive && (
                        <span className="rounded-full px-2 py-0.2 text-[10px] font-semibold" style={{ background: 'var(--success-tint)', color: 'var(--success)' }}>
                          {t('当前使用', 'Active')}
                        </span>
                      )}
                    </div>
                    <div className="font-mono-code mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {r.url}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      {r.hasAccessKey ? (
                        <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.2 font-mono-code text-[10.5px]" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
                          <KeyRound size={10} />
                          {r.keyHint || '••••'}
                        </span>
                      ) : (
                        <span>{t('无访问密钥', 'Open key')}</span>
                      )}
                      {r.lastStatus === 'ok' && r.lastLatencyMs != null && (
                        <span className="tabular font-mono-code font-medium" style={{ color: 'var(--success)' }}>
                          · {r.lastLatencyMs} ms
                        </span>
                      )}
                      {r.lastStatus === 'error' && (
                        <span className="truncate" style={{ color: 'var(--danger)' }}>
                          · {r.lastError || t('探测异常', 'Probe failed')}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <button type="button" onClick={() => openEditForm(r)} title={t('编辑', 'Edit')} className="hs-icon-btn !h-7 !w-7">
                      <Edit3 size={12.5} />
                    </button>
                    <button type="button" onClick={() => void handleDelete(r)} title={t('删除', 'Delete')} className="hs-icon-btn !h-7 !w-7 hover:text-[var(--danger)]">
                      <Trash2 size={12.5} />
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                  <button
                    type="button"
                    disabled={testingKey === r.id}
                    onClick={() => void handleTest({ id: r.id, key: r.id })}
                    className="hs-btn-ghost flex h-7 items-center gap-1 px-2 text-[11.5px]"
                  >
                    {testingKey === r.id ? <Loader2 size={11.5} className="animate-spin" /> : <Activity size={11.5} />}
                    <span>{t('测速', 'Ping')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={r.isActive || activatingKey === r.id}
                    onClick={() => void handleActivate('custom', r.id)}
                    className={`${r.isActive ? 'hs-btn-surface' : 'hs-btn-primary'} flex h-7.5 items-center gap-1 px-3 text-[11.5px] disabled:opacity-65`}
                  >
                    {activatingKey === r.id ? <Loader2 size={11.5} className="animate-spin" /> : r.isActive ? <Check size={11.5} /> : null}
                    <span>{r.isActive ? t('已启用', 'Active') : t('设为当前中继', 'Activate')}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Self-Host Quick Reference Footer */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-[13px] border px-4 py-3"
        style={{ background: 'var(--bg-card-soft)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Terminal size={15} style={{ color: 'var(--accent)' }} />
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('一行命令自建零知识开源中继', 'Self-Host a Zero-Knowledge Relay in 1 Command')}
            </div>
            <code className="font-mono-code mt-0.5 block truncate text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {selfHostCmd}
            </code>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(selfHostCmd)
              onToast('success', t('已复制自建中继命令', 'Copied self-host relay command'))
            }}
            className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]"
          >
            <Copy size={11.5} />
            <span>{t('复制命令', 'Copy')}</span>
          </button>
          <button type="button" onClick={onOpenLinuxWizard} className="hs-btn-surface flex h-7.5 items-center gap-1 px-2.5 text-[11.5px]">
            <Laptop size={11.5} />
            <span>{t('Docker / systemd 向导', 'Docker Wizard')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
