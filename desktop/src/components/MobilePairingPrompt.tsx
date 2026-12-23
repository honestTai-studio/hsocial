import { useEffect, useState } from 'react'
import { ArrowLeftRight, Monitor, Server, ShieldCheck, Smartphone } from 'lucide-react'
import { rpc, subscribeEvents } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import type {
  MeshDiscoverySnapshot,
  MeshIncomingInvite,
  MeshIncomingMobileRequest,
  MobileLinkStatus,
  MobilePairingRequest,
  PeerGrantMode,
} from '../types'

interface Props {
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

interface DialogProps {
  current: MobilePairingRequest
  extraCount: number
  onToast: Props['onToast']
}

interface InviteDialogProps {
  invite: MeshIncomingInvite
  extraCount: number
  onToast: Props['onToast']
}

function PairingApprovalDialog({ current, extraCount, onToast }: DialogProps) {
  const { t, isEn } = useDesktopI18n()
  const [grant, setGrant] = useState<PeerGrantMode>('confirm_writes')
  const [bidirectional, setBidirectional] = useState(true)
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const tmr = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(tmr)
  }, [])

  const isPeer = current.role === 'peer'
  const canReciprocate = Boolean(isPeer && current.canReciprocate)
  const isLinux = (current.platform || '').toLowerCase().includes('linux')
  const remaining = Math.max(0, Math.round((current.expiresAt - now) / 1000))
  const expired = remaining <= 0

  const answer = async (approve: boolean) => {
    if (approve && expired) return
    setBusy(true)
    try {
      await rpc('mobile.approvePairing', {
        requestId: current.requestId,
        approve,
        grant,
        ...(isPeer ? { bidirectional: canReciprocate ? bidirectional : false } : {}),
      })
      onToast(
        approve ? 'success' : 'info',
        approve
          ? isEn
            ? `Added "${current.deviceName}"${canReciprocate && bidirectional ? ' (bidirectional pairing requested)' : ''}`
            : `已添加「${current.deviceName}」${canReciprocate && bidirectional ? '（已发起双向互联请求）' : ''}`
          : t('已拒绝配对请求', 'Pairing request rejected'),
      )
    } catch (err) {
      onToast('error', t('处理配对请求失败', 'Failed to handle pairing request'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]">
      <div
        role="dialog"
        aria-modal="true"
        className="w-[430px] max-w-full rounded-[18px] border p-6 shadow-2xl"
        style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-default)' }}
      >
        <div className="flex flex-col items-center text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full" style={{ background: 'var(--bg-subtle)' }}>
            {isPeer ? (
              isLinux ? (
                <Server size={24} style={{ color: 'var(--icon-default)' }} />
              ) : (
                <Monitor size={24} style={{ color: 'var(--icon-default)' }} />
              )
            ) : (
              <Smartphone size={24} style={{ color: 'var(--icon-default)' }} />
            )}
          </div>
          <div className="mt-4 text-[17px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {isEn ? `Allow "${current.deviceName}" to connect?` : `允许「${current.deviceName}」连接这台电脑？`}
          </div>
          <div className="mt-1 text-[12.5px]" style={{ color: expired ? '#dc2626' : 'var(--text-tertiary)' }}>
            {current.model || (isPeer ? 'Remote Node' : 'iPhone')} ·{' '}
            {expired
              ? t('确认码已过期，请拒绝并重新发起配对', 'Code expired, reject and restart pairing')
              : isEn
                ? `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
                : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后失效`}
          </div>
          <div
            className="mt-5 flex items-center justify-center gap-5 rounded-[18px] px-6 py-4 font-mono text-[38px] font-semibold"
            style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)', letterSpacing: '0.06em' }}
          >
            <span>{current.code.slice(0, 3)}</span>
            <span>{current.code.slice(3)}</span>
          </div>

          <div className="mt-4 w-full space-y-2.5 text-left">
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                {isPeer ? t('授予该远端主机的访问权限', 'Grant permission ceiling for this peer host') : t('手机端访问权限', 'Mobile permission')}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(['readonly', 'confirm_writes', 'full'] as PeerGrantMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={busy || expired}
                    onClick={() => setGrant(mode)}
                    className={`rounded-[8px] border px-2 py-1.5 text-[11.5px] font-medium transition-colors ${
                      grant === mode ? 'hs-btn-primary border-transparent' : 'hs-btn-surface'
                    }`}
                  >
                    {mode === 'readonly'
                      ? t('只读', 'Read-only')
                      : mode === 'confirm_writes'
                        ? t('写入确认', 'Confirm Writes')
                        : t('完全访问', 'Full Access')}
                  </button>
                ))}
              </div>
            </div>

            {!isPeer && grant === 'full' && (
              <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {t(
                  '手机发起的任务可以不经确认就修改文件和运行命令，也能管理插件、MCP 和平台账号。只给你自己的手机开启。',
                  'Tasks from this phone can edit files and run commands without asking, and it can manage plugins, MCP servers and platform accounts. Only enable this for your own phone.',
                )}
              </p>
            )}

            {canReciprocate && (
              <label
                className="flex cursor-pointer items-center gap-2 rounded-[10px] border px-3 py-2 text-[12px]"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', color: 'var(--text-primary)' }}
              >
                <input
                  type="checkbox"
                  checked={bidirectional}
                  disabled={busy || expired}
                  onChange={(e) => setBidirectional(e.target.checked)}
                  className="accent-[var(--control-on)]"
                />
                <ArrowLeftRight size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                <span className="min-w-0 flex-1 leading-snug">
                  {t('同时建立双向互联（本机也可直接查看与调度对方）', 'Also enable bidirectional mesh (control both ways)')}
                </span>
              </label>
            )}
          </div>

          <p className="mt-4 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {isPeer
              ? t(
                  '只有当另一台电脑或 Linux 终端上显示的 6 位数字与这里完全一致时才点「允许」。你随时可以在「设备互联」页面调整或撤销它的权限。',
                  'Only approve if the 6-digit code matches the remote computer or Linux terminal. You can change or revoke its permission grant anytime in Devices.',
                )
              : t(
                  '只有当手机上显示的 6 位数字与这里完全一致时才点「允许」。允许后这台手机按上面的权限使用这台电脑，可随时在「设备互联」页面调整或撤销。',
                  'Only tap Allow if the 6-digit code matches the one shown on your phone. Paired mobile devices can view sessions and approve writes, but cannot enable Full Access.',
                )}
          </p>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-2.5">
          <button type="button" disabled={busy} onClick={() => void answer(false)} className="hs-btn-surface h-10 text-[13px]">
            {t('拒绝', 'Reject')}
          </button>
          <button
            type="button"
            disabled={busy || expired}
            onClick={() => void answer(true)}
            className="hs-btn-primary flex h-10 items-center justify-center gap-1.5 text-[13px] disabled:opacity-50"
          >
            <ShieldCheck size={14} />
            {t('允许', 'Allow')}
          </button>
        </div>
        {extraCount > 0 && (
          <div className="mt-3 text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {isEn ? `${extraCount} more pairing request(s)` : `还有 ${extraCount} 个配对请求`}
          </div>
        )}
      </div>
    </div>
  )
}

