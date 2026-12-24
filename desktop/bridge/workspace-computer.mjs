import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { redact } from '../../dist/core/log.js'
import { IS_PACKAGED_RUNTIME } from './cli-runner.mjs'
import { LoopbackSockets } from './loopback-sockets.mjs'

const STREAM_FRAME_TAG = 1
const STREAM_POLL_MS = 280
const STREAM_RECENT_FRAME_MS = 220

function buildFramePacket(seq, jpegBuffer) {
  const buf = Buffer.allocUnsafe(5 + jpegBuffer.length)
  buf[0] = STREAM_FRAME_TAG
  buf.writeUInt32BE(seq >>> 0, 1)
  jpegBuffer.copy(buf, 5)
  return buf
}

const LEASE_LIFETIME_MS = 15 * 60_000
// Control of the whole computer ends by itself once nobody has used it for this long.
const WHOLE_IDLE_MS = 30 * 60_000
const WHOLE_NAME = '这台电脑'
// Typing here runs commands, so "confirm writes" keeps asking for every step.
const SHELL_BUNDLE_RE = /^(?:com\.apple\.(?:Terminal|ScriptEditor2|Automator)|com\.googlecode\.iterm2|dev\.warp\..+|com\.mitchellh\.ghostty|net\.kovidgoyal\.kitty|org\.alacritty|io\.alacritty|com\.github\.wez\.wezterm|co\.zeit\.hyper|org\.tabby)$/i
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

const DAEMON_IDLE_MS = 30 * 60_000

function macHelperSpec() {
  const binary = IS_PACKAGED_RUNTIME ? fileURLToPath(new URL('./workspace-control', import.meta.url)) : '/usr/bin/swift'
  const args = IS_PACKAGED_RUNTIME ? [] : [fileURLToPath(new URL('../native/WorkspaceControl.swift', import.meta.url))]
  return { binary, args }
}

/**
 * Persistent macOS `workspace-control --daemon` client.
 * Keeps Apple Vision OCR warm in memory, avoids per-step process spawn latency, and maintains
 * the target-window input shield while an Agent turn is actively operating an app.
 * Strictly macOS-only; Windows and other platforms never instantiate this.
 */
class MacDaemonClient {
  child = null
  buffer = ''
  seq = 0
  pending = new Map()
  idleTimer = null
  closing = null

  _touch() {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (!this.pending.size) void this.dispose()
    }, DAEMON_IDLE_MS)
    this.idleTimer.unref?.()
  }

  _ensure() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && !this.closing) {
      return this.child
    }
    const { binary, args } = macHelperSpec()
    const child = spawn(binary, [...args, '--daemon'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    })
    this.child = child
    this.buffer = ''

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk
      let nl
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        const entry = msg?.id !== undefined ? this.pending.get(msg.id) : null
        if (!entry) continue
        this.pending.delete(msg.id)
        entry.cleanup()
        const payload = msg.result ?? msg
        if (payload?.error) entry.reject(new Error(payload.error))
        else entry.resolve(payload)
      }
    })

    const onExit = () => {
      if (this.child === child) {
        this.child = null
        this.buffer = ''
      }
      const entries = [...this.pending.values()]
      this.pending.clear()
      for (const entry of entries) {
        entry.cleanup()
        entry.onChildExit()
      }
    }
    child.once('exit', onExit)
    child.once('error', onExit)
    child.stdin.on('error', () => {})
    return child
  }

  async request(req, signal, { timeout = 15000, graceMs = 4000 } = {}) {
    if (this.closing) await this.closing.catch(() => {})
    if (signal?.aborted) throw new Error('本次控制已停止')
    const child = this._ensure()
    this._touch()
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      let aborted = false
      let timedOut = false
      let forceTimer = null

      const killDaemon = () => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return
        if (!this.closing) {
          this.closing = new Promise((done) => {
            child.once('exit', () => {
              this.closing = null
              done()
            })
          })
        }
        try { child.kill('SIGTERM') } catch {}
        forceTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
        }, graceMs)
        forceTimer.unref?.()
      }

      const timer = setTimeout(() => {
        timedOut = true
        killDaemon()
      }, timeout)

      const onAbort = () => {
        aborted = true
        clearTimeout(timer)
        killDaemon()
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const cleanup = () => {
        clearTimeout(timer)
        clearTimeout(forceTimer)
        signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, {
        resolve,
        reject,
        cleanup,
        onChildExit: () => {
          if (aborted || signal?.aborted) reject(new Error('本次控制已停止'))
          else if (timedOut) reject(new Error('电脑控制执行超时，操作结果未知，请先调用 screenshot 确认当前画面'))
          else reject(new Error('无法启动 Mac 辅助功能服务'))
        },
      })

      try {
        child.stdin.write(`${JSON.stringify({ ...req, id })}\n`)
      } catch {
        this.pending.delete(id)
        cleanup()
        reject(new Error('无法启动 Mac 辅助功能服务'))
      }
    })
  }

  /** Quietly boots the macOS daemon and pre-warms Apple Vision OCR in the background at app startup. */
  warmDaemon() {
    if (process.platform !== 'darwin' || this.driver !== nativeControl) return
    Promise.resolve()
      .then(() => this.driver({ action: 'ping' }))
      .catch(() => {})
  }

  async dispose() {
    clearTimeout(this.idleTimer)
    this.idleTimer = null
    const child = this.child
    if (!child) return
    this.child = null
    const exited = new Promise((done) => child.once('exit', done))
    try { child.stdin.end() } catch {}
    try { child.kill('SIGTERM') } catch {}
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
    }, 1500)
    killTimer.unref?.()
    await exited.catch(() => {})
    clearTimeout(killTimer)
  }
}

const macDaemon = process.platform === 'darwin' ? new MacDaemonClient() : null

export function nativeControl(request, signal) {
  if (process.platform !== 'darwin') throw new Error('电脑控制目前支持 macOS')
  return macDaemon.request(request, signal)
}

export async function disposeNativeControl() {
  if (macDaemon) await macDaemon.dispose()
}

