import {
  AppWindow,
  ExternalLink,
  Eye,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  Pause,
  Play,
  RefreshCw,
  Square,
  TriangleAlert,
  X,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { isMacDesktop, openMacosAccessibilitySettings, openMacosScreenRecordingSettings, rpc } from '../lib/api'
import { notifyComputerChanged, type LastAction } from '../lib/computer'
import { useDesktopI18n } from '../lib/i18n'
import { notifyToolActivity } from '../lib/tool-activity'
import { ToolControlBar } from './ToolControlBar'

interface ComputerStreamState {
  supported: boolean
  open: boolean
  hasWindow: boolean
  whole: boolean
  leaseId: string | null
  session: string | null
  app: string
  name: string
  bundle: string | null
  title: string
  held: boolean
  driving: boolean
  width: number
  height: number
  expires: number
  silent: boolean
  lastAction: LastAction | null
  paused: boolean
}

interface RunningApp {
  pid: number
  name: string
  bundle: string
  active: boolean
}

interface AppWindowItem {
  index: number
  title: string
  minimized?: boolean
}

const KEY_MAP: Record<string, string> = {
  Enter: 'return',
  Backspace: 'backspace',
  Tab: 'tab',
  Escape: 'escape',
  Delete: 'delete',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  ' ': 'space',
}

export function ComputerPane({
  sessionId,
  projectId,
  agentName,
}: {
  sessionId: string | null
  projectId: string | null
  agentName?: string
}) {
  const { t } = useDesktopI18n()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const keysRef = useRef<HTMLTextAreaElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const viewRef = useRef({ visible: true })

  const [state, setState] = useState<ComputerStreamState | null>(null)
  const [hasFrame, setHasFrame] = useState(false)
  const [frameSize, setFrameSize] = useState({ w: 0, h: 0 })
  const [room, setRoom] = useState({ w: 0, h: 0 })
  const [nudge, setNudge] = useState(0)
  const [error, setError] = useState('')
  const [large, setLarge] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // App / window picker when idle
  const [apps, setApps] = useState<RunningApp[]>([])
  const [appsLoading, setAppsLoading] = useState(false)
  const [accessState, setAccessState] = useState<{ trusted: boolean; screenRecording: boolean } | null>(null)
  const [pickedApp, setPickedApp] = useState<RunningApp | null>(null)
  const [windows, setWindows] = useState<AppWindowItem[]>([])
  const [windowsLoading, setWindowsLoading] = useState(false)

  const tell = useCallback((o: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(o))
    }
  }, [])

  const callComputer = useCallback(
    async <T = unknown,>(action: string, extra: Record<string, unknown> = {}) => {
      setError('')
      try {
        const res = await rpc<T>('workspace.computer', {
          sessionId,
          projectId,
          action,
          ...extra,
        })
        if (['take', 'release', 'stop', 'enable', 'allow'].includes(action)) {
          notifyComputerChanged()
          notifyToolActivity()
        }
        return res
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return null
      }
    },
    [projectId, sessionId],
  )

  // Live WebSocket stream for frames and state updates
  useEffect(() => {
    let live = true
    let timer = 0
    let seqCount = 0
    let drawnSeq = 0

    const connect = async () => {
      try {
        const { url } = await rpc<{ url: string }>('workspace.computer', {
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
            ws.send(JSON.stringify({ op: 'view', visible: viewRef.current.visible }))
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
              const msg = JSON.parse(ev.data) as ComputerStreamState & { type?: string }
              if (msg.type === 'state') {
                setState(msg)
                if (!msg.hasWindow) setHasFrame(false)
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

  // Track container size and visibility so hidden tabs pause capturing completely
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
        tell({ op: 'view', visible })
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
  }, [tell, state?.hasWindow, large])

  // Tick timer to fade out stale agent cursor/action badges cleanly
  useEffect(() => {
    if (!state?.lastAction?.at) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state?.lastAction?.at])

  // Load running apps list when idle so the user can manually project a window if desired
  const loadApps = useCallback(async () => {
    setAppsLoading(true)
    try {
      const res = await rpc<{ trusted: boolean; screenRecording: boolean; apps: RunningApp[] }>('workspace.computer', {
        sessionId,
        projectId,
        action: 'apps',
      })
      setAccessState({ trusted: Boolean(res.trusted), screenRecording: Boolean(res.screenRecording) })
      setApps(res.apps || [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAppsLoading(false)
    }
  }, [projectId, sessionId])

  useEffect(() => {
    if (state && !state.open && state.supported) {
      void loadApps()
    }
  }, [state?.open, state?.supported, loadApps])

  const selectApp = async (app: RunningApp) => {
    setPickedApp(app)
    setWindowsLoading(true)
    try {
      const res = await rpc<{ windows: AppWindowItem[] }>('workspace.computer', {
        sessionId,
        projectId,
        action: 'windows',
        pid: app.pid,
      })
      const list = res.windows || []
      setWindows(list)
      if (list.length === 1 && sessionId) {
        await callComputer('enable', { pid: app.pid, window: list[0].index, title: list[0].title })
        setPickedApp(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setWindowsLoading(false)
    }
  }

  // Enlarge modal portal (keeps the exact same canvas alive with zero reconnect)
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
    if (!state?.hasWindow) setLarge(false)
  }, [state?.hasWindow])

  // Coordinate mapping & direct user interaction when user has taken control (held)
  const logicalW = state?.width || frameSize.w || 1280
  const logicalH = state?.height || frameSize.h || 800
  const scale = room.w > 0 && room.h > 0 ? Math.min(room.w / logicalW, room.h / logicalH) : 0
  const drawW = Math.max(1, Math.round(logicalW * scale))
  const drawH = Math.max(1, Math.round(logicalH * scale))
  const driving = Boolean(state?.open && state?.hasWindow && !state?.held)

  const pointOf = (e: { clientX: number; clientY: number }) => {
    const box = canvasRef.current!.getBoundingClientRect()
    const x = Math.max(0, Math.min(logicalW, Math.round(((e.clientX - box.left) / box.width) * logicalW)))
    const y = Math.max(0, Math.min(logicalH, Math.round(((e.clientY - box.top) / box.height) * logicalH)))
    return { x, y }
  }

  const lastClickRef = useRef({ at: 0, x: 0, y: 0, button: -1 })
  const onPointerDown = (e: ReactPointerEvent) => {
    e.preventDefault()
    if (!state?.hasWindow) return
    if (driving) {
      setNudge((n) => n + 1)
      return
    }
    keysRef.current?.focus({ preventScroll: true })
    if (e.button !== 0 && e.button !== 2) return
    const pt = pointOf(e)
    const prev = lastClickRef.current
    const isDouble = e.button === 0 && prev.button === 0 && e.timeStamp - prev.at < 420 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 8
    lastClickRef.current = { at: e.timeStamp, x: e.clientX, y: e.clientY, button: e.button }
    void callComputer('click_at', {
      x: pt.x,
      y: pt.y,
      button: e.button === 2 ? 'right' : 'left',
      clicks: isDouble ? 2 : 1,
    })
  }

  const wheelTimerRef = useRef(0)
  const wheelAccRef = useRef({ x: 0, y: 0, dx: 0, dy: 0 })
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e: WheelEvent) => {
      if (!state?.hasWindow) return
      e.preventDefault()
      if (driving) {
        setNudge((n) => n + 1)
        return
      }
      const box = canvas.getBoundingClientRect()
      const x = Math.max(0, Math.min(logicalW, Math.round(((e.clientX - box.left) / box.width) * logicalW)))
      const y = Math.max(0, Math.min(logicalH, Math.round(((e.clientY - box.top) / box.height) * logicalH)))
      const unit = e.deltaMode === 1 ? 18 : 1
      wheelAccRef.current = {
        x,
        y,
        dx: wheelAccRef.current.dx + Math.round(e.deltaX * unit),
        dy: wheelAccRef.current.dy + Math.round(e.deltaY * unit),
      }
      if (!wheelTimerRef.current) {
        wheelTimerRef.current = window.setTimeout(() => {
          wheelTimerRef.current = 0
          const acc = wheelAccRef.current
          wheelAccRef.current = { x: 0, y: 0, dx: 0, dy: 0 }
          if (acc.dx || acc.dy) {
            void callComputer('scroll', {
              x: acc.x,
              y: acc.y,
              deltaX: Math.max(-1200, Math.min(1200, -acc.dx)),
              deltaY: Math.max(-1200, Math.min(1200, -acc.dy)),
            })
          }
        }, 120)
      }
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      canvas.removeEventListener('wheel', onWheel)
      window.clearTimeout(wheelTimerRef.current)
      wheelTimerRef.current = 0
    }
  }, [callComputer, driving, logicalH, logicalW, state?.hasWindow])

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (driving) {
      if (!['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) setNudge((n) => n + 1)
      e.preventDefault()
      return
    }
    const modifiers: string[] = []
    if (e.metaKey) modifiers.push('cmd')
    if (e.ctrlKey) modifiers.push('ctrl')
    if (e.altKey) modifiers.push('alt')
    if (e.shiftKey) modifiers.push('shift')
    const mapped = KEY_MAP[e.key]
    if (mapped || (modifiers.some((m) => m !== 'shift') && e.key.length === 1)) {
      e.preventDefault()
      void callComputer('key', { key: mapped || e.key.toLowerCase(), modifiers })
    }
  }

  const flushTyped = (el: HTMLTextAreaElement) => {
    const text = el.value
    el.value = ''
    if (!text) return
    if (driving) setNudge((n) => n + 1)
    else void callComputer('type', { text })
  }

  const lastAction = state?.lastAction
  const actionAge = lastAction?.at ? now - lastAction.at : Infinity
  const showPointer = Boolean(
    driving &&
      hasFrame &&
      lastAction &&
      typeof lastAction.x === 'number' &&
      typeof lastAction.y === 'number' &&
      actionAge < 6000,
  )
  const showActionPill = Boolean(state?.hasWindow && lastAction?.label && actionAge < 12000)
  const agent = agentName || 'Agent'
  const iconBtn = 'hs-icon-btn !size-7 shrink-0'
  const differentSession = Boolean(state?.open && state?.session && sessionId && state.session !== sessionId)

  const content = (
    <div className="flex min-h-0 flex-1 flex-col text-xs" style={{ color: 'var(--text-secondary)', background: 'var(--bg-sheet)' }}>
      {/* Toolbar */}
      <div
        className="flex h-10 shrink-0 items-center gap-1.5 border-b px-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${state?.driving && !state.paused ? 'ks-turn-dot' : ''}`}
          style={{
            background: !state?.open
              ? 'var(--text-disabled)'
              : state.paused
                ? 'var(--warning)'
                : state.held
                  ? 'var(--accent)'
                  : 'var(--fox)',
          }}
        />
        <div className="min-w-0 flex-1 truncate">
          {state?.hasWindow ? (
            <>
              <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                {state.app || state.name}
              </span>
              {state.title && (
                <span className="ml-1.5" style={{ color: 'var(--text-tertiary)' }}>
                  · {state.title}
                </span>
              )}
            </>
          ) : state?.open ? (
            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
              {t('已授权控制电脑 · 等待选择软件', 'Computer control active · waiting for app')}
            </span>
          ) : (
            <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('软件操作实时投影', 'Live app projection')}
            </span>
          )}
        </div>

        {state?.hasWindow && (
          <>
            <button
              type="button"
              className={iconBtn}
              title={state.paused ? t('恢复实时画面', 'Resume live feed') : t('暂停画面刷新', 'Pause live feed')}
              aria-label={state.paused ? t('恢复实时画面', 'Resume live feed') : t('暂停画面刷新', 'Pause live feed')}
              onClick={() => tell({ op: 'pause', paused: !state.paused })}
            >
              {state.paused ? <Play size={13} /> : <Pause size={13} />}
            </button>
            <button
              type="button"
              className={iconBtn}
              title={t('刷新画面', 'Refresh frame')}
              aria-label={t('刷新画面', 'Refresh frame')}
              onClick={() => tell({ op: 'refresh' })}
            >
              <RefreshCw size={12.5} />
            </button>
            <button
              type="button"
              className={iconBtn}
              title={t('把该软件切到最前', 'Bring app to front')}
              aria-label={t('把该软件切到最前', 'Bring app to front')}
              onClick={() => void callComputer('raise')}
            >
              <ExternalLink size={12.5} />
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
        {state?.open && (
          <button
            type="button"
            className="inline-flex h-6.5 shrink-0 items-center gap-1 rounded-[7px] px-2 text-[11px] font-medium transition hover:brightness-95"
            style={{ background: 'var(--fill-ink)', color: 'var(--on-fill)' }}
            title={t('停止电脑控制', 'Stop computer control')}
            onClick={() => void callComputer('stop')}
          >
            <Square size={9.5} />
            <span>{t('停止', 'Stop')}</span>
          </button>
        )}
      </div>

      {/* Shared take-over / hand-back bar */}
      {state?.open && (
        <div key={nudge} className={nudge && driving ? 'animate-browser-nudge' : ''}>
          <ToolControlBar
            tool="computer"
            whole={state.whole && !state.hasWindow}
            state={state.held ? 'taken' : state.hasWindow ? 'using' : 'shared'}
            agentName={agentName}
            detail={
              differentSession
                ? t('另一个会话正在控制', 'Active in another session')
                : showActionPill
                  ? lastAction?.label
                  : state.silent
                    ? t('后台静默操作中', 'Silent background mode')
                    : undefined
            }
            onTake={() => callComputer('take', state.session ? { sessionId: state.session } : {})}
            onRelease={() => callComputer('release', state.session ? { sessionId: state.session } : {})}
          />
        </div>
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

      {/* Main stage */}
      {state?.hasWindow ? (
        <div
          ref={stageRef}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3"
          style={{ background: 'var(--bg-subtle)' }}
        >
          <div
            className="relative overflow-hidden rounded-[10px] border"
            style={{
              width: drawW,
              height: drawH,
              borderColor: driving ? 'var(--fox-border)' : 'var(--border-default)',
              boxShadow: 'var(--shadow-card)',
              background: '#111114',
            }}
          >
            <canvas
              ref={canvasRef}
              role="img"
              aria-label={t(`正在观看「${state.app || state.name}」`, `Watching "${state.app || state.name}"`)}
              className="block h-full w-full touch-none select-none"
              style={{ cursor: driving ? 'default' : 'pointer', opacity: hasFrame ? 1 : 0 }}
              onPointerDown={onPointerDown}
              onContextMenu={(e) => e.preventDefault()}
            />
            {!hasFrame && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/75">
                <Loader2 size={20} className="animate-spin" />
                <span className="text-[12px]">{t('正在连接软件画面…', 'Connecting live window…')}</span>
              </div>
            )}
            {showPointer && lastAction && (
              <div
                aria-hidden
                className="pointer-events-none absolute top-0 left-0 transition-transform duration-300 ease-out"
                style={{
                  transform: `translate(${Math.round((lastAction.x || 0) * scale)}px, ${Math.round((lastAction.y || 0) * scale)}px)`,
                  color: 'var(--fox)',
                }}
              >
                <span
                  key={lastAction.at}
                  className="animate-browser-ping absolute -top-3 -left-3 size-6 rounded-full"
                  style={{ background: 'var(--fox)' }}
                />
                <MousePointer2 size={18} fill="currentColor" stroke="#fff" strokeWidth={1.5} className="relative drop-shadow" />
              </div>
            )}
          </div>

          {showActionPill && lastAction?.label && (
            <div
              className="pointer-events-none absolute bottom-3 left-3 flex max-w-[calc(100%-24px)] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium backdrop-blur-md"
              style={{
                background: 'color-mix(in srgb, var(--bg-card) 88%, transparent)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
                boxShadow: 'var(--shadow-card)',
              }}
            >
              <Eye size={11.5} style={{ color: 'var(--fox)' }} className="shrink-0" />
              <span className="truncate">{lastAction.label}</span>
            </div>
          )}

          <textarea
            ref={keysRef}
            aria-label={t('在投影窗口中输入', 'Type into projected window')}
            className="pointer-events-none absolute size-px resize-none overflow-hidden border-0 p-0 opacity-0"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onKeyDown={onKeyDown}
            onInput={(e) => {
              if (!(e.nativeEvent as InputEvent).isComposing) flushTyped(e.currentTarget)
            }}
            onCompositionEnd={(e) => flushTyped(e.currentTarget)}
          />
        </div>
      ) : state?.open ? (
        <div ref={stageRef} className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="hs-empty-tile mb-3">
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--fox)' }} />
          </div>
          <strong className="text-[13.5px]" style={{ color: 'var(--text-primary)' }}>
            {t(`${agent} 已准备好操作软件`, `${agent} is ready to drive an app`)}
          </strong>
          <p className="mt-1 max-w-[280px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            {t(
              '一旦 Agent 打开或选定桌面软件，画面会自动在这里实时投影，你可以全程观看它的点击和输入过程。',
              'As soon as the agent opens or selects a desktop app, its live window will stream right here.',
            )}
          </p>
        </div>
      ) : (
        <div ref={stageRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-6">
          <div className="mx-auto flex w-full max-w-[340px] flex-col items-center text-center">
            <div className="hs-empty-tile mb-3">
              <Monitor size={20} />
            </div>
            <strong className="text-[13.5px]" style={{ color: 'var(--text-primary)' }}>
              {t('观看 Agent 操作电脑软件', 'Watch the agent drive desktop apps')}
            </strong>
            <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
              {t(
                `当 ${agent} 操作你电脑上的软件时，点输入框上方的「观看」，这里会实时投影目标软件画面并标出每一步点击和输入。`,
                `When ${agent} drives a desktop app, click "Watch" above the composer to project its live screen and actions here.`,
              )}
            </p>

            {accessState && (!accessState.trusted || !accessState.screenRecording) && (
              <div
                className="mt-4 w-full space-y-2 rounded-[10px] border p-3 text-left text-[11.5px]"
                style={{ background: 'var(--warning-soft)', borderColor: 'var(--border-subtle)', color: 'var(--warning)' }}
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  <TriangleAlert size={13.5} />
                  <span>{t('需要授予 macOS 系统权限', 'macOS permissions required')}</span>
                </div>
                {!accessState.trusted && (
                  <div className="flex items-center justify-between gap-2">
                    <span>{t('辅助功能（点击与输入）', 'Accessibility')}</span>
                    {isMacDesktop() && (
                      <button type="button" className="hs-btn-surface h-6 px-2 text-[11px]" onClick={() => void openMacosAccessibilitySettings()}>
                        {t('去授权', 'Allow')}
                      </button>
                    )}
                  </div>
                )}
                {!accessState.screenRecording && (
                  <div className="flex items-center justify-between gap-2">
                    <span>{t('录屏权限（画面投影）', 'Screen Recording')}</span>
                    {isMacDesktop() && (
                      <button type="button" className="hs-btn-surface h-6 px-2 text-[11px]" onClick={() => void openMacosScreenRecordingSettings()}>
                        {t('去授权', 'Allow')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {sessionId && state?.supported !== false && (
              <div className="mt-5 w-full text-left">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                    {pickedApp
                      ? t(`选择「${pickedApp.name}」的窗口`, `Pick a window of "${pickedApp.name}"`)
                      : t('或者现在选择一个运行中的软件共享给 Agent', 'Or pick a running app window to project now')}
                  </span>
                  <button
                    type="button"
                    className="hs-icon-btn !size-6"
                    title={t('刷新应用列表', 'Refresh running apps')}
                    onClick={() => {
                      setPickedApp(null)
                      void loadApps()
                    }}
                  >
                    <RefreshCw size={11.5} className={appsLoading ? 'animate-spin' : ''} />
                  </button>
                </div>

                {pickedApp ? (
                  <div className="space-y-1 rounded-[10px] border p-1.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
                    <button
                      type="button"
                      onClick={() => setPickedApp(null)}
                      className="mb-1 px-2 py-0.5 text-[11px] hover:underline"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      ← {t('返回应用列表', 'Back to apps')}
                    </button>
                    {windowsLoading ? (
                      <div className="flex items-center justify-center py-4">
                        <Loader2 size={14} className="animate-spin" />
                      </div>
                    ) : windows.length === 0 ? (
                      <div className="px-2 py-3 text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                        {t('该应用当前没有可见窗口', 'No visible windows for this app')}
                      </div>
                    ) : (
                      windows.map((w) => (
                        <button
                          key={w.index}
                          type="button"
                          onClick={() => {
                            void callComputer('enable', { pid: pickedApp.pid, window: w.index, title: w.title })
                            setPickedApp(null)
                          }}
                          className="flex h-8 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          <AppWindow size={13} className="shrink-0" style={{ color: 'var(--fox)' }} />
                          <span className="min-w-0 flex-1 truncate">{w.title || t('主窗口', 'Main window')}</span>
                        </button>
                      ))
                    )}
                  </div>
                ) : apps.length > 0 ? (
                  <div
                    className="max-h-[240px] space-y-0.5 overflow-y-auto rounded-[10px] border p-1.5"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}
                  >
                    {apps.slice(0, 16).map((a) => (
                      <button
                        key={a.pid}
                        type="button"
                        onClick={() => void selectApp(a)}
                        className="flex h-7.5 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <AppWindow size={13} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                        <span className="min-w-0 flex-1 truncate">{a.name}</span>
                        {a.active && (
                          <span
                            className="rounded px-1 text-[9.5px] font-medium"
                            style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
                          >
                            {t('当前', 'Front')}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </div>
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
          {t('软件投影已放大，点这里收回侧栏', 'App projection is enlarged. Click to bring it back.')}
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
