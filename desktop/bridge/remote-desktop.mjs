import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { IS_PACKAGED_RUNTIME } from './cli-runner.mjs'
import { LoopbackSockets } from './loopback-sockets.mjs'

// Remote desktop. The controlled computer runs native/RemoteDesktop.swift on macOS or
// native/remote-desktop-win on Windows, whose packets ([u8 type][payload]) travel unchanged over the
// paired connection to the viewer. The viewer answers with JSON commands. Every picture is
// acknowledged, which bounds the delay on a slow network.

export const VIDEO = 1
export const JSON_PACKET = 2
const MAX_STREAMS = 4
const MAX_COMMAND_BYTES = 1024 * 1024
const NO_ACK_MS = 20_000

const fail = (code, message) => Object.assign(new Error(message), { code })
const jsonPacket = (value) => Buffer.concat([Buffer.from([JSON_PACKET]), Buffer.from(JSON.stringify(value))])
const clamp = (v, min, max) => Math.min(Math.max(v, min), max)

const QUALITY = {
  auto: { lan: [12e6, 40e6], relay: [4e6, 12e6], floor: 5e5, maxSize: 2560, relaySize: 1920 },
  sharp: { lan: [25e6, 60e6], relay: [8e6, 20e6], floor: 1e6, maxSize: 3840 },
  smooth: { lan: [2e6, 4e6], relay: [1.2e6, 2.5e6], floor: 3e5, maxSize: 1280 },
}

/** Follows the network: lowers the bitrate when pictures start queueing, raises it when there is room. */
export class RateControl {
  constructor({ relay = false, quality = 'auto', fps = 60 } = {}) {
    this.fps = fps
    this.relay = relay
    this.sent = new Map()
    this.samples = []
    this.bytes = 0
    this.rtt = 0
    this.setQuality(quality)
  }

  setQuality(quality) {
    const q = QUALITY[quality] || QUALITY.auto
    const [start, max] = this.relay ? q.relay : q.lan
    this.floor = q.floor
    this.max = max
    this.maxSize = (this.relay && q.relaySize) || q.maxSize
    this.bitrate = start
    this.window = this.relay ? 8 : 5
    this.tick = 0
  }

  onSent(seq, bytes, now) {
    this.sent.set(seq, { at: now, bytes })
  }

  /** Returns the new { bitrate, window } when they should change. */
  onAck(seq, now) {
    const own = this.sent.get(seq)
    for (const [n, s] of this.sent) {
      if (n > seq) break
      this.sent.delete(n)
      this.bytes += s.bytes
    }
    if (!own) return null
    const rtt = now - own.at
    this.rtt = this.rtt ? this.rtt * 0.8 + rtt * 0.2 : rtt
    this.samples.push([now, rtt])
    while (this.samples[0][0] < now - 10_000) this.samples.shift()
    if (!this.tick) this.tick = now
    const span = now - this.tick
    if (span < 300) return null
    const base = Math.min(...this.samples.map((s) => s[1]))
    const used = (this.bytes * 8000) / span
    this.tick = now
    this.bytes = 0
    const queued = this.rtt - base
    let { bitrate } = this
    if (queued > 90) bitrate = Math.min(bitrate, Math.max(used, bitrate * 0.5)) * 0.8
    else if (queued < 35 && used > bitrate * 0.5) bitrate *= 1.12
    bitrate = Math.round(clamp(bitrate, this.floor, this.max))
    // Enough pictures on the way to fill the round trip, no more: extra ones only add delay.
    const window = clamp(Math.ceil((base / 1000) * this.fps) + 3, 4, 20)
    if (bitrate === this.bitrate && window === this.window) return null
    this.bitrate = bitrate
    this.window = window
    return { bitrate, window }
  }
}

const TAKES_OVER = new Set(['down', 'key', 'text', 'wheel'])
const INPUT_FIELDS = { move: ['x', 'y'], down: ['x', 'y', 'button', 'clicks'], up: ['x', 'y', 'button', 'clicks'], wheel: ['dx', 'dy'], key: ['code', 'down'], text: ['text'], release: [] }

