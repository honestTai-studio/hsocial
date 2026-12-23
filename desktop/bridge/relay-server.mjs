#!/usr/bin/env node
// hsocial 零知识中继服务端（协议 1，零外部依赖纯 Node 实现）。
// 仅在桌面端 / Linux 节点 / iPhone 之间盲转固定分桶的 Noise 密文帧，自身解不开任何会话与业务数据。
// 严格遵循 RFC 6455 握手/帧校验（最短扩展长度、严格 UTF-8、合法关闭码、分片数/超时/全局缓冲上限、延迟 head 消费、安全代理信任边界）。
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { relayHostId, relayOrigin } from './mobile-noise.mjs'

export const RELAY_VERSION = '0.3.1'

export const DEFAULT_RELAY_LIMITS = Object.freeze({
  maxMessageBytes: 64 * 1024,
  maxFragmentsPerMessage: 64,
  fragmentTimeoutMs: 10_000,
  maxGlobalBufferedBytes: 64 * 1024 * 1024,
  deviceSlotsPerHost: 32,
  maxConnectionsPerIp: 64,
  newConnectionsPerIpPerMinute: 120,
  signInTimeoutMs: 10_000,
  connectTimeoutMs: 10_000,
  acceptTimeoutMs: 10_000,
  firstReplyTimeoutMs: 10_000,
  heartbeatMs: 25_000,
  maxBufferedBytes: 4 * 1024 * 1024,
  maxHosts: 2048,
  maxPairCodes: 2048,
  maxIpEntries: 4096,
  ipStateTtlMs: 10 * 60_000,
  pairCodeTtlMs: 5 * 60_000,
  pairCodeRedeemsPerIpPerMinute: 10,
  drainGraceMs: 2_000,
})

export const RELAY_CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  INVALID_DATA: 1007,
  TOO_BIG: 1009,
  MALFORMED: 4400,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  OFFLINE: 4404,
  TIMEOUT: 4408,
  REPLACED: 4409,
  TOO_MANY: 4429,
})

const CLOSE_REASON = {
  [RELAY_CLOSE.PROTOCOL_ERROR]: 'protocol_error',
  [RELAY_CLOSE.INVALID_DATA]: 'invalid_utf8',
  [RELAY_CLOSE.TOO_BIG]: 'too_big',
  [RELAY_CLOSE.MALFORMED]: 'malformed',
  [RELAY_CLOSE.UNAUTHORIZED]: 'unauthorized',
  [RELAY_CLOSE.FORBIDDEN]: 'forbidden',
  [RELAY_CLOSE.OFFLINE]: 'offline',
  [RELAY_CLOSE.TIMEOUT]: 'timeout',
  [RELAY_CLOSE.REPLACED]: 'replaced',
  [RELAY_CLOSE.TOO_MANY]: 'too_many',
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const HOST_ID_RE = /^[a-z2-7]{26}$/
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/
const SHORT_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/
const DEFAULT_TRUSTED_PROXIES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

export function signInText(origin, id, nonce) {
  return `hsocial-relay/1\n${origin}\n${id}\n${nonce}`
}

export function generateRelayAccessKey() {
  return `hrk_${randomBytes(32).toString('base64url')}`
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

function isValidWsCloseCode(code) {
  if (!Number.isInteger(code)) return false
  if (code >= 3000 && code <= 4999) return true
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1011)
}

function truncateUtf8Buffer(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8')
  if (buf.length <= maxBytes) return buf
  let end = maxBytes
  // Back off past any UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multi-byte character
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  // Verify the lead byte at `end - 1` fits completely within `maxBytes`
  if (end > 0) {
    const lead = buf[end - 1]
    const seqLen =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1
    if (end - 1 + seqLen > maxBytes) end--
  }
  return Buffer.from(buf.subarray(0, Math.max(0, end)))
}

function decodeUtf8Strict(buf) {
  return utf8FatalDecoder.decode(buf)
}

class TokenBucket {
  constructor(perSecond, burst) {
    this.rate = perSecond
    this.burst = burst
    this.tokens = burst
    this.at = Date.now()
  }

  take(n = 1) {
    const now = Date.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate)
    this.at = now
    if (this.tokens < n) return false
    this.tokens -= n
    return true
  }
}

// ================================================================ Zero-dependency strict RFC 6455 WebSocket

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = body.length
  let header
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, body])
}

class RelayWebSocket {
  constructor(socket, limits, budget) {
    this.socket = socket
    this.limits = limits
    this.budget = budget
    this.readyState = 1 // 1=OPEN, 2=CLOSING, 3=CLOSED
    this.isAlive = true
    this.buf = Buffer.alloc(0)
    this.bufAccounted = 0
    this.fragOpcode = null
    this.fragChunks = []
    this.fragBytes = 0
    this.fragTimer = null
    this.closeTimer = null
    this.started = false
    this.handlers = { message: [], close: [], error: [] }

    socket.setNoDelay(true)
    socket.pause()
  }

  /** 在所有业务监听器挂载完毕后再开始消费 head 与 socket 流（P1-02）。 */
  start(head) {
    if (this.started || this.readyState === 3) return
    this.started = true
    this.socket.on('data', (chunk) => this._onData(chunk))
    this.socket.on('error', (err) => {
      for (const fn of this.handlers.error) {
        try {
          fn(err)
        } catch {}
      }
      this._finishClose(1006, '')
    })
    this.socket.on('close', () => this._finishClose(1006, ''))
    if (head && head.length > 0) this._onData(head)
    if (this.readyState === 1) this.socket.resume()
  }

  on(event, fn) {
    if (this.handlers[event]) this.handlers[event].push(fn)
    return this
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0
  }

  _updateBudget(nextBytes) {
    const delta = nextBytes - this.bufAccounted
    if (delta > 0 && this.budget.used + delta > this.limits.maxGlobalBufferedBytes) {
      return false
    }
    this.budget.used = Math.max(0, this.budget.used + delta)
    this.bufAccounted = nextBytes
    return true
  }

