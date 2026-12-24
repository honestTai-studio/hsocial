import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LoopbackSockets } from './loopback-sockets.mjs'
import { SimulatorStream } from './simulator-stream.mjs'

const UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i
const URL_CONTROL_RE = /[\x00-\x1f\x7f\s]/
const FRAME_TAG = 1
const ACTIVE_POLL_MS = 220
const IDLE_POLL_MS = 550
const DEVICE_SCAN_MS = 3500
/** After the native picture failed, screenshots carry on and it is tried again this much later. */
const STREAM_RETRY_MS = 6000
const STREAM_IDLE_MS = 60_000
const CMD = 0xe3
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
// Apps opened from the Finder have no LANG, and simctl then refuses anything but ASCII.
const UTF8_ENV = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 15_000, env: UTF8_ENV, ...options }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || '执行失败').trim()
        reject(new Error(msg))
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
      }
    })
  })
}

function parseRuntimeVersion(runtimeKey) {
  const m = /SimRuntime\.iOS-(\d+)-(\d+)(?:-(\d+))?/i.exec(String(runtimeKey || ''))
  if (!m) return null
  const parts = [Number(m[1]), Number(m[2]), ...(m[3] ? [Number(m[3])] : [])]
  return { label: `iOS ${parts.join('.')}`, sort: parts[0] * 10000 + parts[1] * 100 + (parts[2] || 0) }
}

/** Parses `simctl list devices available -j` into sorted iOS simulator records. */
export function parseIosSimulators(rawJson) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
  const devicesByRuntime = parsed?.devices && typeof parsed.devices === 'object' ? parsed.devices : {}
  const list = []
  for (const [runtime, entries] of Object.entries(devicesByRuntime)) {
    const version = parseRuntimeVersion(runtime)
    if (!version || !Array.isArray(entries)) continue
    for (const d of entries) {
      if (!d || d.isAvailable === false || !UDID_RE.test(String(d.udid || ''))) continue
      const name = String(d.name || 'iOS Simulator')
      const family = /ipad/i.test(name) || /ipad/i.test(String(d.deviceTypeIdentifier || '')) ? 'ipad' : 'iphone'
      list.push({
        udid: String(d.udid),
        name,
        state: String(d.state || 'Shutdown'),
        runtime,
        osVersion: version.label,
        versionSort: version.sort,
        family,
      })
    }
  }
  const stateRank = (s) => (s === 'Booted' ? 0 : s === 'Booting' ? 1 : 2)
  list.sort((a, b) => {
    const sr = stateRank(a.state) - stateRank(b.state)
    if (sr !== 0) return sr
    if (a.family !== b.family) return a.family === 'iphone' ? -1 : 1
    if (a.versionSort !== b.versionSort) return b.versionSort - a.versionSort
    return a.name.localeCompare(b.name)
  })
  return list.map(({ versionSort: _v, ...rest }) => rest)
}

function assertUdid(raw) {
  const udid = String(raw || '').trim()
  if (!UDID_RE.test(udid)) throw new Error('无效的 iOS 模拟器 UDID')
  return udid
}

function assertSafeSimUrl(raw) {
  const url = String(raw || '').trim()
  if (!url || url.length > 2048 || URL_CONTROL_RE.test(url)) throw new Error('请输入有效的 URL 或 Deep Link')
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('请输入包含协议头的完整地址（例如 https:// 或 myapp://）')
  }
  const proto = parsed.protocol.toLowerCase()
  if (['file:', 'javascript:', 'data:', 'vbscript:'].includes(proto)) {
    throw new Error('不支持打开该协议地址')
  }
  return url
}

function framePacket(seq, jpegBuffer) {
  const buf = Buffer.allocUnsafe(5 + jpegBuffer.length)
  buf[0] = FRAME_TAG
  buf.writeUInt32BE(seq >>> 0, 1)
  jpegBuffer.copy(buf, 5)
  return buf
}

/**
 * The live simulator panel. The picture and the user's touches go through native/SimulatorStream.m,
 * everything else through Xcode's `simctl`. Works with Simulator.app closed and needs no Screen
 * Recording permission. When the native part cannot run on this Xcode version, the panel falls back
 * to screenshots and is view only. Agents use Xcode's MCP server, not this.
 */
