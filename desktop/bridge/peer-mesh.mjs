// 多设备节点网格（PeerMesh）：管理本机主动配对并保持连接的远程电脑与 Linux 无头服务器。
// - 凭证与配对列表持久化到 `~/.hsocial/mobile/peers.json`（withFileTransaction + writeFileAtomic + O_NOFOLLOW，0600 权限）；
// - 先事务落盘再提交内存状态（P1-06）；远端撤销后持久化 revoked 标记并禁止普通重连（P1-07）；
// - 节点解析遇到同名歧义时明确报错提示使用 host_id（P2-01）。
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { digestSession, ensureSecurePrivateDir, projectChangeNotice, readPrivateJsonStrict, remoteSessionResult, resolveFriendlyHostName } from './mobile-link.mjs'
import { decodePairingLink, deviceIdFor } from './mobile-noise.mjs'
import { PeerConnection, publicRelayOrigins, redeemShortCode } from './peer-client.mjs'
import { projectSchedulesSnapshotForGrant } from './remote-manage.mjs'

function sanitizeRemoteSystem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : null)
  const str = (v, max = 64) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, max) : '')
  const out = {
    osLabel: str(raw.osLabel, 64),
    platform: str(raw.platform, 24),
    arch: str(raw.arch, 24),
    osRelease: str(raw.osRelease, 48),
    cpuModel: str(raw.cpuModel, 64),
    cpuCores: num(raw.cpuCores),
    cpuPercent: raw.cpuPercent == null ? null : Math.min(100, num(raw.cpuPercent) ?? 0),
    totalMemMB: num(raw.totalMemMB),
    freeMemMB: num(raw.freeMemMB),
    memUsedMB: num(raw.memUsedMB),
    memPercent: raw.memPercent == null ? null : Math.min(100, num(raw.memPercent) ?? 0),
    loadAvg: Array.isArray(raw.loadAvg) && raw.loadAvg.length === 3 && raw.loadAvg.every((v) => Number.isFinite(Number(v))) ? raw.loadAvg.map((v) => Math.round(Number(v) * 100) / 100) : null,
    diskTotalMB: num(raw.diskTotalMB),
    diskFreeMB: num(raw.diskFreeMB),
    diskPercent: raw.diskPercent == null ? null : Math.min(100, num(raw.diskPercent) ?? 0),
    osUptimeSec: num(raw.osUptimeSec),
    appUptimeSec: num(raw.appUptimeSec),
  }
  return out.osLabel || out.cpuModel || out.totalMemMB ? out : null
}

function sanitizeRemoteAccounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0)
  const platforms = Array.isArray(raw.platforms)
    ? raw.platforms
        .slice(0, 24)
        .filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.id.trim())
        .map((p) => ({
          id: String(p.id).trim().slice(0, 32),
          count: num(p.count),
          healthy: num(p.healthy),
        }))
    : []
  return {
    total: num(raw.total),
    healthy: num(raw.healthy),
    attention: num(raw.attention),
    platforms,
  }
}

function sanitizeRemoteDashboard(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0)
  const str = (v, max = 96) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, max) : '')
  const recentDatasets = Array.isArray(raw.recentDatasets)
    ? raw.recentDatasets
        .slice(0, 8)
        .filter((d) => d && typeof d === 'object' && typeof d.id === 'string')
        .map((d) => ({
          id: str(d.id, 64),
          title: str(d.title, 96),
          platformId: str(d.platformId, 32),
          count: num(d.count),
          createdAt: typeof d.createdAt === 'string' ? d.createdAt.slice(0, 40) : '',
        }))
    : []
  return {
    datasetCount: num(raw.datasetCount),
    totalCollectedItems: num(raw.totalCollectedItems),
    hotPlatformCount: num(raw.hotPlatformCount),
    recentDatasets,
  }
}

function b64u(buf) {
  return Buffer.from(buf).toString('base64url')
}

function normalizePeerRecord(item) {
  if (!item || typeof item.hostId !== 'string' || !item.hostStatic) return null
  const pub = Buffer.from(String(item.hostStatic), 'base64url')
  if (pub.length !== 32) return null
  return {
    hostId: item.hostId,
    hostStatic: b64u(pub),
    name: String(item.name || item.hostId).slice(0, 64),
    platform: String(item.platform || 'unknown').slice(0, 24),
    arch: String(item.arch || '').slice(0, 24),
    version: String(item.version || '').slice(0, 32),
    headless: Boolean(item.headless),
    grant: ['readonly', 'confirm_writes', 'full'].includes(item.grant) ? item.grant : 'confirm_writes',
    addresses: Array.isArray(item.addresses) ? item.addresses.filter((a) => typeof a === 'string' && a.trim()).slice(0, 8) : [],
    relays: publicRelayOrigins(item.relays),
    pairedAt: item.pairedAt || new Date().toISOString(),
    lastConnectedAt: item.lastConnectedAt || null,
    revoked: Boolean(item.revoked),
  }
}

export class PeerMesh {
  constructor({
    homeDir,
    ensureIdentity,
    localName,
    getLocalInfo,
    getLocalRoutes,
    onReverseRequest,
    authorizeInboundPeer,
    isInboundPeerAuthorized,
    getInboundPeer,
    callInboundPeer,
    inboundLink,
    nextEventSeq,
    getStreamEpoch,
    summaryThrottleMs = 450,
    getEntitlements,
    onStatus,
    onPeerEvent,
    WebSocketImpl,
    log,
  }) {
    this.dir = homeDir
    this.ensureIdentity = ensureIdentity
    this.localName = localName || resolveFriendlyHostName()
    this.getLocalInfo = getLocalInfo || (() => ({}))
    this.getLocalRoutes = typeof getLocalRoutes === 'function' ? getLocalRoutes : null
    this.onReverseRequest = typeof onReverseRequest === 'function' ? onReverseRequest : null
    this.authorizeInboundPeer = typeof authorizeInboundPeer === 'function' ? authorizeInboundPeer : null
    this.isInboundPeerAuthorized = typeof isInboundPeerAuthorized === 'function' ? isInboundPeerAuthorized : null
    this.getInboundPeer = typeof getInboundPeer === 'function' ? getInboundPeer : null
    this.callInboundPeer = typeof callInboundPeer === 'function' ? callInboundPeer : null
    this.inboundLink = typeof inboundLink === 'function' ? inboundLink : null
    this.nextEventSeq = typeof nextEventSeq === 'function' ? nextEventSeq : null
    this.getStreamEpoch = typeof getStreamEpoch === 'function' ? getStreamEpoch : null
    this.summaryThrottleMs = Math.max(10, Number(summaryThrottleMs) || 450)
    this.getEntitlements = typeof getEntitlements === 'function' ? getEntitlements : null
    this.onStatus = onStatus || (() => {})
    this.onPeerEvent = onPeerEvent || (() => {})
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket
    this.log = log || (() => {})

    /** hostId -> persisted metadata */
    this.saved = new Map()
    /** hostId -> runtime revocation guard if disk persistence fails (P1-07) */
    this.runtimeRevokedIds = new Set()
    /** hostId -> persistence error message */
    this.persistErrors = new Map()
    /** hostId -> live PeerConnection */
    this.connections = new Map()
    /** hostId -> cached peer.info result */
    this.peerInfoCache = new Map()
    /** sessionId -> reverse digest throttling & state (shared digestSession contract, P1-10 / P1-12 / P2-05) */
    this.reverseDigestAt = new Map()
    this.reverseSummaryTimers = new Map()
    this.reversePendingDigests = new Map()
    this.reverseLastDigestState = new Map()
    this._fallbackStreamEpoch = randomUUID().slice(0, 12)
    this._fallbackEventSeq = 0
    /** active outgoing pairing attempt */
    this.activePairing = null // { pairingId, hostId, conn, startedAt, error }
    this.saveChain = Promise.resolve()
    this.disposed = false
    this.suspendedByLicense = false
    this.entitlementGeneration = 0
    /** Incremented ONLY on license revocation / allowPeerMesh loss / disposal so unchanged refreshes never kill pending pairings (P1-08). */
    this.revocationGeneration = 0
  }