  _resetFrag() {
    clearTimeout(this.fragTimer)
    this.fragTimer = null
    this.fragOpcode = null
    this.fragChunks = []
    this.fragBytes = 0
    this._updateBudget(this.buf.length)
  }

  sendText(text) {
    if (this.readyState !== 1 || this.socket.destroyed) return
    if (this.bufferedAmount > this.limits.maxBufferedBytes) {
      this.terminate()
      return
    }
    try {
      this.socket.write(encodeWsFrame(0x1, Buffer.from(String(text), 'utf8')))
    } catch {
      this.terminate()
    }
  }

  sendBinary(buf) {
    if (this.readyState !== 1 || this.socket.destroyed) return
    if (this.bufferedAmount > this.limits.maxBufferedBytes) {
      this.terminate()
      return
    }
    try {
      this.socket.write(encodeWsFrame(0x2, buf))
    } catch {
      this.terminate()
    }
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj))
  }

  ping() {
    if (this.readyState !== 1 || this.socket.destroyed) return
    try {
      this.socket.write(encodeWsFrame(0x9, Buffer.alloc(0)))
    } catch {
      this.terminate()
    }
  }

  close(code = 1000, reason = '', peerInitiated = false) {
    if (this.readyState >= 2) return
    this.readyState = 2 // CLOSING
    this._resetFrag()
    const safeCode = isValidWsCloseCode(code) ? code : 1000
    const reasonBuf = truncateUtf8Buffer(String(reason || ''), 120)
    const body = Buffer.allocUnsafe(2 + reasonBuf.length)
    body.writeUInt16BE(safeCode, 0)
    reasonBuf.copy(body, 2)
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.write(encodeWsFrame(0x8, body))
      }
      if (peerInitiated) {
        this.socket.end()
      }
    } catch {}
    clearTimeout(this.closeTimer)
    this.closeTimer = setTimeout(() => {
      try {
        if (!this.socket.destroyed) this.socket.destroy()
      } catch {}
      this._finishClose(safeCode, reasonBuf.toString('utf8'))
    }, peerInitiated ? 150 : 500)
    this.closeTimer.unref?.()
    if (peerInitiated) {
      this._finishClose(safeCode, reasonBuf.toString('utf8'))
    }
  }

  terminate() {
    clearTimeout(this.closeTimer)
    this.closeTimer = null
    this._resetFrag()
    try {
      this.socket.destroy()
    } catch {}
    this._finishClose(1006, '')
  }

  _finishClose(code, reason) {
    if (this.readyState === 3) return
    this.readyState = 3 // CLOSED
    clearTimeout(this.closeTimer)
    this.closeTimer = null
    this._resetFrag()
    this.buf = Buffer.alloc(0)
    this._updateBudget(0)
    for (const fn of this.handlers.close) {
      try {
        fn(code, reason)
      } catch {}
    }
  }

  _emitMessage(data, isBinary) {
    for (const fn of this.handlers.message) {
      try {
        fn(data, isBinary)
      } catch {}
    }
  }

  _onData(chunk) {
    if (this.readyState === 3) return
    const nextTotal = this.buf.length + chunk.length + this.fragBytes
    if (this.buf.length + chunk.length > this.limits.maxMessageBytes * 2 + 1024 || !this._updateBudget(nextTotal)) {
      this.close(RELAY_CLOSE.TOO_BIG, CLOSE_REASON[RELAY_CLOSE.TOO_BIG])
      return
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])

    while (this.readyState <= 2 && this.buf.length >= 2) {
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let off = 2

      if (rsv !== 0 || !masked) {
        this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
        return
      }
      if (payloadLen === 126) {
        if (this.buf.length < off + 2) return
        payloadLen = this.buf.readUInt16BE(off)
        if (payloadLen < 126) {
          this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
          return
        }
        off += 2
      } else if (payloadLen === 127) {
        if (this.buf.length < off + 8) return
        const big = this.buf.readBigUInt64BE(off)
        if (big <= 0xffffn || (big & (1n << 63n)) !== 0n) {
          this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
          return
        }
        if (big > BigInt(this.limits.maxMessageBytes)) {
          this.close(RELAY_CLOSE.TOO_BIG, CLOSE_REASON[RELAY_CLOSE.TOO_BIG])
          return
        }
        payloadLen = Number(big)
        off += 8
      }

      if (payloadLen > this.limits.maxMessageBytes) {
        this.close(RELAY_CLOSE.TOO_BIG, CLOSE_REASON[RELAY_CLOSE.TOO_BIG])
        return
      }
      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
        return
      }

      const frameSize = off + 4 + payloadLen
      if (this.buf.length < frameSize) return

      const mask = this.buf.subarray(off, off + 4)
      const payload = Buffer.allocUnsafe(payloadLen)
      const start = off + 4
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = this.buf[start + i] ^ mask[i & 3]
      }
      this.buf = this.buf.subarray(frameSize)
      this._updateBudget(this.buf.length + this.fragBytes)
      this.isAlive = true

      if (opcode === 0x8) {
        if (payload.length === 1) {
          this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR], true)
          return
        }
        let code = 1000
        let reason = ''
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0)
          if (!isValidWsCloseCode(code)) {
            this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR], true)
            return
          }
          if (payload.length > 2) {
            try {
              reason = decodeUtf8Strict(payload.subarray(2))
            } catch {
              this.close(RELAY_CLOSE.INVALID_DATA, CLOSE_REASON[RELAY_CLOSE.INVALID_DATA], true)
              return
            }
          }
        }
        if (this.readyState === 2) {
          try {
            this.socket.end()
          } catch {}
          this._finishClose(code, reason)
          return
        }
        this.close(code, reason, true)
        return
      }
      if (this.readyState !== 1) return

      if (opcode === 0x9) {
        try {
          if (!this.socket.destroyed && this.socket.writable) {
            this.socket.write(encodeWsFrame(0x0a, payload))
          }
        } catch {
          this.terminate()
        }
        continue
      }
      if (opcode === 0x0a) {
        continue
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
          return
        }
        if (fin) {
          if (opcode === 0x2) {
            this._emitMessage(payload, true)
          } else {
            let text
            try {
              text = decodeUtf8Strict(payload)
            } catch {
              this.close(RELAY_CLOSE.INVALID_DATA, CLOSE_REASON[RELAY_CLOSE.INVALID_DATA])
              return
            }
            this._emitMessage(text, false)
          }
        } else {
          this.fragOpcode = opcode
          this.fragChunks = [payload]
          this.fragBytes = payload.length
          if (!this._updateBudget(this.buf.length + this.fragBytes)) {
            this.close(RELAY_CLOSE.TOO_BIG, CLOSE_REASON[RELAY_CLOSE.TOO_BIG])
            return
          }
          this.fragTimer = setTimeout(() => {
            this.close(RELAY_CLOSE.TIMEOUT, CLOSE_REASON[RELAY_CLOSE.TIMEOUT])
          }, this.limits.fragmentTimeoutMs)
          this.fragTimer.unref?.()
        }
      } else if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
          return
        }
        if (
          this.fragChunks.length >= this.limits.maxFragmentsPerMessage ||
          this.fragBytes + payload.length > this.limits.maxMessageBytes
        ) {
          this.close(RELAY_CLOSE.TOO_BIG, CLOSE_REASON[RELAY_CLOSE.TOO_BIG])
          return
        }
        this.fragBytes += payload.length
        this.fragChunks.push(payload)
        if (!this._updateBudget(this.buf.length + this.fragBytes)) {
          this.close(RELAY_CLOSE.TOO_BIG, CLOSE_REASON[RELAY_CLOSE.TOO_BIG])
          return
        }
        if (fin) {
          const full = Buffer.concat(this.fragChunks)
          const isBinary = this.fragOpcode === 0x2
          this._resetFrag()
          if (isBinary) {
            this._emitMessage(full, true)
          } else {
            let text
            try {
              text = decodeUtf8Strict(full)
            } catch {
              this.close(RELAY_CLOSE.INVALID_DATA, CLOSE_REASON[RELAY_CLOSE.INVALID_DATA])
              return
            }
            this._emitMessage(text, false)
          }
        }
      } else {
        this.close(RELAY_CLOSE.PROTOCOL_ERROR, CLOSE_REASON[RELAY_CLOSE.PROTOCOL_ERROR])
        return
      }
    }
  }
}

