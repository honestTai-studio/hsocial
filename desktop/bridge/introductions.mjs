// Pair once, reach everything. A computer the user paired with tells its other devices about each
// other, so a phone talks to a server directly instead of through this computer. Only public keys
// and addresses are exchanged, and nobody gets more access than they already had through this one.
//
// The list is sent as a whole each time: a device the user removed here, or gave less access, is
// removed or limited there too, as soon as that device is reachable.
const PLATFORM_SERVER = 'linux'
const rank = { readonly: 0, confirm_writes: 1, full: 2 }

export class Introductions {
  constructor({ mobileLink, peerMesh, log = () => {} }) {
    Object.assign(this, { mobileLink, peerMesh, log })
    /** hostId -> device ids that host lets in because of us */
    this.accepted = new Map()
    this.sent = new Map()
    this.busy = new Map()
  }

  /** The user's own devices. Servers are reached, they never reach. Introduced ones are not passed on. */
  _devices(except) {
    return this.mobileLink.devices
      .filter((d) => !d.introducedBy && d.hostId !== except && d.platform !== PLATFORM_SERVER && !this.peerMesh.saved.get(d.hostId)?.headless)
      .map((d) => ({ staticKey: d.staticKey, hostId: d.hostId ?? null, name: d.name, model: d.model || '', role: d.role, platform: d.platform, grant: d.grant, ...(d.remoteOff && { remote: false }) }))
  }

  /** What a computer needs to reach the others directly. */
  _hosts(target) {
    const own = this.mobileLink.devices.find((d) => d.role === 'peer' && d.hostId === target.hostId)
    if (!own || target.headless) return []
    return [...this.peerMesh.saved.values()]
      .filter((p) => !p.revoked && p.hostId !== target.hostId && this.accepted.get(p.hostId)?.has(own.deviceId))
      .map(({ hostId, hostStatic, name, platform, arch, version, headless, addresses, relays }) => ({ hostId, hostStatic, name, platform, arch, version, headless, addresses, relays }))
  }

  /** Called whenever devices or connections change. Sends only what is new to a host. */
  sync() {
    for (const peer of this.peerMesh.status().peers) {
      // A host that went away gets the list again when it is back: it may have been changed meanwhile.
      if (!peer.online) this.sent.delete(peer.hostId)
      else if (!peer.revoked && rank[peer.grant] === rank.full) void this._send(peer.hostId)
    }
  }

  async _send(hostId) {
    if (this.busy.get(hostId)) { this.busy.set(hostId, 'again'); return }
    const target = this.peerMesh.saved.get(hostId)
    if (!target) return
    const payload = { devices: this._devices(hostId), hosts: this._hosts(target) }
    const key = JSON.stringify(payload)
    if (this.sent.get(hostId) === key) return
    this.sent.set(hostId, key)
    this.busy.set(hostId, 'sending')
    try {
      const res = await this.peerMesh.callPeer(hostId, 'mesh.introduce', { ...payload, expectedHostId: hostId }, 15_000)
      this.accepted.set(hostId, new Set(Array.isArray(res?.accepted) ? res.accepted.map(String) : []))
      this.mobileLink.emitPeers?.()
    } catch (err) {
      // An older version does not know this. It keeps working through this computer.
      if (!['restricted', 'unsupported'].includes(err?.code)) this.sent.delete(hostId)
      this.log('introducing devices skipped', err?.message)
    } finally {
      const again = this.busy.get(hostId) === 'again'
      this.busy.delete(hostId)
      if (again) void this._send(hostId)
      else this._othersNeed(hostId)
    }
  }

  /** A computer can only be told about a host once that host lets it in. */
  _othersNeed(done) {
    for (const peer of this.peerMesh.status().peers) {
      if (peer.hostId !== done && peer.online && !peer.revoked && !peer.headless && peer.grant === 'full') void this._send(peer.hostId)
    }
  }

  /** Removing a host here also takes back whom it let in because of us. */
  async withdraw(hostId) {
    this.accepted.delete(hostId)
    this.sent.delete(hostId)
    if (this.peerMesh.status().peers.some((p) => p.hostId === hostId && p.online && p.grant === 'full')) {
      await this.peerMesh.callPeer(hostId, 'mesh.introduce', { devices: [], hosts: [], expectedHostId: hostId }, 5000).catch(() => {})
    }
  }

  /** How `deviceId` reaches a host by itself, or null. */
  route(hostId, deviceId) {
    const p = this.accepted.get(hostId)?.has(deviceId) ? this.peerMesh.saved.get(hostId) : null
    return p && !p.revoked ? { hostStatic: p.hostStatic, addresses: p.addresses, relays: p.relays } : null
  }
}
