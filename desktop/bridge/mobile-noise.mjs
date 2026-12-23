// Noise Protocol Framework (rev 34) — IK / IKpsk1 with 25519 + ChaChaPoly + SHA256.
// hsocial 手机端端到端加密通道的握手与传输层，按标准实现，可用公开测试向量校验。
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
} from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const PROLOGUE = Buffer.from('hsocial-channel/1')
export const PAIR_CODE_LABEL = 'hsocial-pair-code/1'
export const MESH_SEAL_LABEL = 'hsocial-mesh-seal/1'
export const MESH_SAS_LABEL = 'hsocial-mesh-sas/1'
const DHLEN = 32
const HASHLEN = 32
const MAX_NONCE = 0xffffffffffffffffn
const EMPTY = Buffer.alloc(0)

// ---------------------------------------------------------------- primitives

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

export function x25519FromPrivate(raw) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, Buffer.from(raw)]), format: 'der', type: 'pkcs8' })
  const pub = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url')
  return { privateKey, publicKey: pub, raw: Buffer.from(raw) }
}

export function generateX25519() {
  const { privateKey } = generateKeyPairSync('x25519')
  const jwk = privateKey.export({ format: 'jwk' })
  return { privateKey, publicKey: Buffer.from(jwk.x, 'base64url'), raw: Buffer.from(jwk.d, 'base64url') }
}

function dh(keyPair, publicRaw) {
  const out = diffieHellman({
    privateKey: keyPair.privateKey,
    publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(publicRaw).toString('base64url') }, format: 'jwk' }),
  })
  if (out.every((b) => b === 0)) throw new Error('noise: invalid DH output')
  return out
}

const sha256 = (...parts) => {
  const h = createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest()
}
const hmac = (key, ...parts) => {
  const h = createHmac('sha256', key)
  for (const p of parts) h.update(p)
  return h.digest()
}

function hkdf(ck, ikm, n) {
  const temp = hmac(ck, ikm)
  const o1 = hmac(temp, Buffer.from([1]))
  const o2 = hmac(temp, o1, Buffer.from([2]))
  if (n === 2) return [o1, o2]
  return [o1, o2, hmac(temp, o2, Buffer.from([3]))]
}

/** Noise ChaChaPoly 的 nonce：4 字节 0 + 8 字节小端计数器。 */
function chachaNonce(n) {
  const nonce = Buffer.alloc(12)
  nonce.writeBigUInt64LE(n, 4)
  return nonce
}

function encrypt(k, n, ad, plaintext) {
  const c = createCipheriv('chacha20-poly1305', k, chachaNonce(n), { authTagLength: 16 })
  c.setAAD(ad, { plaintextLength: plaintext.length })
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()])
}

function decrypt(k, n, ad, ciphertext) {
  if (ciphertext.length < 16) throw new Error('noise: short ciphertext')
  const body = ciphertext.subarray(0, ciphertext.length - 16)
  const d = createDecipheriv('chacha20-poly1305', k, chachaNonce(n), { authTagLength: 16 })
  d.setAAD(ad, { plaintextLength: body.length })
  d.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  return Buffer.concat([d.update(body), d.final()])
}

// ---------------------------------------------------------------- CipherState

export class CipherState {
  constructor(k = null) {
    this.k = k
    this.n = 0n
  }

  hasKey() {
    return this.k !== null
  }

  encryptWithAd(ad, plaintext) {
    if (!this.k) return Buffer.from(plaintext)
    if (this.n >= MAX_NONCE) throw new Error('noise: nonce exhausted')
    return encrypt(this.k, this.n++, ad, plaintext)
  }

  /** 解密失败同样消耗 nonce，调用方应立即关闭通道（fail closed）。 */
  decryptWithAd(ad, ciphertext) {
    if (!this.k) return Buffer.from(ciphertext)
    if (this.n >= MAX_NONCE) throw new Error('noise: nonce exhausted')
    const n = this.n++
    return decrypt(this.k, n, ad, ciphertext)
  }

  rekey() {
    this.k = encrypt(this.k, MAX_NONCE, EMPTY, Buffer.alloc(32)).subarray(0, 32)
  }
}

// ---------------------------------------------------------------- SymmetricState

