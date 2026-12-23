// 局域网 mDNS 附近设备发现（MeshDiscovery，纯开源本地局域网模式）
// - 监听本地局域网 mDNS（_hsocial._tcp.local），发现同网段内的其他 hsocial 主机；
// - 当已配对节点在局域网内 IP 变动时，自动刷新 PeerMesh 路由地址以保持低延迟直连。
import { startLanBrowser } from './mobile-mdns.mjs'
import { resolveFriendlyOsLabel } from './mobile-link.mjs'

const HOST_ID_RE = /^[a-z2-7]{26}$/

function cleanStr(raw, max = 64) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, max)
}

function cleanAddresses(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()))].slice(0, 8)
}

export class MeshDiscovery {
  constructor({
    mobileLink,
    peerMesh,
    appVersion = '0.0.0',
    headless = false,
    enableLanBrowser = true,
    onChange,
    log,
  }) {
    this.mobileLink = mobileLink
    this.peerMesh = peerMesh
    this.appVersion = String(appVersion || '0.0.0')
    this.headless = Boolean(headless)
    this.enableLanBrowser = enableLanBrowser !== false
    this.onChange = typeof onChange === 'function' ? onChange : () => {}
    this.log = typeof log === 'function' ? log : () => {}

    this.active = false
    this.disposed = false
    this.lanBrowser = null
    /** hostId -> LAN mDNS discovered record */
    this.lanPeers = new Map()
    this.lastSyncAt = null
    this.lastEmittedSig = ''
  }

  _selfHostId() {
    return this.mobileLink?.status?.()?.hostId || ''
  }

  start() {
    if (this.disposed || this.active) return
    this.active = true
    if (this.enableLanBrowser) {
      this._ensureLanBrowser()
    }
    this._emitIfChanged(true)
  }

  stop() {
    const wasActive = this.active || this.lanPeers.size > 0
    this.active = false
    if (this.lanBrowser) {
      this.lanBrowser.stop()
      this.lanBrowser = null
    }
    this.lanPeers.clear()
    if (wasActive) this._emitIfChanged(true)
  }

  reconcileEntitlements() {
    if (this.disposed) return
    if (!this.active) this.start()
  }

  onMobileLinkDisabled() {
    this._emitIfChanged(true)
  }

  dispose() {
    this.disposed = true
    this.stop()
  }

  _ensureLanBrowser() {
    if (this.lanBrowser || !this.enableLanBrowser || this.disposed) return
    this.lanBrowser = startLanBrowser({
      onUpdate: (services) => this._onLanServicesUpdated(services),
      log: this.log,
    })
  }

  _onLanServicesUpdated(services) {
    if (this.disposed || !this.active) return
    const selfId = this._selfHostId()
    const next = new Map()
    for (const svc of Array.isArray(services) ? services : []) {
      const hostId = String(svc?.hostId || '').trim().toLowerCase()
      if (!HOST_ID_RE.test(hostId) || hostId === selfId) continue
      const addresses = cleanAddresses(svc.addresses)
      if (addresses.length === 0) continue
      next.set(hostId, {
        hostId,
        name: cleanStr(svc.name || hostId, 64),
        platform: cleanStr(svc.platform || 'unknown', 24),
        osLabel: cleanStr(svc.osLabel || resolveFriendlyOsLabel(svc.platform), 64),
        arch: cleanStr(svc.arch || '', 24),
        version: cleanStr(svc.version || '', 24),
        headless: Boolean(svc.headless),
        addresses,
        seenAt: svc.seenAt || Date.now(),
      })
      // 若该主机已配对，及时刷新局域网直连地址
      if (this.peerMesh?.updatePeerRoutes) {
        void this.peerMesh.updatePeerRoutes(hostId, { addresses }).catch(() => {})
      }
    }
    this.lanPeers = next
    this.lastSyncAt = Date.now()
    this._emitIfChanged()
  }

  async syncNow({ scanLan = true } = {}) {
    if (this.disposed) return this.status()
    if (!this.active) this.start()
    if (scanLan && this.lanBrowser?.refresh) {
      try {
        await this.lanBrowser.refresh()
      } catch {}
    }
    this.lastSyncAt = Date.now()
    this._emitIfChanged()
    return this.status()
  }

  async sendInvite() {
    throw Object.assign(new Error('当前开源版本不支持云端自动邀请，请使用二维码或配对链接进行端到端加密配对'), {
      code: 'UNSUPPORTED',
    })
  }

  async respondInvite() {
    throw Object.assign(new Error('当前开源版本不支持云端邀请审批，请使用配对链接或扫码配对'), {
      code: 'UNSUPPORTED',
    })
  }

  async respondMobileRequest() {
    throw Object.assign(new Error('当前开源版本已移除云端手机登录请求，请通过二维码配对连接手机'), {
      code: 'UNSUPPORTED',
    })
  }

  async cancelOutgoingInvite() {
    return { ok: true }
  }

  status() {
    const peerList = (this.peerMesh?.status?.()?.peers || []).filter((p) => !p.revoked)
    const pairedById = new Map(peerList.map((p) => [p.hostId, p]))
    const lanOnlyPeers = []
    for (const lp of this.lanPeers.values()) {
      const matched = pairedById.get(lp.hostId)
      lanOnlyPeers.push({
        hostId: lp.hostId,
        name: lp.name,
        platform: lp.platform,
        arch: lp.arch,
        addresses: lp.addresses,
        lastSeenAt: lp.seenAt || Date.now(),
        paired: Boolean(matched),
        pairedOnline: Boolean(matched?.online),
      })
    }
    lanOnlyPeers.sort((a, b) => Number(a.paired) - Number(b.paired) || a.name.localeCompare(b.name))
    return {
      active: this.active,
      lanBrowsing: Boolean(this.lanBrowser),
      lastSyncAt: this.lastSyncAt,
      lastSyncError: null,
      sameCardPeers: [],
      lanOnlyPeers,
      incomingInvites: [],
      incomingMobileRequests: [],
      outgoingInvites: [],
    }
  }

  _emitIfChanged(force = false) {
    const snap = this.status()
    const sig = JSON.stringify({
      active: snap.active,
      lanOnlyPeers: snap.lanOnlyPeers.map((n) => [n.hostId, n.name, n.paired, n.pairedOnline, n.addresses]),
    })
    if (!force && sig === this.lastEmittedSig) return
    this.lastEmittedSig = sig
    try {
      this.onChange(snap)
    } catch {}
  }
}