/** Runs the helper once. Settles only when it has exited, so the next call never overlaps its cleanup. */
export function runHelper(binary, args, request, { signal, timeout = 15000, graceMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        signal,
        env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
      },
      (err, stdout) => {
        const settle = () => {
          if (signal?.aborted) return reject(new Error('本次控制已停止'))
          // The helper cleans up on SIGTERM and exits 0, so a timeout is not always reported as an error.
          if (child.killed && (err || !stdout)) return reject(new Error('电脑控制执行超时，操作结果未知，请先调用 screenshot 确认当前画面'))
          if (err) return reject(new Error('无法启动 Mac 辅助功能服务'))
          try {
            const result = JSON.parse(stdout)
            if (result.error) reject(new Error(result.error))
            else resolve(result)
          } catch {
            reject(new Error('电脑控制没有返回有效数据'))
          }
        }
        if (child.pid && child.exitCode === null && child.signalCode === null) child.once('exit', settle)
        else settle()
      },
    )
    // SIGTERM is handled there; make sure a stuck cleanup cannot block later calls.
    const forceKill = () => child.kill('SIGKILL')
    let timer = setTimeout(forceKill, timeout + graceMs)
    const onAbort = () => {
      clearTimeout(timer)
      timer = setTimeout(forceKill, graceMs)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    child.once('exit', done)
    child.once('error', () => { if (!child.pid) done() })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(request))
  })
}

const DIRECT_ACTIONS = new Set(['click_at', 'key', 'scroll', 'type', 'raise'])
const VALID_MODIFIERS = new Set(['cmd', 'command', 'meta', 'ctrl', 'control', 'alt', 'opt', 'option', 'shift'])

// Large enough that standard desktop windows come back at 1:1 logical coordinates while keeping JPEG payloads compact & fast.
// With `ocr` the words in the picture come along: some agents only get pictures as a file, which costs them another turn to open.
const AGENT_PICTURE = { maxDim: 1366, quality: 50, ocr: true }
// A window an agent typed into keeps its focus between steps, so menus stay open while the agent thinks.
const FOCUS_LINGER_MS = 45_000
const STEP_ACTIONS = new Set(['click', 'click_at', 'click_text', 'type', 'key', 'scroll', 'drag', 'wait'])
const VALID_REGIONS = new Set(['popup', 'left', 'right', 'top', 'bottom', 'center'])
const MAX_STEPS = 8
// Some agents give up on a tool call after a minute.
const STEPS_BUDGET_MS = 35_000

// Keys an app shows without a name in front of them, which `redact` cannot know.
const BARE_KEY_RE = /\b(?:[spr]k[-_]|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|AIza|eyJ)(?=[\w.-]*\d)[\w.-]{16,}/g

/** The picture part of a helper result, with the words in it as [text, x, y]. */
function pictureOf(res) {
  if (!res?.image) return {}
  const { image, width, height, imageWidth, imageHeight, covered, texts, textsLeftOut } = res
  return {
    image,
    width,
    height,
    // click_at uses width x height. The picture itself may be smaller.
    ...(imageWidth && imageWidth !== width ? { imageWidth, imageHeight } : {}),
    ...(covered ? { covered } : {}),
    ...(Array.isArray(texts) ? { texts: redact(texts).map(([text, ...at]) => [text.replace(BARE_KEY_RE, '***'), ...at]) } : {}),
    ...(textsLeftOut ? { textsLeftOut } : {}),
  }
}