  get files() {
    return {
      lock: join(this.dir, '.peers.lock'),
      peers: join(this.dir, 'peers.json'),
    }
  }

  async init() {
    if (this.disposed) return this.status()
    await ensureSecurePrivateDir(this.dir)
    // P1-08: Synchronize initial peers.json load with the peer transaction lock so concurrent init never observes an in-flight transaction.
    const raw = await withFileTransaction(this.files.lock, async () => readPrivateJsonStrict(this.files.peers))
    if (this.disposed) return this.status()
    const list = Array.isArray(raw?.peers) ? raw.peers : []
    this.saved.clear()
    for (const item of list) {
      const norm = normalizePeerRecord(item)
      if (norm) this.saved.set(norm.hostId, norm)
    }
    if (this.saved.size > 0 && !this.suspendedByLicense) {
      const gen = this.entitlementGeneration
      const limits = this._effectivePeerLimits()
      if (limits.enforced && !limits.allowPeerMesh) {
        this.suspendedByLicense = true
      } else {
        const identity = await this.ensureIdentity()
        if (this.disposed || this.suspendedByLicense || gen !== this.entitlementGeneration) {
          this.emitStatus()
          return this.status()
        }
        const freshLimits = this._effectivePeerLimits()
        if (freshLimits.enforced && !freshLimits.allowPeerMesh) {
          this.suspendedByLicense = true
        } else {
          const allowed = this._allowedPeerHostIds(this.saved, freshLimits)
          for (const rec of this.saved.values()) {
            this._mountConnection(rec, identity, allowed, freshLimits)
          }
        }
      }
    }
    this.emitStatus()
    return this.status()
  }

  /** 事务内读取 → 修改 → 原子落盘 → 提交校验（失败自动回滚） → 同步内存，彻底消除异步写入期间撤销仍留盘竞态（P1-06 / P1-08）。 */
  mutatePeers(mutator, { shouldCommit = null } = {}) {
    const op = this.saveChain.then(() =>
      withFileTransaction(this.files.lock, async () => {
        const disk = await readPrivateJsonStrict(this.files.peers)
        const currentMap = new Map()
        if (Array.isArray(disk?.peers)) {
          for (const item of disk.peers) {
            const norm = normalizePeerRecord(item)
            if (norm) currentMap.set(norm.hostId, norm)
          }
        } else {
          for (const [k, v] of this.saved.entries()) currentMap.set(k, { ...v })
        }
        const prevMap = new Map([...currentMap.entries()].map(([k, v]) => [k, { ...v }]))
        const outcome = await mutator(currentMap)
        if (!outcome || !outcome.changed) return { ...(outcome || {}), changed: false }
        if (shouldCommit && !shouldCommit(prevMap)) {
          throw Object.assign(new Error('当前授权状态已变更，配对已中止'), { code: 'LICENSE_REQUIRED' })
        }
        const nextList = [...currentMap.values()]
        // P1-08: Stage to a private .tmp file and check shouldCommit(prevMap) synchronously immediately before renameSync
        // so a revoked/over-quota pairing is NEVER published to peers.json (zero visibility window, no compensating rollback needed).
        try {
          await writeFileAtomic(this.files.peers, `${JSON.stringify({ v: 1, peers: nextList }, null, 2)}\n`, {
            shouldPublish: shouldCommit ? () => Boolean(shouldCommit(prevMap)) : undefined,
          })
        } catch (err) {
          if (err?.code === 'PUBLISH_ABORTED') {
            this.saved = prevMap
            throw Object.assign(new Error('当前授权状态已变更，配对已中止'), { code: 'LICENSE_REQUIRED' })
          }
          throw err
        }
        this.saved = currentMap
        return { ...outcome, changed: true }
      }),
    )
    this.saveChain = op.catch((err) => {
      this.log('peer-mesh persist failed', err?.message)
    })
    return op
  }

  emitStatus() {
    try {
      this.onStatus(this.status())
    } catch {}
  }

  _mountConnection(rec, identity, allowedIds = null, limitsArg = null) {
    const existing = this.connections.get(rec.hostId)
    if (existing) existing.dispose()
    const conn = new PeerConnection({
      host: rec,
      identity,
      localName: this.localName,
      localHostId: identity.hostId,
      getLocalRoutes: this.getLocalRoutes,
      onReverseRequest: this.onReverseRequest,
      WebSocketImpl: this.WebSocketImpl,
      onState: () => this.emitStatus(),
      onRoutes: (relays) => this._updateRoutes(conn, relays),
      onWelcome: async (snap, rawWelcome) => {
        await this.mutatePeers((map) => {
          const cur = map.get(rec.hostId)
          if (!cur) return { changed: false }
          map.set(rec.hostId, {
            ...cur,
            name: snap.name,
            platform: snap.platform,
            arch: snap.arch,
            version: snap.version,
            headless: snap.headless,
            grant: snap.grant,
            addresses: snap.addresses,
            relays: snap.relays,
            revoked: false,
            lastConnectedAt: new Date().toISOString(),
          })
          return { changed: true }
        }).catch((err) => {
          this.log('peer-mesh update welcome failed', err?.message)
        })
        if (rawWelcome?.reciprocal?.requested) {
          this.log('peer-mesh skipped unsolicited reciprocation on reconnect', { hostId: rec.hostId })
        }
        void this._refreshPeerInfo(rec.hostId)
        this.emitStatus()
      },
      onEvent: (event, hostId) => {
        if (!this._isHostEligible(hostId)) return
        this.onPeerEvent(event, hostId)
      },
      onRemoved: async (hostId) => {
        this.log('remote host removed this peer', { hostId })
        try {
          await this.mutatePeers((map) => {
            const cur = map.get(hostId)
            if (!cur) return { changed: false }
            map.set(hostId, { ...cur, revoked: true })
            return { changed: true }
          })
          this.runtimeRevokedIds.delete(hostId)
          this.persistErrors.delete(hostId)
        } catch (err) {
          const msg = `远端撤销状态写入失败：${err?.message || String(err)}`
          this.log('peer-mesh persist remote removal failed', err?.message || String(err))
          this.runtimeRevokedIds.add(hostId)
          this.persistErrors.set(hostId, msg)
          const activeConn = this.connections.get(hostId)
          if (activeConn) activeConn.error = msg
        }
        this.emitStatus()
      },
      log: this.log,
    })
    this.connections.set(rec.hostId, conn)
    const limits = limitsArg || this._effectivePeerLimits()
    const allowed = allowedIds || this._allowedPeerHostIds(this.saved, limits)
    if (!rec.revoked && !this.suspendedByLicense) {
      if (!limits.enforced || (limits.allowPeerMesh && allowed.has(rec.hostId))) {
        conn.start()
      } else {
        conn.suspend(
          limits.allowPeerMesh
            ? `当前授权套餐最多连接 ${limits.maxPeers} 台远端节点，该节点超出配额`
            : '当前授权套餐不支持跨电脑 / Linux 服务器互联',
        )
      }
    }
    return conn
  }

  _isHostEligible(hostId) {
    if (this.disposed || this.suspendedByLicense) return false
    const limits = this._effectivePeerLimits()
    if (!limits.enforced) return true
    if (!limits.allowPeerMesh) return false
    return this._allowedPeerHostIds(this.saved, limits).has(hostId)
  }

  _savedDeviceId(rec) {
    if (!rec?.hostStatic) return null
    try {
      const pub = Buffer.isBuffer(rec.hostStatic) ? rec.hostStatic : Buffer.from(String(rec.hostStatic), 'base64url')
      if (pub.length !== 32) return null
      return deviceIdFor(pub)
    } catch {
      return null
    }
  }

  /** 验证入站隧道上报的 (hostId, deviceId) 是否精确匹配本机已保存的远端静态公钥（P1-06）。 */
  matchesSavedPeerIdentity(hostId, deviceId) {
    if (this.disposed) return false
    const id = String(hostId || '').trim().toLowerCase()
    const devId = String(deviceId || '').trim()
    if (!id || !devId) return false
    const rec = this.saved.get(id)
    if (!rec || rec.revoked || this.runtimeRevokedIds.has(id) || !this._isHostEligible(id)) return false
    const expected = this._savedDeviceId(rec)
    return Boolean(expected && expected === devId)
  }