class SymmetricState {
  constructor(protocolName) {
    const name = Buffer.from(protocolName)
    this.h = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : sha256(name)
    this.ck = Buffer.from(this.h)
    this.cipher = new CipherState()
  }

  mixKey(ikm) {
    const [ck, k] = hkdf(this.ck, ikm, 2)
    this.ck = ck
    this.cipher = new CipherState(k)
  }

  mixHash(data) {
    this.h = sha256(this.h, data)
  }

  mixKeyAndHash(ikm) {
    const [ck, th, k] = hkdf(this.ck, ikm, 3)
    this.ck = ck
    this.mixHash(th)
    this.cipher = new CipherState(k)
  }

  encryptAndHash(plaintext) {
    const c = this.cipher.encryptWithAd(this.h, plaintext)
    this.mixHash(c)
    return c
  }

  decryptAndHash(ciphertext) {
    const p = this.cipher.decryptWithAd(this.h, ciphertext)
    this.mixHash(ciphertext)
    return p
  }

  split() {
    const [k1, k2] = hkdf(this.ck, EMPTY, 2)
    return [new CipherState(k1), new CipherState(k2)]
  }
}

// ---------------------------------------------------------------- HandshakeState (IK / IKpsk1)

export function protocolName(psk) {
  return psk ? 'Noise_IKpsk1_25519_ChaChaPoly_SHA256' : 'Noise_IK_25519_ChaChaPoly_SHA256'
}

/**
 * IK:      <- s ; -> e, es, s, ss ; <- e, ee, se
 * IKpsk1:  <- s ; -> e, es, s, ss, psk ; <- e, ee, se
 */
export class Handshake {
  /**
   * @param {object} o
   * @param {boolean} o.initiator
   * @param {{privateKey, publicKey}} o.s 本端静态密钥
   * @param {Buffer} [o.rs] 对端静态公钥（发起方必填）
   * @param {Buffer|null} [o.psk] IKpsk1 的 32 字节预共享密钥
   * @param {Buffer} [o.prologue]
   * @param {{privateKey, publicKey}} [o.e] 仅测试用的固定临时密钥
   */
  constructor({ initiator, s, rs = null, psk = null, prologue = PROLOGUE, e = null }) {
    this.initiator = initiator
    this.s = s
    this.rs = rs ? Buffer.from(rs) : null
    this.psk = psk ? Buffer.from(psk) : null
    if (this.psk && this.psk.length !== 32) throw new Error('noise: psk must be 32 bytes')
    this.fixedE = e
    this.e = null
    this.re = null
    this.ss = new SymmetricState(protocolName(Boolean(this.psk)))
    this.ss.mixHash(prologue)
    // pre-message: responder static
    this.ss.mixHash(initiator ? this.rs : this.s.publicKey)
    this.step = 0
  }

  get handshakeHash() {
    return Buffer.from(this.ss.h)
  }

  _genE() {
    this.e = this.fixedE || generateX25519()
    this.ss.mixHash(this.e.publicKey)
    if (this.psk) this.ss.mixKey(this.e.publicKey)
    return this.e.publicKey
  }

  _readE(buf, off) {
    this.re = buf.subarray(off, off + DHLEN)
    if (this.re.length !== DHLEN) throw new Error('noise: short message')
    this.ss.mixHash(this.re)
    if (this.psk) this.ss.mixKey(this.re)
    return off + DHLEN
  }

  /** 发起方写 msg1。 */
  writeMessage1(payload = EMPTY) {
    if (!this.initiator || this.step !== 0) throw new Error('noise: out of order')
    const parts = [this._genE()]
    this.ss.mixKey(dh(this.e, this.rs)) // es
    parts.push(this.ss.encryptAndHash(this.s.publicKey)) // s
    this.ss.mixKey(dh(this.s, this.rs)) // ss
    if (this.psk) this.ss.mixKeyAndHash(this.psk)
    parts.push(this.ss.encryptAndHash(payload))
    this.step = 1
    return Buffer.concat(parts)
  }

