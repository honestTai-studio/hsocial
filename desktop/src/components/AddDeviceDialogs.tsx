import { Copy, Link2, Loader2, Monitor, QrCode, RefreshCw, Server } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { rpc, subscribeEvents } from '../lib/api'
import { parseServerAddress } from '../lib/device-link'
import { useDesktopI18n } from '../lib/i18n'
import type { VpsDeployJobSnapshot } from './VpsDeployModal'

function Dialog({ title, locked = false, onClose, children }: { title: string; locked?: boolean; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !locked && !e.isComposing && e.keyCode !== 229) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [locked, onClose])
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)', backdropFilter: 'blur(2px)' }}
      onMouseDown={(e) => e.target === e.currentTarget && !locked && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="animate-modal max-h-[90vh] w-full max-w-[420px] overflow-y-auto rounded-xl p-5"
        style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-default)', boxShadow: 'var(--shadow-modal)' }}
      >
        <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</h2>
        {children}
      </div>
    </div>
  )
}

export interface NearbyDevice {
  hostId: string
  name: string
  server: boolean
  inviteId: string | null
}

export function AddDeviceDialog({
  pairing,
  generating,
  secondsLeft,
  nearby,
  invitingHostId,
  onGenerate,
  onCopyLink,
  onConnect,
  onInvite,
  onCancelInvite,
  onAddServer,
  onClose,
}: {
  pairing: { link: string; shortCode: string | null; qr: string } | null
  generating: boolean
  secondsLeft: number
  nearby: NearbyDevice[]
  invitingHostId: string | null
  onGenerate: () => void
  onCopyLink: () => void
  /** Resolves to true once the other computer was reached. */
  onConnect: (linkOrCode: string) => Promise<boolean>
  onInvite: (device: NearbyDevice) => void
  onCancelInvite: (device: NearbyDevice) => void
  onAddServer: () => void
  onClose: () => void
}) {
  const { t } = useDesktopI18n()
  const [link, setLink] = useState('')
  const [connecting, setConnecting] = useState(false)

  const connect = async (e: FormEvent) => {
    e.preventDefault()
    if (!link.trim() || connecting) return
    setConnecting(true)
    try {
      if (await onConnect(link.trim())) onClose()
    } finally {
      setConnecting(false)
    }
  }

  return (
    <Dialog title={t('添加设备', 'Add a device')} onClose={onClose}>
      <div className="mt-3.5 flex items-center gap-4">
        <div
          className="flex h-[132px] w-[132px] shrink-0 items-center justify-center overflow-hidden rounded-[12px] border"
          style={{ borderColor: 'var(--border-default)', background: pairing ? '#fff' : 'var(--bg-subtle)' }}
        >
          {pairing ? (
            <img src={pairing.qr} alt={t('配对二维码', 'Pairing QR code')} className="h-full w-full p-1.5" />
          ) : generating ? (
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--text-tertiary)' }} />
          ) : (
            <button type="button" onClick={onGenerate} className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <RefreshCw size={16} />
              {t('重新生成', 'New code')}
            </button>
          )}
        </div>
        <div className="min-w-0 text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text-primary)' }}>
            <QrCode size={14} />
            {t('手机', 'Phone')}
          </div>
          {t('打开 hsocial 扫一扫', 'Open hsocial and scan')}
          {pairing && (
            <div className="mt-1 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
              {t(`${Math.ceil(secondsLeft / 60)} 分钟内有效`, `Valid for ${Math.ceil(secondsLeft / 60)} min`)}
            </div>
          )}
        </div>
      </div>

      <div className="mt-4 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          <Monitor size={14} />
          {t('另一台电脑', 'Another computer')}
        </div>
        <button type="button" disabled={!pairing} onClick={onCopyLink} className="hs-btn-ghost flex h-7 items-center gap-1 px-2 text-[12px] disabled:opacity-45">
          <Copy size={12} />
          {t('复制本机链接', "Copy this computer's link")}
        </button>
      </div>
      {nearby.map((device) => (
        <div key={device.hostId} className="mt-1.5 flex items-center justify-between gap-2 rounded-[9px] border py-1.5 pr-1.5 pl-3 text-[13px]" style={{ borderColor: 'var(--border-subtle)' }}>
          <span className="flex min-w-0 items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            {device.server ? <Server size={14} /> : <Monitor size={14} />}
            <span className="truncate">{device.name}</span>
          </span>
          {device.inviteId ? (
            <button type="button" onClick={() => onCancelInvite(device)} className="hs-btn-ghost h-7 shrink-0 px-2 text-[12px]">{t('等对方确认 · 取消', 'Waiting · Cancel')}</button>
          ) : (
            <button type="button" disabled={invitingHostId === device.hostId} onClick={() => onInvite(device)} className="hs-btn-surface flex h-7 shrink-0 items-center gap-1 px-2.5 text-[12px]">
              {invitingHostId === device.hostId && <Loader2 size={12} className="animate-spin" />}
              {t('连接', 'Connect')}
            </button>
          )}
        </div>
      ))}
      <form onSubmit={(e) => void connect(e)} className="mt-1.5 flex items-center gap-1.5">
        <input
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder={t('粘贴它的链接或 8 位短码', 'Paste its link or 8-character code')}
          aria-label={t('另一台电脑的链接或短码', "The other computer's link or code")}
          spellCheck={false}
          autoComplete="off"
          className="hs-input h-9 min-w-0 flex-1 px-3 text-[13px]"
        />
        {link.trim() && (
          <button type="submit" disabled={connecting} className="hs-btn-primary flex h-9 shrink-0 items-center gap-1.5 px-3 text-[13px]">
            {connecting ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
            {t('连接', 'Connect')}
          </button>
        )}
      </form>

      <div className="mt-4 flex items-center justify-between gap-2">
        <button type="button" onClick={onAddServer} className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12.5px]">
          <Server size={13} />
          {t('装到服务器', 'Install on a server')}
        </button>
        <button type="button" onClick={onClose} className="hs-btn-primary h-8 px-4 text-[12.5px]">{t('完成', 'Done')}</button>
      </div>
    </Dialog>
  )
}