export function upgradeWebSocket(req, socket, limits = { ...DEFAULT_RELAY_LIMITS, maxMessageBytes: 1024 * 1024, maxBufferedBytes: 64 * 1024 * 1024 }, budget = { used: 0 }) {
  const key = req.headers['sec-websocket-key']
  const version = String(req.headers['sec-websocket-version'] || '').trim()
  const upgrade = String(req.headers.upgrade || '').toLowerCase()
  const keyBytes = typeof key === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(key.trim()) ? Buffer.from(key.trim(), 'base64') : null
  if (req.method !== 'GET' || upgrade !== 'websocket' || version !== '13' || !keyBytes || keyBytes.length !== 16) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = createHash('sha1').update(`${key.trim()}${WS_GUID}`).digest('base64')
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  return new RelayWebSocket(socket, limits, budget)
}

// ================================================================ Relay Protocol 1 Server

/**
 * 创建 hsocial 零知识中继（协议 1）。
 * - 主机控制 socket:  WS /v1/hosts/<id>
 * - 设备接入 socket:  WS /v1/hosts/<id>/connect
 * - 主机接受 socket:  WS /v1/hosts/<id>/accept/<token>
 * - HTTP 端点:        GET /v1, GET /v1/ping, GET /healthz, POST /v1/pair-codes/redeem
 */
const RELAY_ACCESS_KEY_RE = /^hrk_[A-Za-z0-9_-]{43}$/

function parseRelayAccessKeyOption(raw, { required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) throw new Error('Invalid relay accessKey: expected hrk_<43 base64url> string (call disableAccessKey() to disable)')
    return null
  }
  if (typeof raw !== 'string') {
    throw new Error('Invalid relay accessKey: expected string in hrk_<43 base64url> format')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    // P2-02 -> P1: Never silently treat explicit empty/whitespace accessKey as "open relay".
    throw new Error('Invalid relay accessKey: blank/whitespace value is not allowed (omit option or call disableAccessKey() to disable)')
  }
  if (!RELAY_ACCESS_KEY_RE.test(trimmed)) {
    throw new Error('Invalid relay accessKey format: expected hrk_ followed by 43 base64url characters')
  }
  return trimmed
}

function parseRelayOriginOption(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw new Error('Invalid relay origin URL (expected http(s)://host[:port])')
  }
  try {
    return relayOrigin(raw.trim())
  } catch {
    // P2-04: Never echo raw invalid URL strings (may contain #key= credentials) to stderr/logs!
    throw new Error('Invalid relay origin URL (expected http(s)://host[:port])')
  }
}

function parseRelayAllowedHostsOption(raw) {
  if (raw === undefined || raw === null) return null
  let rawList
  if (raw instanceof Set) {
    rawList = [...raw]
  } else if (Array.isArray(raw)) {
    rawList = raw
  } else if (typeof raw === 'string') {
    rawList = raw.split(/[\s,]+/).filter(Boolean)
  } else {
    throw new Error('Invalid relay allowedHosts configuration: expected non-empty array, Set, or string')
  }
  if (rawList.length === 0) {
    throw new Error('Invalid relay allowedHosts configuration: allowlist cannot be empty when configured')
  }
  const set = new Set()
  for (const item of rawList) {
    if (typeof item !== 'string') {
      throw new Error('Invalid relay allowed hostId: expected base32 string')
    }
    const id = item.trim().toLowerCase()
    if (!HOST_ID_RE.test(id)) {
      throw new Error('Invalid relay allowed hostId: expected 26-char lowercase base32 hostId')
    }
    set.add(id)
  }
  return set
}