  /**
   * 响应方读 msg1。acceptStatic(rs) 在解出对端静态公钥后、处理 payload 前调用，返回 false 即拒绝。
   */
  readMessage1(message, acceptStatic = () => true) {
    if (this.initiator || this.step !== 0) throw new Error('noise: out of order')
    const buf = Buffer.from(message)
    let off = this._readE(buf, 0)
    this.ss.mixKey(dh(this.s, this.re)) // es
    const sLen = DHLEN + (this.ss.cipher.hasKey() ? 16 : 0)
    if (buf.length < off + sLen) throw new Error('noise: short message')
    this.rs = this.ss.decryptAndHash(buf.subarray(off, off + sLen))
    off += sLen
    if (!acceptStatic(this.rs)) throw Object.assign(new Error('noise: static key refused'), { code: 'REFUSED' })
    this.ss.mixKey(dh(this.s, this.rs)) // ss
    if (this.psk) this.ss.mixKeyAndHash(this.psk)
    const payload = this.ss.decryptAndHash(buf.subarray(off))
    this.step = 1
    return payload
  }

  /** 响应方写 msg2，返回 { message, send, recv }。 */
  writeMessage2(payload = EMPTY) {
    if (this.initiator || this.step !== 1) throw new Error('noise: out of order')
    const parts = [this._genE()]
    this.ss.mixKey(dh(this.e, this.re)) // ee
    this.ss.mixKey(dh(this.e, this.rs)) // se
    parts.push(this.ss.encryptAndHash(payload))
    const [c1, c2] = this.ss.split()
    this.step = 2
    return { message: Buffer.concat(parts), send: c2, recv: c1 }
  }

  /** 发起方读 msg2，返回 { payload, send, recv }。 */
  readMessage2(message) {
    if (!this.initiator || this.step !== 1) throw new Error('noise: out of order')
    const buf = Buffer.from(message)
    const off = this._readE(buf, 0)
    this.ss.mixKey(dh(this.e, this.re)) // ee
    this.ss.mixKey(dh(this.s, this.re)) // se
    const payload = this.ss.decryptAndHash(buf.subarray(off))
    const [c1, c2] = this.ss.split()
    this.step = 2
    return { payload, send: c1, recv: c2 }
  }
}