/** Rebuilds a command from a viewer, field by field. */
export function cleanCommand(o) {
  switch (o?.op) {
    case 'ack': return { op: 'ack', seq: Number(o.seq) >>> 0 }
    case 'keyframe': return { op: 'keyframe' }
    case 'stop': return { op: 'stop' }
    case 'clipboard': return { op: 'clipboard', id: Number(o.id) || 0, ...(typeof o.text === 'string' ? { text: o.text.slice(0, 200_000) } : {}) }
    case 'configure': return {
      op: 'configure',
      ...(Number.isInteger(o.display) ? { display: o.display } : {}),
      ...(Object.hasOwn(QUALITY, o.quality) ? { quality: o.quality } : {}),
    }
    case 'input': return {
      op: 'input',
      events: (Array.isArray(o.events) ? o.events : []).slice(0, 200).flatMap((e) => {
        const fields = Object.hasOwn(INPUT_FIELDS, e?.t) && INPUT_FIELDS[e.t]
        if (!fields) return []
        const clean = { t: e.t }
        for (const f of fields) if (['number', 'string', 'boolean'].includes(typeof e[f])) clean[f] = e[f]
        return [clean]
      }),
    }
    default: return null
  }
}

export function startHelper() {
  const packaged = IS_PACKAGED_RUNTIME
  if (process.platform === 'win32') {
    const exe = fileURLToPath(new URL(packaged ? './remote-desktop.exe' : '../native/remote-desktop-win/target/release/remote-desktop.exe', import.meta.url))
    return spawn(exe, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, LOCALAPPDATA: process.env.LOCALAPPDATA },
    })
  }
  const file = fileURLToPath(new URL(packaged ? './remote-desktop' : '../native/RemoteDesktop.swift', import.meta.url))
  return spawn(packaged ? file : '/usr/bin/swift', packaged ? [] : [file], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
  })
}

/** This computer being viewed and controlled by paired devices. */
export class DesktopHost {
  streams = new Set()

  constructor({ computer = null, onChange = () => {}, helper = startHelper, supported = process.platform === 'darwin' || process.platform === 'win32' } = {}) {
    this.computer = computer
    this.onChange = onChange
    this.helper = helper
    this.supported = supported
  }

  viewers() {
    return [...this.streams].map(({ id, name, startedAt }) => ({ id, name, startedAt }))
  }

  /** `check` throws once the device may no longer control this computer. */
  open({ deviceId, name, mux, relay, check }, params = {}) {
    if (!this.supported) throw fail('unsupported', '这台电脑暂不支持被远程操作，目前需要 macOS 或 Windows 11')
    if (!mux) throw fail('unsupported', '当前连接不支持远程桌面')
    // A device that reconnects replaces the stream it lost.
    for (const s of [...this.streams]) if (s.deviceId === deviceId) s.end('replaced', '已在另一处打开')
    if (this.streams.size >= MAX_STREAMS) throw fail('busy', '同时查看这台电脑的设备太多')

    const rate = new RateControl({ relay, quality: params.quality })
    const child = this.helper()
    const tell = (o) => { if (child.stdin.writable) child.stdin.write(`${JSON.stringify(o)}\n`) }
    const stream = { id: randomBytes(6).toString('hex'), deviceId, name: String(name || ''), startedAt: Date.now() }
    let done = false
    let lastAck = Date.now()
    let held = null

    const wire = mux.accept(params.streamId, { onData: (data) => receive(data), onClose: () => finish() })
    const finish = () => {
      if (done) return
      done = true
      clearInterval(timer)
      this.streams.delete(stream)
      // Closing its input releases held keys and ends it. The kill is for a helper that hangs.
      child.stdin.end()
      setTimeout(() => child.kill('SIGKILL'), 1500).unref()
      // The agent gets back what this viewer interrupted.
      if (held && this.computer.lease === held) held.held = false
      this.onChange(this.viewers())
      wire.close()
    }
    stream.end = (code, message) => {
      if (done) return
      wire.send(jsonPacket({ type: 'ended', code, message }))
      finish()
    }
    const allowed = () => {
      try {
        check()
        return true
      } catch (err) {
        stream.end(err.code || 'remote_disabled', err.message)
        return false
      }
    }
    const receive = (data) => {
      if (done || data.length > MAX_COMMAND_BYTES || !allowed()) return
      let command
      try { command = cleanCommand(JSON.parse(data.toString('utf8'))) } catch { return }
      if (!command) return
      if (command.op === 'stop') return finish()
      if (command.op === 'ack') {
        lastAck = Date.now()
        const next = rate.onAck(command.seq, lastAck)
        if (next) tell({ op: 'rate', ...next })
      } else if (command.op === 'configure') {
        const { quality, ...rest } = command
        if (quality) rate.setQuality(quality)
        return tell({ ...rest, maxSize: rate.maxSize, bitrate: rate.bitrate, window: rate.window })
      } else if (command.op === 'input' && command.events.some((e) => TAKES_OVER.has(e.t))) {
        const lease = this.computer?.lease
        if (lease && !lease.held) {
          this.computer._hold(lease)
          held = lease
        }
      }
      tell(command)
    }
    const timer = setInterval(() => {
      if (allowed()) wire.send(jsonPacket({ type: 'stats', rtt: Math.round(rate.rtt), bitrate: rate.bitrate }))
      if (!done && rate.sent.size && Date.now() - lastAck > NO_ACK_MS) stream.end('timeout', '对方长时间没有响应')
    }, 1000)
    timer.unref?.()

    let buf = Buffer.alloc(0)
    child.stdout.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      while (buf.length >= 5) {
        const size = buf.readUInt32BE(0)
        if (buf.length < 4 + size) break
        const packet = buf.subarray(4, 4 + size)
        buf = buf.subarray(4 + size)
        if (done) return
        if (packet[0] === VIDEO) {
          if (!rate.sent.size) lastAck = Date.now()
          rate.onSent(packet.readUInt32BE(2), packet.length, Date.now())
        }
        wire.send(packet)
      }
    })
    child.stdin.on('error', () => {})
    child.on('error', () => stream.end('helper', '无法启动远程桌面服务'))
    child.on('close', () => stream.end('helper', '远程桌面服务已停止'))
    tell({
      op: 'start', fps: 60, maxSize: rate.maxSize, bitrate: rate.bitrate, window: rate.window,
      ...(Number.isInteger(params.display) ? { display: params.display } : {}),
    })
    this.streams.add(stream)
    this.onChange(this.viewers())
    return { ok: true, platform: process.platform }
  }

  end(id) {
    for (const s of [...this.streams]) if (!id || s.id === id) s.end('kicked', '已在被控电脑上断开')
  }

  release(deviceId) {
    for (const s of [...this.streams]) if (s.deviceId === deviceId) s.end('remote_disabled', '遥控权限已关闭')
  }

  dispose() {
    this.end()
  }
}

