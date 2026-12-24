import { Command, Loader2, Maximize2, Minimize2, MonitorUp, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import { chord, codecOf, FINAL_CODES, KeyMapper, parsePacket, type DesktopDisplay, type InputEvent } from '../lib/remote-desktop'

const IS_MAC = /mac/i.test(navigator.userAgent)
const RETRY_MS = [500, 1000, 2000, 4000, 8000]
type Quality = 'auto' | 'sharp' | 'smooth'

/**
 * Another computer's screen, filling the window. Everything typed and clicked here happens there.
 * `ios` is a phone showing its screen: it can only be watched.
 */
export function RemoteDesktop({ hostId, name, platform, onClose }: { hostId: string; name: string; platform: string; onClose: () => void }) {
  const { t } = useDesktopI18n()
  const viewOnly = platform === 'ios'
  const rotation = useRef(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [quality, setQuality] = useState<Quality>(() => (localStorage.getItem('hsocial-desktop-quality') as Quality) || 'auto')
  const qualityRef = useRef(quality)
  const displayRef = useRef<number | undefined>(undefined)
  const [displays, setDisplays] = useState<DesktopDisplay[]>([])
  const [display, setDisplay] = useState<number>()
  const [stats, setStats] = useState<{ rtt: number; bitrate: number }>()
  const [state, setState] = useState<'connecting' | 'live' | 'ended'>('connecting')
  const [reason, setReason] = useState('')
  const [round, setRound] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [menu, setMenu] = useState(false)

  const tell = useCallback((o: Record<string, unknown>) => {
    const ws = wsRef.current
    if (ws?.readyState === 1) ws.send(new TextEncoder().encode(JSON.stringify(o)))
  }, [])

  // ---------------------------------------------------------------- picture

  useEffect(() => {
    let live = true
    let attempts = 0
    let timer = 0
    let decoder: VideoDecoder | null = null
    let clipboardChange: number | null = null

    const drop = () => {
      if (decoder && decoder.state !== 'closed') decoder.close()
      decoder = null
    }
    const again = (message: string) => {
      if (!live) return
      setState('connecting')
      setReason(message)
      timer = window.setTimeout(() => void connect(), RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)])
    }
    const connect = async () => {
      let url: string
      try {
        ;({ url } = await rpc<{ url: string }>('workspace.desktop', { action: 'open', hostId, quality: qualityRef.current, display: displayRef.current }))
      } catch (err) { return again(err instanceof Error ? err.message : String(err)) }
      if (!live) return
      const ws = new WebSocket(url)
      ws.binaryType = 'arraybuffer'
      wsRef.current = ws
      let over = false
      let last = ''
      ws.onclose = () => {
        drop()
        if (wsRef.current === ws) wsRef.current = null
        if (!over) again(last)
      }
      ws.onmessage = (e) => {
        const packet = parsePacket(e.data)
        if (!packet || !live) return
        if ('video' in packet) {
          const v = packet.video
          if (v.key) {
            drop()
            decoder = new VideoDecoder({
              output: (frame) => {
                const canvas = canvasRef.current
                if (canvas) {
                  const turned = rotation.current % 180 !== 0
                  const w = turned ? frame.displayHeight : frame.displayWidth, h = turned ? frame.displayWidth : frame.displayHeight
                  if (canvas.width !== w || canvas.height !== h) {
                    canvas.width = w
                    canvas.height = h
                  }
                  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
                  if (rotation.current) {
                    ctx?.setTransform(1, 0, 0, 1, w / 2, h / 2)
                    ctx?.rotate((rotation.current * Math.PI) / 180)
                    ctx?.drawImage(frame, -frame.displayWidth / 2, -frame.displayHeight / 2)
                    ctx?.resetTransform()
                  } else ctx?.drawImage(frame, 0, 0)
                }
                const seq = frame.timestamp
                frame.close()
                tell({ op: 'ack', seq })
                attempts = 0
                setState('live')
              },
              error: () => { drop(); tell({ op: 'keyframe' }) },
            })
            // A copy: the decoder keeps it, the packet's buffer is reused.
            decoder.configure({ codec: codecOf(v.config), description: v.config.slice(), optimizeForLatency: true })
          }
          // Without a decoder the picture is skipped but still acknowledged, or the sender would wait for it.
          if (!decoder) return tell({ op: 'ack', seq: v.seq })
          try { decoder.decode(new EncodedVideoChunk({ type: v.key ? 'key' : 'delta', timestamp: v.seq, data: v.data })) } catch {
            drop()
            tell({ op: 'ack', seq: v.seq })
            tell({ op: 'keyframe' })
          }
          return
        }
        const m = packet.message
        if (m.type === 'info') {
          rotation.current = m.rotation ?? 0
          setDisplays(m.displays ?? [])
          setDisplay(m.display)
          tell({ op: 'clipboard', id: 0 })
        } else if (m.type === 'stats') setStats(m)
        else if (m.type === 'clipboard') {
          // Only what was copied over there during this session comes here.
          if (m.id && clipboardChange !== null && m.change !== clipboardChange && m.text) void rpc('workspace.desktop', { action: 'copy', text: m.text }).catch(() => {})
          clipboardChange = m.change
        } else if (m.type === 'ended') {
          last = m.message
          if (FINAL_CODES.has(m.code)) {
            over = true
            setState('ended')
            setReason(m.message)
          }
          ws.close()
        }
      }
    }
    setState('connecting')
    setReason('')
    if (typeof VideoDecoder === 'undefined') {
      setState('ended')
      setReason(t('当前系统的网页组件不支持视频解码，请更新系统后重试。', 'This system cannot decode video in the app. Update it and try again.'))
      return
    }
    void connect()
    return () => {
      live = false
      window.clearTimeout(timer)
      drop()
      wsRef.current?.close()
      wsRef.current = null
    }
  }, [hostId, round, tell])

  // ---------------------------------------------------------------- input

  const move = useRef<InputEvent | null>(null)
  const wheel = useRef<{ dx: number; dy: number } | null>(null)
  const raf = useRef(0)
  /** Set while the clipboard is being sent ahead of a paste; keys wait so they stay in order. */
  const waiting = useRef<InputEvent[] | null>(null)

  const flush = useCallback((events: InputEvent[] = []) => {
    window.cancelAnimationFrame(raf.current)
    raf.current = 0
    const all = [
      ...(move.current ? [move.current] : []),
      ...(wheel.current ? [{ t: 'wheel', ...wheel.current }] : []),
      ...events,
    ]
    move.current = null
    wheel.current = null
    if (!all.length || viewOnly) return
    if (waiting.current) waiting.current.push(...all)
    else tell({ op: 'input', events: all })
  }, [tell, viewOnly])
  // Movement is sent once per screen refresh; clicks and keys go out at once.
  const later = useCallback(() => { raf.current ||= window.requestAnimationFrame(() => flush()) }, [flush])

  const point = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current!
    const box = canvas.getBoundingClientRect()
    // The picture is centred in the element, with bars where the shapes differ.
    const scale = Math.min(box.width / canvas.width, box.height / canvas.height)
    const w = canvas.width * scale, h = canvas.height * scale
    const inside = (v: number) => Math.min(Math.max(v, 0), 1)
    return { x: inside((e.clientX - box.left - (box.width - w) / 2) / w), y: inside((e.clientY - box.top - (box.height - h) / 2) / h) }
  }
  const BUTTONS = [0, 2, 1]
  const press = useRef({ at: 0, x: 0, y: 0, button: -1, clicks: 0 })
  const onPointerDown = (e: ReactPointerEvent) => {
    e.preventDefault()
    rootRef.current?.focus()
    if (e.button > 2) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = press.current
    const near = e.timeStamp - p.at < 450 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 6 && p.button === e.button
    press.current = { at: e.timeStamp, x: e.clientX, y: e.clientY, button: e.button, clicks: near ? (p.clicks % 3) + 1 : 1 }
    flush([{ t: 'down', ...point(e), button: BUTTONS[e.button], clicks: press.current.clicks }])
  }
  const onPointerUp = (e: ReactPointerEvent) => {
    if (e.button >= 0 && e.button <= 2) flush([{ t: 'up', ...point(e), button: BUTTONS[e.button], clicks: press.current.clicks || 1 }])
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    // React's wheel listener is passive and could not stop the page from scrolling or zooming.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? 400 : 1
      wheel.current = { dx: (wheel.current?.dx ?? 0) + e.deltaX * unit, dy: (wheel.current?.dy ?? 0) + e.deltaY * unit }
      later()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [later])

  useEffect(() => {
    if (viewOnly) return
    const keys = new KeyMapper(IS_MAC)
    const onKey = (e: KeyboardEvent) => {
      if (!rootRef.current?.contains(document.activeElement) || (e.target instanceof HTMLElement && e.target.closest('select'))) return
      e.preventDefault()
      e.stopPropagation()
      const events = keys.map(e)
      const main = IS_MAC ? e.metaKey : e.ctrlKey
      if (e.type === 'keydown' && main && !e.repeat && e.code === 'KeyV' && !waiting.current) {
        waiting.current = []
        void rpc<{ text: string }>('workspace.desktop', { action: 'paste' })
          .then(({ text }) => { if (text) tell({ op: 'clipboard', id: 0, text }) })
          .catch(() => {})
          .finally(() => {
            const held = waiting.current ?? []
            waiting.current = null
            tell({ op: 'input', events: [...events, ...held] })
          })
        return
      }
      flush(events)
      if (e.type === 'keydown' && main && (e.code === 'KeyC' || e.code === 'KeyX')) window.setTimeout(() => tell({ op: 'clipboard', id: 1 }), 250)
    }
    // Switching to another window would otherwise leave Command or Shift held down over there.
    const release = () => flush([{ t: 'release' }])
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onKey, true)
    window.addEventListener('blur', release)
    rootRef.current?.focus()
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onKey, true)
      window.removeEventListener('blur', release)
    }
  }, [flush, tell, viewOnly])

  // ---------------------------------------------------------------- toolbar

  const full = useCallback(async (on: boolean) => {
    try {
      if (isTauri()) await getCurrentWindow().setFullscreen(on)
      else if (on) await document.documentElement.requestFullscreen()
      else if (document.fullscreenElement) await document.exitFullscreen()
      setFullscreen(on)
    } catch {}
    rootRef.current?.focus()
  }, [])
  const fullscreenRef = useRef(fullscreen)
  fullscreenRef.current = fullscreen
  useEffect(() => () => { if (fullscreenRef.current) void full(false) }, [full])

  // A Windows computer takes Meta as Ctrl and Control as its Windows key (native/README.md).
  const combos: Array<[string, InputEvent[]]> = platform === 'win32' ? [
    [t('切换窗口 Alt+Tab', 'Switch windows Alt+Tab'), chord('AltLeft', 'Tab')],
    [t('开始菜单', 'Start menu'), chord('ControlLeft')],
    [t('任务视图 Win+Tab', 'Task view Win+Tab'), chord('ControlLeft', 'Tab')],
    [t('显示桌面 Win+D', 'Show desktop Win+D'), chord('ControlLeft', 'KeyD')],
    [t('切换输入法 Win+空格', 'Input source Win+Space'), chord('ControlLeft', 'Space')],
    [t('关闭窗口 Alt+F4', 'Close window Alt+F4'), chord('AltLeft', 'F4')],
    [t('任务管理器', 'Task manager'), chord('MetaLeft', 'ShiftLeft', 'Escape')],
  ] : [
    [t('切换应用 ⌘⇥', 'Switch apps ⌘⇥'), chord('MetaLeft', 'Tab')],
    [t('聚焦搜索 ⌘空格', 'Spotlight ⌘Space'), chord('MetaLeft', 'Space')],
    [t('调度中心 ⌃↑', 'Mission Control ⌃↑'), chord('ControlLeft', 'ArrowUp')],
    [t('切换输入法 ⌃空格', 'Input source ⌃Space'), chord('ControlLeft', 'Space')],
    [t('退出应用 ⌘Q', 'Quit app ⌘Q'), chord('MetaLeft', 'KeyQ')],
    [t('关闭窗口 ⌘W', 'Close window ⌘W'), chord('MetaLeft', 'KeyW')],
    [t('强制退出 ⌥⌘⎋', 'Force quit ⌥⌘⎋'), chord('MetaLeft', 'AltLeft', 'Escape')],
    [t('锁定屏幕 ⌃⌘Q', 'Lock screen ⌃⌘Q'), chord('ControlLeft', 'MetaLeft', 'KeyQ')],
  ]
  const button = 'inline-flex h-7 items-center gap-1.5 rounded-[7px] px-2 text-[12px] text-white/80 transition hover:bg-white/12 hover:text-white'
  const select = 'h-7 max-w-[180px] rounded-[7px] border-0 bg-white/8 px-2 text-[12px] text-white/85 outline-none'

  return (
    <div ref={rootRef} tabIndex={0} role="application" aria-label={viewOnly ? t(`${name} 的屏幕`, `Screen of ${name}`) : t(`${name} 的桌面`, `Desktop of ${name}`)}
      className="fixed inset-0 z-[200] flex flex-col bg-[#0b0b0d] text-white outline-none">
      <div data-tauri-drag-region className={`flex h-10 shrink-0 items-center gap-1.5 bg-[#17171a] pr-2 ${IS_MAC && isTauri() && !fullscreen ? 'pl-[84px]' : 'pl-3'}`}>
        <MonitorUp size={14} className="shrink-0 text-white/60" />
        <span className="mr-1 min-w-0 truncate text-[12.5px] font-semibold">{name}</span>
        {state === 'live' && stats && (
          <span className="tabular hidden shrink-0 text-[11px] text-white/50 sm:inline">{stats.rtt} ms · {(stats.bitrate / 1e6).toFixed(1)} Mbps</span>
        )}
        <span data-tauri-drag-region className="flex-1 self-stretch" />
        {displays.length > 1 && (
          <select className={select} value={display} aria-label={t('显示器', 'Display')}
            onChange={(e) => {
              displayRef.current = Number(e.target.value)
              setDisplay(displayRef.current)
              tell({ op: 'configure', display: displayRef.current })
              rootRef.current?.focus()
            }}>
            {displays.map((d, i) => <option key={d.id} value={d.id}>{d.name || t(`显示器 ${i + 1}`, `Display ${i + 1}`)}</option>)}
          </select>
        )}
        <select className={select} value={quality} aria-label={t('画质', 'Quality')}
          onChange={(e) => {
            const next = e.target.value as Quality
            setQuality(next)
            qualityRef.current = next
            localStorage.setItem('hsocial-desktop-quality', next)
            tell({ op: 'configure', quality: next })
            rootRef.current?.focus()
          }}>
          <option value="auto">{t('自动画质', 'Auto quality')}</option>
          <option value="sharp">{t('清晰优先', 'Sharpest')}</option>
          <option value="smooth">{t('省流量', 'Save data')}</option>
        </select>
        {!viewOnly && <div className="relative">
          <button type="button" className={button} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
            <Command size={13} />{t('快捷键', 'Keys')}
          </button>
          {menu && (
            <div role="menu" className="absolute top-8 right-0 z-10 w-[190px] rounded-[10px] border border-white/10 bg-[#232327] p-1 shadow-xl">
              {combos.map(([label, events]) => (
                <button key={label} type="button" role="menuitem" className="block w-full rounded-[6px] px-2.5 py-1.5 text-left text-[12px] text-white/85 hover:bg-white/10"
                  onClick={() => { flush(events); setMenu(false); rootRef.current?.focus() }}>{label}</button>
              ))}
            </div>
          )}
        </div>}
        <button type="button" className={button} title={fullscreen ? t('退出全屏', 'Exit full screen') : t('全屏', 'Full screen')} onClick={() => void full(!fullscreen)}>
          {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button type="button" className={button} onClick={onClose}><X size={14} />{t('断开', 'Disconnect')}</button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center" onPointerDown={() => setMenu(false)}>
        <canvas
          ref={canvasRef}
          width={16}
          height={10}
          className="absolute inset-0 h-full w-full touch-none object-contain select-none"
          style={{ visibility: state === 'ended' ? 'hidden' : 'visible', opacity: state === 'live' ? 1 : 0.4 }}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerCancel={() => flush([{ t: 'release' }])}
          onPointerMove={(e) => { move.current = { t: 'move', ...point(e) }; later() }}
          onContextMenu={(e) => e.preventDefault()}
        />
        {state !== 'live' && (
          <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
            {state === 'connecting' && <Loader2 size={22} className="animate-spin text-white/60" />}
            <p className="max-w-[420px] text-[13.5px] leading-relaxed text-white/85">
              {state === 'connecting' ? reason ? t(`${reason}。正在重试…`, `${reason}. Retrying…`) : t(`正在连接「${name}」…`, `Connecting to ${name}…`) : reason}
            </p>
            {state === 'ended' && (
              <div className="flex gap-2">
                <button type="button" className="h-8 rounded-[8px] bg-white px-4 text-[12.5px] font-medium text-black" onClick={() => setRound((n) => n + 1)}>{t('重新连接', 'Reconnect')}</button>
                <button type="button" className="h-8 rounded-[8px] bg-white/10 px-4 text-[12.5px]" onClick={onClose}>{t('关闭', 'Close')}</button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