/** 由握手哈希派生 6 位配对确认码（两端各自计算，必须一致）。 */
export function pairingCode(handshakeHash) {
  const digest = sha256(Buffer.from(PAIR_CODE_LABEL), handshakeHash)
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

/**
 * 双向配对的 6 位安全核验码（SAS）：按字典序排列双方 X25519 静态公钥 + 随机数，
 * 两端独立计算必定一致，防中间人替换公钥。
 */
export function meshSasCode(staticA, staticB, nonce) {
  const a = Buffer.isBuffer(staticA) ? staticA : Buffer.from(String(staticA), 'base64url')
  const b = Buffer.isBuffer(staticB) ? staticB : Buffer.from(String(staticB), 'base64url')
  if (a.length !== 32 || b.length !== 32) throw new Error('mesh: invalid static key length')
  const [first, second] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a]
  const digest = sha256(Buffer.from(MESH_SAS_LABEL), first, second, Buffer.from(String(nonce || ''), 'utf8'))
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

/**
 * 零知识 X25519 Sealed Box（Ephemeral-Static ECDH + HKDF-SHA256 + ChaCha20-Poly1305 AEAD）：
 * 目录服务器只转发密文，绝不可见配对路由、授权参数或任何明文载荷。
 */
export function sealMeshPayload(recipientStaticPub, payloadObj, aadText) {
  const peerPub = Buffer.isBuffer(recipientStaticPub) ? recipientStaticPub : Buffer.from(String(recipientStaticPub), 'base64url')
  if (peerPub.length !== 32) throw new Error('mesh: invalid recipient public key')
  const aad = Buffer.from(String(aadText || ''), 'utf8')
  const ephem = generateX25519()
  const shared = dh(ephem, peerPub)
  const salt = sha256(Buffer.from(MESH_SEAL_LABEL), aad)
  const [key] = hkdf(salt, Buffer.concat([shared, ephem.publicKey, peerPub]), 2)
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8')
  const ct = encrypt(key, 0n, aad, plaintext)
  return Buffer.concat([Buffer.from([1]), ephem.publicKey, ct]).toString('base64url')
}

/** 解密零知识 X25519 Sealed Box，任何篡改、非规范编码、版本错配或 AAD 不一致均严格抛出异常。 */
export function openMeshPayload(recipientKeyPair, sealedB64u, aadText) {
  if (typeof sealedB64u !== 'string' || sealedB64u.length < 66 || sealedB64u.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(sealedB64u)) {
    throw new Error('mesh: invalid sealed payload encoding')
  }
  const raw = Buffer.from(sealedB64u, 'base64url')
  if (raw.length < 1 + 32 + 16 || raw[0] !== 1 || raw.toString('base64url') !== sealedB64u) {
    throw new Error('mesh: invalid sealed payload')
  }
  const ephemPub = raw.subarray(1, 33)
  const ct = raw.subarray(33)
  const aad = Buffer.from(String(aadText || ''), 'utf8')
  const shared = dh(recipientKeyPair, ephemPub)
  const salt = sha256(Buffer.from(MESH_SEAL_LABEL), aad)
  const [key] = hkdf(salt, Buffer.concat([shared, ephemPub, recipientKeyPair.publicKey]), 2)
  const pt = decrypt(key, 0n, aad, ct)
  const parsed = JSON.parse(pt.toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('mesh: invalid sealed json')
  }
  return parsed
}

// ---------------------------------------------------------------- transport framing
// frame = flags(1) | len(2 BE) | payload | 0x00 padding → 256/512/…/65519 字节桶，再整体 AEAD。
// flags: bit0-1 kind (0 JSON, 1 raw-deflate JSON, 2 bytes), 0x40 REKEY, 0x80 MORE。

export const MAX_FRAME = 65535 - 16
export const MAX_PAYLOAD = MAX_FRAME - 3
export const MAX_MESSAGE = 32 * 1024 * 1024
export const MAX_CHANNEL_FRAGMENTS = 512
export const CHANNEL_FRAGMENT_TIMEOUT_MS = 10_000
const KIND_JSON = 0
const KIND_DEFLATE = 1
const KIND_BYTES = 2
const FLAG_REKEY = 0x40
const FLAG_MORE = 0x80
const DEFLATE_OVER = 1024
const REKEY_BYTES = 1024 * 1024 * 1024
const REKEY_MS = 60 * 60 * 1000

function bucket(size) {
  let b = 256
  while (b < size) b *= 2
  return Math.min(b, MAX_FRAME)
}

/** 握手完成后的双向加密通道。sendRaw(buf) 发送一条 Noise 消息（≤65535 字节）。 */
export class SecureChannel {
  constructor({ send, recv, sendRaw, now = () => Date.now(), fragmentTimeoutMs = CHANNEL_FRAGMENT_TIMEOUT_MS, onTimeout = null }) {
    this.sendCs = send
    this.recvCs = recv
    this.sendRaw = sendRaw
    this.now = now
    this.fragmentTimeoutMs = fragmentTimeoutMs
    this.onTimeout = typeof onTimeout === 'function' ? onTimeout : null
    this.sentBytes = 0
    this.keyAt = now()
    this.pending = []
    this.pendingKind = null
    this.pendingBytes = 0
    this.pendingStartedAt = 0
    this.pendingTimer = null
    this.timedOut = false
    this.closed = false
  }

  resetPending() {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer)
      this.pendingTimer = null
    }
    this.pending = []
    this.pendingKind = null
    this.pendingBytes = 0
    this.pendingStartedAt = 0
  }

  close() {
    this.closed = true
    this.resetPending()
  }

  _startFragmentTimer() {
    if (this.pendingTimer || !(this.fragmentTimeoutMs > 0)) return
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null
      if (this.closed || this.pending.length === 0) return
      this.timedOut = true
      this.resetPending()
      try {
        this.onTimeout?.(new Error('channel: fragment timeout'))
      } catch {}
    }, this.fragmentTimeoutMs)
    this.pendingTimer.unref?.()
  }

  _sealFrame(flagsBase, payload, last) {
    let flags = flagsBase | (last ? 0 : FLAG_MORE)
    const rekeyDue = last && (this.sentBytes >= REKEY_BYTES || this.now() - this.keyAt >= REKEY_MS)
    if (rekeyDue) flags |= FLAG_REKEY
    // Padding hides the size of messages. Pictures get little: it would double their bandwidth.
    const size = payload.length + 3
    const frame = Buffer.alloc((flagsBase & 0x03) === KIND_BYTES ? Math.min(Math.ceil(size / 256) * 256, MAX_FRAME) : bucket(size))
    frame[0] = flags
    frame.writeUInt16BE(payload.length, 1)
    payload.copy(frame, 3)
    const ct = this.sendCs.encryptWithAd(EMPTY, frame)
    this.sentBytes += ct.length
    if (rekeyDue) {
      this.sendCs.rekey()
      this.sentBytes = 0
      this.keyAt = this.now()
    }
    this.sendRaw(ct)
  }

  _sendBody(kind, body) {
    if (body.length > MAX_MESSAGE) throw new Error('channel: message too large')
    if (body.length === 0) return this._sealFrame(kind, body, true)
    for (let off = 0; off < body.length; off += MAX_PAYLOAD) {
      const end = Math.min(body.length, off + MAX_PAYLOAD)
      this._sealFrame(kind, body.subarray(off, end), end >= body.length)
    }
  }

  sendJson(obj) {
    const raw = Buffer.from(JSON.stringify(obj), 'utf8')
    if (raw.length > DEFLATE_OVER) this._sendBody(KIND_DEFLATE, deflateRawSync(raw))
    else this._sendBody(KIND_JSON, raw)
  }

  sendBytes(streamId, data) {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(streamId, 0)
    this._sendBody(KIND_BYTES, Buffer.concat([head, data]))
  }

  /** 解一条 Noise 消息；完整消息返回 { kind:'json', value } / { kind:'bytes', streamId, data }，分片未完返回 null。出错抛异常（调用方关闭通道）。 */
  receive(ciphertext) {
    if (this.timedOut) {
      this.resetPending()
      throw new Error('channel: fragment timeout')
    }
    if (this.closed) {
      this.resetPending()
      throw new Error('channel: closed')
    }
    try {
      const frame = this.recvCs.decryptWithAd(EMPTY, ciphertext)
      if (frame.length < 3) throw new Error('channel: short frame')
      const flags = frame[0]
      if (flags & ~(0x03 | FLAG_REKEY | FLAG_MORE)) throw new Error('channel: bad flags')
      const kind = flags & 0x03
      if (kind === 3) throw new Error('channel: bad kind')
      const len = frame.readUInt16BE(1)
      if (3 + len > frame.length) throw new Error('channel: bad length')
      for (let i = 3 + len; i < frame.length; i++) if (frame[i] !== 0) throw new Error('channel: bad padding')
      if (flags & FLAG_REKEY) this.recvCs.rekey()
      const currentNow = this.now()
      if (this.pending.length > 0 && this.fragmentTimeoutMs > 0 && currentNow - this.pendingStartedAt > this.fragmentTimeoutMs) {
        this.timedOut = true
        throw new Error('channel: fragment timeout')
      }
      if (this.pendingKind !== null && this.pendingKind !== kind) {
        throw new Error('channel: kind changed mid-message')
      }
      const isFirstFrag = this.pending.length === 0
      if (isFirstFrag) this.pendingStartedAt = currentNow
      this.pendingKind = kind
      this.pendingBytes += len
      if (this.pendingBytes > MAX_MESSAGE || this.pending.length >= MAX_CHANNEL_FRAGMENTS) {
        throw new Error('channel: message too large')
      }
      // 非末片使用独立分配的精确尺寸缓冲（不共享 8 KiB pool slab 或 64 KiB 分桶 ArrayBuffer），防内存放大（P0-07）
      const slice = frame.subarray(3, 3 + len)
      if (flags & FLAG_MORE) {
        const isolated = Buffer.allocUnsafeSlow(slice.length)
        slice.copy(isolated)
        this.pending.push(isolated)
        if (isFirstFrag) this._startFragmentTimer()
        return null
      }
      this.pending.push(slice)
      let body = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending)
      this.resetPending()
      if (kind === KIND_BYTES) {
        if (body.length < 4) throw new Error('channel: short bytes')
        return { kind: 'bytes', streamId: body.readUInt32BE(0), data: body.subarray(4) }
      }
      if (kind === KIND_DEFLATE) body = inflateRawSync(body, { maxOutputLength: MAX_MESSAGE })
      return { kind: 'json', value: JSON.parse(body.toString('utf8')) }
    } catch (err) {
      this.resetPending()
      throw err
    }
  }
}