function MeshInviteApprovalDialog({ invite, extraCount, onToast }: InviteDialogProps) {
  const { t, isEn } = useDesktopI18n()
  const [grant, setGrant] = useState<PeerGrantMode>(invite.lockedGrant || 'confirm_writes')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (invite.lockedGrant) setGrant(invite.lockedGrant)
  }, [invite.inviteId, invite.lockedGrant])

  useEffect(() => {
    const tmr = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(tmr)
  }, [])

  const isLinux = (invite.fromPlatform || '').toLowerCase().includes('linux')
  const remaining = Math.max(0, Math.round((invite.expiresAt - now) / 1000))
  const expired = remaining <= 0
  const grantLocked = Boolean(invite.lockedGrant)

  const respond = async (approve: boolean) => {
    if (approve && expired) return
    setBusy(true)
    try {
      await rpc('peers.respondInvite', {
        inviteId: invite.inviteId,
        approve,
        grant: invite.lockedGrant || grant,
      })
      onToast(
        approve ? 'success' : 'info',
        approve
          ? isEn
            ? `Approved "${invite.fromName}" — completing handshake`
            : `已确认「${invite.fromName}」的互联，等待对方完成同步`
          : t('已拒绝一键互联邀请', 'Bidirectional invite rejected'),
      )
    } catch (err) {
      onToast('error', t('处理互联邀请失败', 'Failed to respond to invite'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]">
      <div
        role="dialog"
        aria-modal="true"
        className="w-[440px] max-w-full rounded-[18px] border p-6 shadow-2xl"
        style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-default)' }}
      >
        <div className="flex flex-col items-center text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full" style={{ background: 'var(--accent-soft)' }}>
            {isLinux ? <Server size={24} style={{ color: 'var(--accent)' }} /> : <Monitor size={24} style={{ color: 'var(--accent)' }} />}
          </div>
          <div className="mt-3 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
            <ArrowLeftRight size={11} />
            <span>{t('设备一键双向互联邀请', '1-Click Bidirectional Device Invite')}</span>
          </div>
          <div className="mt-2.5 text-[17px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {isEn ? `Pair bidirectionally with "${invite.fromName}"?` : `与「${invite.fromName}」建立双向互联？`}
          </div>
          <div className="mt-1 text-[12.5px]" style={{ color: expired ? '#dc2626' : 'var(--text-tertiary)' }}>
            {[invite.fromOsLabel || invite.fromPlatform, invite.cardMask].filter(Boolean).join(' · ')} ·{' '}
            {expired
              ? t('邀请已过期', 'Invite expired')
              : isEn
                ? `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
                : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后失效`}
          </div>

          <div
            className="mt-4 flex items-center justify-center gap-5 rounded-[18px] px-6 py-4 font-mono text-[36px] font-semibold"
            style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)', letterSpacing: '0.06em' }}
          >
            <span>{invite.sasCode.slice(0, 3)}</span>
            <span>{invite.sasCode.slice(3)}</span>
          </div>

          <div className="mt-4 w-full space-y-1.5 text-left">
            <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('授予对方访问本机的权限', 'Grant permission ceiling for this peer')}
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(['readonly', 'confirm_writes', 'full'] as PeerGrantMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={busy || expired || grantLocked}
                  onClick={() => setGrant(mode)}
                  className={`rounded-[8px] border px-2 py-1.5 text-[11.5px] font-medium transition-colors ${
                    grant === mode ? 'hs-btn-primary border-transparent' : 'hs-btn-surface'
                  }`}
                >
                  {mode === 'readonly'
                    ? t('只读', 'Read-only')
                    : mode === 'confirm_writes'
                      ? t('写入确认', 'Confirm Writes')
                      : t('完全访问', 'Full Access')}
                </button>
              ))}
            </div>
          </div>

          <p className="mt-3.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {t(
              '请核对发起端屏幕显示的 6 位安全码与此完全一致（双方端到端派生，防中间人）。确认后两台电脑将自动完成双向直连，无需手动复制任何链接。',
              'Verify this 6-digit security code matches the initiating computer. Once approved, both computers connect bidirectionally with E2E encryption.',
            )}
          </p>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-2.5">
          <button type="button" disabled={busy} onClick={() => void respond(false)} className="hs-btn-surface h-10 text-[13px]">
            {t('拒绝', 'Reject')}
          </button>
          <button
            type="button"
            disabled={busy || expired}
            onClick={() => void respond(true)}
            className="hs-btn-primary flex h-10 items-center justify-center gap-1.5 text-[13px] disabled:opacity-50"
          >
            <ShieldCheck size={14} />
            {t('确认并双向互联', 'Approve & Pair')}
          </button>
        </div>
        {extraCount > 0 && (
          <div className="mt-3 text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {isEn ? `${extraCount} more pending request(s)` : `还有 ${extraCount} 个待确认请求`}
          </div>
        )}
      </div>
    </div>
  )
}

