// 节点互联发起端传输层（Windows / macOS / Linux 作为 Client 主动连向其他电脑或 Linux 服务器）。
// 与 iOS `HostConnection.swift` 保持协议 1 完全一致：
// 1. 局域网直连 TCP 竞速优先（2 字节大端长度前缀，AbortController 即时回收落选连接），有中继时 2s 内不通自动秒切零知识中继 WebSocket；
// 2. 强制 Noise IK（已配对重连）/ IKpsk1（首次配对，派生 6 位确认码）端到端加密；
// 3. 10s 静默心跳 ping / 5s pong 超时 + 带抖动指数退避重连 + 确认超时定时器 + 背压与未完成 RPC 上限 + 运行时载荷校验。
import net from 'node:net'
import { arch, hostname, platform } from 'node:os'
import {
  Handshake,
  LanFrameReader,
  SecureChannel,
  decodePairingLink,
  encodeLanFrame,
  normalizeLanAddress,
  normalizeShortCode,
  pairingCode,
  relayOrigin,
  wsUrl,
} from './mobile-noise.mjs'
import { StreamMux } from './stream-mux.mjs'

const LAN_DIAL_WITH_RELAY_MS = 2_000
const LAN_DIAL_PAIRING_MS = 8_000
const LAN_DIAL_RECONNECT_MS = 4_000
const ROUND_TIMEOUT_MS = 12_000
const CONFIRM_TIMEOUT_MS = 125_000
const PING_IDLE_MS = 10_000
const PONG_TIMEOUT_MS = 5_000
const MAX_WRITE_BUFFER = 4 * 1024 * 1024
const MAX_PENDING_RPC = 64
const VALID_GRANTS = new Set(['readonly', 'confirm_writes', 'full'])

export async function probeRelay(origin, fetchImpl = globalThis.fetch) {
  const started = performance.now()
  try {
    const response = await fetchImpl(`${relayOrigin(origin)}/v1/ping`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2_000),
    })
    void response.body?.cancel().catch(() => {})
    return response.ok ? Math.max(1, Math.round(performance.now() - started)) : null
  } catch {
    return null
  }
}

export function orderRelays(origins, measurements) {
  const cost = (origin) => {
    const latency = measurements.get(origin)
    return Number.isFinite(latency) && latency >= 0 ? latency : Infinity
  }
  return [...new Set(origins)].sort((left, right) => cost(left) - cost(right))
}

export function shouldUpgradeRelay(current, candidate) {
  return Number.isFinite(current) && Number.isFinite(candidate) && candidate >= 0 &&
    current - candidate >= 30 && candidate * 10 <= current * 7
}

export function publicRelayOrigins(values) {
  const origins = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    try { origins.add(relayOrigin(value)) } catch {}
    if (origins.size === 4) break
  }
  return [...origins]
}

class PeerStreamMux extends StreamMux {
  streams = 0

  track(handlers) {
    return { ...handlers, onClose: () => {
      this.streams--
      handlers.onClose?.()
    } }
  }

  view(handlers) {
    const handle = super.view(this.track(handlers))
    this.streams++
    return handle
  }

  accept(id, handlers) {
    const handle = super.accept(id, this.track(handlers))
    this.streams++
    return handle
  }
}

function cleanStr(value, max = 64, fallback = '') {
  if (typeof value !== 'string') return fallback
  const s = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, max)
  return s || fallback
}

function splitHostPort(raw) {
  const norm = normalizeLanAddress(raw)
  if (norm.startsWith('[')) {
    const close = norm.indexOf(']:')
    return { host: norm.slice(1, close), port: Number(norm.slice(close + 2)), label: norm }
  }
  const colon = norm.lastIndexOf(':')
  return { host: norm.slice(0, colon), port: Number(norm.slice(colon + 1)), label: norm }
}

/** 通过零知识中继兑换 8 位配对短码，返回解析后的配对载荷。 */
export async function redeemShortCode(code, relayUrl) {
  const norm = normalizeShortCode(code)
  if (!/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/.test(norm)) {
    throw Object.assign(new Error('配对短码格式无效，请输入 8 位字符'), { code: 'USAGE' })
  }
  const base = relayOrigin(String(relayUrl || '').split('#')[0])
  const res = await fetch(`${base}/v1/pair-codes/redeem`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: norm }),
    signal: AbortSignal.timeout(8_000),
  })
  if (res.status === 404) throw Object.assign(new Error('配对短码不存在或已过期'), { code: 'NOT_FOUND' })
  if (res.status === 429) throw Object.assign(new Error('短码尝试过于频繁，请稍后再试'), { code: 'RATE_LIMITED' })
  if (!res.ok) throw Object.assign(new Error(`中继返回异常状态 (${res.status})`), { code: 'NETWORK' })
  const data = await res.json()
  if (!data?.link) throw Object.assign(new Error('中继返回缺少配对链接'), { code: 'NETWORK' })
  return { link: data.link, parsed: decodePairingLink(data.link) }
}