// ---------------------------------------------------------------- ids & links

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'

export function base32(buf) {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(s) {
  let bits = 0
  let value = 0
  const out = []
  for (const ch of s) {
    const v = B32.indexOf(ch)
    if (v < 0) throw new Error('bad base32')
    value = (value << 5) | v
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** relay host id = base32(sha256(ed25519 pub)[0..16])，26 个字符。 */
export function relayHostId(ed25519Pub) {
  return base32(sha256(ed25519Pub).subarray(0, 16))
}

/** device id = hex(sha256(x25519 static pub)[0..16]) */
export function deviceIdFor(x25519Pub) {
  return sha256(x25519Pub).subarray(0, 16).toString('hex')
}

/** 规范化中继 origin：小写 scheme/host，去掉默认端口与路径。 */
export function relayOrigin(input) {
  const u = new URL(String(input))
  if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'wss:' && u.protocol !== 'ws:') throw new Error('bad relay url')
  const secure = u.protocol === 'https:' || u.protocol === 'wss:'
  const port = u.port && !((secure && u.port === '443') || (!secure && u.port === '80')) ? `:${u.port}` : ''
  return `${secure ? 'https' : 'http'}://${u.hostname.toLowerCase()}${port}`
}

export function wsUrl(origin, path) {
  return origin.replace(/^http/, 'ws') + path
}

const LINK_VERSION_V1 = 1
const LINK_VERSION_V2 = 2
const MAX_RELAYS = 4
const MAX_ADDRESSES = 8
const MAX_LAN_FRAME_BYTES = 65535
const MAX_LAN_BUFFER_BYTES = 128 * 1024

/** 规范化并校验局域网直连地址 `host:port`（支持 IPv4 / [IPv6]:port / .local 主机名）。 */
export function normalizeLanAddress(input) {
  const raw = String(input || '').trim()
  if (!raw || raw.length > 255) throw new Error('invalid lan address')
  let host = ''
  let portStr = ''
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']:')
    if (close <= 1) throw new Error('invalid lan address')
    host = raw.slice(1, close).toLowerCase()
    portStr = raw.slice(close + 2)
  } else {
    const colon = raw.lastIndexOf(':')
    if (colon <= 0 || raw.indexOf(':') !== colon) throw new Error('invalid lan address')
    host = raw.slice(0, colon).toLowerCase()
    portStr = raw.slice(colon + 1)
  }
  if (!/^\d{1,5}$/.test(portStr)) throw new Error('invalid lan port')
  const port = Number(portStr)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid lan port')
  if (!/^[a-z0-9.:_-]+$/.test(host)) throw new Error('invalid lan host')
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

/** 局域网直连 TCP 帧编码：2 字节大端长度前缀 + Noise 密文消息（1..65535 字节）。 */
export function encodeLanFrame(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (buf.length < 1 || buf.length > MAX_LAN_FRAME_BYTES) throw new Error('lan frame length out of range')
  const out = Buffer.allocUnsafe(2 + buf.length)
  out.writeUInt16BE(buf.length, 0)
  buf.copy(out, 2)
  return out
}

/** 局域网直连 TCP 帧解析器：严格限流缓冲与帧长边界，防止畸形包占满内存。 */
export class LanFrameReader {
  constructor(onFrame, maxBuffer = MAX_LAN_BUFFER_BYTES) {
    this.onFrame = onFrame
    this.maxBuffer = maxBuffer
    this.buf = Buffer.alloc(0)
  }

  push(chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (data.length === 0) return
    if (this.buf.length + data.length > this.maxBuffer) throw new Error('lan buffer overflow')
    this.buf = this.buf.length === 0 ? data : Buffer.concat([this.buf, data])
    while (this.buf.length >= 2) {
      const len = this.buf.readUInt16BE(0)
      if (len < 1 || len > MAX_LAN_FRAME_BYTES) throw new Error('lan bad frame length')
      if (this.buf.length < 2 + len) break
      const frame = Buffer.from(this.buf.subarray(2, 2 + len))
      this.buf = this.buf.subarray(2 + len)
      this.onFrame(frame)
    }
  }
}

/**
 * 配对链接载荷（二进制，base64url 放在 # 之后）：
 * - v1: ver(1)=1 | hostX25519(32) | psk(32) | relayId(16) | expiresAt(u32 秒) | nRelays(1) | (len|origin)* | nameLen(1) | name(utf8)
 * - v2: ver(1)=2 | hostX25519(32) | psk(32) | relayId(16) | expiresAt(u32 秒) | nRelays(1) | (len|origin)* | nAddrs(1) | (len|host:port)* | nameLen(1) | name(utf8)
 */
export function encodePairingLink({ hostStatic, psk, hostId, expiresAt, relays = [], addresses = [], name, version }) {
  const cleanRelays = (Array.isArray(relays) ? relays : []).filter(Boolean).slice(0, MAX_RELAYS)
  const cleanAddrs = (Array.isArray(addresses) ? addresses : []).filter(Boolean).map(normalizeLanAddress).slice(0, MAX_ADDRESSES)
  const ver = version === LINK_VERSION_V1 ? LINK_VERSION_V1 : LINK_VERSION_V2
  if (ver === LINK_VERSION_V1 && cleanRelays.length < 1) throw new Error('v1 pairing link requires at least one relay')
  if (ver === LINK_VERSION_V2 && cleanRelays.length + cleanAddrs.length < 1) throw new Error('pairing link requires a lan address or relay')

  const parts = [Buffer.from([ver]), Buffer.from(hostStatic), Buffer.from(psk), base32Decode(hostId)]
  const exp = Buffer.alloc(4)
  exp.writeUInt32BE(Math.floor(expiresAt / 1000), 0)
  parts.push(exp, Buffer.from([cleanRelays.length]))
  for (const r of cleanRelays) {
    const b = Buffer.from(r, 'ascii')
    if (b.length === 0 || b.length > 255) throw new Error('invalid relay origin length')
    parts.push(Buffer.from([b.length]), b)
  }
  if (ver === LINK_VERSION_V2) {
    parts.push(Buffer.from([cleanAddrs.length]))
    for (const a of cleanAddrs) {
      const b = Buffer.from(a, 'ascii')
      parts.push(Buffer.from([b.length]), b)
    }
  }
  let nameBuf = Buffer.from(String(name || ''), 'utf8')
  while (nameBuf.length > 120) nameBuf = nameBuf.subarray(0, nameBuf.length - 1)
  nameBuf = Buffer.from(nameBuf.toString('utf8').replace(/\uFFFD+$/, ''), 'utf8')
  parts.push(Buffer.from([nameBuf.length]), nameBuf)
  return `hsocial://pair#${Buffer.concat(parts).toString('base64url')}`
}

export function decodePairingLink(link) {
  const s = String(link).trim()
  const frag = s.includes('#') ? s.slice(s.indexOf('#') + 1) : s
  const buf = Buffer.from(frag, 'base64url')
  let off = 0
  const need = (n) => {
    if (off + n > buf.length) throw new Error('pairing link truncated')
    const out = buf.subarray(off, off + n)
    off += n
    return out
  }
  const ver = need(1)[0]
  if (ver !== LINK_VERSION_V1 && ver !== LINK_VERSION_V2) throw new Error('unsupported pairing link version')
  const hostStatic = Buffer.from(need(32))
  const psk = Buffer.from(need(32))
  const hostId = base32(need(16))
  const expiresAt = need(4).readUInt32BE(0) * 1000
  const nRelays = need(1)[0]
  if (nRelays > MAX_RELAYS || (ver === LINK_VERSION_V1 && nRelays < 1)) throw new Error('invalid relay count')
  const relays = []
  for (let i = 0; i < nRelays; i++) relays.push(need(need(1)[0]).toString('ascii'))
  const addresses = []
  if (ver === LINK_VERSION_V2) {
    const nAddrs = need(1)[0]
    if (nAddrs > MAX_ADDRESSES) throw new Error('invalid address count')
    for (let i = 0; i < nAddrs; i++) addresses.push(normalizeLanAddress(need(need(1)[0]).toString('ascii')))
    if (relays.length + addresses.length < 1) throw new Error('pairing link has no routes')
  }
  const name = need(need(1)[0]).toString('utf8')
  return { version: ver, hostStatic, psk, hostId, expiresAt, relays, addresses, name }
}

/** 8 位短码，字母表去掉易混淆字符。 */
export const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
export function normalizeShortCode(s) {
  return String(s || '').toUpperCase().replace(/[\s\-\u2010-\u2015]/g, '')
}
