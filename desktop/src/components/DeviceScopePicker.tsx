import { Check, ChevronDown, Layers, Plus, Smartphone } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { liveStatsShort, useDeviceStats } from '../lib/device-stats'
import { useDesktopI18n } from '../lib/i18n'
import type { RemotePeerSummary } from '../types'
import { OsGlyph, peerTransportLabel } from './OsGlyph'

interface Props {
  localPlatform: string
  peers: RemotePeerSummary[]
  /** 'local' or a paired device; ignored while showAll is on. */
  hostId: string
  showAll: boolean
  runningByHost: Record<string, number>
  onSelect: (hostId: string) => void
  onShowAll: () => void
  onManage: () => void
}

function osName(platform: string): string {
  const key = platform.toLowerCase()
  if (key === 'darwin' || key === 'macos' || key === 'mac') return 'macOS'
  if (key === 'win32' || key === 'windows') return 'Windows'
  return key === 'linux' ? 'Linux' : platform
}

/** Which device the sidebar lists, and where a new session starts. */
export function DeviceScopePicker({ localPlatform, peers, hostId, showAll, runningByHost, onSelect, onShowAll, onManage }: Props) {
  const { t, isEn } = useDesktopI18n()
  const [open, setOpen] = useState(false)
  const onlineIds = useMemo(() => ['local', ...peers.filter((p) => p.online && !p.revoked).map((p) => p.hostId)], [peers])
  const stats = useDeviceStats(onlineIds, open, 3000)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const items = menuRef.current
    ;(items?.querySelector<HTMLElement>('[aria-checked="true"]') ?? items?.querySelector<HTMLElement>('button'))?.focus()
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    // Capture phase: Escape closes this menu, not the auto-hiding sidebar behind it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const peer = peers.find((p) => p.hostId === hostId)
  const onlineElsewhere = peers.filter((p) => p.online && p.hostId !== hostId).length
  const describe = (p: RemotePeerSummary) =>
    [
      osName(p.platform),
      p.headless ? t('无头', 'headless') : '',
      p.online ? `${peerTransportLabel(p, isEn)}${p.latencyMs != null ? ` ${p.latencyMs}ms` : ''}` : '',
      p.grant === 'readonly' ? t('只读', 'read only') : '',
      ...liveStatsShort(stats[p.hostId], isEn),
    ]
      .filter(Boolean)
      .join(' · ')
  const side = showAll
    ? t(`${peers.filter((p) => p.online).length + 1} 台在线`, `${peers.filter((p) => p.online).length + 1} online`)
    : peer
      ? peerTransportLabel(peer, isEn)
      : onlineElsewhere > 0
        ? t(`另有 ${onlineElsewhere} 台在线`, `${onlineElsewhere} more online`)
        : ''

  const status = (id: string, online: boolean): ReactNode => {
    const running = online ? runningByHost[id] ?? 0 : 0
    return (
      <>
        <span
          className={`h-[6.5px] w-[6.5px] rounded-full ${running ? 'ks-turn-dot' : ''}`}
          style={{ background: running ? 'var(--attention-dot)' : online ? 'var(--success)' : 'var(--text-disabled)' }}
        />
        {running ? t(`${running} 个运行中`, `${running} running`) : online ? t('在线', 'Online') : t('离线', 'Offline')}
      </>
    )
  }

  const moveFocus = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('button') ?? [])]
    const at = items.indexOf(document.activeElement as HTMLElement)
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }

  const row = (key: string, icon: ReactNode, label: string, sub: string, right: ReactNode, checked: boolean | undefined, act: () => void) => (
    <button
      key={key}
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={checked}
      onClick={() => {
        setOpen(false)
        act()
      }}
      className="flex min-h-8 w-full items-center gap-2.5 rounded-[7px] px-2 py-1 text-left transition outline-none hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]"
    >
      <span className="flex w-4 shrink-0 justify-center text-[var(--icon-default)]">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-[var(--text-primary)]">{label}</span>
        {sub && <span className="block truncate text-[10.8px] text-[var(--text-tertiary)]">{sub}</span>}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[10.8px] text-[var(--text-tertiary)]">
        {right}
        {checked && <Check size={13} className="text-[var(--fox)]" />}
      </span>
    </button>
  )

  const thisDevice = t('本机', 'This device')
  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center gap-2 px-2.5 pb-1">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('选择设备：列表和新建会话都跟着它', 'Choose a device: the list and new sessions follow it')}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-[30px] min-w-0 items-center gap-2 rounded-[8px] px-2 text-[12.8px] font-semibold text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] ${open ? 'bg-[var(--bg-hover)]' : ''}`}
      >
        {showAll ? <Layers size={13.5} className="shrink-0" /> : <OsGlyph platform={peer ? peer.platform : localPlatform} headless={peer?.headless} size={13.5} />}
        <span className="truncate">{showAll ? t('全部设备', 'All devices') : peer?.name ?? thisDevice}</span>
        <ChevronDown size={12.5} className="shrink-0 text-[var(--text-tertiary)]" />
      </button>
      {side && (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 pr-1 text-[11px] text-[var(--text-tertiary)]">
          <span
            className="h-[6.5px] w-[6.5px] rounded-full"
            style={{ background: !showAll && peer && !peer.online ? 'var(--text-disabled)' : 'var(--success)' }}
          />
          {side}
        </span>
      )}

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('选择设备', 'Choose device')}
          onKeyDown={moveFocus}
          className="absolute top-[calc(100%+2px)] right-2.5 left-2.5 z-40 max-h-[60vh] overflow-y-auto rounded-[10px] border p-1"
          style={{ background: 'var(--bg-card)', borderColor: 'var(--border-default)', boxShadow: '0 12px 32px -8px rgb(0 0 0 / 22%)' }}
        >
          {row('local', <OsGlyph platform={localPlatform} size={14} />, thisDevice, [osName(localPlatform), ...liveStatsShort(stats.local, isEn)].join(' · '), status('local', true), !showAll && !peer, () => onSelect('local'))}
          {peers.map((p) =>
            row(p.hostId, <OsGlyph platform={p.platform} headless={p.headless} size={14} />, p.name, describe(p), status(p.hostId, p.online), !showAll && p.hostId === hostId, () => onSelect(p.hostId)),
          )}
          <div className="my-1 h-px bg-[var(--border-subtle)]" />
          {peers.length > 0 && row('all', <Layers size={13.5} />, t('全部设备', 'All devices'), '', t('合并显示', 'Combined'), showAll, onShowAll)}
          {row(
            'manage',
            peers.length > 0 ? <Smartphone size={13.5} /> : <Plus size={13.5} />,
            peers.length > 0 ? t('配对与管理设备…', 'Pair & manage devices…') : t('配对新设备…', 'Pair a device…'),
            '',
            null,
            undefined,
            onManage,
          )}
        </div>
      )}
    </div>
  )
}