function dialSingleLan(addr, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    let parsed
    try {
      parsed = splitHostPort(addr)
    } catch (err) {
      reject(err)
      return
    }
    const { host, port, label } = parsed
    const started = Date.now()
    let settled = false
    const sock = net.createConnection({ host, port })
    sock.setNoDelay(true)
    sock.setKeepAlive(true, 15_000)

    const cleanupListeners = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finishErr = (err) => {
      if (settled) return
      settled = true
      cleanupListeners()
      try {
        sock.destroy()
      } catch {}
      reject(err)
    }

    const onAbort = () => finishErr(new Error('aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => finishErr(new Error(`连接 ${label} 超时`)), timeoutMs)
    timer.unref?.()

    sock.once('connect', () => {
      if (settled || signal?.aborted) {
        try {
          sock.destroy()
        } catch {}
        return
      }
      settled = true
      cleanupListeners()
      resolve({ socket: sock, label, rttMs: Math.max(1, Date.now() - started) })
    })
    sock.once('error', (err) => finishErr(new Error(`${label}: ${err?.code || err?.message || '连接失败'}`)))
  })
}

async function raceLanAddresses(addresses, timeoutMs, outerSignal) {
  const unique = [...new Set((addresses || []).filter(Boolean))].slice(0, 6)
  if (unique.length === 0) return { winner: null, lastError: null }
  const raceCtrl = new AbortController()
  const onOuterAbort = () => raceCtrl.abort()
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
  if (outerSignal?.aborted) raceCtrl.abort()

  return new Promise((resolve) => {
    let settled = false
    let pending = unique.length
    let lastError = null
    for (const addr of unique) {
      dialSingleLan(addr, timeoutMs, raceCtrl.signal).then(
        (hit) => {
          if (settled) {
            try {
              hit.socket.destroy()
            } catch {}
            return
          }
          settled = true
          raceCtrl.abort()
          outerSignal?.removeEventListener('abort', onOuterAbort)
          resolve({ winner: hit, lastError: null })
        },
        (err) => {
          if (err?.message !== 'aborted') lastError = err
          pending--
          if (!settled && pending === 0) {
            settled = true
            outerSignal?.removeEventListener('abort', onOuterAbort)
            resolve({ winner: null, lastError })
          }
        },
      )
    }
  })
}