  _isReverseAuthorized(conn) {
    if (!conn || conn.state !== 'connected' || this.disposed) return false
    const hostId = conn.host?.hostId
    if (!hostId || !this._isHostEligible(hostId)) return false
    if (typeof this.isInboundPeerAuthorized !== 'function') return false
    return Boolean(this.isInboundPeerAuthorized(conn.host.hostStatic))
  }

  /** 当入站设备被吊销或授权失效时立即清除对应反向订阅与延迟队列（P0-01）。 */
  clearReverseSubscriptionForDevice(deviceId = null) {
    const id = deviceId ? String(deviceId).trim() : null
    for (const conn of this.connections.values()) {
      if (!id || this._savedDeviceId(conn.host) === id) {
        conn.reverseSubscribed = null
      }
    }
    if (!id) {
      for (const t of this.reverseSummaryTimers.values()) clearTimeout(t)
      this.reverseSummaryTimers.clear()
      this.reversePendingDigests.clear()
      this.reverseDigestAt.clear()
      this.reverseLastDigestState.clear()
    }
  }

  _streamEpoch() {
    return this.getStreamEpoch ? this.getStreamEpoch() : this._fallbackStreamEpoch
  }

  _nextReverseSeq() {
    return this.nextEventSeq ? this.nextEventSeq() : ++this._fallbackEventSeq
  }

  _clearReverseSessionState(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return
    const timer = this.reverseSummaryTimers.get(sid)
    if (timer) {
      clearTimeout(timer)
      this.reverseSummaryTimers.delete(sid)
    }
    this.reversePendingDigests.delete(sid)
    this.reverseDigestAt.delete(sid)
    this.reverseLastDigestState.delete(sid)
  }

  /** Paired servers among the devices that may reach this computer. */
  serversWithAccess(devices) {
    return devices.filter((d) => d.role === 'peer' && d.hostId && this.saved.get(d.hostId)?.headless === true)
  }

  async _completeInBandReciprocation(conn, remoteHostStatic, snap, identity, requestedGrant = 'confirm_writes', expectedConnGen = conn?.generation) {
    // Control goes one way: this computer reaches the server, the server never reaches back.
    if (!this.authorizeInboundPeer || !identity || this.disposed || snap.headless) return
    const safeGrant = ['readonly', 'confirm_writes', 'full'].includes(requestedGrant) ? requestedGrant : 'confirm_writes'
    const ownsConnection = () =>
      !this.disposed &&
      !this.suspendedByLicense &&
      conn.state === 'connected' &&
      conn.generation === expectedConnGen &&
      this.connections.get(snap.hostId) === conn &&
      this._isHostEligible(snap.hostId)
    if (!ownsConnection()) return
    try {
      const authRes = await this.authorizeInboundPeer({
        staticKey: remoteHostStatic,
        name: snap.name,
        model: `${snap.platform}/${snap.arch || ''}`.replace(/\/$/, ''),
        platform: snap.platform,
        grant: safeGrant,
        hostId: snap.hostId,
        preserveExistingGrant: true,
        shouldCommit: ownsConnection,
      })
      if (!authRes?.ok || !ownsConnection()) return
      const routes = this.getLocalRoutes ? this.getLocalRoutes() || {} : {}
      conn.sendReciprocalReady({
        hostId: identity.hostId,
        hostStatic: b64u(identity.staticKey.publicKey),
        name: routes.name || this.localName,
        platform: process.platform,
        arch: process.arch,
        version: routes.version || '',
        headless: Boolean(routes.headless),
        addresses: Array.isArray(routes.addresses) ? routes.addresses : [],
        relays: Array.isArray(routes.relays) ? routes.relays : [],
        grant: authRes.grant || safeGrant,
        reverseReady: Boolean(this.onReverseRequest),
      })
    } catch (err) {
      this.log('peer-mesh in-band reciprocation skipped', err?.message)
    }
  }

  /** 非变更预检：校验是否可安全添加/更新该远端节点且不与既有已保存静态公钥冲突。 */
  canAddAuthorizedPeer(hostId, hostStatic, { allowReplaceStaticKey = false } = {}) {
    const id = String(hostId || '').trim().toLowerCase()
    this._assertPeerMeshAllowed(id)
    const existing = this.saved.get(id)
    if (existing && !existing.revoked && !this.runtimeRevokedIds.has(id) && !allowReplaceStaticKey) {
      const incoming = Buffer.from(String(hostStatic || ''), 'base64url')
      if (incoming.length === 32 && b64u(incoming) !== existing.hostStatic) {
        throw Object.assign(new Error('该远端节点标识已绑定其他静态公钥，请先移除旧节点后再重新配对'), {
          code: 'HOST_KEY_CONFLICT',
        })
      }
    }
    return { ok: true }
  }

  /**
   * 将已完成加密互认的远端节点原子写入 peers.json 并立刻启动 Noise IK 连接
   * （用于 Noise 通道内自动双向互认）。
   */
  async addAuthorizedPeer(hostSpec, { shouldCommit = null, allowReplaceStaticKey = false } = {}) {
    if (this.disposed) throw Object.assign(new Error('节点网格已关闭'), { code: 'DISPOSED' })
    const norm = normalizePeerRecord(hostSpec)
    if (!norm) throw Object.assign(new Error('无效的远端节点描述'), { code: 'USAGE' })
    const revokeGen = this.revocationGeneration
    this.canAddAuthorizedPeer(norm.hostId, norm.hostStatic, { allowReplaceStaticKey })
    const identity = await this.ensureIdentity()
    if (this.disposed) throw Object.assign(new Error('节点网格已关闭'), { code: 'DISPOSED' })
    if (this.suspendedByLicense || revokeGen !== this.revocationGeneration) {
      throw Object.assign(new Error('当前授权状态已变更，无法添加远端节点'), { code: 'LICENSE_REQUIRED' })
    }
    if (shouldCommit && !shouldCommit()) {
      throw Object.assign(new Error('互联操作已取消或状态已变更'), { code: 'CANCELLED' })
    }
    if (norm.hostId === identity.hostId) {
      throw Object.assign(new Error('不能与本机自身配对'), { code: 'USAGE' })
    }
    this.canAddAuthorizedPeer(norm.hostId, norm.hostStatic, { allowReplaceStaticKey })
    const nowIso = new Date().toISOString()
    const checkCommit = (prevMap) => {
      if (this.disposed || this.suspendedByLicense || revokeGen !== this.revocationGeneration) return false
      if (shouldCommit && !shouldCommit()) return false
      try {
        this._assertPeerMeshAllowed(norm.hostId, prevMap)
        const existing = prevMap.get(norm.hostId)
        if (existing && !existing.revoked && !allowReplaceStaticKey && existing.hostStatic !== norm.hostStatic) {
          return false
        }
        return true
      } catch {
        return false
      }
    }
    await this.mutatePeers(
      (map) => {
        if (shouldCommit && !shouldCommit()) {
          throw Object.assign(new Error('互联操作已取消或状态已变更'), { code: 'CANCELLED' })
        }
        this._assertPeerMeshAllowed(norm.hostId, map)
        const existing = map.get(norm.hostId)
        if (existing && !existing.revoked && !allowReplaceStaticKey && existing.hostStatic !== norm.hostStatic) {
          throw Object.assign(new Error('该远端节点标识已绑定其他静态公钥，请先移除旧节点后再重新配对'), {
            code: 'HOST_KEY_CONFLICT',
          })
        }
        const mergedAddrs = [...new Set([...(norm.addresses || []), ...(existing?.addresses || [])])].slice(0, 8)
        const mergedRelays = Array.isArray(hostSpec.relays) ? norm.relays : existing?.relays || []
        map.set(norm.hostId, {
          ...norm,
          addresses: mergedAddrs,
          relays: mergedRelays,
          pairedAt: existing?.pairedAt || nowIso,
          lastConnectedAt: existing?.lastConnectedAt || nowIso,
          revoked: false,
        })
        return { changed: true }
      },
      { shouldCommit: checkCommit },
    )
    this.runtimeRevokedIds.delete(norm.hostId)
    this.persistErrors.delete(norm.hostId)
    const savedRec = this.saved.get(norm.hostId)
    if (savedRec && !this.disposed && !this.suspendedByLicense) {
      const limits = this._effectivePeerLimits()
      const allowed = this._allowedPeerHostIds(this.saved, limits)
      this._mountConnection(savedRec, identity, allowed, limits)
      void this._refreshPeerInfo(norm.hostId)
    }
    this.emitStatus()
    return this.status()
  }