function MobileLoginApprovalDialog({
  req,
  extraCount,
  onToast,
}: {
  req: MeshIncomingMobileRequest
  extraCount: number
  onToast: Props['onToast']
}) {
  const { t, isEn } = useDesktopI18n()
  const [grant, setGrant] = useState<PeerGrantMode>('confirm_writes')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const tmr = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(tmr)
  }, [])

  const remaining = Math.max(0, Math.round((req.expiresAt - now) / 1000))
  const expired = remaining <= 0

  const respond = async (approve: boolean) => {
    if (approve && expired) return
    setBusy(true)
    try {
      await rpc('peers.respondMobileRequest', {
        requestId: req.requestId,
        approve,
        grant,
      })
      onToast(
        approve ? 'success' : 'info',
        approve
          ? isEn
            ? `Allowed "${req.name}" — encrypted link ready`
            : `已允许「${req.name}」接入，手机端将自动加密连接`
          : t('已拒绝手机连接请求', 'Mobile request rejected'),
      )
    } catch (err) {
      onToast('error', t('处理手机请求失败', 'Failed to respond'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]">
      <div
        role="dialog"
        aria-modal="true"
        className="w-[420px] max-w-full rounded-[18px] border p-6 shadow-2xl"
        style={{ background: 'var(--bg-sheet)', borderColor: 'var(--border-default)' }}
      >
        <div className="flex flex-col items-center text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full" style={{ background: 'var(--accent-soft)' }}>
            <Smartphone size={24} style={{ color: 'var(--accent)' }} />
          </div>
          <div className="mt-3 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
            <ShieldCheck size={11} />
            <span>{t('远程设备 · 手机申请接入', 'Remote Device · Mobile Request')}</span>
          </div>
          <div className="mt-2.5 text-[17px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {isEn ? `Allow "${req.name}" to connect?` : `允许「${req.name}」连接本机？`}
          </div>
          <div className="mt-1 text-[12.5px]" style={{ color: expired ? '#dc2626' : 'var(--text-tertiary)' }}>
            {[req.model || req.platform, req.cardMask].filter(Boolean).join(' · ')} ·{' '}
            {expired
              ? t('请求已过期', 'Expired')
              : isEn
                ? `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
                : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} 后失效`}
          </div>

          <div
            className="mt-4 flex items-center justify-center gap-5 rounded-[18px] px-6 py-4 font-mono text-[36px] font-semibold"
            style={{ background: 'var(--bg-subtle)', color: 'var(--text-primary)', letterSpacing: '0.06em' }}
          >
            <span>{req.code.slice(0, 3)}</span>
            <span>{req.code.slice(3)}</span>
          </div>

          <div className="mt-4 w-full space-y-1.5 text-left">
            <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('手机端访问权限', 'Mobile permission')}
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(['readonly', 'confirm_writes', 'full'] as PeerGrantMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={busy || expired}
                  onClick={() => setGrant(mode)}
                  className={`rounded-[8px] border px-2 py-1.5 text-[12px] font-medium transition-colors ${
                    grant === mode ? 'hs-btn-primary border-transparent' : 'hs-btn-surface'
                  }`}
                >
                  {mode === 'readonly' ? t('只读查看', 'Read-only') : mode === 'full' ? t('完全访问', 'Full Access') : t('写入需确认', 'Confirm Writes')}
                </button>
              ))}
            </div>
            {grant === 'full' && (
              <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {t(
                  '手机发起的任务可以不经确认就修改文件和运行命令，也能管理插件、MCP 和平台账号。只给你自己的手机开启。',
                  'Tasks from this phone can edit files and run commands without asking, and it can manage plugins, MCP servers and platform accounts. Only enable this for your own phone.',
                )}
              </p>
            )}
          </div>

          <p className="mt-3.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {t(
              '核对 6 位确认码一致后点「允许」，即可建立端到端加密连接（局域网优先，跨网自动走中继）。',
              'Verify the 6-digit code and allow to establish an end-to-end encrypted connection (LAN first, relay fallback).',
            )}
          </p>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-2.5">
          <button type="button" disabled={busy} onClick={() => void respond(false)} className="hs-btn-surface h-10 text-[13px]">
            {t('拒绝', 'Reject')}
          </button>
          <button
            type="button"
            disabled={busy || expired}
            onClick={() => void respond(true)}
            className="hs-btn-primary flex h-10 items-center justify-center gap-1.5 text-[13px] disabled:opacity-50"
          >
            <ShieldCheck size={14} />
            {t('允许接入', 'Allow')}
          </button>
        </div>
        {extraCount > 0 && (
          <div className="mt-3 text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {isEn ? `${extraCount} more pending request(s)` : `还有 ${extraCount} 个待确认请求`}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 全局设备配对确认：支持扫码/链接入站确认与 6 位安全码核对。
 * 无论当前在哪个页面都会弹出。
 */
export function MobilePairingPrompt({ onToast }: Props) {
  const [requests, setRequests] = useState<MobilePairingRequest[]>([])
  const [invites, setInvites] = useState<MeshIncomingInvite[]>([])
  const [mobileReqs, setMobileReqs] = useState<MeshIncomingMobileRequest[]>([])

  useEffect(() => {
    void rpc<MobileLinkStatus>('mobile.status')
      .then((s) => setRequests(s.requests ?? []))
      .catch(() => {})
    void rpc<MeshDiscoverySnapshot>('peers.discovery')
      .then((d) => {
        setInvites(d.incomingInvites ?? [])
        setMobileReqs(d.incomingMobileRequests ?? [])
      })
      .catch(() => {})
    return subscribeEvents(
      (ev) => {
        if (ev.channel === 'mobile:status') setRequests(ev.status.requests ?? [])
        else if (ev.channel === 'peers:discovery') {
          setInvites(ev.discovery.incomingInvites ?? [])
          setMobileReqs(ev.discovery.incomingMobileRequests ?? [])
        }
      },
      () => {},
    )
  }, [])

  const currentReq = requests[0]
  if (currentReq) {
    return (
      <PairingApprovalDialog
        key={currentReq.requestId}
        current={currentReq}
        extraCount={Math.max(0, requests.length - 1 + mobileReqs.length + invites.length)}
        onToast={onToast}
      />
    )
  }

  const currentMobileReq = mobileReqs[0]
  if (currentMobileReq) {
    return (
      <MobileLoginApprovalDialog
        key={currentMobileReq.requestId}
        req={currentMobileReq}
        extraCount={Math.max(0, mobileReqs.length - 1 + invites.length)}
        onToast={onToast}
      />
    )
  }

  const currentInvite = invites[0]
  if (currentInvite) {
    return (
      <MeshInviteApprovalDialog
        key={currentInvite.inviteId}
        invite={currentInvite}
        extraCount={Math.max(0, invites.length - 1)}
        onToast={onToast}
      />
    )
  }

  return null
}