export function createRelayServer(options = {}) {
  const limits = { ...DEFAULT_RELAY_LIMITS, ...(options.limits || {}) }
  let accessKey = parseRelayAccessKeyOption(options.accessKey)
  const configuredOrigin = parseRelayOriginOption(options.origin)
  const trustProxy = Boolean(options.trustProxy)
  const trustedProxies = new Set(
    Array.isArray(options.trustedProxies) && options.trustedProxies.length > 0
      ? options.trustedProxies.map((s) => String(s).trim())
      : [...DEFAULT_TRUSTED_PROXIES],
  )
  const allowedHostSet = parseRelayAllowedHostsOption(options.allowedHosts)
  const log = options.log || (() => {})

  /** hostId -> { id, ws, authGeneration, devices: Set<RelayWebSocket>, tunnels: Set<object>, waiting: Map<token, object> } */
  const hosts = new Map()
  /** 未完成 sign-in 的主机控制连接，密钥轮换时同步关闭以阻断旧轮次挑战复用 */
  const pendingHostControls = new Set()
  /** 全局活跃双端数据隧道（独立于控制连接断开或被顶号替换，确保密钥轮换 100% 切断，P1-09） */
  const activeTunnels = new Set()
  /** 全局等待主机 accept 的设备连接 */
  const allWaiting = new Set()
  const activeDevices = new Set()
  /** shortCode -> { link, expiresAt, hostId } */
  const pairCodes = new Map()
  /** ip -> { count, lastActive, connectBucket, redeemBucket } */
  const ipState = new Map()
  const allSockets = new Set()
  const globalBudget = { used: 0 }
  let authGeneration = 0
  let draining = false

  function isTrustedUpstream(req) {
    if (!trustProxy) return false
    const remote = String(req.socket?.remoteAddress || '')
    return trustedProxies.has(remote)
  }

  function clientIp(req) {
    if (isTrustedUpstream(req)) {
      const cf = req.headers['cf-connecting-ip']
      if (typeof cf === 'string' && cf.trim()) return cf.trim().slice(0, 64)
      const xff = req.headers['x-forwarded-for']
      if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().slice(0, 64)
      const real = req.headers['x-real-ip']
      if (typeof real === 'string' && real.trim()) return real.trim().slice(0, 64)
    }
    return String(req.socket?.remoteAddress || 'unknown')
  }

  function sweepIpState() {
    const now = Date.now()
    for (const [ip, entry] of ipState.entries()) {
      if (entry.count === 0 && now - entry.lastActive > limits.ipStateTtlMs) {
        ipState.delete(ip)
      }
    }
    if (ipState.size > limits.maxIpEntries) {
      for (const [ip, entry] of ipState.entries()) {
        if (entry.count === 0) ipState.delete(ip)
        if (ipState.size <= limits.maxIpEntries) break
      }
    }
  }

  function getIpEntry(ip) {
    let entry = ipState.get(ip)
    if (!entry) {
      if (ipState.size >= limits.maxIpEntries) sweepIpState()
      entry = {
        count: 0,
        lastActive: Date.now(),
        connectBucket: new TokenBucket(limits.newConnectionsPerIpPerMinute / 60, limits.newConnectionsPerIpPerMinute),
        redeemBucket: new TokenBucket(limits.pairCodeRedeemsPerIpPerMinute / 60, limits.pairCodeRedeemsPerIpPerMinute),
      }
      ipState.set(ip, entry)
    } else {
      entry.lastActive = Date.now()
    }
    return entry
  }

  function requestOrigin(req) {
    if (configuredOrigin) return configuredOrigin
    const trusted = isTrustedUpstream(req)
    const proto =
      trusted && req.headers['x-forwarded-proto']
        ? String(req.headers['x-forwarded-proto']).split(',')[0].trim().toLowerCase()
        : 'http'
    const hostHeader =
      trusted && req.headers['x-forwarded-host']
        ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
        : String(req.headers.host || '127.0.0.1')
    try {
      return relayOrigin(`${proto === 'https' ? 'https' : 'http'}://${hostHeader}`)
    } catch {
      return 'http://127.0.0.1'
    }
  }

  function sweepExpiredPairCodes() {
    const now = Date.now()
    for (const [code, entry] of pairCodes.entries()) {
      if (entry.expiresAt <= now) pairCodes.delete(code)
    }
  }

  function clearHostPairCodes(hostId) {
    for (const [code, entry] of pairCodes.entries()) {
      if (entry.hostId === hostId) pairCodes.delete(code)
    }
  }

  function trackWs(ws, ip) {
    const entry = getIpEntry(ip)
    entry.count++
    allSockets.add(ws)
    ws.on('close', () => {
      allSockets.delete(ws)
      entry.count = Math.max(0, entry.count - 1)
      entry.lastActive = Date.now()
    })
  }

  function handleHostControl(ws, id, origin) {
    const nonce = randomBytes(32).toString('base64url')
    const challengeGen = authGeneration
    let authed = false
    let hostRecord = null
    pendingHostControls.add(ws)

    const signInTimer = setTimeout(() => {
      if (!authed) ws.close(RELAY_CLOSE.TIMEOUT, CLOSE_REASON[RELAY_CLOSE.TIMEOUT])
    }, limits.signInTimeoutMs)
    signInTimer.unref?.()

    ws.sendJson({ type: 'challenge', nonce })

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
        return
      }
      if (data === 'ping') return ws.sendText('pong')
      if (data === 'pong') return
      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
        return
      }
      if (!authed) {
        if (msg?.type !== 'sign-in') {
          ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
          return
        }
        clearTimeout(signInTimer)
        if (challengeGen !== authGeneration) {
          ws.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
          return
        }
        if (accessKey && !safeEqual(msg.token, accessKey)) {
          ws.close(RELAY_CLOSE.UNAUTHORIZED, CLOSE_REASON[RELAY_CLOSE.UNAUTHORIZED])
          return
        }
        if (allowedHostSet && !allowedHostSet.has(id)) {
          ws.close(RELAY_CLOSE.FORBIDDEN, CLOSE_REASON[RELAY_CLOSE.FORBIDDEN])
          return
        }
        try {
          const pubRaw = Buffer.from(String(msg.publicKey || ''), 'base64url')
          const sigRaw = Buffer.from(String(msg.signature || ''), 'base64url')
          if (pubRaw.length !== 32 || sigRaw.length !== 64) {
            ws.close(RELAY_CLOSE.FORBIDDEN, CLOSE_REASON[RELAY_CLOSE.FORBIDDEN])
            return
          }
          if (relayHostId(pubRaw) !== id) {
            ws.close(RELAY_CLOSE.FORBIDDEN, CLOSE_REASON[RELAY_CLOSE.FORBIDDEN])
            return
          }
          const pubKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: String(msg.publicKey) }, format: 'jwk' })
          const expectedText = signInText(origin, id, nonce)
          const ok = verify(null, Buffer.from(expectedText, 'utf8'), pubKey, sigRaw)
          if (!ok) {
            ws.close(RELAY_CLOSE.FORBIDDEN, CLOSE_REASON[RELAY_CLOSE.FORBIDDEN])
            return
          }
        } catch {
          ws.close(RELAY_CLOSE.FORBIDDEN, CLOSE_REASON[RELAY_CLOSE.FORBIDDEN])
          return
        }

        const existing = hosts.get(id)
        if (existing) {
          for (const [, waiter] of existing.waiting) {
            clearTimeout(waiter.timer)
            allWaiting.delete(waiter)
            waiter.device.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
          }
          existing.waiting.clear()
          existing.ws.sendJson({ type: 'replaced' })
          existing.ws.close(RELAY_CLOSE.REPLACED, CLOSE_REASON[RELAY_CLOSE.REPLACED])
        } else if (hosts.size >= limits.maxHosts) {
          ws.close(RELAY_CLOSE.TOO_MANY, CLOSE_REASON[RELAY_CLOSE.TOO_MANY])
          return
        }

        authed = true
        pendingHostControls.delete(ws)
        hostRecord = {
          id,
          ws,
          authGeneration,
          ticketExpiresAt: ws._ticketExpiresAt || null,
          devices: new Set(),
          tunnels: new Set(),
          waiting: new Map(),
        }
        hosts.set(id, hostRecord)
        ws.sendJson({ type: 'ready' })
        log('relay host online', { id })
        return
      }

      // P2-12: Enforce live host ownership, authGeneration, and ticket TTL on every authenticated control message.
      if (
        hosts.get(id) !== hostRecord ||
        hostRecord.authGeneration !== authGeneration ||
        (hostRecord.ticketExpiresAt && Date.now() >= hostRecord.ticketExpiresAt)
      ) {
        ws.close(RELAY_CLOSE.UNAUTHORIZED, hostRecord.ticketExpiresAt && Date.now() >= hostRecord.ticketExpiresAt ? 'ticket_expired' : 'key_rotated')
        return
      }

      switch (msg?.type) {
        case 'pair-code': {
          const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
          const link = String(msg.link || '').trim()
          const pairingId = typeof msg.pairingId === 'string' && msg.pairingId.length <= 128 ? msg.pairingId : undefined
          if (!SHORT_CODE_RE.test(code) || !link.startsWith('hsocial://pair#') || link.length > 2048) {
            ws.sendJson({ type: 'pair-code-ack', ok: false, code, ...(pairingId ? { pairingId } : {}), reason: 'invalid' })
            return
          }
          sweepExpiredPairCodes()
          const existingCode = pairCodes.get(code)
          if (existingCode && existingCode.hostId !== id && existingCode.expiresAt > Date.now()) {
            ws.sendJson({ type: 'pair-code-ack', ok: false, code, ...(pairingId ? { pairingId } : {}), reason: 'collision' })
            return
          }
          clearHostPairCodes(id)
          if (pairCodes.size >= limits.maxPairCodes) {
            ws.sendJson({ type: 'pair-code-ack', ok: false, code, ...(pairingId ? { pairingId } : {}), reason: 'capacity' })
            return
          }
          const now = Date.now()
          const maxExp = now + limits.pairCodeTtlMs
          const reqExp = typeof msg.expiresAt === 'number' && Number.isFinite(msg.expiresAt) ? msg.expiresAt : maxExp
          const expiresAt = Math.min(maxExp, Math.max(now + 1000, reqExp))
          pairCodes.set(code, { link, expiresAt, hostId: id })
          ws.sendJson({ type: 'pair-code-ack', ok: true, code, ...(pairingId ? { pairingId } : {}), expiresAt })
          break
        }
        case 'pair-code-clear':
          clearHostPairCodes(id)
          break
        case 'profile':
          break
        default:
          break
      }
    })

    ws.on('close', () => {
      clearTimeout(signInTimer)
      pendingHostControls.delete(ws)
      if (!hostRecord) return
      if (hosts.get(id) === hostRecord) {
        hosts.delete(id)
        clearHostPairCodes(id)
        for (const [, waiter] of hostRecord.waiting) {
          clearTimeout(waiter.timer)
          allWaiting.delete(waiter)
          waiter.device.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
        }
        hostRecord.waiting.clear()
        log('relay host offline', { id })
      }
    })
  }

  function terminateTunnel(tunnel, code, reason) {
    if (!tunnel || tunnel.closed) return
    tunnel.closed = true
    clearTimeout(tunnel.firstReplyTimer)
    tunnel.firstReplyTimer = null
    tunnel.host?.tunnels?.delete(tunnel)
    activeTunnels.delete(tunnel)
    tunnel.host?.devices?.delete(tunnel.device)
    activeDevices.delete(tunnel.device)
    if (tunnel.device.readyState === 1) tunnel.device.close(code, reason)
    if (tunnel.accept.readyState === 1) tunnel.accept.close(code, reason)
  }

  function handleDeviceConnect(ws, id) {
    let stage = 'connect'
    let peerWs = null
    let hostRecord = null
    let token = null
    let firstReplyTimer = null
    let tunnelEntry = null
    let waiterEntry = null

    const connectTimer = setTimeout(() => {
      if (stage === 'connect') ws.close(RELAY_CLOSE.TIMEOUT, CLOSE_REASON[RELAY_CLOSE.TIMEOUT])
    }, limits.connectTimeoutMs)
    connectTimer.unref?.()

    ws.on('message', (data, isBinary) => {
      if (stage === 'bridged') {
        if (!isBinary) {
          if (data === 'ping') return ws.sendText('pong')
          if (data === 'pong') return
          return
        }
        // P1-09 / P1-01: Enforce live authorization generation AND immutable ticket expiry on every forwarded frame!
        if (!tunnelEntry || tunnelEntry.authGeneration !== authGeneration) {
          terminateTunnel(tunnelEntry, RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
          if (!tunnelEntry) {
            ws.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
            if (peerWs && peerWs.readyState === 1) peerWs.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
          }
          return
        }
        if (tunnelEntry.ticketExpiresAt && Date.now() >= tunnelEntry.ticketExpiresAt) {
          terminateTunnel(tunnelEntry, RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
          return
        }
        if (peerWs && peerWs.readyState === 1) peerWs.sendBinary(data)
        return
      }
      if (isBinary) {
        ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
        return
      }
      if (data === 'ping') return ws.sendText('pong')
      if (data === 'pong') return
      if (stage !== 'connect') return

      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
        return
      }
      if (msg?.type !== 'connect') {
        ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
        return
      }
      clearTimeout(connectTimer)

      const host = hosts.get(id)
      if (!host || host.ws.readyState !== 1) {
        ws.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
        return
      }
      if (host.ticketExpiresAt && Date.now() >= host.ticketExpiresAt) {
        host.ws.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
        ws.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
        return
      }
      if (host.devices.size + host.waiting.size >= limits.deviceSlotsPerHost) {
        ws.close(RELAY_CLOSE.TOO_MANY, CLOSE_REASON[RELAY_CLOSE.TOO_MANY])
        return
      }

      stage = 'waiting'
      hostRecord = host
      token = randomBytes(32).toString('base64url')
      const waitTimer = setTimeout(() => {
        if (host.waiting.delete(token)) {
          if (waiterEntry) allWaiting.delete(waiterEntry)
          ws.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
        }
      }, limits.acceptTimeoutMs)
      waitTimer.unref?.()

      waiterEntry = {
        device: ws,
        timer: waitTimer,
        host,
        token,
        ticketExpiresAt: host.ticketExpiresAt || null,
        bridge: (acceptWs) => {
          clearTimeout(waitTimer)
          allWaiting.delete(waiterEntry)
          if (host.authGeneration !== authGeneration || hosts.get(id) !== host) {
            ws.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
            acceptWs.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
            return
          }
          const effectiveTicketExp = waiterEntry.ticketExpiresAt || host.ticketExpiresAt || null
          if (effectiveTicketExp && Date.now() >= effectiveTicketExp) {
            host.ws.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
            ws.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
            acceptWs.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
            return
          }
          stage = 'bridged'
          peerWs = acceptWs
          tunnelEntry = {
            device: ws,
            accept: acceptWs,
            host,
            authGeneration: host.authGeneration,
            hostId: id,
            ticketExpiresAt: effectiveTicketExp,
            firstReplyTimer: null,
            closed: false,
          }
          host.devices.add(ws)
          host.tunnels.add(tunnelEntry)
          activeTunnels.add(tunnelEntry)
          activeDevices.add(ws)
          ws.sendJson({ type: 'joined' })
          firstReplyTimer = setTimeout(() => {
            terminateTunnel(tunnelEntry, RELAY_CLOSE.TIMEOUT, CLOSE_REASON[RELAY_CLOSE.TIMEOUT])
          }, limits.firstReplyTimeoutMs)
          firstReplyTimer.unref?.()
          tunnelEntry.firstReplyTimer = firstReplyTimer
          acceptWs.on('message', (acceptData, acceptBinary) => {
            if (!acceptBinary) {
              if (acceptData === 'ping') return acceptWs.sendText('pong')
              return
            }
            if (!tunnelEntry || tunnelEntry.authGeneration !== authGeneration) {
              terminateTunnel(tunnelEntry, RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
              return
            }
            if (tunnelEntry.ticketExpiresAt && Date.now() >= tunnelEntry.ticketExpiresAt) {
              terminateTunnel(tunnelEntry, RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
              return
            }
            if (firstReplyTimer) {
              clearTimeout(firstReplyTimer)
              firstReplyTimer = null
              tunnelEntry.firstReplyTimer = null
            }
            if (ws.readyState === 1) ws.sendBinary(acceptData)
          })
          acceptWs.on('close', (code, reason) => {
            clearTimeout(firstReplyTimer)
            firstReplyTimer = null
            if (tunnelEntry) {
              tunnelEntry.closed = true
              tunnelEntry.firstReplyTimer = null
              host.tunnels.delete(tunnelEntry)
              activeTunnels.delete(tunnelEntry)
              host.devices.delete(ws)
              activeDevices.delete(ws)
            }
            if (ws.readyState === 1) ws.close(code === 1006 ? RELAY_CLOSE.NORMAL : code, reason)
          })
        },
      }
      allWaiting.add(waiterEntry)
      host.waiting.set(token, waiterEntry)
      host.ws.sendJson({ type: 'incoming', token })
    })

    ws.on('close', (code, reason) => {
      clearTimeout(connectTimer)
      clearTimeout(firstReplyTimer)
      if (waiterEntry) allWaiting.delete(waiterEntry)
      if (tunnelEntry) activeTunnels.delete(tunnelEntry)
      if (hostRecord) {
        if (token) {
          const waiter = hostRecord.waiting.get(token)
          if (waiter && waiter.device === ws) {
            clearTimeout(waiter.timer)
            hostRecord.waiting.delete(token)
          }
        }
        hostRecord.devices.delete(ws)
        if (tunnelEntry) hostRecord.tunnels.delete(tunnelEntry)
      }
      activeDevices.delete(ws)
      if (peerWs && peerWs.readyState === 1) {
        peerWs.close(code === 1006 ? RELAY_CLOSE.NORMAL : code, reason)
      }
    })
  }

  function handleHostAccept(ws, id, token) {
    const host = hosts.get(id)
    if (!host) {
      ws.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
      return
    }
    const waiter = host.waiting.get(token)
    if (!waiter) {
      ws.close(RELAY_CLOSE.OFFLINE, CLOSE_REASON[RELAY_CLOSE.OFFLINE])
      return
    }
    host.waiting.delete(token)
    waiter.bridge(ws)
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      res.writeHead(400).end()
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      const features = [
        'drain',
        'pair-codes',
        ...(accessKey ? ['access-key'] : []),
        ...(allowedHostSet ? ['host-allowlist'] : []),
      ]
      res.end(JSON.stringify({ relay: 'hsocial', protocol: 1, features, version: RELAY_VERSION }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/ping') {
      res.writeHead(204).end()
      return
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(draining ? 503 : 200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: !draining, hosts: hosts.size, devices: activeDevices.size }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/pair-codes/redeem') {
      const ip = clientIp(req)
      const entry = getIpEntry(ip)
      if (!entry.redeemBucket.take(1)) {
        res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'rate_limited' }))
        return
      }
      const chunks = []
      let bytes = 0
      try {
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 4096) {
            res.writeHead(413).end()
            return
          }
          chunks.push(chunk)
        }
      } catch {
        res.destroy()
        return
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'invalid_json' }))
        return
      }
      const code = String(body?.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
      if (!SHORT_CODE_RE.test(code)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'invalid_code' }))
        return
      }
      sweepExpiredPairCodes()
      const found = pairCodes.get(code)
      if (!found || found.expiresAt <= Date.now()) {
        pairCodes.delete(code)
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      pairCodes.delete(code)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ link: found.link }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  server.on('upgrade', (req, socket, head) => {
    if (draining) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const ip = clientIp(req)
    const entry = getIpEntry(ip)
    if (entry.count >= limits.maxConnectionsPerIp || !entry.connectBucket.take(1)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'v1' || parts[1] !== 'hosts' || !HOST_ID_RE.test(parts[2] || '')) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const hostId = parts[2]
    const ws = upgradeWebSocket(req, socket, limits, globalBudget)
    if (!ws) return
    // P1-02: 先完成统计登记与路由监听器挂载，再开始消费 head 字节
    trackWs(ws, ip)
    if (parts.length === 3) {
      handleHostControl(ws, hostId, requestOrigin(req))
    } else if (parts.length === 4 && parts[3] === 'connect') {
      handleDeviceConnect(ws, hostId)
    } else if (parts.length === 5 && parts[3] === 'accept' && TOKEN_RE.test(parts[4] || '')) {
      handleHostAccept(ws, hostId, parts[4])
    } else {
      ws.close(RELAY_CLOSE.MALFORMED, CLOSE_REASON[RELAY_CLOSE.MALFORMED])
      return
    }
    ws.start(head)
  })

  const heartbeat = setInterval(() => {
    const now = Date.now()
    // P1-01: Sweep hosts, waiting devices, AND detached global activeTunnels on ticket expiry!
    for (const host of [...hosts.values()]) {
      if (host.ticketExpiresAt && now >= host.ticketExpiresAt) {
        for (const [, waiter] of [...host.waiting]) {
          clearTimeout(waiter.timer)
          host.waiting.delete(waiter.token)
          allWaiting.delete(waiter)
          waiter.device.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
        }
        host.ws.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
      }
    }
    for (const waiter of [...allWaiting]) {
      if (waiter.ticketExpiresAt && now >= waiter.ticketExpiresAt) {
        clearTimeout(waiter.timer)
        waiter.host?.waiting?.delete(waiter.token)
        allWaiting.delete(waiter)
        waiter.device.close(RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
      }
    }
    for (const t of [...activeTunnels]) {
      if (t.ticketExpiresAt && now >= t.ticketExpiresAt) {
        terminateTunnel(t, RELAY_CLOSE.UNAUTHORIZED, 'ticket_expired')
      }
    }
    for (const ws of [...allSockets]) {
      if (!ws.isAlive) {
        ws.terminate()
        continue
      }
      ws.isAlive = false
      ws.ping()
    }
    sweepExpiredPairCodes()
    sweepIpState()
  }, limits.heartbeatMs)
  heartbeat.unref?.()

  function rotateAuthState(nextKeyOrNull) {
    authGeneration++
    accessKey = nextKeyOrNull
    pairCodes.clear()
    const pendingControls = [...pendingHostControls]
    pendingHostControls.clear()
    const waitingSnapshot = [...allWaiting]
    allWaiting.clear()
    const tunnelsSnapshot = [...activeTunnels]
    activeTunnels.clear()
    const activeHosts = [...hosts.values()]
    hosts.clear()
    for (const ws of pendingControls) {
      ws.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
    }
    for (const waiter of waitingSnapshot) {
      clearTimeout(waiter.timer)
      waiter.host?.waiting?.delete(waiter.token)
      waiter.device.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
    }
    // P1-09: Close BOTH ends of EVERY established tunnel globally (even if host control disconnected or was replaced!).
    for (const tunnel of tunnelsSnapshot) {
      activeDevices.delete(tunnel.device)
      tunnel.device.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
      tunnel.accept.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
    }
    for (const host of activeHosts) {
      host.waiting.clear()
      host.tunnels.clear()
      for (const dev of [...host.devices]) {
        activeDevices.delete(dev)
        dev.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
      }
      host.devices.clear()
      host.ws.close(RELAY_CLOSE.UNAUTHORIZED, 'key_rotated')
    }
  }

  return {
    server,
    setAccessKey: (nextKey) => {
      // P1-09 / P2-02: Strictly require valid hrk_<43> string (use disableAccessKey() to explicitly disable auth).
      const normalized = parseRelayAccessKeyOption(nextKey, { required: true })
      rotateAuthState(normalized)
    },
    disableAccessKey: () => {
      rotateAuthState(null)
    },
    stats: () => ({
      hosts: hosts.size,
      devices: activeDevices.size,
      pairCodes: pairCodes.size,
      bufferedBytes: globalBudget.used,
      draining,
      accessKeyRequired: Boolean(accessKey),
      allowedHostsCount: allowedHostSet ? allowedHostSet.size : 0,
    }),
    listen: (port = 18640, host = '127.0.0.1') =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          const addr = server.address()
          resolve({ port: typeof addr === 'object' && addr ? addr.port : port, host })
        })
      }),
    close: async () => {
      draining = true
      clearInterval(heartbeat)
      for (const host of hosts.values()) {
        host.ws.sendJson({ type: 'drain' })
      }
      for (const ws of [...allSockets]) {
        ws.close(RELAY_CLOSE.GOING_AWAY, 'shutdown')
      }
      if (allSockets.size > 0 && limits.drainGraceMs > 0) {
        await Promise.race([
          new Promise((resolve) => {
            const check = setInterval(() => {
              if (allSockets.size === 0) {
                clearInterval(check)
                resolve()
              }
            }, 30)
            check.unref?.()
          }),
          new Promise((resolve) => setTimeout(resolve, Math.min(limits.drainGraceMs, 1000)).unref?.()),
        ])
      }
      for (const ws of [...allSockets]) {
        ws.terminate()
      }
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

export async function runRelayServerCli(argv = process.argv) {
  const arg = (flag, envKey, fallback = '') => {
    const idx = argv.indexOf(flag)
    if (idx >= 0 && argv[idx + 1] !== undefined) return argv[idx + 1]
    return envKey && process.env[envKey] ? process.env[envKey] : fallback
  }
  const portRaw = arg('--port', 'PORT', '18640')
  const port = portRaw === '0' ? 0 : (Number(portRaw) || 18640)
  const host = arg('--host', 'RELAY_HOST', '127.0.0.1')
  const rawOrigin = arg('--origin', 'RELAY_PUBLIC_ORIGIN', '')
  const origin = rawOrigin ? parseRelayOriginOption(rawOrigin) : undefined
  const hasAccessKeyFlag = argv.includes('--access-key')
  const hasAccessKeyEnv = Object.hasOwn(process.env, 'RELAY_ACCESS_KEY')
  // P2-02 -> P1: Preserve explicit empty/whitespace flag OR env credentials so parseRelayAccessKeyOption rejects them
  // instead of silently opening an unauthenticated listener when RELAY_ACCESS_KEY="" is configured!
  let accessKey = null
  if (hasAccessKeyFlag) {
    const idx = argv.indexOf('--access-key')
    accessKey = idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : ''
  } else if (hasAccessKeyEnv) {
    accessKey = process.env.RELAY_ACCESS_KEY
  }
  const hasAllowedHostsFlag = argv.includes('--allowed-hosts')
  // P2-02: Do not let an empty primary env alias suppress a configured fallback env var!
  const primaryAllowedEnv = process.env.RELAY_ALLOWED_HOSTS
  const fallbackAllowedEnv = process.env.HSOCIAL_RELAY_ALLOWED_HOSTS
  const allowedHostsEnv = primaryAllowedEnv !== undefined && primaryAllowedEnv !== '' ? primaryAllowedEnv : fallbackAllowedEnv
  const allowedHosts = hasAllowedHostsFlag
    ? arg('--allowed-hosts', '', '')
    : allowedHostsEnv !== undefined && allowedHostsEnv !== ''
      ? allowedHostsEnv
      : undefined
  const trustProxy = argv.includes('--trust-proxy') || process.env.RELAY_TRUST_PROXY === '1'
  const trustedProxiesRaw = arg('--trusted-proxies', 'RELAY_TRUSTED_PROXIES', '')
  const trustedProxies = trustedProxiesRaw ? trustedProxiesRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined

  const relay = createRelayServer({
    origin,
    accessKey,
    allowedHosts,
    trustProxy,
    trustedProxies,
    log: (msg, meta) => console.error(`[hsocial-relay] ${msg}`, meta ? JSON.stringify(meta) : ''),
  })
  const bound = await relay.listen(port, host)
  const relayStats = relay.stats()
  console.log(
    JSON.stringify({
      ok: true,
      service: 'hsocial-relay',
      version: RELAY_VERSION,
      listen: `${bound.host}:${bound.port}`,
      origin: origin || `http://${bound.host}:${bound.port}`,
      trustProxy,
      accessKeyRequired: relayStats.accessKeyRequired,
      allowedHostsCount: relayStats.allowedHostsCount,
    }),
  )
  const shutdown = async () => {
    await relay.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return { relay, bound }
}

// Standalone CLI execution: `node desktop/bridge/relay-server.mjs [--port 18640] [--host 127.0.0.1] [--origin https://relay.example.com] [--access-key hrk_...] [--trust-proxy]`
// Bundled into another program, import.meta.url is that program's file, so the name is checked too.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[1].endsWith('relay-server.mjs')) {
  await runRelayServerCli(process.argv)
}
