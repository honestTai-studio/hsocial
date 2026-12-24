import {
  ExternalLink,
  House,
  Link2,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  Pause,
  Play,
  Power,
  RefreshCw,
  Smartphone,
  Sun,
  Tablet,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { rpc } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'

export interface IosSimulatorDevice {
  udid: string
  name: string
  state: 'Booted' | 'Shutdown' | 'Booting' | 'Shutting Down' | string
  runtime: string
  osVersion: string
  family: 'iphone' | 'ipad'
}

interface SimulatorStreamState {
  supported: boolean
  reason: string
  devices: IosSimulatorDevice[]
  selectedUdid: string | null
  selected: IosSimulatorDevice | null
  paused: boolean
  /** Touches and keys reach the device. */
  input: boolean
}

// USB keyboard codes, which the simulator reads like a keyboard plugged into it.
const KEY_USAGE: Record<string, number> = {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f, BracketRight: 0x30,
  Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35, Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39, Delete: 0x4c,
  ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52, ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
  ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
}
for (let i = 0; i < 26; i++) KEY_USAGE[`Key${String.fromCharCode(65 + i)}`] = 4 + i
for (let i = 0; i < 10; i++) KEY_USAGE[`Digit${(i + 1) % 10}`] = 0x1e + i

export function SimulatorPane({
  sessionId,
  projectId,
}: {
  sessionId: string | null
  projectId: string | null
}) {
  const { t } = useDesktopI18n()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const viewRef = useRef({ visible: true, height: 1200 })

  const [state, setState] = useState<SimulatorStreamState | null>(null)
  const [hasFrame, setHasFrame] = useState(false)
  const [frameSize, setFrameSize] = useState({ w: 393, h: 852 })
  const [room, setRoom] = useState({ w: 0, h: 0 })
  const [busy, setBusy] = useState<string | null>(null)
  const [darkMode, setDarkMode] = useState(false)
  const [urlOpen, setUrlOpen] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [error, setError] = useState('')
  const [large, setLarge] = useState(false)

  const tell = useCallback((o: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(o))
    }
  }, [])

  const callSim = useCallback(
    async <T = unknown,>(action: string, extra: Record<string, unknown> = {}) => {
      setError('')
      setBusy(action)
      try {
        return await rpc<T>('workspace.simulator', {
          sessionId,
          projectId,
          action,
          ...extra,
        })
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return null
      } finally {
        setBusy(null)
      }
    },
    [projectId, sessionId],
  )

  // Live WebSocket stream for iOS Simulator frames + device list updates
  useEffect(() => {
    let live = true
    let timer = 0
    let seqCount = 0
    let drawnSeq = 0

    const connect = async () => {
      try {
        const { url } = await rpc<{ url: string }>('workspace.simulator', {
          sessionId,
          projectId,
          action: 'stream',
        })
        if (!live) return
        const ws = new WebSocket(url)
        ws.binaryType = 'arraybuffer'
        wsRef.current = ws
        ws.onopen = () => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 'view', visible: viewRef.current.visible, height: viewRef.current.height }))
          }
        }
        ws.onclose = () => {
          if (wsRef.current === ws) wsRef.current = null
          if (live) timer = window.setTimeout(() => void connect(), 1000)
        }
        ws.onmessage = (ev) => {
          if (!live) return
          if (typeof ev.data === 'string') {
            try {
              const msg = JSON.parse(ev.data) as SimulatorStreamState & { type?: string }
              if (msg.type === 'state') {
                setState((prev) => {
                  if (prev?.selectedUdid !== msg.selectedUdid || msg.selected?.state !== 'Booted') {
                    setHasFrame(false)
                  }
                  return msg
                })
              }
            } catch {}
            return
          }
          const seq = ++seqCount
          void createImageBitmap(new Blob([new Uint8Array(ev.data, 5)], { type: 'image/jpeg' }))
            .then((bmp) => {
              if (live && seq > drawnSeq) {
                drawnSeq = seq
                const canvas = canvasRef.current
                if (canvas) {
                  if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
                    canvas.width = bmp.width
                    canvas.height = bmp.height
                  }
                  canvas.getContext('2d', { alpha: false })?.drawImage(bmp, 0, 0)
                }
                setFrameSize((prev) => (prev.w === bmp.width && prev.h === bmp.height ? prev : { w: bmp.width, h: bmp.height }))
                setHasFrame(true)
              }
              bmp.close()
            })
            .catch(() => {})
            .finally(() => {
              if (ws.readyState === WebSocket.OPEN) ws.send('{"op":"ack"}')
            })
        }
      } catch {
        if (live) timer = window.setTimeout(() => void connect(), 1500)
      }
    }

    void connect()
    return () => {
      live = false
      window.clearTimeout(timer)
      wsRef.current?.close()
      wsRef.current = null
    }
  }, [projectId, sessionId])

  // Track stage dimensions and pause capturing while hidden
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const report = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      setRoom((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      const visible = !document.hidden && w > 0 && h > 0
      if (viewRef.current.visible !== visible) {
        viewRef.current.visible = visible
        tell({ op: 'view', visible, height: viewRef.current.height })
      }
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    document.addEventListener('visibilitychange', report)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', report)
      viewRef.current.visible = false
      tell({ op: 'view', visible: false })
    }
  }, [tell, state?.selected?.state, large])

  // Portal for enlarged view (keeps WebSocket + canvas intact)
  const slotRef = useRef<HTMLDivElement>(null)
  const largeRef = useRef<HTMLDivElement>(null)
  const [host] = useState(() => {
    const el = document.createElement('div')
    el.className = 'flex min-h-0 flex-1 flex-col'
    return el
  })
  useEffect(() => {
    ;(large ? largeRef.current : slotRef.current)?.appendChild(host)
  }, [large, host])
  useEffect(() => {
    if (state?.selected?.state !== 'Booted') setLarge(false)
  }, [state?.selected?.state])

  const selected = state?.selected || null
  const devices = state?.devices || []
  const booted = selected?.state === 'Booted'
  const isIpad = selected?.family === 'ipad'

  // Compute crisp aspect-preserving device frame dimensions
  const padX = 28
  const padY = 40
  const availW = Math.max(120, room.w - padX)
  const availH = Math.max(160, room.h - padY)
  const aspect = frameSize.w > 0 && frameSize.h > 0 ? frameSize.w / frameSize.h : isIpad ? 0.74 : 0.46
  let screenW = availW
  let screenH = screenW / aspect
  if (screenH > availH) {
    screenH = availH
    screenW = screenH * aspect
  }
  const drawW = Math.max(80, Math.round(screenW))
  const drawH = Math.max(120, Math.round(screenH))

  // Pictures are made at the size they are shown, so none are larger than the screen can use.
  const wantedHeight = Math.ceil((drawH * (window.devicePixelRatio || 1)) / 100) * 100
  useEffect(() => {
    if (!booted || !room.h || viewRef.current.height === wantedHeight) return
    const timer = window.setTimeout(() => {
      viewRef.current.height = wantedHeight
      tell({ op: 'view', visible: viewRef.current.visible, height: wantedHeight })
    }, 150)
    return () => window.clearTimeout(timer)
  }, [booted, room.h, tell, wantedHeight])

  // Touch, trackpad and keyboard
  const input = Boolean(state?.input && !state.paused)
  const pressed = useRef(new Set<number>())
  const place = (e: { clientX: number; clientY: number }) => {
    const box = canvasRef.current!.getBoundingClientRect()
    return { x: Math.min(Math.max((e.clientX - box.left) / box.width, 0), 1), y: Math.min(Math.max((e.clientY - box.top) / box.height, 0), 1) }
  }
  const releaseKeys = () => {
    for (const usage of pressed.current) tell({ op: 'key', usage, down: false })
    pressed.current.clear()
  }
  const onKey = (e: React.KeyboardEvent, down: boolean) => {
    const usage = KEY_USAGE[e.code]
    // ⌘V arrives as a paste event, so what is on this Mac's clipboard goes in.
    if (!usage || !input || (e.metaKey && e.code === 'KeyV')) return
    e.preventDefault()
    e.stopPropagation()
    if (down && e.repeat && usage >= 0xe0) return
    if (down) pressed.current.add(usage)
    else pressed.current.delete(usage)
    tell({ op: 'key', usage, down })
    // macOS never reports letters released while ⌘ is down.
    if (!down && (e.code === 'MetaLeft' || e.code === 'MetaRight')) releaseKeys()
  }
  // Scrolling becomes a finger that follows the wheel and lifts when it stops.
  const wheel = useRef<{ x: number; y: number; timer: number } | null>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !input) return
    const lift = () => {
      const at = wheel.current
      if (!at) return
      window.clearTimeout(at.timer)
      wheel.current = null
      tell({ op: 'up', x: at.x, y: at.y })
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const box = canvas.getBoundingClientRect()
      const unit = e.deltaMode === 1 ? 16 : 1
      if (!wheel.current) {
        const start = { x: (e.clientX - box.left) / box.width, y: Math.min(Math.max((e.clientY - box.top) / box.height, 0.15), 0.85), timer: 0 }
        wheel.current = start
        tell({ op: 'down', x: start.x, y: start.y })
      }
      const at = wheel.current
      at.x -= (e.deltaX * unit) / box.width
      at.y -= (e.deltaY * unit) / box.height
      tell({ op: 'move', x: Math.min(Math.max(at.x, 0.02), 0.98), y: at.y })
      window.clearTimeout(at.timer)
      // Out of room: lift, and the next movement starts again under the pointer.
      if (at.x < 0.03 || at.x > 0.97 || at.y < 0.06 || at.y > 0.94) lift()
      else at.timer = window.setTimeout(lift, 90)
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      canvas.removeEventListener('wheel', onWheel)
      lift()
    }
  }, [input, tell, booted])

  const toggleAppearance = async () => {
    if (!selected || !booted) return
    const next = !darkMode
    const res = await callSim('appearance', { udid: selected.udid, mode: next ? 'dark' : 'light' })
    if (res) setDarkMode(next)
  }

  const submitUrl = async () => {
    if (!selected || !booted || !urlInput.trim()) return
    const res = await callSim('openUrl', { udid: selected.udid, url: urlInput.trim() })
    if (res) {
      setUrlInput('')
      setUrlOpen(false)
    }
  }

  const iconBtn = 'hs-icon-btn !size-7 shrink-0'

  const content = (
    <div className="flex min-h-0 flex-1 flex-col text-xs" style={{ color: 'var(--text-secondary)', background: 'var(--bg-sheet)' }}>
      {/* Top toolbar */}
      <div
        className="flex h-10 shrink-0 items-center gap-1 border-b px-2"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${booted && !state?.paused ? 'ks-turn-dot' : ''}`}
          style={{
            background: booted
              ? state?.paused
                ? 'var(--warning)'
                : 'var(--success)'
              : 'var(--text-disabled)',
          }}
        />
        <select
          aria-label={t('选择 iOS 模拟器', 'Select iOS Simulator')}
          value={selected?.udid || ''}
          disabled={!devices.length}
          onChange={(e) => {
            const udid = e.target.value
            if (udid) tell({ op: 'select', udid })
          }}
          className="hs-input h-7 min-w-0 flex-1 truncate px-2 text-[11.5px]"
        >
          {!devices.length ? (
            <option value="">{t('未检测到 iOS 模拟器', 'No iOS simulators')}</option>
          ) : (
            devices.map((d) => (
              <option key={d.udid} value={d.udid}>
                {d.state === 'Booted' ? '● ' : '○ '}
                {d.name} ({d.osVersion})
              </option>
            ))
          )}
        </select>

        {selected && (
          <button
            type="button"
            disabled={busy === 'boot' || busy === 'shutdown'}
            className={iconBtn}
            title={booted ? t('关闭该模拟器', 'Shut down simulator') : t('启动该模拟器', 'Boot simulator')}
            aria-label={booted ? t('关闭该模拟器', 'Shut down simulator') : t('启动该模拟器', 'Boot simulator')}
            style={{ color: booted ? 'var(--danger)' : 'var(--success)' }}
            onClick={() => void callSim(booted ? 'shutdown' : 'boot', { udid: selected.udid })}
          >
            {busy === 'boot' || busy === 'shutdown' ? <Loader2 size={13} className="animate-spin" /> : <Power size={13} />}
          </button>
        )}

        {booted && selected && (
          <>
            {input && (
              <button type="button" className={iconBtn} title={t('回到主屏幕', 'Home')} aria-label={t('回到主屏幕', 'Home')} onClick={() => tell({ op: 'home' })}>
                <House size={13} />
              </button>
            )}
            <button
              type="button"
              disabled={busy === 'appearance'}
              className={iconBtn}
              title={darkMode ? t('切换浅色外观', 'Switch to Light appearance') : t('切换深色外观', 'Switch to Dark appearance')}
              aria-label={t('切换浅色/深色外观', 'Toggle appearance')}
              onClick={() => void toggleAppearance()}
            >
              {darkMode ? <Sun size={13} /> : <Moon size={13} />}
            </button>
            <button
              type="button"
              className={`${iconBtn} ${urlOpen ? 'bg-[var(--bg-selected)]' : ''}`}
              title={t('在模拟器中打开 URL / Deep Link', 'Open URL / Deep Link in simulator')}
              aria-label={t('打开 URL', 'Open URL')}
              onClick={() => setUrlOpen((v) => !v)}
            >
              <Link2 size={13} />
            </button>
            <button
              type="button"
              className={iconBtn}
              title={state?.paused ? t('恢复实时画面', 'Resume live feed') : t('暂停画面刷新', 'Pause live feed')}
              aria-label={state?.paused ? t('恢复实时画面', 'Resume live feed') : t('暂停画面刷新', 'Pause live feed')}
              onClick={() => tell({ op: 'pause', paused: !state?.paused })}
            >
              {state?.paused ? <Play size={13} /> : <Pause size={13} />}
            </button>
            <button
              type="button"
              className={iconBtn}
              title={large ? t('回到侧栏', 'Back to panel') : t('放大观看', 'Enlarge')}
              aria-label={large ? t('回到侧栏', 'Back to panel') : t('放大观看', 'Enlarge')}
              onClick={() => setLarge((v) => !v)}
            >
              {large ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          </>
        )}

        {selected && (
          <button
            type="button"
            className={iconBtn}
            title={t('在 Simulator.app 中打开', 'Open in Simulator.app')}
            aria-label={t('在 Simulator.app 中打开', 'Open in Simulator.app')}
            onClick={() => void callSim('openApp', { udid: selected.udid })}
          >
            <ExternalLink size={12.5} />
          </button>
        )}

        <button
          type="button"
          className={iconBtn}
          title={t('刷新模拟器列表和画面', 'Refresh simulators')}
          aria-label={t('刷新模拟器列表', 'Refresh simulators')}
          onClick={() => tell({ op: 'refresh' })}
        >
          <RefreshCw size={12.5} />
        </button>
      </div>

      {/* Optional Deep Link / URL bar */}
      {urlOpen && booted && selected && (
        <form
          className="flex h-9 shrink-0 items-center gap-1.5 border-b px-2.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
          onSubmit={(e) => {
            e.preventDefault()
            void submitUrl()
          }}
        >
          <input
            type="text"
            autoFocus
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={t('输入 https:// 或 Deep Link (如 myapp://...)', 'Enter https:// or deep link (e.g. myapp://...)')}
            className="hs-input h-6.5 min-w-0 flex-1 px-2 text-[11.5px]"
          />
          <button
            type="submit"
            disabled={!urlInput.trim() || busy === 'openUrl'}
            className="hs-btn-primary h-6.5 px-2.5 text-[11px] disabled:opacity-50"
          >
            {t('打开', 'Open')}
          </button>
        </form>
      )}

      {error && (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[11.5px]"
          style={{ background: 'var(--danger-soft)', borderColor: 'var(--border-subtle)', color: 'var(--danger)' }}
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" aria-label={t('关闭提示', 'Dismiss')} onClick={() => setError('')}>
            <X size={12} />
          </button>
        </div>
      )}

      {/* Stage */}
      {!state ? (
        <div ref={stageRef} className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
          <Loader2 size={18} className="animate-spin" style={{ color: 'var(--text-tertiary)' }} />
          <span className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('正在检测 Xcode iOS 模拟器…', 'Detecting Xcode iOS Simulators…')}
          </span>
        </div>
      ) : !state.supported ? (
        <div ref={stageRef} className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="hs-empty-tile mb-3">
            <Smartphone size={20} />
          </div>
          <strong className="text-[13.5px]" style={{ color: 'var(--text-primary)' }}>
            {t('iOS 模拟器暂不可用', 'iOS Simulator unavailable')}
          </strong>
          <p className="mt-1 max-w-[280px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            {state.reason || t('请先安装 Xcode 并下载 iOS Simulator Runtime。', 'Install Xcode and an iOS Simulator Runtime first.')}
          </p>
        </div>
      ) : booted && selected ? (
        <div
          ref={stageRef}
          className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden p-3"
          style={{ background: 'var(--bg-subtle)' }}
        >
          {/* Sleek iOS device bezel */}
          <div
            className="relative overflow-hidden border-[5px] border-[#1c1c21] bg-black"
            style={{
              width: drawW + 10,
              height: drawH + 10,
              borderRadius: isIpad ? 20 : 32,
              boxShadow: '0 18px 40px -14px rgb(0 0 0 / 45%), 0 0 0 1px rgb(255 255 255 / 12%)',
            }}
          >
            <canvas
              ref={canvasRef}
              role="img"
              aria-label={`${selected.name} (${selected.osVersion})`}
              tabIndex={input ? 0 : -1}
              className="block h-full w-full touch-none select-none outline-none"
              style={{ opacity: hasFrame ? 1 : 0 }}
              onPointerDown={(e) => {
                if (!input || e.button !== 0) return
                e.currentTarget.focus()
                e.currentTarget.setPointerCapture(e.pointerId)
                tell({ op: 'down', ...place(e) })
              }}
              onPointerMove={(e) => { if (input && e.currentTarget.hasPointerCapture(e.pointerId)) tell({ op: 'move', ...place(e) }) }}
              onPointerUp={(e) => { if (input && e.button === 0) tell({ op: 'up', ...place(e) }) }}
              onPointerCancel={(e) => tell({ op: 'up', ...place(e) })}
              onKeyDown={(e) => onKey(e, true)}
              onKeyUp={(e) => onKey(e, false)}
              onBlur={releaseKeys}
              onPaste={(e) => {
                const text = e.clipboardData.getData('text/plain')
                if (input && text) tell({ op: 'paste', text })
              }}
            />
            {!hasFrame && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/75">
                <Loader2 size={20} className="animate-spin" />
                <span className="text-[11.5px]">{t('正在读取模拟器画面…', 'Loading simulator screen…')}</span>
              </div>
            )}
          </div>

          <div
            className="mt-2 flex items-center gap-2 text-[11px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            <span>{selected.name}</span>
            <span>·</span>
            <span>{selected.osVersion}</span>
            {hasFrame && !state.input && (
              <>
                <span>·</span>
                <span>{t('仅查看', 'View only')}</span>
              </>
            )}
            {state.paused && (
              <>
                <span>·</span>
                <span style={{ color: 'var(--warning)' }}>{t('已暂停', 'Paused')}</span>
              </>
            )}
          </div>
        </div>
      ) : (
        <div ref={stageRef} className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="hs-empty-tile mb-3">
            {isIpad ? <Tablet size={20} /> : <Smartphone size={20} />}
          </div>
          <strong className="text-[13.5px]" style={{ color: 'var(--text-primary)' }}>
            {selected ? selected.name : t('iOS 模拟器', 'iOS Simulator')}
          </strong>
          <p className="mt-1 max-w-[280px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            {selected
              ? t(
                  `${selected.osVersion} · 当前未启动。点下方按钮立即启动，或在对话中让 Agent 编译运行 iOS 项目时会自动连接画面。`,
                  `${selected.osVersion} · Currently shut down. Boot it below, or it will connect automatically when an agent boots a simulator.`,
                )
              : t(
                  '未找到可用的 iOS 模拟器设备，请在 Xcode → Settings → Components 下载 iOS Runtime。',
                  'No available iOS simulator devices found. Download an iOS Runtime in Xcode Settings.',
                )}
          </p>
          {selected && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                disabled={busy === 'boot'}
                onClick={() => void callSim('boot', { udid: selected.udid })}
                className="hs-btn-primary inline-flex h-8 items-center gap-1.5 px-3.5 text-[12px] disabled:opacity-50"
              >
                {busy === 'boot' ? <Loader2 size={13} className="animate-spin" /> : <Power size={13} />}
                <span>{busy === 'boot' ? t('正在启动…', 'Booting…') : t('启动模拟器', 'Boot Simulator')}</span>
              </button>
              <button
                type="button"
                onClick={() => void callSim('openApp', { udid: selected.udid })}
                className="hs-btn-surface inline-flex h-8 items-center gap-1.5 px-3 text-[12px]"
              >
                <ExternalLink size={12.5} />
                <span>{t('打开 Simulator.app', 'Open Simulator.app')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )

  return (
    <div ref={slotRef} className="flex h-full min-h-0 flex-1 flex-col">
      {createPortal(content, host)}
      {large && (
        <button
          type="button"
          onClick={() => setLarge(false)}
          className="m-auto text-[12px] hover:underline"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {t('iOS 模拟器已放大，点这里收回侧栏', 'iOS Simulator is enlarged. Click to bring it back.')}
        </button>
      )}
      {createPortal(
        <div
          hidden={!large}
          className={large ? 'fixed inset-0 z-[90] flex p-6 pt-10 backdrop-blur-sm' : ''}
          style={{ background: 'rgb(0 0 0 / 45%)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setLarge(false)
          }}
        >
          <div
            ref={largeRef}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border"
            style={{
              background: 'var(--bg-sheet)',
              borderColor: 'var(--border-default)',
              boxShadow: 'var(--shadow-modal)',
            }}
          />
        </div>,
        document.body,
      )}
    </div>
  )
}