function boundedNum(v, min, max, label) {
  const n = Number(v)
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${label}超出范围`)
  return n
}

// These leave the chosen window (Spotlight, app switcher, lock, log out), past the app exclusions.
function leavesWindow(key, modifiers) {
  const mods = new Set(modifiers.map((m) => ({ command: 'cmd', meta: 'cmd', control: 'ctrl', opt: 'alt', option: 'alt' })[m] || m))
  const k = key.toLowerCase()
  if (k === 'space' || k === 'tab') return mods.has('cmd') || (k === 'space' && mods.has('ctrl'))
  return k === 'q' && mods.has('cmd') && (mods.has('ctrl') || mods.has('shift'))
}

// A user (or an approved agent request) starts an in-memory lease on one app window, or on the
// whole computer (`whole`), where the agent picks and opens apps itself.
// Stopping or taking over immediately invalidates pending approvals and in-flight reads.
export class WorkspaceComputer {
  #viewers = new Set()
  #sockets = new LoopbackSockets((ws, ticket) => this.#serve(ws, ticket))
  #disposed = false

  constructor(driver = nativeControl) {
    this.driver = driver
  }
  /** Per-session leases so multiple sessions can control different apps simultaneously on one Mac. */
  leases = new Map()
  _activeKey = null
  get lease() {
    if (this._activeKey && this.leases.has(this._activeKey)) return this.leases.get(this._activeKey)
    const vals = [...this.leases.values()]
    return vals.length ? vals[vals.length - 1] : null
  }
  set lease(value) {
    if (!value) {
      this.leases.clear()
      this._activeKey = null
      return
    }
    const key = value.key || value.session || '__standalone__'
    value.key = key
    this.leases.set(key, value)
    this._activeKey = key
  }
  leaseFor(sessionId) {
    if (!sessionId) return this.lease
    return this.leases.get(sessionId) || null
  }
  _isLive(lease) {
    return Boolean(lease && this.leases.get(lease.key) === lease)
  }
  /** The setting that lets agents use the whole computer without asking for each session. */
  allowed = () => false
  /** Silent-first behavior preferences: background dispatch, fallback mode, and notify-once mode. */
  prefs = () => ({ silent: true, fallback: 'strict', notifyMode: 'once_silent' })
  /** The last focus being handed back. The next step waits for it. */
  blurring = null
  // Sessions whose control the user ended: asking again always needs a new answer.
  stopped = new Set()
  /** Optional override in tests; defaults to true on real macOS `nativeControl`, false on mock drivers & non-darwin. */
  enableShield = null
  _shieldLocked = false

  _useShield() {
    return this.enableShield ?? (process.platform === 'darwin' && this.driver === nativeControl)
  }

  unlock(sessionId = null) {
    if (!this._shieldLocked) return
    // If another session still has an in-flight computer step, keep the shield engaged until it finishes.
    if (sessionId) {
      const otherBusy = [...this.leases.values()].some((l) => l.session !== sessionId && l.inflight > 0)
      if (otherBusy) return
    }
    this._shieldLocked = false
    Promise.resolve()
      .then(() => this.driver({ action: 'unlock' }))
      .catch(() => {})
  }

  /** Releases the target-window input shield as soon as an Agent turn finishes, keeping the lease ready for the next turn. */
  onTurnEnd(sessionId) {
    if (!sessionId) return
    const own = this.leases.get(sessionId)
    if (!own && this.leases.size > 0) return
    this.unlock(sessionId)
  }

  /** Quietly boots the macOS daemon and pre-warms Apple Vision OCR in the background at app startup. */
  warmDaemon() {
    if (process.platform !== 'darwin' || this.driver !== nativeControl) return
    Promise.resolve()
      .then(() => this.driver({ action: 'ping' }))
      .catch(() => {})
  }

  async dispose() {
    this.#disposed = true
    for (const v of this.#viewers) {
      v.closed = true
      clearTimeout(v.timer)
    }
    this.#viewers.clear()
    this.#sockets.dispose()
    this.unlock()
    this.clear()
    await this.blurring
    if (this.driver === nativeControl) await disposeNativeControl()
  }

  _leaseForViewer(viewer) {
    if (viewer.session && this.leases.has(viewer.session)) return this.leases.get(viewer.session)
    return this.lease
  }

  _viewerState(viewer) {
    const l = this._leaseForViewer(viewer)
    const prefs = this._prefs()
    return {
      type: 'state',
      supported: process.platform === 'darwin' || this.driver !== nativeControl,
      open: Boolean(l),
      hasWindow: Boolean(l?.window),
      whole: Boolean(l?.whole),
      leaseId: l?.id || null,
      session: l?.session || null,
      app: l?.app?.name || '',
      name: l?.app?.name || WHOLE_NAME,
      bundle: l?.app?.bundle || null,
      title: l?.window?.title || '',
      held: Boolean(l?.held),
      driving: Boolean(l && !l.held && l.window),
      width: l?.lastWidth || 0,
      height: l?.lastHeight || 0,
      expires: l?.expires || 0,
      silent: prefs.silent,
      lastAction: l?.lastAction || null,
      paused: Boolean(viewer.paused),
    }
  }

  _sendViewerState(viewer) {
    if (viewer.closed || viewer.ws.closed) return
    try {
      viewer.ws.sendText(JSON.stringify(this._viewerState(viewer)))
    } catch {}
  }

  _broadcastState(sessionId = null) {
    for (const v of this.#viewers) {
      if (sessionId && v.session && v.session !== sessionId && this._leaseForViewer(v)?.session !== sessionId) continue
      this._sendViewerState(v)
      v.kick?.()
    }
  }

  _publishFrame(lease, res) {
    if (!lease || !res?.image) return
    if (Number.isFinite(res.width) && res.width > 0) lease.lastWidth = Math.round(res.width)
    if (Number.isFinite(res.height) && res.height > 0) lease.lastHeight = Math.round(res.height)
    lease.lastFrameAt = Date.now()
    if (!this.#viewers.size) return
    let jpeg = null
    for (const v of this.#viewers) {
      if (v.closed || !v.visible || v.paused || v.ws.closed) continue
      if (this._leaseForViewer(v) !== lease) continue
      this._sendViewerState(v)
      if (v.awaitingAck) continue
      jpeg ??= Buffer.from(res.image, 'base64')
      v.awaitingAck = true
      try {
        v.ws.sendBinary(buildFramePacket(++v.seq, jpeg))
      } catch {
        v.awaitingAck = false
      }
    }
  }

  #serve(ws, ticket) {
    const viewer = {
      ws,
      session: ticket?.session || null,
      project: ticket?.project || null,
      visible: true,
      paused: false,
      seq: 0,
      awaitingAck: false,
      capturing: false,
      closed: false,
      timer: null,
      kick: () => {},
    }
    this.#viewers.add(viewer)

    const schedule = (delayMs) => {
      if (viewer.closed || this.#disposed) return
      clearTimeout(viewer.timer)
      viewer.timer = setTimeout(() => void pump(), delayMs)
      viewer.timer.unref?.()
    }

    const pump = async () => {
      if (viewer.closed || this.#disposed || !viewer.visible || viewer.paused || viewer.capturing || viewer.awaitingAck) return
      const lease = this._leaseForViewer(viewer)
      if (!lease || !lease.window || !this._isLive(lease) || Date.now() >= lease.expires) return
      // Never compete with an active agent step; the agent step publishes its own frame upon completion.
      if (lease.inflight > 0) {
        schedule(STREAM_POLL_MS)
        return
      }
      const since = Date.now() - (lease.lastFrameAt || 0)
      if (since < STREAM_RECENT_FRAME_MS) {
        schedule(Math.max(40, STREAM_RECENT_FRAME_MS - since))
        return
      }
      const { app, window } = lease
      viewer.capturing = true
      try {
        const res = await this.driver(
          {
            action: 'screenshot',
            ...app,
            window: window.index,
            title: window.title,
            agent: false,
            silent: false,
            maxDim: 1280,
            quality: 65,
          },
          lease.controller.signal,
        )
        if (viewer.closed || ws.closed) return
        if (!this._isLive(lease) || lease.window !== window) {
          this._sendViewerState(viewer)
          return
        }
        if (typeof res?.title === 'string' && res.title) window.title = res.title
        if (Number.isInteger(res?.window)) window.index = res.window
        if (res?.image) {
          if (Number.isFinite(res.width) && res.width > 0) lease.lastWidth = Math.round(res.width)
          if (Number.isFinite(res.height) && res.height > 0) lease.lastHeight = Math.round(res.height)
          lease.lastFrameAt = Date.now()
          this._sendViewerState(viewer)
          viewer.awaitingAck = true
          ws.sendBinary(buildFramePacket(++viewer.seq, Buffer.from(res.image, 'base64')))
        }
      } catch {
        // Window may have moved or closed; retry gently on next tick.
      } finally {
        viewer.capturing = false
        if (!viewer.closed && viewer.visible && !viewer.paused && !viewer.awaitingAck) {
          schedule(STREAM_POLL_MS)
        }
      }
    }

    viewer.kick = () => {
      if (viewer.closed || !viewer.visible || viewer.paused) return
      schedule(40)
    }

    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      if (msg.op === 'ack') {
        viewer.awaitingAck = false
        if (viewer.visible && !viewer.paused) schedule(STREAM_POLL_MS)
      } else if (msg.op === 'view') {
        const wasVisible = viewer.visible
        viewer.visible = msg.visible !== false
        if (viewer.visible && !wasVisible) {
          this._sendViewerState(viewer)
          schedule(30)
        }
      } else if (msg.op === 'pause') {
        viewer.paused = Boolean(msg.paused)
        this._sendViewerState(viewer)
        if (!viewer.paused) {
          viewer.awaitingAck = false
          schedule(30)
        }
      } else if (msg.op === 'refresh') {
        viewer.awaitingAck = false
        const lease = this._leaseForViewer(viewer)
        if (lease) lease.lastFrameAt = 0
        this._sendViewerState(viewer)
        schedule(10)
      }
    })

    ws.on('close', () => {
      viewer.closed = true
      clearTimeout(viewer.timer)
      this.#viewers.delete(viewer)
    })

    this._sendViewerState(viewer)
    schedule(30)
  }

  _prefs() {
    const raw = typeof this.prefs === 'function' ? this.prefs() : null
    return {
      silent: raw?.silent !== false,
      fallback: raw?.fallback === 'idle_borrow' ? 'idle_borrow' : 'strict',
      notifyMode: raw?.notifyMode === 'island_pill' ? 'island_pill' : 'once_silent',
    }
  }

  status(sessionId = null) {
    const l = (sessionId && this.leases.get(sessionId)) || this.lease
    const prefs = this._prefs()
    return {
      supported: process.platform === 'darwin' || this.driver !== nativeControl,
      prefs,
      active: l
        ? {
            leaseId: l.id,
            whole: l.whole,
            app: l.app?.name || '',
            name: l.app?.name || WHOLE_NAME,
            bundle: l.app?.bundle,
            title: l.window?.title || '',
            expires: l.expires,
            session: l.session,
            held: l.held,
            silent: prefs.silent,
            lastAction: l.lastAction || null,
          }
        : null,
    }
  }

  /** What macOS itself allows. */
  async access() {
    if (!this.status().supported) return { supported: false, trusted: false, screenRecording: false }
    const { trusted, screenRecording } = await this.driver({ action: 'status' })
    return { supported: true, trusted: Boolean(trusted), screenRecording: Boolean(screenRecording) }
  }

  clear(matches = () => true) {
    let removedAny = false
    for (const [key, l] of [...this.leases.entries()]) {
      if (!matches(l)) continue
      this.leases.delete(key)
      if (this._activeKey === key) this._activeKey = null
      clearTimeout(l.timer)
      l.controller.abort()
      this._blur(l)
      removedAny = true
    }
    if (removedAny && ![...this.leases.values()].some((l) => l.inflight > 0)) {
      this.unlock()
    }
    if (removedAny) this._broadcastState()
  }

  /** Remembers which window still believes it is active because of an agent. */
  _keepFocus(lease, app, window) {
    clearTimeout(lease.focus?.timer)
    const timer = setTimeout(() => this._blur(lease), FOCUS_LINGER_MS)
    timer.unref?.()
    lease.focus = { app, window, timer }
    // It ended while the step was finishing.
    if (!this._isLive(lease) || lease.held) this._blur(lease)
  }

  /** Tells that window it is no longer active. The user's own focus is not involved. */
  _blur(lease) {
    const { focus } = lease
    if (!focus) return
    clearTimeout(focus.timer)
    lease.focus = null
    this.blurring = Promise.resolve()
      .then(() => this.driver({ action: 'blur', ...focus.app, window: focus.window.index, title: focus.window.title, agent: true }))
      .catch(() => {})
  }

  /** The user ended it. */
  stop(sessionId = null) {
    if (sessionId) {
      const own = this.leases.get(sessionId)
      if (own?.session) this.stopped.add(own.session)
      this.clear((l) => l.session === sessionId)
      return this.status(sessionId)
    }
    for (const l of this.leases.values()) {
      if (l.session) this.stopped.add(l.session)
    }
    this.clear()
    return this.status()
  }

  // Multiple sessions on one Mac can control different apps concurrently.
  // Block only when a standalone phone holds exclusive control, the user took over the target,
  // or another session is actively executing a computer step on the exact same app right now.
  _assertClaimable(scope, targetPid = null) {
    const standalone = this.leases.get('__standalone__')
    if (standalone && scope.session) {
      throw new Error('电脑正由手机控制，请稍后再试')
    }
    const own = scope.session ? this.leases.get(scope.session) : standalone
    if (own?.held) throw new Error('用户已接管电脑控制，请等待用户交还')
    if (targetPid !== null) {
      for (const other of this.leases.values()) {
        if (!other.session || other.session === scope.session) continue
        if (other.app?.pid !== targetPid) continue
        if (other.held) throw new Error(`用户已接管「${other.app.name}」的电脑控制，请等待用户交还`)
        if (other.inflight > 0) throw new Error(`应用「${other.app.name}」正由其他会话操作中，请稍后再试`)
      }
    }
  }

  _releaseIdleAppOwners(scope, targetPid) {
    if (targetPid == null) return
    for (const other of this.leases.values()) {
      if (!other.session || other.session === scope.session) continue
      if (other.app?.pid !== targetPid) continue
      if (other.held || other.inflight > 0) continue
      if (other.focus?.app?.pid === targetPid) this._blur(other)
      other.app = null
      other.window = null
      other.snapshot = null
    }
  }

  async _askToControl(scope, description, targetPid = null) {
    if (scope.permissionMode === 'readonly') throw new Error('当前会话为只读模式，无法申请控制桌面窗口')
    this._assertClaimable(scope, targetPid)
    const explicit = this.stopped.has(scope.session)
    if ((scope.permissionMode !== 'full' && !this.allowed()) || explicit) await scope.approve(description, { explicit })
    scope.check()
    this._assertClaimable(scope, targetPid)
  }

  _keepAlive(lease) {
    lease.expires = Date.now() + (lease.whole ? WHOLE_IDLE_MS : LEASE_LIFETIME_MS)
    clearTimeout(lease.timer)
    lease.timer = setTimeout(() => {
      if (this._isLive(lease)) this.clear((l) => l === lease)
    }, lease.expires - Date.now()).unref()
  }

  _hold(lease) {
    if (lease.held) return
    lease.held = true
    lease.controller.abort()
    lease.controller = new AbortController()
    lease.snapshot = null
    this.unlock(lease.session)
    this._blur(lease)
    this._broadcastState(lease.session)
  }

  _startLease(scope, app, window) {
    const key = scope.session || '__standalone__'
    if (!scope.session) {
      // Standalone phone direct-control takes exclusive ownership when explicitly confirmed.
      this.clear()
    } else {
      this.clear((l) => l.key === key)
      if (app?.pid) this._releaseIdleAppOwners(scope, app.pid)
    }
    this.stopped.delete(scope.session)
    const lease = {
      id: randomUUID(),
      key,
      whole: !app,
      app: app || null,
      window: window ? { ...window } : null,
      session: scope.session,
      project: scope.project,
      held: false,
      inflight: 0,
      expires: 0,
      controller: new AbortController(),
      queue: Promise.resolve(),
      lastAction: null,
      lastWidth: 0,
      lastHeight: 0,
      lastFrameAt: 0,
      snapshot: null,
      timer: null,
      focus: null,
    }
    this.leases.set(key, lease)
    this._activeKey = key
    this._keepAlive(lease)
    this._broadcastState(lease.session)
    return lease
  }

  _enqueue(lease, fn) {
    const prev = lease.queue || Promise.resolve()
    const next = prev.catch(() => {}).then(async () => {
      lease.inflight++
      this._activeKey = lease.key
      try {
        return await fn()
      } finally {
        lease.inflight = Math.max(0, lease.inflight - 1)
      }
    })
    lease.queue = next.catch(() => {})
    return next
  }

  _target(lease, scope, app, window) {
    this._assertClaimable(scope, app.pid)
    this._releaseIdleAppOwners(scope, app.pid)
    // Within one app the next step moves the focus itself.
    if (lease.focus && lease.focus.app.pid !== app.pid) {
      this.unlock(lease.session)
      this._blur(lease)
    }
    lease.app = app
    lease.window = { ...window }
    lease.snapshot = null
    lease.lastFrameAt = 0
    lease.lastAction = { kind: 'raise', label: `使用「${app.name}」`, at: Date.now() }
    this._activeKey = lease.key
    this._keepAlive(lease)
    this._broadcastState(lease.session)
  }

  /** Brings a newly chosen window forward (not in silent mode) and returns its picture, which saves the agent a call. */
  async _firstLook(scope, lease, params) {
    const { app, window } = lease
    if (params.look === false || !window) return {}
    return this._enqueue(lease, async () => {
      const current = () => this._isLive(lease) && lease.window === window && !lease.held
      if (!current()) return {}
      const prefs = this._prefs()
      const shield = this._useShield() && Boolean(scope.agent && scope.isRunning?.(scope.session))
      if (shield) this._shieldLocked = true
      try {
        const res = await this.driver(
          {
            action: prefs.silent ? 'screenshot' : 'raise',
            ...app,
            window: window.index,
            title: window.title,
            agent: true,
            silent: prefs.silent,
            fallback: prefs.fallback,
            ...(shield ? { lockTarget: true } : {}),
            ...AGENT_PICTURE,
            look: true,
          },
          lease.controller.signal,
        )
        if (!current()) return {}
        if (Number.isInteger(res?.window)) window.index = res.window
        this._publishFrame(lease, res)
        return { ...pictureOf(res), ...(res?.shown === false ? { shown: false, note: res.note } : {}) }
      } catch {
        // The window was chosen all the same; screenshot reports what is wrong.
        return {}
      }
    })
  }

  /** Runs several actions on the chosen window in one call and returns one picture at the end. */
  async _steps(scope, steps) {
    if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) throw new Error(`steps 需要 1-${MAX_STEPS} 个操作`)
    for (const step of steps) {
      if (!STEP_ACTIONS.has(step?.action)) throw new Error(`steps 只支持 ${[...STEP_ACTIONS].join(' / ')}`)
      if (step.action === 'wait') boundedNum(step.ms, 50, 5000, '等待时间')
    }
    const lease = this.leaseFor(scope.session)
    const window = lease?.window
    if (!window) throw new Error('请先用 open_app 或 request_window 选择一个窗口')
    const { controller, snapshot: list } = lease
    const started = Date.now()
    const done = []
    let last = {}
    let stopped = ''
    /** Where the click before went, when it changed nothing. What is typed next has to appear there. */
    let near = null
    /** An earlier step did something, so controls may have moved since their list was read. */
    let acted = false
    for (const [i, step] of steps.entries()) {
      if (i && Date.now() - started > STEPS_BUDGET_MS) stopped = '用时过长，其余操作没有执行'
      else if (!this._isLive(lease) || lease.window !== window) stopped = '目标窗口已切换，其余操作没有执行'
      else if (lease.controller !== controller) stopped = '用户接管过电脑控制，其余操作没有执行'
      if (stopped) break
      if (step.action === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, Number(step.ms)))
        last = {}
        done.push({ action: 'wait' })
        continue
      }
      try {
        const isLast = i === steps.length - 1
        const nextStep = steps[i + 1]
        const hasPopupTrigger = step.action === 'type' && /[@#/]/.test(String(step.text || ''))
        const canFast =
          !isLast &&
          step.fast !== false &&
          (step.action === 'key' || (step.action === 'type' && !step.submit && !(hasPopupTrigger && nextStep?.action?.startsWith('click'))))
        // One list of controls serves the whole batch. The helper finds each one again by its name.
        if (list && step.snapshot === list.snapshot) lease.snapshot = list
        last = await this.call(scope, step.action, { ...step, look: isLast, near, moved: acted, ...(canFast ? { fast: true } : {}) })
        near = null
        acted = true
      } catch (err) {
        // Nothing happened yet: an ordinary error says it best.
        if (!done.length) throw err
        stopped = err.message
        last = {}
        break
      }
      const { action } = step
      done.push({
        action,
        ...(typeof last.verified === 'boolean' ? { verified: last.verified } : {}),
        ...(last.matchedText ? { matchedText: last.matchedText, x: last.x, y: last.y } : {}),
        ...(last.covered ? { covered: true } : {}),
        ...(last.note ? { note: last.note } : {}),
      })
      if (last.ok === false) stopped = last.note || '这一步没有完成'
      // Typing after a click that did nothing could land in the wrong conversation or field. Or the field had the
      // cursor already: then the text appears where the click went, and the helper checks that before it sends anything.
      else if (action.startsWith('click') && last.mode === 'background' && last.verified === false && steps.slice(i + 1).some((s) => s.action === 'type' || s.action === 'key')) {
        const next = steps.slice(i + 1).find((s) => s.action !== 'wait')
        const { x, y } = lease.lastAction || {}
        if (last.covered || next.action !== 'type' || /^\s*[\n\r\t]/.test(next.text) || !Number.isFinite(x)) {
          stopped = `点击后画面没有变化，为避免输入到错误的位置，其余操作没有执行。${last.covered ? '窗口被完全挡住，截图可能不是最新的，请用户露出窗口的一部分再判断' : '请先看返回的文字和画面，再继续'}`
        } else near = [x, y]
      }
      if (stopped) break
    }
    if (acted && lease.snapshot === list) lease.snapshot = null
    let picture = pictureOf(last)
    if (!picture.image) picture = pictureOf(await this.call(scope, 'screenshot').catch(() => null))
    return { ok: !stopped, done: done.length, total: steps.length, ...(stopped ? { stopped } : {}), steps: done, ...picture }
  }

  async call(scope, action, params = {}) {
    // Discovery (read-only) & User lifecycle controls
    if (action === 'status' && !scope.agent) return this.status(scope.session)
    if (action === 'stop' && !scope.agent) return this.stop(scope.session)
    if (action === 'stream' && !scope.agent) {
      return this.#sockets.open({ session: scope.session, project: scope.project })
    }
    if (action === 'apps') {
      const { trusted, screenRecording } = await this.driver({ action: 'status' })
      if (!trusted) return { trusted, screenRecording: Boolean(screenRecording), apps: [] }
      const { apps } = await this.driver({ action: 'apps' })
      return {
        trusted,
        screenRecording: Boolean(screenRecording),
        apps: (apps || []).map(({ pid, name, bundle, active }) => ({ pid, name, bundle, active: Boolean(active) })),
      }
    }
    if (action === 'windows') {
      const { apps } = await this.driver({ action: 'apps' })
      const app = (apps || []).find((a) => a.pid === params.pid)
      if (!app) throw new Error('请重新选择可控制的应用')
      const { windows } = await this.driver({ action: 'windows', ...app })
      return { app: { pid: app.pid, name: app.name, bundle: app.bundle }, windows: windows || [] }
    }

    // The one switch: this session may use the whole computer.
    if (!scope.agent && action === 'allow') {
      if (!scope.session) throw new Error('请先打开一个会话')
      const { trusted } = await this.driver({ action: 'status' })
      if (!trusted) throw new Error('请先在系统设置中允许 hsocial 使用辅助功能')
      scope.check()
      this._startLease(scope)
      return this.status(scope.session)
    }

    if (scope.agent && action === 'request_control') {
      const own = this.leaseFor(scope.session)
      if (own?.whole && !own.held) return { ok: true, whole: true }
      await this._askToControl(scope, '控制这台电脑：打开软件、切换窗口、点击和输入时不再逐步询问（密码管理器和系统授权除外，可随时接管或停止）')
      this._startLease(scope)
      return { ok: true, whole: true, next: 'Use open_app to choose an app; it returns a picture of the window.' }
    }

    // With the setting on there is nothing to ask for: the first use of an app starts control.
    if (scope.agent && this.allowed() && ['open_app', 'request_window'].includes(action) && !this.leaseFor(scope.session)) {
      await this._askToControl(scope, '控制这台电脑：你之前停止了控制，需要重新允许')
      this._startLease(scope)
    }

    // User directly enables a window lease
    if (!scope.agent && action === 'enable') {
      const { apps } = await this.driver({ action: 'apps' })
      const app = (apps || []).find((a) => a.pid === params.pid)
      if (!app) throw new Error('请重新选择可控制的应用')
      const { windows } = await this.driver({ action: 'windows', ...app })
      const window = (windows || []).find(
        (w) => w.index === params.window && (params.title === undefined || w.title === params.title),
      )
      scope.check()
      // A phone picks a window for its owner only; without a session no agent can use the lease.
      if (!window || (!scope.session && params.standalone !== true)) throw new Error('请打开会话并重新选择窗口')
      this._startLease(scope, app, window)
      return this.status(scope.session)
    }

    // Agent requests a window lease (explicit user approval in confirm_writes; instant silent bind in full mode)
    if (scope.agent && action === 'request_window') {
      if (scope.permissionMode === 'readonly') {
        throw new Error('当前会话为只读模式，无法申请控制桌面窗口')
      }
      this._assertClaimable(scope)
      const { apps } = await this.driver({ action: 'apps' })
      const app = (apps || []).find(
        (a) =>
          (typeof params.pid === 'number' && a.pid === params.pid) ||
          (typeof params.appName === 'string' && a.name.toLowerCase().includes(params.appName.trim().toLowerCase())),
      )
      if (!app) throw new Error('未找到指定的运行中应用，请先调用 apps 查看列表')
      const { windows } = await this.driver({ action: 'windows', ...app })
      const window = Number.isInteger(params.window)
        ? (windows || []).find((w) => w.index === params.window) || (windows || [])[0]
        : (windows || []).find((w) => !w.minimized) || (windows || [])[0]
      if (!window) throw new Error(`应用「${app.name}」当前没有可见窗口`)
      scope.check()
      this._assertClaimable(scope, app.pid)
      let own = this.leaseFor(scope.session)
      if (own?.whole) this._target(own, scope, app, window)
      else {
        await this._askToControl(
          scope,
          `允许本会话控制「${app.name.slice(0, 28)}」窗口「${(window.title || '主窗口').slice(0, 28)}」（15 分钟，随时可接管或停止）`,
          app.pid,
        )
        own = this._startLease(scope, app, window)
      }
      const prefs = this._prefs()
      return {
        ok: true,
        app: app.name,
        title: window.title,
        window: window.index,
        ...(window.minimized ? { minimized: true } : {}),
        silent: prefs.silent,
        ...(await this._firstLook(scope, own, params)),
      }
    }

    const lease = scope.session ? this.leases.get(scope.session) : this.lease
    const check = () => {
      scope.check()
      if (
        !lease ||
        !this._isLive(lease) ||
        (scope.session && lease.session !== scope.session) ||
        lease.project !== scope.project ||
        Date.now() >= lease.expires
      ) {
        throw new Error('请先在本机会话的电脑控制面板选择并允许访问一个窗口，或用 request_control 向用户申请控制这台电脑')
      }
      if (scope.agent && lease.held) throw new Error('用户已接管电脑控制')
    }
    check()
    if (lease.whole && action !== 'frame') this._keepAlive(lease)

    if (!scope.agent && action === 'take') {
      this._hold(lease)
      return this.status(scope.session)
    }
    if (!scope.agent && action === 'release') {
      lease.held = false
      lease.snapshot = null
      this._broadcastState(lease.session)
      return this.status(scope.session)
    }
    if (!scope.agent && action === 'extend') {
      this._keepAlive(lease)
      return this.status(scope.session)
    }

    // The agent's own question before something that cannot be undone.
    if (scope.agent && action === 'confirm') {
      const text = String(params.text || '').trim()
      if (!text || text.length > 200 || UNSAFE_TEXT_RE.test(text)) throw new Error('请用一行不超过 200 字说明要确认的操作')
      if (scope.permissionMode === 'full') return { ok: true, asked: false }
      await scope.approve(text)
      check()
      return { ok: true, asked: true }
    }

    if (scope.agent && action === 'open_app') {
      if (scope.permissionMode === 'readonly') throw new Error('当前会话为只读模式，不能打开或操控软件')
      if (!lease.whole) throw new Error('打开软件前，请先用 request_control 向用户申请控制这台电脑')
      const name = String(params.appName || '').trim()
      if (!name || name.length > 120 || UNSAFE_TEXT_RE.test(name)) throw new Error('请提供软件名称')
      const opened = await this._enqueue(lease, async () => {
        check()
        const prefs = this._prefs()
        const { signal } = lease.controller
        const { app, windows, windowState, reused, needsForeground, note } = await this.driver(
          { action: 'open', name, silent: prefs.silent, fallback: prefs.fallback },
          signal,
        )
        check()
        if (signal.aborted) throw new Error('用户已接管电脑控制')
        const window = windows?.find((w) => !w.minimized) || windows?.[0]
        if (!window) throw new Error(`「${app.name}」已打开，但还没有窗口，请稍后用 request_window 重试`)
        this._target(lease, scope, app, window)
        return {
          ok: !needsForeground,
          app: app.name,
          title: window.title,
          window: window.index,
          windows,
          ...(windowState ? { windowState } : {}),
          ...(reused ? { reused: true } : {}),
          ...(needsForeground ? { needsForeground: true } : {}),
          ...(note ? { note } : {}),
          silent: prefs.silent,
        }
      })
      return opened.ok ? { ...opened, ...(await this._firstLook(scope, lease, params)) } : opened
    }

    if (scope.agent && action === 'steps') return this._steps(scope, params.steps)

    if (!lease.window) {
      if (!scope.agent && action === 'frame') return { open: true, held: lease.held, expires: lease.expires }
      throw new Error('请先用 open_app 或 request_window 选择一个窗口')
    }

    if (!scope.agent && DIRECT_ACTIONS.has(action)) this._hold(lease)
    // What was approved is this window. A call that waited must not run on whichever one came after it.
    const { app, window } = lease
    const run = async (driverAction, extra = {}, queued = true) => {
      const { signal } = lease.controller
      const step = async () => {
        check()
        if (lease.app !== app || lease.window !== window) throw new Error('目标窗口已切换，本次操作没有执行，请重新截图后再试')
        const prefs = this._prefs()
        if (scope.agent) {
          clearTimeout(lease.focus?.timer)
          await this.blurring
        }
        const shield = this._useShield() && Boolean(scope.agent && scope.isRunning?.(scope.session))
        if (shield) this._shieldLocked = true
        const result = await this.driver(
          {
            action: driverAction,
            ...app,
            window: window.index,
            title: window.title,
            agent: Boolean(scope.agent),
            ...(scope.agent ? { silent: prefs.silent, fallback: prefs.fallback, ...(shield ? { lockTarget: true } : {}), ...AGENT_PICTURE } : { silent: false }),
            ...extra,
          },
          signal,
        ).finally(() => {
          if (scope.agent && lease.focus) this._keepFocus(lease, lease.focus.app, lease.focus.window)
        })
        if (scope.agent && result?.focused) this._keepFocus(lease, app, window)
        check()
        if (signal.aborted) throw new Error('用户已接管电脑控制')
        if (typeof result?.title === 'string' && result.title) {
          window.title = result.title
        }
        if (Number.isInteger(result?.window)) window.index = result.window
        return result
      }
      return queued ? this._enqueue(lease, step) : step()
    }

    // Live window screenshot (for ComputerPane preview & Agent vision)
    if (action === 'screenshot' || (!scope.agent && action === 'frame')) {
      const res = await run(
        'screenshot',
        scope.agent ? {} : { maxDim: params.maxDim, quality: params.quality },
        action !== 'frame',
      )
      this._publishFrame(lease, res)
      if (scope.agent) {
        return { ...pictureOf(res), app: app.name, title: window.title }
      }
      return {
        open: true,
        app: app.name,
        title: window.title,
        held: lease.held,
        expires: lease.expires,
        width: res.width,
        height: res.height,
        image: res.image,
        lastAction: lease.lastAction || null,
      }
    }

    if (action === 'snapshot') {
      const { elements, frame } = await run('snapshot')
      const snapshot = randomUUID()
      lease.snapshot = { snapshot, elements }
      return redact({ app: app.name, title: window.title, snapshot, ...(frame ? { frame } : {}), elements })
    }

    // Direct human interaction on the ComputerPane live canvas (auto-holds for user)
    if (!scope.agent && DIRECT_ACTIONS.has(action)) {
      if (action === 'click_at') {
        await run('click_at', {
          x: boundedNum(params.x, 0, 8000, 'X 坐标'),
          y: boundedNum(params.y, 0, 8000, 'Y 坐标'),
          button: params.button === 'right' ? 'right' : 'left',
          clicks: Number(params.clicks) === 2 ? 2 : 1,
        })
      } else if (action === 'scroll') {
        await run('scroll', {
          x: params.x !== undefined ? boundedNum(params.x, 0, 8000, 'X 坐标') : undefined,
          y: params.y !== undefined ? boundedNum(params.y, 0, 8000, 'Y 坐标') : undefined,
          deltaY: Math.round(boundedNum(params.deltaY ?? params.delta ?? 0, -1600, 1600, '滚动距离')),
          deltaX: Math.round(boundedNum(params.deltaX ?? 0, -1600, 1600, '横向滚动距离')),
        })
      } else if (action === 'key') {
        const mods = Array.isArray(params.modifiers) ? params.modifiers.filter((m) => VALID_MODIFIERS.has(String(m).toLowerCase())) : []
        await run('key', { key: String(params.key || ''), modifiers: mods })
      } else if (action === 'type') {
        const text = String(params.text || '')
        if (!text || text.length > 1000) throw new Error('输入文字长度需在 1-1000 字符之间')
        await run('type', { text, submit: Boolean(params.submit) })
      } else if (action === 'raise') {
        await run('raise')
      }
      lease.lastFrameAt = 0
      this._broadcastState(lease.session)
      return this.status(scope.session)
    }

    if (!scope.agent) throw new Error('未知的电脑控制操作')
    if (scope.permissionMode === 'readonly') throw new Error('当前会话为只读模式，不能操控窗口')

    const needApprove = scope.permissionMode !== 'full' && (!lease.whole || SHELL_BUNDLE_RE.test(app.bundle || ''))
    const approveIfNeeded = async (detail) => {
      if (!needApprove) return
      await scope.approve(`${app.name.slice(0, 28)} · ${window.title.slice(0, 24)} · ${detail}`)
      check()
    }
    const recordAction = (meta, result) => {
      if (result?.ok || result?.delivered || result?.typed) {
        const safeLabel = typeof meta.label === 'string' ? redact(meta.label).replace(BARE_KEY_RE, '***') : undefined
        lease.lastAction = { ...meta, ...(safeLabel ? { label: safeLabel } : {}), at: Date.now() }
      }
      if (result?.image) this._publishFrame(lease, result)
      else this._broadcastState(lease.session)
      const { image, width, height, imageWidth, imageHeight, texts, textsLeftOut, focused, ...rest } = result || {}
      return { ...rest, ...pictureOf(result) }
    }
    // Every action comes back with a picture of its effect. `real` asks for the user's own mouse and keyboard.
    const how = {
      look: params.look !== false,
      ...(params.real === true ? { real: true } : {}),
      ...(params.fast === true && params.look === false ? { fast: true } : {}),
    }

    // 1. AX element click / type / raise
    if (action === 'click' || (action === 'type' && params.index !== undefined)) {
      const source = lease.snapshot
      if (!source || params.snapshot !== source.snapshot) throw new Error('请重新读取当前窗口的控件')
      const expected = source.elements.find((el) => el.index === params.index)
      if (!expected?.[action]) throw new Error('该控件不支持此操作')
      const text = action === 'type' ? params.text : undefined
      if (
        action === 'type' &&
        (typeof text !== 'string' || !text.trim() || text.length > 1000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/.test(text))
      ) {
        throw new Error('输入文字无效或超出 1000 字符上限')
      }
      const desc = action === 'type' ? `输入「${text.slice(0, 40)}」到 ${expected.label.slice(0, 22)} #${expected.index}` : `点击 ${expected.label.slice(0, 22)} #${expected.index}`
      await approveIfNeeded(desc)
      if (source !== lease.snapshot) throw new Error('控件已过期，请重新读取')
      lease.snapshot = null
      const frame = expected.frame
      const result = await run(action, { index: params.index, expected, text, submit: Boolean(params.submit), ...(params.moved === true ? { moved: true } : {}), ...how })
      return recordAction(
        { kind: action, label: desc, ...(frame ? { x: frame.x + Math.round(frame.w / 2), y: frame.y + Math.round(frame.h / 2) } : {}) },
        result,
      )
    }

    if (action === 'raise') {
      if (this._prefs().silent) {
        return {
          ok: false,
          raised: false,
          silent: true,
          needsForeground: true,
          note: '当前已开启后台静默模式，不会将窗口持续弹到前台；被遮挡的窗口可直接用 screenshot 或 snapshot 在后台查看。',
        }
      }
      await approveIfNeeded('显示并激活窗口')
      const result = await run('raise', how)
      return recordAction({ kind: 'raise', label: '激活窗口' }, result)
    }

    // 2. Vision-driven coordinate & native OCR actions (CUA-style, macOS native Vision)
    if (action === 'click_text') {
      const text = typeof params.text === 'string' ? params.text.trim() : ''
      if (!text || text.length > 120 || UNSAFE_TEXT_RE.test(text)) {
        throw new Error('请提供要点击的可见文字（1-120 字符）')
      }
      const button = params.button === 'right' ? 'right' : 'left'
      const clicks = Number(params.clicks) === 2 ? 2 : 1
      const region = params.region !== undefined ? String(params.region).toLowerCase().trim() : undefined
      if (region && !VALID_REGIONS.has(region)) {
        throw new Error(`无效的 region（支持 ${[...VALID_REGIONS].join(' / ')}）`)
      }
      const occurrence = params.occurrence !== undefined ? Math.trunc(boundedNum(params.occurrence, -20, 20, '匹配序号')) : undefined
      if (occurrence === 0) throw new Error('occurrence 不能为 0（1 表示第 1 处，-1 表示最下方一处）')
      const label = `${clicks === 2 ? '双击文字' : button === 'right' ? '右键文字' : '点击文字'}「${text.slice(0, 28)}」`
      await approveIfNeeded(label)
      lease.snapshot = null
      const result = await run('click_text', {
        text,
        button,
        clicks,
        ...(region ? { region } : {}),
        ...(occurrence !== undefined ? { occurrence } : {}),
        ...how,
      })
      return recordAction(
        { kind: 'click_text', ...(Number.isFinite(result?.x) ? { x: Math.round(result.x), y: Math.round(result.y) } : {}), label },
        result,
      )
    }

    if (action === 'click_at') {
      const x = boundedNum(params.x, 0, 8000, 'X 坐标')
      const y = boundedNum(params.y, 0, 8000, 'Y 坐标')
      const button = params.button === 'right' ? 'right' : 'left'
      const clicks = Number(params.clicks) === 2 ? 2 : 1
      const label = `${clicks === 2 ? '双击' : button === 'right' ? '右键点击' : '点击'} (${Math.round(x)}, ${Math.round(y)})`
      await approveIfNeeded(label)
      lease.snapshot = null
      const result = await run('click_at', { x, y, button, clicks, ...how })
      return recordAction({ kind: 'click_at', x: Math.round(x), y: Math.round(y), label }, result)
    }

    if (action === 'type') {
      const text = params.text
      if (typeof text !== 'string' || !text.trim() || text.length > 1000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/.test(text)) {
        throw new Error('输入文字无效或超出 1000 字符上限')
      }
      const label = `输入文字「${text.slice(0, 40)}」`
      await approveIfNeeded(label)
      lease.snapshot = null
      const result = await run('type', { text, submit: Boolean(params.submit), ...(Array.isArray(params.near) ? { near: params.near.map(Number) } : {}), ...how })
      return recordAction({ kind: 'type', label }, result)
    }

    if (action === 'key') {
      const key = String(params.key || '').trim()
      if (!key || key.length > 24) throw new Error('无效的按键名称')
      const modifiers = Array.isArray(params.modifiers)
        ? params.modifiers.map((m) => String(m).toLowerCase()).filter((m) => VALID_MODIFIERS.has(m))
        : []
      const combo = [...modifiers, key].join('+')
      if (leavesWindow(key, modifiers)) throw new Error('这个快捷键会离开当前窗口，请改用 open_app 或 request_window')
      await approveIfNeeded(`按下快捷键 ${combo}`)
      lease.snapshot = null
      const result = await run('key', { key, modifiers, ...how })
      return recordAction({ kind: 'key', label: `按键 ${combo}` }, result)
    }

    if (action === 'scroll') {
      const deltaY = Math.round(boundedNum(params.deltaY ?? params.delta ?? 0, -1600, 1600, '纵向滚动'))
      const deltaX = Math.round(boundedNum(params.deltaX ?? 0, -1600, 1600, '横向滚动'))
      const x = params.x !== undefined ? boundedNum(params.x, 0, 8000, 'X 坐标') : undefined
      const y = params.y !== undefined ? boundedNum(params.y, 0, 8000, 'Y 坐标') : undefined
      lease.snapshot = null
      const result = await run('scroll', { x, y, deltaY, deltaX, ...how })
      return recordAction(
        { kind: 'scroll', ...(x !== undefined && y !== undefined ? { x: Math.round(x), y: Math.round(y) } : {}), label: `滚动 ${deltaY}` },
        result,
      )
    }

    if (action === 'drag') {
      const fromX = boundedNum(params.fromX, 0, 8000, '起点 X')
      const fromY = boundedNum(params.fromY, 0, 8000, '起点 Y')
      const toX = boundedNum(params.toX, 0, 8000, '终点 X')
      const toY = boundedNum(params.toY, 0, 8000, '终点 Y')
      await approveIfNeeded(`拖拽 (${Math.round(fromX)},${Math.round(fromY)}) → (${Math.round(toX)},${Math.round(toY)})`)
      lease.snapshot = null
      const result = await run('drag', { fromX, fromY, toX, toY, ...how })
      return recordAction({ kind: 'drag', x: Math.round(toX), y: Math.round(toY), label: '拖拽操作' }, result)
    }

    throw new Error('未知的电脑控制操作')
  }
}