function validateWelcomePayload(m, currentHost) {
  if (!m || typeof m !== 'object') throw new Error('无效的 welcome 响应')
  if (m.protocol !== undefined && m.protocol !== 1) {
    throw Object.assign(new Error(`目标节点协议版本（v${String(m.protocol)}）不兼容`), { code: 'INCOMPATIBLE' })
  }
  const hostObj = m.host && typeof m.host === 'object' ? m.host : {}
  const devObj = m.device && typeof m.device === 'object' ? m.device : {}
  const grant = VALID_GRANTS.has(devObj.grant) ? devObj.grant : currentHost.grant
  const addresses = Array.isArray(m.addresses)
    ? m.addresses
        .slice(0, 8)
        .map((a) => {
          try {
            return normalizeLanAddress(a)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    : currentHost.addresses
  const relays = Array.isArray(m.relays)
    ? publicRelayOrigins(m.relays)
    : currentHost.relays
  const reciprocal =
    m.reciprocal && typeof m.reciprocal === 'object'
      ? {
          requested: Boolean(m.reciprocal.requested),
          grant: VALID_GRANTS.has(m.reciprocal.grant) ? m.reciprocal.grant : 'confirm_writes',
        }
      : null
  return {
    name: cleanStr(hostObj.name, 64, currentHost.name),
    platform: cleanStr(hostObj.platform, 24, currentHost.platform),
    arch: cleanStr(hostObj.arch, 24, currentHost.arch),
    version: cleanStr(hostObj.version, 32, currentHost.version),
    headless: typeof hostObj.headless === 'boolean' ? hostObj.headless : currentHost.headless,
    grant,
    addresses,
    relays,
    reciprocal,
  }
}

export class PeerConnection {
  constructor({
    host,
    identity,
    localName,
    localHostId = null,
    getLocalRoutes = null,
    onReverseRequest = null,
    wantBidirectional = false,
    pairing = null,
    WebSocketImpl,
    measureRelay = probeRelay,
    onRoutes,
    onState,
    onWelcome,
    onEvent,
    onRemoved,
    log,
  }) {
    this.host = {
      hostId: host.hostId,
      hostStatic: Buffer.isBuffer(host.hostStatic) ? host.hostStatic : Buffer.from(String(host.hostStatic), 'base64url'),
      addresses: Array.isArray(host.addresses) ? [...host.addresses] : [],
      relays: publicRelayOrigins(host.relays),
      name: cleanStr(host.name, 64, host.hostId),
      platform: cleanStr(host.platform, 24, 'unknown'),
      arch: cleanStr(host.arch, 24, ''),
      version: cleanStr(host.version, 32, ''),
      headless: Boolean(host.headless),
      grant: VALID_GRANTS.has(host.grant) ? host.grant : 'confirm_writes',
    }
    this.identity = identity
    this.localName = cleanStr(localName || hostname().replace(/\.local$/, ''), 40, 'hsocial-node')
    this.localHostId = localHostId
    this.getLocalRoutes = typeof getLocalRoutes === 'function' ? getLocalRoutes : null
    this.onReverseRequest = typeof onReverseRequest === 'function' ? onReverseRequest : null
    this.wantBidirectional = Boolean(wantBidirectional)
    this.pairing = pairing
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket
    this.measureRelay = measureRelay
    this.onRoutes = onRoutes
    this.probeCache = new Map()
    this.onState = onState || (() => {})
    this.onWelcome = onWelcome || (() => {})
    this.onEvent = onEvent || (() => {})
    this.onRemoved = onRemoved || (() => {})
    this.log = log || (() => {})
    this.reverseSubscribed = null
    this.reverseInflight = 0

    this.state = 'idle' // idle | connecting | confirming | connected | reconnecting | offline | closing
    this.error = null
    this.terminalReason = host.revoked ? 'removed' : null
    this.confirmCode = null
    this.confirmExpiresAt = null
    this.transport = null // { kind: 'lan'|'relay', label: string }
    this.latencyMs = null
    this.welcome = null

    this.wantsConnection = false
    this.wasEverConnected = false
    this.terminal = Boolean(host.revoked)
    this.generation = 0
    this.failures = 0
    this.remainingRelays = []
    this.routeTimer = null
    this.dialAbort = null
    this.activeTransport = null
    this.handshake = null
    this.channel = null
    this.nextRpcId = 1
    this.pendingRpc = new Map()
    this.roundTimer = null
    this.confirmTimer = null
    this.retryTimer = null
    this.keepaliveTimer = null
    this.lastInboundAt = Date.now()
    this.pingSentAt = null
  }

  snapshot() {
    return {
      hostId: this.host.hostId,
      name: this.host.name,
      platform: this.host.platform,
      arch: this.host.arch,
      version: this.host.version,
      headless: this.host.headless,
      grant: this.host.grant,
      addresses: [...this.host.addresses],
      relays: [...this.host.relays],
      state: this.state,
      online: this.state === 'connected',
      revoked: this.terminalReason === 'removed',
      terminalReason: this.terminalReason,
      transport: this.transport?.kind ?? null,
      routeLabel: this.transport?.label ?? null,
      latencyMs: this.latencyMs,
      confirmCode: this.state === 'confirming' ? this.confirmCode : null,
      confirmExpiresAt: this.state === 'confirming' ? this.confirmExpiresAt : null,
      error: this.error,
    }
  }

  _emitState() {
    try {
      this.onState(this.snapshot())
    } catch {}
  }

  start() {
    if (this.terminal) return
    this.wantsConnection = true
    if (!this.activeTransport && this.state !== 'connecting') {
      void this._open()
    }
  }

  reconnectNow() {
    if (this.terminalReason === 'removed') {
      throw Object.assign(new Error('此节点已被目标主机撤销，请先移除并重新配对'), { code: 'REVOKED' })
    }
    this.terminal = false
    this.terminalReason = null
    this.failures = 0
    this.error = null
    this._clearTimers()
    this._closeActive('正在重连')
    this.wantsConnection = true
    void this._open()
  }

  suspend(reason = '已暂停连接') {
    this.wantsConnection = false
    this._clearTimers()
    this._closeActive(reason)
    if (!this.terminal) {
      this.state = 'offline'
      this.error = reason
      this._emitState()
    }
  }

  dispose() {
    this.wantsConnection = false
    this.terminal = true
    this.terminalReason = this.terminalReason || 'disposed'
    this._clearTimers()
    this._closeActive('连接已关闭')
    this.state = 'idle'
    this._emitState()
  }

  _clearTimers() {
    clearTimeout(this.routeTimer)
    this.routeTimer = null
    this.dialAbort?.abort()
    this.dialAbort = null
    clearTimeout(this.roundTimer)
    this.roundTimer = null
    clearTimeout(this.confirmTimer)
    this.confirmTimer = null
    clearTimeout(this.retryTimer)
    this.retryTimer = null
    clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = null
  }

  _failPending(message) {
    const copy = [...this.pendingRpc.values()]
    this.pendingRpc.clear()
    for (const p of copy) {
      clearTimeout(p.timer)
      p.reject(Object.assign(new Error(message), { code: 'OFFLINE' }))
    }
  }

  _closeActive(reason) {
    this.generation++
    const t = this.activeTransport
    this.activeTransport = null
    this.transport = null
    this.latencyMs = null
    this.handshake = null
    this.channel = null
    this.mux?.close()
    this.mux = null
    this.pingSentAt = null
    this.reverseSubscribed = null
    this.reverseInflight = 0
    if (t) {
      try {
        t.close()
      } catch {}
    }
    this._failPending(reason || '连接已断开')
  }

  async _rankRelays(origins) {
    for (const origin of this.probeCache.keys()) {
      if (!origins.includes(origin)) this.probeCache.delete(origin)
    }
    if (origins.length < 2) return [...origins]
    const measurements = new Map()
    await Promise.all(origins.map(async (origin) => {
      let cached = this.probeCache.get(origin)
      if (!cached || cached.expires <= Date.now()) {
        let latency = null
        try { latency = await this.measureRelay(origin) } catch {}
        cached = { latency, expires: Date.now() + 60_000 }
        this.probeCache.set(origin, cached)
      }
      measurements.set(origin, cached.latency)
    }))
    return orderRelays(origins, measurements)
  }

  async _startRelays(gen) {
    const ordered = await this._rankRelays(this.host.relays)
    if (gen !== this.generation) return
    if (this.failedOrigin && ordered.includes(this.failedOrigin)) {
      ordered.splice(ordered.indexOf(this.failedOrigin), 1)
      ordered.push(this.failedOrigin)
    }
    this.remainingRelays = ordered
    if (!ordered.length) return this._handleDrop('没有可用的中继', gen)
    this._openRelay(ordered.shift(), gen)
  }

  _canMigrate(gen) {
    return this.generation === gen && this.state === 'connected' && this.transport?.kind === 'relay' &&
      !this.pendingRpc.size && !this.reverseInflight && !this.mux?.streams
  }

  _scheduleRouteCheck(gen, delay = 15_000) {
    clearTimeout(this.routeTimer)
    if (gen !== this.generation || this.transport?.kind !== 'relay') return
    this.routeTimer = setTimeout(async () => {
      try {
        await this._checkRoute(gen)
      } finally {
        if (gen === this.generation) this._scheduleRouteCheck(gen, Math.min(delay * 2, 300_000))
      }
    }, delay)
    this.routeTimer.unref?.()
  }

  async _checkRoute(gen) {
    if (!this._canMigrate(gen)) return
    const dial = new AbortController()
    this.dialAbort = dial
    const { winner } = await raceLanAddresses(this.host.addresses, LAN_DIAL_WITH_RELAY_MS, dial.signal)
    if (this.dialAbort === dial) this.dialAbort = null
    if (!this._canMigrate(gen)) return winner?.socket.destroy()
    const current = this.transport.label
    const origins = this.host.relays
    const ordered = winner ? [] : await this._rankRelays(origins)
    if (!this._canMigrate(gen)) return winner?.socket.destroy()
    const best = ordered[0]
    if (!winner) {
      if (origins !== this.host.relays || !best || best === current) return
      if (origins.includes(current) && !shouldUpgradeRelay(this.probeCache.get(current)?.latency, this.probeCache.get(best)?.latency)) return
    }
    this._clearTimers()
    this._closeActive('正在优化连接')
    this.state = 'reconnecting'
    this.failedOrigin = null
    this.remainingRelays = ordered.slice(1)
    if (winner) this._attachLan(winner, this.generation)
    else this._openRelay(best, this.generation)
  }

  async _open(failedOrigin = null) {
    if (!this.wantsConnection || this.terminal) return
    this._clearTimers()
    this.generation++
    const gen = this.generation
    this.handshake = null
    this.channel = null
    this.transport = null
    this.remainingRelays = []
    this.failedOrigin = failedOrigin
    this.latencyMs = null
    this.pingSentAt = null
    this.lastInboundAt = Date.now()
    this.error = null
    this.state = this.wasEverConnected ? 'reconnecting' : 'connecting'
    this._emitState()

    const lanList = this.host.addresses.filter(Boolean)
    const hasRelays = this.host.relays.length > 0

    if (lanList.length === 0 && !hasRelays) {
      this._handleDrop('未检测到可用局域网地址，且未配置中继', gen, { fatalIfPairing: true })
      return
    }

    if (lanList.length === 0) return this._startRelays(gen)

    const timeoutMs = hasRelays
      ? LAN_DIAL_WITH_RELAY_MS
      : this.pairing
        ? LAN_DIAL_PAIRING_MS
        : LAN_DIAL_RECONNECT_MS

    const dialCtrl = new AbortController()
    this.dialAbort = dialCtrl
    const { winner, lastError } = await raceLanAddresses(lanList, timeoutMs, dialCtrl.signal)
    if (this.dialAbort === dialCtrl) this.dialAbort = null
    if (this.generation !== gen || !this.wantsConnection || this.terminal) {
      if (winner) {
        try {
          winner.socket.destroy()
        } catch {}
      }
      return
    }
    if (winner) {
      this._attachLan(winner, gen)
    } else if (hasRelays) {
      await this._startRelays(gen)
    } else {
      this._handleDrop(lastError?.message || '局域网直连超时', gen, { fatalIfPairing: true })
    }
  }

  _attachLan({ socket, label, rttMs }, gen) {
    if (this.generation !== gen) {
      socket.destroy()
      return
    }
    this.transport = { kind: 'lan', label }
    this.latencyMs = rttMs
    this.lastInboundAt = Date.now()
    this.activeTransport = {
      kind: 'lan',
      send: (buf) => {
        if (socket.destroyed || !socket.writable) return
        if (socket.writableLength > MAX_WRITE_BUFFER) {
          this._handleDrop('局域网发送缓冲区超限', gen)
          return
        }
        try {
          socket.write(encodeLanFrame(buf))
        } catch {
          this._handleDrop('局域网写入失败', gen)
        }
      },
      close: () => {
        try {
          socket.end()
        } catch {}
        setTimeout(() => {
          if (!socket.destroyed) socket.destroy()
        }, 200).unref?.()
      },
    }
    const reader = new LanFrameReader((frame) => {
      if (this.generation !== gen) return
      this.lastInboundAt = Date.now()
      this._onBinary(frame, gen)
    })
    socket.on('data', (chunk) => {
      if (this.generation !== gen) return
      try {
        reader.push(chunk)
      } catch (err) {
        this._handleDrop(err?.message || '数据帧异常', gen)
      }
    })
    socket.on('close', () => {
      if (this.generation !== gen) return
      this._handleDrop('连接已关闭', gen, { remoteClosed: true })
    })
    socket.on('error', (err) => {
      if (this.generation !== gen) return
      this._handleDrop(err?.code || err?.message || '网络错误', gen)
    })

    this._startRoundTimeout(gen)
    this._startHandshake(gen)
  }

  _openRelay(origin, gen) {
    if (this.generation !== gen) return
    this.transport = { kind: 'relay', label: origin }
    if (typeof this.WebSocketImpl !== 'function') {
      this._handleDrop('当前运行时不支持 WebSocket', gen, { fatalIfPairing: true })
      return
    }
    let ws
    try {
      ws = new this.WebSocketImpl(wsUrl(origin, `/v1/hosts/${this.host.hostId}/connect`))
    } catch {
      this._handleDrop('无法连接中继', gen, { fatalIfPairing: true })
      return
    }
    ws.binaryType = 'arraybuffer'
    this.lastInboundAt = Date.now()
    this.activeTransport = {
      kind: 'relay',
      send: (buf) => {
        if (ws.readyState !== 1) return
        if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > MAX_WRITE_BUFFER) {
          this._handleDrop('中继发送缓冲区超限', gen)
          return
        }
        try {
          ws.send(buf)
        } catch {
          this._handleDrop('中继写入失败', gen)
        }
      },
      close: () => {
        try {
          ws.close(1000)
        } catch {}
      },
    }

    ws.addEventListener('open', () => {
      if (this.generation !== gen) return
      ws.send(JSON.stringify({ type: 'connect', features: ['drain'] }))
    })
    ws.addEventListener('message', (event) => {
      if (this.generation !== gen) return
      this.lastInboundAt = Date.now()
      if (typeof event.data === 'string') {
        if (event.data === 'pong') return
        if (event.data === 'ping') {
          if (ws.readyState === 1) ws.send('pong')
          return
        }
        let msg
        try {
          msg = JSON.parse(event.data)
        } catch {
          return
        }
        if (msg?.type === 'joined') {
          this._startHandshake(gen)
        } else if (msg?.type === 'drain') {
          this._handleDrop('中继正在维护', gen)
        }
        return
      }
      this._onBinary(Buffer.from(event.data), gen)
    })
    ws.addEventListener('close', (event) => {
      if (this.generation !== gen) return
      const code = event?.code || 1000
      const reason = code === 4404 ? '目标节点当前离线' : code === 4408 ? '目标节点响应超时' : '中继连接已断开'
      this._handleDrop(reason, gen, { closeCode: code, remoteClosed: code === 1000 })
    })
    ws.addEventListener('error', () => this._handleDrop('中继连接失败', gen))

    this._startRoundTimeout(gen)
  }

  _startRoundTimeout(gen) {
    clearTimeout(this.roundTimer)
    this.roundTimer = setTimeout(() => {
      if (this.generation !== gen) return
      if (this.state === 'confirming' || this.state === 'connected') return
      this._handleDrop('握手超时', gen, { closeCode: 4408 })
    }, ROUND_TIMEOUT_MS)
    this.roundTimer.unref?.()
  }

  _armConfirmTimeout(gen, expiresAt) {
    clearTimeout(this.confirmTimer)
    const waitMs = Math.max(2_000, Math.min(CONFIRM_TIMEOUT_MS, (expiresAt || Date.now() + CONFIRM_TIMEOUT_MS) - Date.now() + 2_000))
    this.confirmTimer = setTimeout(() => {
      if (this.generation !== gen || this.state !== 'confirming') return
      this._failTerminal('目标主机确认超时，请重新配对', 'expired')
    }, waitMs)
    this.confirmTimer.unref?.()
  }

  _startKeepalive(gen) {
    clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = setInterval(() => {
      if (this.generation !== gen || !this.channel) return
      const now = Date.now()
      if (this.pingSentAt) {
        if (now - this.pingSentAt >= PONG_TIMEOUT_MS) {
          this._handleDrop('心跳超时', gen, { closeCode: 4408 })
        }
      } else if (now - this.lastInboundAt >= PING_IDLE_MS) {
        this.pingSentAt = now
        this._sendJson({ type: 'ping' }, gen)
      }
    }, 3_000)
    this.keepaliveTimer.unref?.()
  }

  _startHandshake(gen) {
    try {
      const hs = new Handshake({
        initiator: true,
        s: this.identity.staticKey,
        rs: this.host.hostStatic,
        psk: this.pairing ? this.pairing.psk : null,
      })
      const msg1 = hs.writeMessage1()
      this.handshakeStarted = performance.now()
      this.handshake = hs
      this.activeTransport?.send(msg1)
    } catch (err) {
      this._handleDrop(err?.message || '加密握手初始化失败', gen, { fatalIfPairing: true })
    }
  }

  _sendJson(obj, gen) {
    if (this.generation !== gen || !this.channel) return
    try {
      this.channel.sendJson(obj)
    } catch (err) {
      this._handleDrop(err?.message || '发送失败', gen)
    }
  }

  _onBinary(buf, gen) {
    if (!this.channel) {
      if (!this.handshake) return
      try {
        const { send, recv } = this.handshake.readMessage2(buf)
        this.latencyMs = Math.max(1, Math.round(performance.now() - this.handshakeStarted))
        const hash = this.handshake.handshakeHash
        this.handshake = null
        this.channel = new SecureChannel({
          send,
          recv,
          sendRaw: (raw) => this.activeTransport?.send(raw),
          onTimeout: (err) => this._handleDrop(err?.message || '分片重组超时', gen, { closeCode: 4408 }),
        })
        this.mux = new PeerStreamMux((id, data) => {
          if (this.generation !== gen || !this.channel) return
          try { this.channel.sendBytes(id, data) } catch (err) { this._handleDrop(err?.message || '发送失败', gen) }
        })
        const code = pairingCode(hash)
        const localRoutes = this.getLocalRoutes ? this.getLocalRoutes() || {} : {}
        this._sendJson(
          {
            type: 'hello',
            v: 1,
            role: 'peer',
            device: {
              name: cleanStr(localRoutes.name || this.localName, 40, 'hsocial-node'),
              model: `${platform()}/${arch()}`,
              os: `${platform()} ${arch()}`,
              platform: platform(),
              arch: arch(),
              version: cleanStr(localRoutes.version || '', 32),
              headless: Boolean(localRoutes.headless),
              hostId: this.localHostId || undefined,
              addresses: Array.isArray(localRoutes.addresses) ? localRoutes.addresses.slice(0, 6) : [],
              relays: Array.isArray(localRoutes.relays) ? localRoutes.relays.slice(0, 4) : [],
              wantBidirectional: Boolean(this.wantBidirectional),
              reverseReady: Boolean(this.onReverseRequest),
            },
          },
          gen,
        )
        this._startKeepalive(gen)
        if (this.pairing) {
          clearTimeout(this.roundTimer)
          this.confirmCode = code
          this.confirmExpiresAt = Date.now() + 120_000
          this.state = 'confirming'
          this._armConfirmTimeout(gen, this.confirmExpiresAt)
          this._emitState()
        }
      } catch (err) {
        this._handleDrop(err?.message || '加密握手校验失败', gen, { fatalIfPairing: true })
      }
      return
    }

    let msg
    try {
      msg = this.channel.receive(buf)
    } catch (err) {
      this._handleDrop(err?.message || '解密失败', gen)
      return
    }
    if (msg?.kind === 'bytes') return void this.mux?.receive(msg.streamId, msg.data)
    if (!msg || msg.kind !== 'json') return
    this._onChannelMessage(msg.value, gen)
  }

  _onChannelMessage(m, gen) {
    switch (m?.type) {
      case 'confirming':
        if (this.state === 'confirming' && typeof m.expiresAt === 'number' && Number.isFinite(m.expiresAt)) {
          this.confirmExpiresAt = m.expiresAt
          this._armConfirmTimeout(gen, m.expiresAt)
          this._emitState()
        }
        break
      case 'welcome': {
        clearTimeout(this.roundTimer)
        clearTimeout(this.confirmTimer)
        let validated
        try {
          validated = validateWelcomePayload(m, this.host)
        } catch (err) {
          this._failTerminal(err?.message || '目标节点协议不兼容', 'incompatible')
          return
        }
        this.failures = 0
        this.wasEverConnected = true
        this.pairing = null
        this.confirmCode = null
        this.confirmExpiresAt = null
        this.error = null
        this.welcome = m
        this.host.name = validated.name
        this.host.platform = validated.platform
        this.host.arch = validated.arch
        this.host.version = validated.version
        this.host.headless = validated.headless
        this.host.grant = validated.grant
        this.host.addresses = validated.addresses
        this.host.relays = validated.relays
        this.state = 'connected'
        this._scheduleRouteCheck(gen)
        this._emitState()
        Promise.resolve(this.onWelcome(this.snapshot(), m)).catch((err) => {
          this.log('peer welcome persist error', err?.message)
        })
        break
      }
      case 'closing': {
        const reason = String(m.reason || 'closed')
        if (reason === 'removed') {
          this._failTerminal('此节点已被目标主机移除，需要重新配对', 'removed')
          Promise.resolve(this.onRemoved(this.host.hostId)).catch(() => {})
        } else if (reason === 'rejected') {
          this._failTerminal('目标主机拒绝了配对请求', 'rejected')
        } else if (reason === 'expired') {
          this._failTerminal('目标主机确认超时，请重新配对', 'expired')
        } else if (reason === 'limit') {
          this._failTerminal('目标主机已达到最大配对设备数上限', 'limit')
        } else {
          this._handleDrop('目标主机已断开连接', gen, { remoteClosed: true })
        }
        break
      }
      case 'ping':
        this._sendJson({ type: 'pong' }, gen)
        break
      case 'pong':
        if (this.pingSentAt) {
          this.latencyMs = Math.max(1, Date.now() - this.pingSentAt)
          this.pingSentAt = null
          this._emitState()
        }
        break
      case 'response': {
        const pending = this.pendingRpc.get(m.id)
        if (!pending) return
        this.pendingRpc.delete(m.id)
        clearTimeout(pending.timer)
        pending.resolve(m.result)
        break
      }
      case 'error': {
        const pending = this.pendingRpc.get(m.id)
        if (!pending) return
        this.pendingRpc.delete(m.id)
        clearTimeout(pending.timer)
        const err = Object.assign(new Error(cleanStr(m.error?.message, 500, '远端请求失败')), {
          code: cleanStr(m.error?.code, 64, 'REMOTE_ERROR'),
        })
        pending.reject(err)
        break
      }
      case 'rev_request': {
        const reqId = Number.isInteger(m.id) || typeof m.id === 'string' ? m.id : null
        if (reqId === null) break
        if (!this.onReverseRequest) {
          this._sendJson({ type: 'rev_error', id: reqId, error: { code: 'UNSUPPORTED', message: '对端未开启双向通道能力' } }, gen)
          break
        }
        if (this.reverseInflight >= 16) {
          this._sendJson({ type: 'rev_error', id: reqId, error: { code: 'BUSY', message: '反向请求过多，请稍后再试' } }, gen)
          break
        }
        const reqGen = gen
        this.reverseInflight++
        void Promise.resolve(
          this.onReverseRequest({
            hostId: this.host.hostId,
            remoteStaticKey: this.host.hostStatic,
            hostStatic: this.host.hostStatic,
            method: String(m.method || ''),
            params: m.params && typeof m.params === 'object' ? m.params : {},
            mux: this.mux,
            relay: this.transport?.kind === 'relay',
            onSubscribed: (sid) => {
              if (this.generation === reqGen) this.reverseSubscribed = sid
            },
          }),
        )
          .then((result) => {
            if (this.generation === reqGen) this._sendJson({ type: 'rev_response', id: reqId, result }, reqGen)
          })
          .catch((err) => {
            if (this.generation !== reqGen) return
            this._sendJson(
              {
                type: 'rev_error',
                id: reqId,
                error: {
                  code: typeof err?.code === 'string' ? err.code : 'ERROR',
                  message: cleanStr(err?.message || '远端请求失败', 500, '远端请求失败'),
                },
              },
              reqGen,
            )
          })
          .finally(() => {
            if (this.generation === reqGen) {
              this.reverseInflight = Math.max(0, this.reverseInflight - 1)
            }
          })
        break
      }
      case 'event':
        if (m.event?.channel === 'peer:grant:updated' && VALID_GRANTS.has(m.event.grant)) {
          this.host.grant = m.event.grant
          this._emitState()
        } else if (m.event?.channel === 'host:updated') {
          this.host.name = cleanStr(m.event.hostName, 64, this.host.name)
          if (Array.isArray(m.event.relays)) {
            this.host.relays = publicRelayOrigins(m.event.relays)
            Promise.resolve(this.onRoutes?.(this.host.relays)).catch(() => {})
          }
          this._emitState()
        }
        try {
          this.onEvent(m.event, this.host.hostId)
        } catch {}
        break
      default:
        break
    }
  }

  _failTerminal(message, reason = 'closed') {
    this.wantsConnection = false
    this.terminal = true
    this.terminalReason = reason
    this.error = message
    this.state = 'closing'
    this._clearTimers()
    this._closeActive(message)
    this._emitState()
  }

  _handleDrop(reason, gen, opts = {}) {
    if (this.generation !== gen || this.terminal) return
    const wasLan = this.activeTransport?.kind === 'lan'
    const activeOrigin = this.transport?.kind === 'relay' ? this.transport.label : null
    const established = this.state === 'connected'
    const hadChannel = Boolean(this.channel)
    const wasPairing = Boolean(this.pairing)
    if (activeOrigin && this.host.relays.length > 1) {
      this.probeCache.set(activeOrigin, { latency: null, expires: Date.now() + 60_000 })
    }
    this._clearTimers()
    this._closeActive(reason)

    if (this.wantsConnection && !hadChannel) {
      if (wasLan && this.host.relays.length) return void this._startRelays(this.generation)
      if (this.remainingRelays.length) return this._openRelay(this.remainingRelays.shift(), this.generation)
    }
    if (established && this.wantsConnection && this.host.relays.some((origin) => origin !== activeOrigin)) {
      return void this._open(activeOrigin)
    }

    if (wasPairing) {
      const msg =
        !hadChannel && (opts.remoteClosed || opts.closeCode === 4408)
          ? '配对码无效、已过期或握手超时，请在目标主机重新生成配对链接'
          : hadChannel
            ? '等待目标主机确认 6 位数字时连接中断，请重试'
            : reason || '无法连接到目标主机'
      this._failTerminal(msg, 'expired')
      return
    }

    this.error = reason || '连接已断开'
    this.state = 'offline'
    this._emitState()
    if (!this.wantsConnection) return
    this.failures++
    const baseDelay = Math.min(30_000, 1000 * 2 ** Math.min(5, this.failures - 1))
    const jitter = Math.round(baseDelay * (0.8 + Math.random() * 0.4))
    this.retryTimer = setTimeout(() => {
      if (this.wantsConnection && !this.terminal) void this._open()
    }, jitter)
    this.retryTimer.unref?.()
  }

  sendReciprocalReady(payload) {
    if (this.state !== 'connected' || !this.channel) return false
    this._sendJson({ type: 'peer.reciprocal.ready', ...payload }, this.generation)
    return true
  }

  sendReverseEvent(event) {
    if (this.state !== 'connected' || !this.channel) return false
    this._sendJson({ type: 'rev_event', event }, this.generation)
    return true
  }

  call(method, params = {}, timeoutMs = 45_000) {
    if (this.state !== 'connected' || !this.channel) {
      return Promise.reject(Object.assign(new Error(`目标节点「${this.host.name}」当前离线`), { code: 'OFFLINE' }))
    }
    if (this.pendingRpc.size >= MAX_PENDING_RPC) {
      return Promise.reject(Object.assign(new Error('远端在途请求数已达上限，请稍后再试'), { code: 'BUSY' }))
    }
    const gen = this.generation
    const id = this.nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) {
          reject(Object.assign(new Error(`远端调用 ${method} 超时`), { code: 'TIMEOUT' }))
        }
      }, timeoutMs)
      timer.unref?.()
      this.pendingRpc.set(id, { resolve, reject, timer })
      this._sendJson({ type: 'request', id, method, params }, gen)
    })
  }
}