  /** 当入站双向 Noise 隧道状态变化时通知 PeerMesh 同步在线态与节点详情（严格校验 deviceId 一致性，P1-06）。 */
  notifyInboundPeerChange(hostId, online, deviceId = null) {
    if (this.disposed) return
    const id = String(hostId || '').trim().toLowerCase()
    if (!id) return
    const rec = this.saved.get(id)
    if (!rec) return
    if (deviceId) {
      const expected = this._savedDeviceId(rec)
      if (!expected || expected !== String(deviceId)) return
    }
    if (online && this._isHostEligible(id)) {
      const conn = this.connections.get(id)
      if (!conn || conn.state !== 'connected') {
        void this._refreshPeerInfo(id)
      }
    }
    this.emitStatus()
  }

  /** 发现同节点的新局域网地址或中继地址时在锁内重算路由并校验代际与静态公钥归属后再更新连接（P1-03）。 */
  _updateRoutes(conn, relays) {
    const { hostId, hostStatic } = conn.host
    return this.refreshPeerRoutes(hostId, {
      relays, expectedHostStatic: b64u(hostStatic),
      shouldCommit: () => this.connections.get(hostId) === conn && this._isHostEligible(hostId),
    })
  }

  async refreshPeerRoutes(hostId, { addresses = [], relays, expectedHostStatic = null, shouldCommit = null } = {}) {
    if (this.disposed) return false
    if (shouldCommit && !shouldCommit()) return false
    const id = String(hostId || '').trim().toLowerCase()
    if (!id || this.runtimeRevokedIds.has(id)) return false
    const cleanAddrs = Array.isArray(addresses) ? addresses.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()).slice(0, 6) : []
    const cleanRelays = Array.isArray(relays) ? publicRelayOrigins(relays) : null
    if (cleanAddrs.length === 0 && !cleanRelays) return false
    const expStatic = typeof expectedHostStatic === 'string' && expectedHostStatic.trim() ? expectedHostStatic.trim() : null
    const checkCommit = (prevMap) => {
      if (this.disposed || this.runtimeRevokedIds.has(id)) return false
      if (shouldCommit && !shouldCommit()) return false
      const cur = prevMap.get(id)
      if (!cur || cur.revoked) return false
      if (expStatic && cur.hostStatic !== expStatic) return false
      return true
    }
    let outcome
    try {
      outcome = await this.mutatePeers(
        (map) => {
          if (this.disposed || this.runtimeRevokedIds.has(id)) return { changed: false }
          if (shouldCommit && !shouldCommit()) return { changed: false }
          const cur = map.get(id)
          if (!cur || cur.revoked) return { changed: false }
          if (expStatic && cur.hostStatic !== expStatic) return { changed: false }
          const nextAddrs = cleanAddrs.length > 0 ? [...new Set([...cleanAddrs, ...(cur.addresses || [])])].slice(0, 8) : cur.addresses || []
          const nextRelays = cleanRelays ?? cur.relays ?? []
          if (nextAddrs.join(',') === (cur.addresses || []).join(',') && nextRelays.join(',') === (cur.relays || []).join(',')) {
            return { changed: false }
          }
          map.set(id, { ...cur, addresses: nextAddrs, relays: nextRelays })
          return { changed: true, nextAddrs, nextRelays, hostStatic: cur.hostStatic }
        },
        { shouldCommit: checkCommit },
      )
    } catch {
      return false
    }
    if (!outcome?.changed) return false
    if (this.disposed || (shouldCommit && !shouldCommit())) return false
    const conn = this.connections.get(id)
    if (conn && b64u(conn.host.hostStatic) === outcome.hostStatic && !this.runtimeRevokedIds.has(id)) {
      conn.host.addresses = outcome.nextAddrs
      conn.host.relays = outcome.nextRelays
      if (conn.state !== 'connected' && conn.wantsConnection && !conn.terminal && !this.suspendedByLicense) {
        conn.reconnectNow()
      }
    }
    this.emitStatus()
    return true
  }

  _sendReverseDigestToPeers(digest, seq) {
    if (this.disposed) return
    const event = { channel: 'acp:session:digest', epoch: this._streamEpoch(), seq, session: digest }
    for (const conn of this.connections.values()) {
      if (!this._isReverseAuthorized(conn)) {
        conn.reverseSubscribed = null
        continue
      }
      if (conn.reverseSubscribed !== digest.id) {
        conn.sendReverseEvent(event)
      }
    }
  }

  /** 将本机事件通过反向隧道推送给已建立双向连接且仍具备实时入站授权的对端主机（P0-01 / P1-10 / P1-12 / P2-05）。 */
  forwardReverseEvent(event) {
    if (this.disposed || !event || typeof event !== 'object') return
    if (event.channel === 'acp:session:deleted') {
      const delSid = String(event.sessionId || '')
      this._clearReverseSessionState(delSid)
      const seq = this._nextReverseSeq()
      for (const conn of this.connections.values()) {
        if (!this._isReverseAuthorized(conn)) {
          conn.reverseSubscribed = null
          continue
        }
        if (conn.reverseSubscribed === delSid) conn.reverseSubscribed = null
        conn.sendReverseEvent({ channel: 'acp:session:deleted', epoch: this._streamEpoch(), seq, sessionId: delSid })
      }
      return
    }
    const authorized = []
    for (const conn of this.connections.values()) {
      if (this._isReverseAuthorized(conn)) {
        authorized.push(conn)
      } else if (conn.reverseSubscribed) {
        conn.reverseSubscribed = null
      }
    }
    if (event.channel === 'acp:session' && event.session?.id) {
      const sid = String(event.sessionId || event.session.id)
      const running = Boolean(event.running)
      if (authorized.length === 0) {
        if (!running) this._clearReverseSessionState(sid)
        return
      }
      const seq = this._nextReverseSeq()
      const digest = digestSession(event.session || { id: sid }, running)
      const pendingKey = digest.pending.map((p) => p.id).join(',')
      const prev = this.reverseLastDigestState.get(sid)
      const stateChanged =
        !running ||
        !prev ||
        prev.tone !== digest.tone ||
        prev.pendingKey !== pendingKey ||
        prev.running !== digest.running

      const fullEvent = { ...remoteSessionResult(event), epoch: this._streamEpoch(), seq }
      for (const conn of authorized) {
        if (conn.reverseSubscribed === sid) {
          conn.sendReverseEvent(fullEvent)
        }
      }

      const now = Date.now()
      const elapsed = now - (this.reverseDigestAt.get(sid) || 0)
      if (stateChanged || elapsed >= this.summaryThrottleMs) {
        const timer = this.reverseSummaryTimers.get(sid)
        if (timer) {
          clearTimeout(timer)
          this.reverseSummaryTimers.delete(sid)
        }
        this.reversePendingDigests.delete(sid)
        if (running) {
          this.reverseLastDigestState.set(sid, { tone: digest.tone, pendingKey, running: digest.running })
          this.reverseDigestAt.set(sid, now)
        } else {
          this.reverseLastDigestState.delete(sid)
          this.reverseDigestAt.delete(sid)
        }
        this._sendReverseDigestToPeers(digest, seq)
      } else {
        this.reversePendingDigests.set(sid, { digest, seq })
        if (!this.reverseSummaryTimers.has(sid)) {
          const wait = Math.max(10, this.summaryThrottleMs - elapsed)
          const t = setTimeout(() => {
            this.reverseSummaryTimers.delete(sid)
            const queued = this.reversePendingDigests.get(sid)
            this.reversePendingDigests.delete(sid)
            if (!queued || this.disposed) return
            const qKey = queued.digest.pending.map((p) => p.id).join(',')
            if (queued.digest.running) {
              this.reverseLastDigestState.set(sid, { tone: queued.digest.tone, pendingKey: qKey, running: true })
              this.reverseDigestAt.set(sid, Date.now())
            } else {
              this.reverseLastDigestState.delete(sid)
              this.reverseDigestAt.delete(sid)
            }
            this._sendReverseDigestToPeers(queued.digest, queued.seq)
          }, wait)
          t.unref?.()
          this.reverseSummaryTimers.set(sid, t)
        }
      }
      return
    }
    if (authorized.length === 0) return
    if (event.channel === 'workbench:updated') {
      const notice = projectChangeNotice(event)
      if (notice) for (const conn of authorized) conn.sendReverseEvent(notice)
      return
    }
    if (event.channel === 'schedules:updated') {
      for (const conn of authorized) {
        const rec = this.saved.get(conn.hostId)
        const grant = rec?.grant || 'readonly'
        conn.sendReverseEvent(projectSchedulesSnapshotForGrant(event, grant))
      }
      return
    }
    if (
      event.channel === 'acp:session:digest' ||
      event.channel === 'dashboard:updated' ||
      event.channel === 'routines:updated' ||
      event.channel === 'schedule:attention' ||
      event.channel === 'schedule:runFinished' ||
      event.channel === 'bots:updated' ||
      event.channel === 'host:updated'
    ) {
      for (const conn of authorized) {
        conn.sendReverseEvent(event)
      }
    }
  }

  async _refreshPeerInfo(hostId) {
    if (!this._isHostEligible(hostId)) return null
    const rec = this.saved.get(hostId)
    const expectedDevId = this._savedDeviceId(rec)
    const conn = this.connections.get(hostId)
    const inbound = !conn || conn.state !== 'connected' ? this.getInboundPeer?.(hostId, expectedDevId) : null
    if ((!conn || conn.state !== 'connected') && !inbound) return null
    try {
      const raw =
        conn && conn.state === 'connected'
          ? await conn.call('peer.info', {}, 8_000)
          : await this.callInboundPeer(hostId, 'peer.info', {}, 8_000, expectedDevId)
      if (!this._isHostEligible(hostId)) return null
      if (raw && typeof raw === 'object') {
        const agents = Array.isArray(raw.agents)
          ? raw.agents
              .slice(0, 32)
              .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
              .map((a) => ({
                id: String(a.id).trim().slice(0, 48),
                name: typeof a.name === 'string' && a.name.trim() ? a.name.trim().slice(0, 64) : String(a.id).trim().slice(0, 48),
                defaultModel: typeof a.defaultModel === 'string' ? a.defaultModel.trim().slice(0, 80) : undefined,
                modelCount: Number.isFinite(Number(a.modelCount)) ? Math.max(0, Math.floor(Number(a.modelCount))) : undefined,
              }))
          : []
        const sanitized = {
          agents,
          activeSessionCount: Number.isFinite(raw.activeSessionCount) ? Math.max(0, Math.floor(raw.activeSessionCount)) : null,
          sessionCount: Number.isFinite(raw.sessionCount) ? Math.max(0, Math.floor(raw.sessionCount)) : null,
          routineCount: Number.isFinite(raw.routineCount) ? Math.max(0, Math.floor(raw.routineCount)) : null,
          enabledRoutineCount: Number.isFinite(raw.enabledRoutineCount) ? Math.max(0, Math.floor(raw.enabledRoutineCount)) : null,
          system: sanitizeRemoteSystem(raw.system),
          accounts: sanitizeRemoteAccounts(raw.accounts),
          dashboard: sanitizeRemoteDashboard(raw.dashboard),
          lanAddresses: Array.isArray(raw.lanAddresses) ? raw.lanAddresses.filter((x) => typeof x === 'string').slice(0, 6) : [],
          relays: publicRelayOrigins(raw.relays),
        }
        this.peerInfoCache.set(hostId, sanitized)
        if (inbound && Array.isArray(raw.relays)) {
          await this.refreshPeerRoutes(hostId, {
            relays: sanitized.relays,
            expectedHostStatic: rec.hostStatic,
            shouldCommit: () => this._isHostEligible(hostId) && this.getInboundPeer?.(hostId, expectedDevId) === inbound &&
              this.connections.get(hostId)?.state !== 'connected',
          })
        }
        const remoteFriendlyName = typeof raw.hostName === 'string' ? raw.hostName.trim().slice(0, 64) : ''
        const curRec = this.saved.get(hostId)
        if (remoteFriendlyName && curRec && curRec.name !== remoteFriendlyName) {
          if (conn) conn.host.name = remoteFriendlyName
          void this.mutatePeers((map) => {
            const cur = map.get(hostId)
            if (!cur || cur.name === remoteFriendlyName) return { changed: false }
            map.set(hostId, { ...cur, name: remoteFriendlyName })
            return { changed: true }
          }).catch(() => {})
        }
        this.emitStatus()
        return sanitized
      }
      return null
    } catch {
      return null
    }
  }

  _effectivePeerLimits() {
    if (!this.getEntitlements) {
      return { enforced: false, allowPeerMesh: true, maxPeers: 32 }
    }
    const ent = this.getEntitlements()
    if (!ent || typeof ent !== 'object' || !ent.allowPeerMesh) {
      return { enforced: true, allowPeerMesh: false, maxPeers: 0 }
    }
    const maxPeers = Math.max(0, Math.min(32, Number.isFinite(Number(ent.maxPeers)) ? Number(ent.maxPeers) : 0))
    return { enforced: true, allowPeerMesh: true, maxPeers }
  }

  _allowedPeerHostIds(peerMap = this.saved, limits = this._effectivePeerLimits()) {
    const active = []
    for (const rec of peerMap.values()) {
      if (rec.revoked || this.runtimeRevokedIds.has(rec.hostId)) continue
      active.push(rec)
    }
    if (!limits.enforced) return new Set(active.map((r) => r.hostId))
    if (!limits.allowPeerMesh || limits.maxPeers <= 0) return new Set()
    active.sort((a, b) => String(a.pairedAt || '').localeCompare(String(b.pairedAt || '')) || String(a.hostId).localeCompare(String(b.hostId)))
    return new Set(active.slice(0, limits.maxPeers).map((r) => r.hostId))
  }

  _assertPeerMeshAllowed(targetHostId = undefined, peerMap = this.saved) {
    const limits = this._effectivePeerLimits()
    if (!limits.enforced) return
    if (!limits.allowPeerMesh) {
      throw Object.assign(
        new Error('当前授权套餐不支持跨电脑 / Linux 服务器互联，请升级专业多端版或团队版'),
        { code: 'LICENSE_TIER_REQUIRED' },
      )
    }
    if (targetHostId !== undefined) {
      let activeCount = 0
      for (const rec of peerMap.values()) {
        if (rec.hostId === targetHostId) continue
        if (rec.revoked || this.runtimeRevokedIds.has(rec.hostId)) continue
        activeCount++
      }
      if (activeCount >= limits.maxPeers) {
        throw Object.assign(
          new Error(`当前授权套餐最多连接 ${limits.maxPeers} 台远端节点，请先移除不用的节点或升级套餐`),
          { code: 'PEER_LIMIT_REACHED' },
        )
      }
    }
  }

  /** 授权档位或配额动态变化时：立即暂停超出新配额的出站节点，或恢复配额内的新增允许节点（P1-08）。 */
  reconcileEntitlements() {
    if (this.disposed || !this.getEntitlements) return
    const gen = ++this.entitlementGeneration
    const limits = this._effectivePeerLimits()
    let changed = false
    if (!limits.allowPeerMesh) {
      if (!this.suspendedByLicense) changed = true
      this.revocationGeneration++
      this.suspendedByLicense = true
      if (this.activePairing) {
        this.cancelPairing(false)
        changed = true
      }
      for (const conn of this.connections.values()) {
        if (conn.wantsConnection || conn.state !== 'offline') {
          conn.suspend('当前授权套餐不支持跨电脑 / Linux 服务器互联')
          changed = true
        }
      }
      if (changed) this.emitStatus()
      return
    }
    if (this.suspendedByLicense) {
      this.suspendedByLicense = false
      changed = true
    }
    const allowed = this._allowedPeerHostIds(this.saved, limits)
    if (this.activePairing) {
      const pairingHostId = this.activePairing.hostId
      let otherActive = 0
      for (const rec of this.saved.values()) {
        if (rec.hostId === pairingHostId || rec.revoked || this.runtimeRevokedIds.has(rec.hostId)) continue
        otherActive++
      }
      if (otherActive >= limits.maxPeers) {
        this.cancelPairing(false)
        changed = true
      }
    }
    const missingAllowed = []
    for (const rec of this.saved.values()) {
      if (rec.revoked || this.runtimeRevokedIds.has(rec.hostId)) continue
      const conn = this.connections.get(rec.hostId)
      if (!allowed.has(rec.hostId)) {
        if (conn && (conn.wantsConnection || conn.state !== 'offline')) {
          conn.suspend(`当前授权套餐最多连接 ${limits.maxPeers} 台远端节点，该节点超出配额`)
          changed = true
        }
      } else if (conn) {
        if (!conn.wantsConnection && !conn.terminal) {
          conn.reconnectNow()
          changed = true
        }
      } else {
        missingAllowed.push(rec)
      }
    }
    if (missingAllowed.length > 0) {
      void this.ensureIdentity()
        .then((identity) => {
          if (this.disposed || this.suspendedByLicense || gen !== this.entitlementGeneration) return
          const freshLimits = this._effectivePeerLimits()
          if (freshLimits.enforced && !freshLimits.allowPeerMesh) {
            this.suspendedByLicense = true
            return
          }
          const freshAllowed = this._allowedPeerHostIds(this.saved, freshLimits)
          for (const rec of missingAllowed) {
            if (!this.connections.has(rec.hostId) && this.saved.has(rec.hostId) && freshAllowed.has(rec.hostId)) {
              this._mountConnection(rec, identity, freshAllowed, freshLimits)
            }
          }
          this.emitStatus()
        })
        .catch(() => {})
    }
    if (changed) this.emitStatus()
  }

  /** 使用 `hsocial://pair#...` 链接发起配对，返回实时状态（含 6 位确认码）；默认单向连出，双向互认与本机入站权限上限需显式确认（P0-02）。 */
  async pairWithLink(link, { bidirectional = false, reciprocalGrant = 'confirm_writes' } = {}) {
    if (this.disposed) throw Object.assign(new Error('节点网格已关闭'), { code: 'DISPOSED' })
    const parsed = decodePairingLink(link)
    if (parsed.expiresAt <= Date.now()) {
      throw Object.assign(new Error('该配对链接已过期，请在目标主机重新生成'), { code: 'USAGE' })
    }
    const safeReciprocalGrant = ['readonly', 'confirm_writes', 'full'].includes(reciprocalGrant) ? reciprocalGrant : 'confirm_writes'
    const reciprocalIntent = {
      allow: bidirectional === true,
      grant: safeReciprocalGrant,
      consumed: false,
    }
    const pairRevokeGen = this.revocationGeneration
    this._assertPeerMeshAllowed(parsed.hostId)
    const identity = await this.ensureIdentity()
    // P1-08: Re-check disposal, suspension, revocation generation, and quota AFTER async identity resolution!
    if (this.disposed) throw Object.assign(new Error('节点网格已关闭'), { code: 'DISPOSED' })
    if (this.suspendedByLicense || pairRevokeGen !== this.revocationGeneration) {
      throw Object.assign(new Error('当前授权状态已变更，配对已中止'), { code: 'LICENSE_REQUIRED' })
    }
    this._assertPeerMeshAllowed(parsed.hostId)
    if (parsed.hostId === identity.hostId) {
      throw Object.assign(new Error('不能与本机自身配对'), { code: 'USAGE' })
    }
    this.cancelPairing(false)

    const pairingId = randomUUID()
    let attached = false
    const hostSpec = {
      hostId: parsed.hostId,
      hostStatic: parsed.hostStatic,
      addresses: parsed.addresses,
      relays: parsed.relays,
      name: parsed.name || parsed.hostId,
      platform: 'unknown',
      arch: '',
      version: '',
      headless: false,
      grant: 'confirm_writes',
    }
    const conn = new PeerConnection({
      host: hostSpec,
      identity,
      localName: this.localName,
      localHostId: identity.hostId,
      getLocalRoutes: this.getLocalRoutes,
      onReverseRequest: this.onReverseRequest,
      wantBidirectional: reciprocalIntent.allow,
      pairing: parsed,
      WebSocketImpl: this.WebSocketImpl,
      onState: () => this.emitStatus(),
      onRoutes: (relays) => this._updateRoutes(conn, relays),
      onWelcome: async (snap, rawWelcome) => {
        if (attached) {
          if (this.connections.get(snap.hostId) !== conn || !this._isHostEligible(snap.hostId)) return
          await this.mutatePeers((map) => {
            const cur = map.get(snap.hostId)
            if (!cur) return { changed: false }
            map.set(snap.hostId, {
              ...cur,
              name: snap.name,
              platform: snap.platform,
              arch: snap.arch,
              version: snap.version,
              headless: snap.headless,
              grant: snap.grant,
              addresses: snap.addresses,
              relays: snap.relays,
              revoked: false,
              lastConnectedAt: new Date().toISOString(),
            })
            return { changed: true }
          }).catch((err) => {
            this.log('peer-mesh update welcome failed', err?.message)
          })
          void this._refreshPeerInfo(snap.hostId)
          this.emitStatus()
          return
        }
        const rec = {
          hostId: snap.hostId,
          hostStatic: b64u(parsed.hostStatic),
          name: snap.name,
          platform: snap.platform,
          arch: snap.arch,
          version: snap.version,
          headless: snap.headless,
          grant: snap.grant,
          addresses: snap.addresses,
          relays: snap.relays,
          pairedAt: new Date().toISOString(),
          lastConnectedAt: new Date().toISOString(),
          revoked: false,
        }
        const checkOwnership = () => {
          if (this.disposed || this.suspendedByLicense || conn.terminalReason) return false
          return this.activePairing?.conn === conn && pairRevokeGen === this.revocationGeneration
        }
        const checkCommit = (prevMap) => {
          if (!checkOwnership()) return false
          try {
            this._assertPeerMeshAllowed(rec.hostId, prevMap)
            return true
          } catch {
            return false
          }
        }
        try {
          // 先完成原子落盘（事务锁内基于最新 peers.json 与连接所有权重新核验，写入期间若被撤销则锁内自动回滚，P1-08）
          await this.mutatePeers(
            (map) => {
              if (!checkOwnership()) {
                throw Object.assign(new Error('当前授权状态已变更，配对已中止'), { code: 'LICENSE_REQUIRED' })
              }
              this._assertPeerMeshAllowed(rec.hostId, map)
              const existing = map.get(rec.hostId)
              map.set(rec.hostId, existing?.pairedAt ? { ...rec, pairedAt: existing.pairedAt } : rec)
              return { changed: true }
            },
            { shouldCommit: checkCommit },
          )
        } catch (err) {
          if (this.activePairing?.conn === conn) {
            if (!checkOwnership()) this.activePairing = null
            else this.activePairing.error = `保存节点配置失败：${err instanceof Error ? err.message : String(err)}`
          }
          conn.dispose()
          this.emitStatus()
          return
        }
        if (!checkOwnership() || !this._isHostEligible(rec.hostId)) {
          if (this.activePairing?.conn === conn) this.activePairing = null
          conn.dispose()
          this.emitStatus()
          return
        }
        const prev = this.connections.get(rec.hostId)
        if (prev && prev !== conn) prev.dispose()
        this.runtimeRevokedIds.delete(rec.hostId)
        this.persistErrors.delete(rec.hostId)
        attached = true
        this.connections.set(rec.hostId, conn)
        if (this.activePairing?.conn === conn) this.activePairing = null
        if (rawWelcome?.reciprocal?.requested && reciprocalIntent.allow && !reciprocalIntent.consumed) {
          reciprocalIntent.consumed = true
          const expectedConnGen = conn.generation
          void this._completeInBandReciprocation(conn, rec.hostStatic, snap, identity, reciprocalIntent.grant, expectedConnGen)
        }
        void this._refreshPeerInfo(rec.hostId)
        this.emitStatus()
      },
      onEvent: (event, hostId) => {
        if (!this._isHostEligible(hostId)) return
        this.onPeerEvent(event, hostId)
      },
      onRemoved: async (hostId) => {
        try {
          await this.mutatePeers((map) => {
            const cur = map.get(hostId)
            if (!cur) return { changed: false }
            map.set(hostId, { ...cur, revoked: true })
            return { changed: true }
          })
          this.runtimeRevokedIds.delete(hostId)
          this.persistErrors.delete(hostId)
        } catch (err) {
          const msg = `远端撤销状态写入失败：${err?.message || String(err)}`
          this.log('peer-mesh persist remote removal failed', err?.message || String(err))
          this.runtimeRevokedIds.add(hostId)
          this.persistErrors.set(hostId, msg)
          const activeConn = this.connections.get(hostId)
          if (activeConn) activeConn.error = msg
        }
        this.emitStatus()
      },
      log: this.log,
    })
    this.activePairing = { pairingId, hostId: parsed.hostId, conn, startedAt: Date.now(), error: null }
    conn.start()
    this.emitStatus()
    return this.status()
  }

  /** 使用 8 位短码 + 中继地址发起配对。 */
  async pairWithShortCode(code, relayUrl, options = {}) {
    if (this.disposed) throw Object.assign(new Error('节点网格已关闭'), { code: 'DISPOSED' })
    const revokeGen = this.revocationGeneration
    this._assertPeerMeshAllowed()
    const origins = publicRelayOrigins(String(relayUrl || '').split(','))
    if (!origins.length) throw Object.assign(new Error('请提供有效的中继地址'), { code: 'USAGE' })
    let link
    for (const origin of origins) {
      if (this.disposed || this.suspendedByLicense || revokeGen !== this.revocationGeneration) break
      try {
        link = (await redeemShortCode(code, origin)).link
        break
      } catch (error) {
        if (error?.code === 'USAGE' || origin === origins.at(-1)) throw error
      }
    }
    if (this.disposed) throw Object.assign(new Error('节点网格已关闭'), { code: 'DISPOSED' })
    if (this.suspendedByLicense || revokeGen !== this.revocationGeneration) {
      throw Object.assign(new Error('当前授权状态已变更，配对已中止'), { code: 'LICENSE_REQUIRED' })
    }
    return this.pairWithLink(link, options)
  }

  cancelPairing(emit = true) {
    if (this.activePairing) {
      const { conn, hostId } = this.activePairing
      this.activePairing = null
      if (this.connections.get(hostId) !== conn) {
        conn.dispose()
      }
      if (emit) this.emitStatus()
    }
    return this.status()
  }

  async removePeer(hostId) {
    if (this.disposed) return { ok: false }
    const id = String(hostId || '').trim()
    const result = await this.mutatePeers((map) => {
      if (!map.has(id)) return { changed: false, existed: false }
      map.delete(id)
      return { changed: true, existed: true }
    })
    const conn = this.connections.get(id)
    if (conn) {
      this.connections.delete(id)
      conn.dispose()
    }
    this.peerInfoCache.delete(id)
    this.runtimeRevokedIds.delete(id)
    this.persistErrors.delete(id)
    if (this.getEntitlements && !this.suspendedByLicense) {
      this.reconcileEntitlements()
    } else {
      this.emitStatus()
    }
    return { ok: Boolean(result.existed) }
  }

  reconnectPeer(hostId) {
    if (this.disposed) return { ok: false }
    this._assertPeerMeshAllowed()
    if (this.suspendedByLicense) {
      throw Object.assign(new Error('当前桌面端授权不可用，无法重连远端节点'), { code: 'LICENSE_REQUIRED' })
    }
    const id = String(hostId || '').trim()
    const rec = this.saved.get(id)
    if (rec?.revoked || this.runtimeRevokedIds.has(id)) {
      throw Object.assign(new Error('该节点已被目标主机撤销，请先移除并重新配对'), { code: 'REVOKED' })
    }
    const limits = this._effectivePeerLimits()
    if (limits.enforced && rec) {
      const allowed = this._allowedPeerHostIds(this.saved, limits)
      if (!allowed.has(id)) {
        throw Object.assign(
          new Error(`当前授权套餐最多连接 ${limits.maxPeers} 台远端节点，请先移除其他节点或升级套餐`),
          { code: 'PEER_LIMIT_REACHED' },
        )
      }
    }
    const conn = this.connections.get(id)
    if (!conn) return { ok: false }
    conn.reconnectNow()
    return { ok: true }
  }

  /** 桌面端授权失效时立即暂停所有出站节点连接与未完成配对（P1-09）。 */
  onLicenseRevoked() {
    this.entitlementGeneration++
    this.revocationGeneration++
    this.suspendedByLicense = true
    this.cancelPairing(false)
    this.clearReverseSubscriptionForDevice(null)
    for (const conn of this.connections.values()) {
      conn.suspend('桌面端授权已失效')
    }
    this.emitStatus()
  }

  /** 桌面端授权恢复后重新激活未撤销且在配额内的出站节点连接（P1-08 / P1-09）。 */
  async onLicenseRestored() {
    if (this.disposed) return
    const gen = ++this.entitlementGeneration
    const limits = this._effectivePeerLimits()
    if (limits.enforced && !limits.allowPeerMesh) {
      this.revocationGeneration++
      this.suspendedByLicense = true
      this.cancelPairing(false)
      this.emitStatus()
      return
    }
    if (!this.suspendedByLicense) {
      this.reconcileEntitlements()
      return
    }
    this.suspendedByLicense = false
    if (this.saved.size > 0) {
      const identity = await this.ensureIdentity()
      // P1-08: Re-check generation and live entitlements AFTER async identity resolution!
      if (this.disposed || this.suspendedByLicense || gen !== this.entitlementGeneration) return
      const freshLimits = this._effectivePeerLimits()
      if (freshLimits.enforced && !freshLimits.allowPeerMesh) {
        this.suspendedByLicense = true
        this.emitStatus()
        return
      }
      const allowed = this._allowedPeerHostIds(this.saved, freshLimits)
      for (const rec of this.saved.values()) {
        if (rec.revoked || this.runtimeRevokedIds.has(rec.hostId)) continue
        const existing = this.connections.get(rec.hostId)
        if (!freshLimits.enforced || allowed.has(rec.hostId)) {
          if (existing) existing.reconnectNow()
          else this._mountConnection(rec, identity, allowed, freshLimits)
        } else if (existing) {
          existing.suspend(`当前授权套餐最多连接 ${freshLimits.maxPeers} 台远端节点，该节点超出配额`)
        } else {
          this._mountConnection(rec, identity, allowed, freshLimits)
        }
      }
    }
    this.emitStatus()
  }

  status() {
    const peers = []
    for (const rec of this.saved.values()) {
      const conn = this.connections.get(rec.hostId)
      const snap = conn ? conn.snapshot() : null
      const cached = this.peerInfoCache.get(rec.hostId) || null
      const isRevoked = Boolean(rec.revoked || snap?.revoked || this.runtimeRevokedIds.has(rec.hostId))
      const persistErr = this.persistErrors.get(rec.hostId) || null
      const expectedDevId = this._savedDeviceId(rec)
      const inboundTunnel = !isRevoked && !snap?.online ? this.getInboundPeer?.(rec.hostId, expectedDevId) || null : null
      const effectiveOnline = !isRevoked && (Boolean(snap?.online) || Boolean(inboundTunnel))
      const effectiveTransport = snap?.online ? snap.transport : inboundTunnel ? inboundTunnel.transport.kind : null
      const effectiveRouteLabel = snap?.online
        ? snap.routeLabel
        : inboundTunnel
          ? inboundTunnel.transport.kind === 'lan'
            ? '局域网双向隧道'
            : '中继双向隧道'
          : snap?.routeLabel ?? null
      peers.push({
        hostId: rec.hostId,
        deviceId: deviceIdFor(Buffer.from(rec.hostStatic, 'base64url')),
        name: snap?.name || rec.name,
        platform: snap?.platform || rec.platform,
        arch: snap?.arch || rec.arch,
        version: snap?.version || rec.version,
        headless: snap ? snap.headless : rec.headless,
        grant: snap?.grant || rec.grant,
        addresses: (cached?.lanAddresses?.length ? cached.lanAddresses : null) || snap?.addresses || rec.addresses,
        relays: snap?.relays ?? rec.relays,
        pairedAt: rec.pairedAt,
        lastConnectedAt: rec.lastConnectedAt,
        revoked: isRevoked,
        state: isRevoked ? 'closing' : inboundTunnel ? 'connected' : snap?.state || 'offline',
        online: effectiveOnline,
        viaReverseTunnel: Boolean(inboundTunnel),
        transport: effectiveTransport,
        routeLabel: effectiveRouteLabel,
        latencyMs: snap?.online ? snap.latencyMs ?? null : null,
        error: persistErr || (isRevoked ? '此节点已被目标主机移除，请重新配对' : inboundTunnel ? null : snap?.error ?? null),
        agents: Array.isArray(cached?.agents) ? cached.agents : [],
        activeSessionCount: typeof cached?.activeSessionCount === 'number' ? cached.activeSessionCount : null,
        sessionCount: typeof cached?.sessionCount === 'number' ? cached.sessionCount : null,
        routineCount: typeof cached?.routineCount === 'number' ? cached.routineCount : null,
        enabledRoutineCount: typeof cached?.enabledRoutineCount === 'number' ? cached.enabledRoutineCount : null,
        system: cached?.system ?? null,
        accounts: cached?.accounts ?? null,
        dashboard: cached?.dashboard ?? null,
      })
    }
    const ap = this.activePairing
    const p = ap?.conn?.snapshot() || null
    return {
      peers,
      pairing: p
        ? {
            pairingId: ap.pairingId,
            hostId: p.hostId,
            hostName: p.name,
            state: ap.error ? 'closing' : p.state,
            code: p.confirmCode,
            expiresAt: p.confirmExpiresAt,
            transport: p.transport,
            routeLabel: p.routeLabel,
            error: ap.error || p.error,
          }
        : null,
    }
  }

  /** 解析目标主机选择器（精确 hostId 唯一命中；同名节点明确报歧义错误，禁止盲选首个，P2-01）。 */
  resolvePeer(selector) {
    const q = String(selector || '').trim()
    if (!q) return null
    const lower = q.toLowerCase()
    if (this.connections.has(q)) return { hostId: q, conn: this.connections.get(q) }
    for (const [hostId, conn] of this.connections.entries()) {
      if (hostId.toLowerCase() === lower) return { hostId, conn }
    }
    // A removed machine's identifier must never be treated as another host's alias.
    if (/^[a-z2-7]{26}$/.test(lower)) return null
    const exactNames = []
    for (const [hostId, conn] of this.connections.entries()) {
      if (conn.host.name.toLowerCase() === lower) exactNames.push({ hostId, conn })
    }
    if (exactNames.length === 1) return exactNames[0]
    if (exactNames.length > 1) {
      throw Object.assign(
        new Error(`存在多个同名节点「${q}」(${exactNames.map((x) => x.hostId).join(', ')})，请改用唯一 host_id 指定目标`),
        { code: 'AMBIGUOUS' },
      )
    }
    const fuzzy = []
    for (const [hostId, conn] of this.connections.entries()) {
      if (hostId.toLowerCase().startsWith(lower) || conn.host.name.toLowerCase().includes(lower)) {
        fuzzy.push({ hostId, conn })
      }
    }
    if (fuzzy.length === 1) return fuzzy[0]
    if (fuzzy.length > 1) {
      throw Object.assign(
        new Error(`选择器「${q}」命中多个节点 (${fuzzy.map((x) => `${x.conn.host.name}:${x.hostId}`).join(', ')})，请使用精确 host_id`),
        { code: 'AMBIGUOUS' },
      )
    }
    return null
  }

  async callPeer(selector, method, params = {}, timeoutMs = 45_000) {
    this._assertPeerMeshAllowed()
    if (this.disposed || this.suspendedByLicense) {
      throw Object.assign(new Error('当前多设备连接不可用'), { code: 'OFFLINE' })
    }
    const found = this.resolvePeer(selector)
    if (!found) {
      throw Object.assign(new Error(`未找到已配对的目标节点「${String(selector || '')}」，请先调用 list_targets 查看可用节点`), {
        code: 'NOT_FOUND',
      })
    }
    const limits = this._effectivePeerLimits()
    if (limits.enforced) {
      const allowed = this._allowedPeerHostIds(this.saved, limits)
      if (!allowed.has(found.hostId)) {
        throw Object.assign(
          new Error(`当前授权套餐最多连接 ${limits.maxPeers} 台远端节点，该节点超出当前配额`),
          { code: 'PEER_LIMIT_REACHED' },
        )
      }
    }
    if (found.conn.state === 'connected') {
      return found.conn.call(method, params, timeoutMs)
    }
    const savedRec = this.saved.get(found.hostId)
    const expectedDevId = this._savedDeviceId(savedRec)
    if (this.getInboundPeer?.(found.hostId, expectedDevId) && this.callInboundPeer) {
      return this.callInboundPeer(found.hostId, method, params, timeoutMs, expectedDevId)
    }
    return found.conn.call(method, params, timeoutMs)
  }

  /** Opens a remote desktop on a paired computer, over whichever connection is up. */
  async openDesktop(selector, params, handlers) {
    const found = this.resolvePeer(selector)
    const mux = found && (found.conn.state === 'connected' ? found.conn.mux : this.inboundLink?.(found.hostId, this._savedDeviceId(this.saved.get(found.hostId))))
    if (!mux) throw Object.assign(new Error('这台电脑当前离线'), { code: 'OFFLINE' })
    const stream = mux.view(handlers)
    try {
      await this.callPeer(found.hostId, 'remote.desktop', { ...params, action: 'open', streamId: stream.id, expectedHostId: found.hostId }, 20_000)
      return stream
    } catch (err) {
      stream.send(Buffer.from('{"op":"stop"}'))
      stream.close()
      throw err
    }
  }

  async subscribeSession(selector, sessionId) {
    return this.callPeer(selector, 'mobile.subscribe', { sessionId: sessionId ? String(sessionId) : null }, 10_000)
  }

  /** 返回多设备 `list_targets` 列表（本机 + 所有已配对远程电脑 / Linux 服务器）。 */
  async listTargets() {
    const local = await Promise.resolve(this.getLocalInfo()).catch(() => ({}))
    const targets = [
      {
        host_id: local.hostId || 'local',
        name: local.hostName || this.localName,
        is_local: true,
        platform: process.platform,
        arch: process.arch,
        headless: Boolean(local.headless),
        online: true,
        transport: 'local',
        latency_ms: 0,
        grant: 'full',
        agents: Array.isArray(local.agents) ? local.agents : [],
      },
    ]
    for (const peer of this.status().peers) {
      targets.push({
        host_id: peer.hostId,
        name: peer.name,
        is_local: false,
        platform: peer.platform,
        arch: peer.arch,
        headless: peer.headless,
        online: peer.online,
        transport: peer.transport,
        latency_ms: peer.latencyMs,
        grant: peer.grant,
        agents: peer.agents,
      })
    }
    return { targets }
  }

  dispose() {
    this.disposed = true
    this.revocationGeneration++
    this.cancelPairing(false)
    this.clearReverseSubscriptionForDevice(null)
    for (const conn of this.connections.values()) {
      conn.dispose()
    }
    this.connections.clear()
    return this.saveChain
  }
}