/**
 * This computer viewing another one. The window reads the stream from a loopback WebSocket:
 * pictures are too large and too frequent for the JSON bridge.
 */
export class DesktopViewer {
  #sockets = new LoopbackSockets((ws, ticket) => this.#serve(ws, ticket))

  /** `connect(hostId, params, handlers)` opens the stream on the paired connection. */
  constructor(connect) {
    this.connect = connect
  }

  open({ hostId, quality, display }) {
    return this.#sockets.open({ hostId: String(hostId || ''), quality, display })
  }

  async #serve(ws, { hostId, quality, display }) {
    let stream = null
    let closed = false
    ws.on('message', (data) => stream?.send(Buffer.from(data)))
    ws.on('close', () => {
      closed = true
      stream?.send(Buffer.from('{"op":"stop"}'))
      stream?.close()
    })
    try {
      stream = await this.connect(hostId, { quality, display }, {
        onData: (data) => ws.sendBinary(data),
        // A refused stream closes too, but its reason has to be sent first (below).
        onClose: () => { if (stream) ws.close(1000) },
      })
      if (closed) {
        stream.send(Buffer.from('{"op":"stop"}'))
        stream.close()
      }
    } catch (err) {
      ws.sendBinary(jsonPacket({ type: 'ended', code: err?.code || 'failed', message: err?.message || '无法连接' }))
      ws.close(1000)
    }
  }

  dispose() {
    this.#sockets.dispose()
  }
}

/** Text copied on the other computer, onto this one's clipboard. Web pages may not do this without a click. */
export function copyText(text) {
  const [cmd, args] = process.platform === 'darwin' ? ['/usr/bin/pbcopy', []]
    : process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())']]
      : ['xclip', ['-selection', 'clipboard']]
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: 5000, windowsHide: true, env: { ...process.env, LANG: 'en_US.UTF-8' } }, (err) => (err ? reject(new Error('无法写入剪贴板')) : resolve({ ok: true })))
    child.stdin.on('error', () => {})
    child.stdin.end(String(text).slice(0, 200_000))
  })
}

/** The text on this computer's clipboard, to paste on the other one. */
export function readText() {
  const [cmd, args] = process.platform === 'darwin' ? ['/usr/bin/pbpaste', ['-Prefer', 'txt']]
    : process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw']]
      : ['xclip', ['-selection', 'clipboard', '-o']]
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 3000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LANG: 'en_US.UTF-8' } }, (err, out) => resolve(err ? '' : out.slice(0, 200_000)))
  })
}