/** Address and password: installs the server, its relay and the agents, then links it to this computer. */
export function AddServerDialog({ onCompleted, onClose }: { onCompleted: () => void; onClose: () => void }) {
  const { t } = useDesktopI18n()
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [job, setJob] = useState<VpsDeployJobSnapshot | null>(null)
  const jobRef = useRef<string | null>(null)
  const doneRef = useRef(onCompleted)
  doneRef.current = onCompleted

  useEffect(
    () =>
      subscribeEvents(
        (ev) => {
          if (ev?.channel !== 'vps:deploy' || !ev.job) return
          const next = ev.job as VpsDeployJobSnapshot
          if (next.id !== jobRef.current) return
          setJob(next)
          if (next.status === 'done') {
            jobRef.current = null
            setPassword('')
            doneRef.current()
          }
        },
        () => {},
      ),
    [],
  )

  const install = async (e: FormEvent) => {
    e.preventDefault()
    if (!address.trim() || starting) return
    setError('')
    setStarting(true)
    try {
      const res = await rpc<{ jobId: string; job: VpsDeployJobSnapshot }>('vps.deploy', {
        ...parseServerAddress(address),
        role: 'both',
        authMode: password ? 'password' : 'agent',
        password,
        grant: 'full',
        relayExpose: 'auto',
        enableFirewall: false,
        installAgents: ['claude-code', 'codex'],
      })
      jobRef.current = res.jobId
      setJob(res.job)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(false)
    }
  }

  const running = job?.status === 'running'
  const failed = job?.status === 'error'
  const step = job ? (job.steps[Math.min(job.stepIndex, job.steps.length - 1)] ?? '').replace(/^\d+\.\s*/, '') : ''
  const result = job?.status === 'done' ? job.result : null
  const relayReady = Boolean(result?.relayActivated && result.relayLatencyMs != null)

  return (
    <Dialog title={t('添加服务器', 'Add a server')} locked={running || starting} onClose={onClose}>
      {!job || failed ? (
        <form onSubmit={(e) => void install(e)}>
          <p className="mt-1 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
            {t('装好后自动连上，出门也能用。', 'It connects by itself once installed, and works when you are out.')}
          </p>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder={t('服务器地址，如 root@1.2.3.4', 'Server address, e.g. root@1.2.3.4')}
            aria-label={t('服务器地址', 'Server address')}
            className="hs-input mt-3.5 h-9 w-full px-3 text-[13px]"
          />
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="off"
            placeholder={t('密码（有 SSH 密钥就不用填）', 'Password (leave empty with an SSH key)')}
            aria-label={t('密码', 'Password')}
            className="hs-input mt-2 h-9 w-full px-3 text-[13px]"
          />
          {(error || (failed && job.error)) && (
            <div role="alert" className="mt-2.5 rounded-[9px] px-3 py-2 text-[12.5px] break-words" style={{ background: 'var(--danger-tint)', color: 'var(--danger)' }}>
              {error || job?.error}
            </div>
          )}
          {failed && <Logs lines={job.logs} />}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" disabled={starting} onClick={onClose} className="hs-btn-surface h-8 px-3.5 text-[12.5px]">{t('取消', 'Cancel')}</button>
            <button type="submit" disabled={!address.trim() || starting} className="hs-btn-primary flex h-8 items-center gap-1.5 px-4 text-[12.5px] disabled:opacity-45">
              {starting && <Loader2 size={13} className="animate-spin" />}
              {failed ? t('重试', 'Try again') : t('安装', 'Install')}
            </button>
          </div>
        </form>
      ) : running ? (
        <>
          <div className="mt-3.5 flex items-center gap-2 text-[13px]" role="status" style={{ color: 'var(--text-primary)' }}>
            <Loader2 size={14} className="shrink-0 animate-spin" />
            {step}
          </div>
          <div className="mt-2.5 h-1 overflow-hidden rounded-full" style={{ background: 'var(--bg-subtle)' }}>
            <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${Math.round(((job.stepIndex + 0.5) / job.steps.length) * 100)}%`, background: 'var(--fill-ink)' }} />
          </div>
          <Logs lines={job.logs} />
          <div className="mt-4 flex justify-end">
            <button type="button" onClick={() => void rpc('vps.cancel', { jobId: job.id }).catch(() => {})} className="hs-btn-surface h-8 px-3.5 text-[12.5px]">{t('停止安装', 'Stop')}</button>
          </div>
        </>
      ) : (
        <>
          <p className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            {result?.paired && relayReady
              ? t('服务器已连上，出门也能用了。', 'The server is connected. It works when you are out, too.')
              : [
                  result?.paired
                    ? t('服务器已连上。', 'The server is connected.')
                    : t('服务器已装好，但还没连上这台电脑。请再点一次“安装”。', 'The server is installed but not linked to this computer yet. Run the install again.'),
                  !relayReady && t('中继暂时连不上：请在云服务商后台放行 80 和 443 端口，放行后会自动连上。', 'The relay cannot be reached yet: allow ports 80 and 443 at your cloud provider. It then connects by itself.'),
                ].filter(Boolean).join('')}
          </p>
          {!(result?.paired && relayReady) && <Logs lines={job.logs} />}
          <div className="mt-4 flex justify-end gap-2">
            {!result?.paired && <button type="button" onClick={() => setJob(null)} className="hs-btn-surface h-8 px-3.5 text-[12.5px]">{t('返回', 'Back')}</button>}
            <button type="button" onClick={onClose} className="hs-btn-primary h-8 px-4 text-[12.5px]">{t('完成', 'Done')}</button>
          </div>
        </>
      )}
    </Dialog>
  )
}

function Logs({ lines }: { lines: string[] }) {
  const { t } = useDesktopI18n()
  if (!lines.length) return null
  return (
    <details className="mt-3 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
      <summary className="cursor-pointer">{t('查看过程', 'Details')}</summary>
      <pre className="font-mono-code mt-1.5 max-h-40 overflow-y-auto rounded-[9px] p-2.5 text-[11px] leading-relaxed break-all whitespace-pre-wrap" style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>{lines.slice(-80).join('\n')}</pre>
    </details>
  )
}