export class WorkspaceSimulator {
  #simctlPath = null
  #simctlChecked = false
  #tmpDir = null
  #viewers = new Set()
  #sockets = new LoopbackSockets((ws) => this.#serve(ws))
  #disposed = false
  #lastList = []

  /** udid -> live picture and input */
  #streams = new Map()
  #failed = new Map()
  constructor(driver = null, spawnHelper = undefined) {
    this.driver = driver
    this.spawnHelper = spawnHelper
  }

  /** The live connection to a booted device, or null while it cannot be had. */
  _stream(udid) {
    if (this.#disposed || (this.driver && !this.spawnHelper) || Date.now() < (this.#failed.get(udid) || 0)) return null
    let stream = this.#streams.get(udid)
    if (stream) return stream
    stream = new SimulatorStream(udid, this.spawnHelper, () => {
      if (this.#streams.get(udid) === stream) this.#streams.delete(udid)
      if (!stream.expected) this.#failed.set(udid, Date.now() + STREAM_RETRY_MS)
      for (const v of this.#viewers) if (v.stream === stream) v.detach()
    })
    this.#streams.set(udid, stream)
    this._idle(stream)
    return stream
  }

  _closeStream(udid) {
    const stream = this.#streams.get(udid)
    if (!stream) return
    stream.expected = true
    stream.close()
  }

  /** Nobody looks: let go of the device. */
  _idle(stream) {
    clearTimeout(stream.idleTimer)
    stream.idleTimer = setTimeout(() => {
      if (stream.viewers.size) this._idle(stream)
      else this._closeStream(stream.udid)
    }, STREAM_IDLE_MS)
    stream.idleTimer.unref?.()
  }

  /** Text goes in by pasting: key presses would run through the simulator's own input method. */
  async _paste(stream, text) {
    const before = await this._runSimctl(['pbpaste', stream.udid], { timeout: 5000 }).then((r) => r.stdout, () => '')
    const copy = (value) => this.driver ? this.driver(['pbcopy', stream.udid], { input: value }) : new Promise((done, fail) => {
      const child = spawn('/usr/bin/xcrun', ['simctl', 'pbcopy', stream.udid], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 8000, env: UTF8_ENV })
      child.once('error', fail)
      child.once('exit', (code) => (code ? fail(new Error('无法把文字送进模拟器')) : done()))
      child.stdin.on('error', () => {})
      child.stdin.end(value)
    })
    await copy(text)
    await stream.ask({ op: 'keys', list: [[CMD, 0x19]] })
    await sleep(350)
    await copy(before).catch(() => {})
  }

  _ensureTmpDir() {
    if (!this.#tmpDir) {
      this.#tmpDir = mkdtempSync(join(tmpdir(), 'hsocial-sim-'))
    }
    return this.#tmpDir
  }

  async _resolveSimctl() {
    if (this.driver) return 'mock-simctl'
    if (process.platform !== 'darwin') return null
    if (this.#simctlChecked) return this.#simctlPath
    this.#simctlChecked = true
    try {
      const { stdout } = await execFileAsync('/usr/bin/xcrun', ['--find', 'simctl'], { timeout: 5000 })
      const found = stdout.trim()
      this.#simctlPath = found || '/usr/bin/xcrun'
    } catch {
      this.#simctlPath = null
    }
    return this.#simctlPath
  }

  async _runSimctl(args, opts = {}) {
    if (this.driver) return this.driver(args, opts)
    const bin = await this._resolveSimctl()
    if (!bin) throw new Error('未检测到 Xcode 命令行工具（simctl），请先安装 Xcode 并配置 iOS 模拟器')
    const cmdArgs = bin === '/usr/bin/xcrun' ? ['simctl', ...args] : args
    return execFileAsync(bin, cmdArgs, opts)
  }

  async listDevices() {
    if (!this.driver && process.platform !== 'darwin') {
      return { supported: false, reason: 'iOS 模拟器目前仅支持 macOS', devices: [], bootedCount: 0 }
    }
    const bin = await this._resolveSimctl()
    if (!bin) {
      return {
        supported: false,
        reason: '未检测到 Xcode / simctl，请先安装 Xcode 并下载 iOS Simulator Runtime',
        devices: [],
        bootedCount: 0,
      }
    }
    const { stdout } = await this._runSimctl(['list', 'devices', 'available', '-j'], { timeout: 10_000 })
    const devices = parseIosSimulators(stdout)
    this.#lastList = devices
    return {
      supported: true,
      devices,
      bootedCount: devices.filter((d) => d.state === 'Booted').length,
    }
  }

  async captureJpeg(udid) {
    assertUdid(udid)
    if (this.driver) {
      const res = await this.driver(['io', udid, 'screenshot', '--type=jpeg', '--display=internal'])
      if (Buffer.isBuffer(res)) return res
      if (res?.buffer) return Buffer.from(res.buffer)
      if (typeof res?.base64 === 'string') return Buffer.from(res.base64, 'base64')
      throw new Error('模拟器画面读取失败')
    }
    const file = join(this._ensureTmpDir(), `frame-${udid}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`)
    try {
      await this._runSimctl(['io', udid, 'screenshot', '--type=jpeg', '--display=internal', file], { timeout: 8000 })
      return await readFile(file)
    } finally {
      await unlink(file).catch(() => {})
    }
  }

  async call(scope, action, params = {}) {
    if (scope.agent) throw new Error('模拟器面板仅供本机查看与操作')

    if (action === 'list' || action === 'status') {
      return this.listDevices()
    }

    if (action === 'stream') {
      return this.#sockets.open({ session: scope.session })
    }

    if (action === 'boot') {
      const udid = assertUdid(params.udid)
      try {
        this.#failed.delete(udid)
        await this._runSimctl(['boot', udid], { timeout: 25_000 })
      } catch (err) {
        if (!/Unable to boot device in current state:\s*Booted/i.test(err.message)) throw err
      }
      const next = await this.listDevices()
      this._notifyViewersDevices(next.devices, udid)
      return { ok: true, udid, ...next }
    }

    if (action === 'shutdown') {
      const udid = assertUdid(params.udid)
      try {
        this._closeStream(udid)
        await this._runSimctl(['shutdown', udid], { timeout: 15_000 })
      } catch (err) {
        if (!/Unable to shutdown device in current state:\s*Shutdown/i.test(err.message)) throw err
      }
      const next = await this.listDevices()
      this._notifyViewersDevices(next.devices)
      return { ok: true, udid, ...next }
    }

    if (action === 'openApp') {
      const udid = params.udid ? assertUdid(params.udid) : null
      if (this.driver) {
        await this.driver(['openApp', ...(udid ? [udid] : [])])
      } else {
        if (process.platform !== 'darwin') throw new Error('仅支持 macOS')
        const args = ['-a', 'Simulator', ...(udid ? ['--args', '-CurrentDeviceUDID', udid] : [])]
        await execFileAsync('/usr/bin/open', args, { timeout: 8000 })
      }
      return { ok: true }
    }

    if (action === 'appearance') {
      const udid = assertUdid(params.udid)
      const mode = params.mode === 'dark' ? 'dark' : 'light'
      await this._runSimctl(['ui', udid, 'appearance', mode], { timeout: 8000 })
      this._kickViewers(udid)
      return { ok: true, udid, mode }
    }

    if (action === 'openUrl') {
      const udid = assertUdid(params.udid)
      const url = assertSafeSimUrl(params.url)
      await this._runSimctl(['openurl', udid, url], { timeout: 8000 })
      this._kickViewers(udid)
      return { ok: true, udid, url }
    }

    if (action === 'screenshot') {
      const udid = assertUdid(params.udid)
      const buf = await this.captureJpeg(udid)
      return { ok: true, udid, image: buf.toString('base64') }
    }

    throw new Error('未知的 iOS 模拟器操作')
  }

  _sendState(viewer) {
    if (viewer.closed || viewer.ws.closed) return
    const selected = this.#lastList.find((d) => d.udid === viewer.udid) || null
    try {
      viewer.ws.sendText(JSON.stringify({
        type: 'state',
        supported: viewer.supported,
        reason: viewer.reason || '',
        devices: this.#lastList,
        selectedUdid: viewer.udid,
        selected,
        paused: viewer.paused,
        input: Boolean(viewer.stream?.input),
      }))
    } catch {}
  }

  _notifyViewersDevices(devices, preferUdid = null) {
    this.#lastList = devices
    for (const v of this.#viewers) {
      if (preferUdid && (!v.udid || v.autoSelect)) {
        v.udid = preferUdid
      }
      this._pickDefaultDevice(v)
      this._sendState(v)
      v.kick()
    }
  }

  _kickViewers(udid) {
    for (const v of this.#viewers) {
      if (v.udid === udid) {
        v.lastHash = ''
        v.kick()
      }
    }
  }

  _pickDefaultDevice(viewer) {
    const devices = this.#lastList
    if (viewer.udid && devices.some((d) => d.udid === viewer.udid)) {
      const current = devices.find((d) => d.udid === viewer.udid)
      // If the user hadn't manually pinned a shutdown device and another simulator just booted, follow the booted one!
      if (viewer.autoSelect && current?.state !== 'Booted') {
        const booted = devices.find((d) => d.state === 'Booted')
        if (booted) viewer.udid = booted.udid
      }
      return
    }
    const booted = devices.find((d) => d.state === 'Booted')
    viewer.udid = booted?.udid || devices[0]?.udid || null
  }

  #serve(ws) {
    const viewer = {
      ws,
      stream: null,
      shown: null,
      height: 0,
      detach: () => {},
      visible: true,
      paused: false,
      udid: null,
      autoSelect: true,
      supported: true,
      reason: '',
      seq: 0,
      awaitingAck: false,
      lastHash: '',
      staticStreak: 0,
      captureTimer: null,
      scanTimer: null,
      capturing: false,
      closed: false,
      kick: () => {},
    }
    this.#viewers.add(viewer)

    const scheduleCapture = (delayMs) => {
      if (viewer.closed || this.#disposed) return
      clearTimeout(viewer.captureTimer)
      viewer.captureTimer = setTimeout(() => void pumpFrame(), delayMs)
      viewer.captureTimer.unref?.()
    }

    viewer.detach = () => {
      const { stream, shown } = viewer
      viewer.stream = viewer.shown = null
      if (stream && shown) stream.removeViewer(shown)
      if (viewer.closed || this.#disposed) return
      viewer.awaitingAck = false
      viewer.lastHash = ''
      this._sendState(viewer)
      scheduleCapture(ACTIVE_POLL_MS)
    }

    /** Uses the live picture of the chosen device. Until it is there, and without it, screenshots do. */
    const attach = () => {
      const dev = this.#lastList.find((d) => d.udid === viewer.udid)
      const on = viewer.visible && !viewer.paused
      if (viewer.stream && viewer.stream.udid !== (dev?.state === 'Booted' ? dev.udid : null)) viewer.detach()
      if (viewer.stream) return viewer.stream.setView(viewer.shown, on, viewer.height)
      if (!on || dev?.state !== 'Booted') return
      const stream = this._stream(dev.udid)
      if (!stream || viewer.opening === stream) return
      viewer.opening = stream
      stream.ready.then(() => {
        if (viewer.closed || viewer.stream || stream.closed || viewer.udid !== stream.udid) return
        viewer.stream = stream
        viewer.shown = stream.addViewer((packet) => { if (!ws.closed) ws.sendBinary(packet) })
        viewer.awaitingAck = false
        clearTimeout(viewer.captureTimer)
        stream.start()
        stream.setView(viewer.shown, viewer.visible && !viewer.paused, viewer.height)
        this._sendState(viewer)
      }, () => {}).finally(() => { if (viewer.opening === stream) viewer.opening = null })
    }

    const pumpFrame = async () => {
      if (viewer.stream || viewer.closed || this.#disposed || !viewer.visible || viewer.paused || viewer.capturing || viewer.awaitingAck) return
      const dev = this.#lastList.find((d) => d.udid === viewer.udid)
      if (!dev || dev.state !== 'Booted') return
      viewer.capturing = true
      try {
        const buf = await this.captureJpeg(dev.udid)
        if (viewer.closed || ws.closed || viewer.stream) return
        const hash = createHash('sha1').update(buf).digest('base64')
        if (hash !== viewer.lastHash) {
          viewer.lastHash = hash
          viewer.staticStreak = 0
          viewer.awaitingAck = true
          ws.sendBinary(framePacket(++viewer.seq, buf))
        } else {
          viewer.staticStreak = Math.min(viewer.staticStreak + 1, 6)
        }
      } catch (err) {
        if (!viewer.closed && !ws.closed) {
          // Device may have just shut down; re-scan devices on next tick.
          void scanDevices()
        }
      } finally {
        viewer.capturing = false
        if (!viewer.closed && viewer.visible && !viewer.paused && !viewer.awaitingAck) {
          scheduleCapture(viewer.staticStreak >= 3 ? IDLE_POLL_MS : ACTIVE_POLL_MS)
        }
      }
    }

    viewer.kick = () => {
      if (viewer.closed) return
      attach()
      if (viewer.stream || !viewer.visible || viewer.paused) return
      scheduleCapture(30)
    }

    const scanDevices = async () => {
      if (viewer.closed || this.#disposed) return
      try {
        const res = await this.listDevices()
        viewer.supported = res.supported
        viewer.reason = res.reason || ''
        for (const udid of this.#streams.keys()) if (this.#lastList.find((d) => d.udid === udid)?.state !== 'Booted') this._closeStream(udid)
        this._pickDefaultDevice(viewer)
        attach()
        this._sendState(viewer)
        if (!viewer.stream && viewer.visible && !viewer.paused && !viewer.capturing && !viewer.awaitingAck) {
          scheduleCapture(50)
        }
      } catch (err) {
        viewer.supported = false
        viewer.reason = err instanceof Error ? err.message : String(err)
        this._sendState(viewer)
      }
    }

    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      const live = viewer.stream
      if (msg.op === 'ack' && live) {
        live.acked(viewer.shown)
      } else if (['down', 'move', 'up'].includes(msg.op)) {
        if (!live?.input || !Number.isFinite(msg.x) || !Number.isFinite(msg.y)) return
        live.tell({ op: msg.op, x: msg.x, y: msg.y })
      } else if (msg.op === 'key') {
        if (!live?.input || !Number.isInteger(msg.usage) || msg.usage < 4 || msg.usage > 0xe7) return
        live.tell({ op: 'key', usage: msg.usage, down: msg.down === true })
      } else if (msg.op === 'paste') {
        if (!live?.input || typeof msg.text !== 'string' || !msg.text || msg.text.length > 20_000) return
        void this._paste(live, msg.text).catch(() => {})
      } else if (msg.op === 'home') {
        if (live?.input) live.tell({ op: 'home' })
      } else if (msg.op === 'ack') {
        viewer.awaitingAck = false
        if (viewer.visible && !viewer.paused) {
          scheduleCapture(ACTIVE_POLL_MS)
        }
      } else if (msg.op === 'view') {
        const wasVisible = viewer.visible
        viewer.visible = msg.visible !== false
        if (Number.isInteger(msg.height)) viewer.height = Math.min(Math.max(msg.height, 320), 2800)
        if (viewer.stream) attach()
        if (viewer.visible && !wasVisible) {
          viewer.lastHash = ''
          void scanDevices()
        }
      } else if (msg.op === 'select') {
        const nextUdid = typeof msg.udid === 'string' && UDID_RE.test(msg.udid) ? msg.udid : null
        viewer.udid = nextUdid
        viewer.autoSelect = !nextUdid
        viewer.lastHash = ''
        viewer.staticStreak = 0
        viewer.awaitingAck = false
        this._pickDefaultDevice(viewer)
        this._sendState(viewer)
        viewer.kick()
      } else if (msg.op === 'pause') {
        viewer.paused = Boolean(msg.paused)
        if (viewer.stream) attach()
        this._sendState(viewer)
        if (!viewer.paused) {
          viewer.lastHash = ''
          viewer.awaitingAck = false
          viewer.kick()
        }
      } else if (msg.op === 'refresh') {
        viewer.lastHash = ''
        viewer.awaitingAck = false
        void scanDevices()
      }
    })

    ws.on('close', () => {
      viewer.closed = true
      viewer.detach()
      clearTimeout(viewer.captureTimer)
      clearInterval(viewer.scanTimer)
      this.#viewers.delete(viewer)
    })

    viewer.scanTimer = setInterval(() => {
      if (viewer.visible && !viewer.closed) void scanDevices()
    }, DEVICE_SCAN_MS)
    viewer.scanTimer.unref?.()

    void scanDevices()
  }

  async dispose() {
    this.#disposed = true
    for (const v of this.#viewers) {
      v.closed = true
      clearTimeout(v.captureTimer)
      clearInterval(v.scanTimer)
    }
    this.#viewers.clear()
    for (const udid of [...this.#streams.keys()]) this._closeStream(udid)
    this.#sockets.dispose()
    if (this.#tmpDir) {
      try {
        rmSync(this.#tmpDir, { recursive: true, force: true })
      } catch {}
      this.#tmpDir = null
    }
  }
}
