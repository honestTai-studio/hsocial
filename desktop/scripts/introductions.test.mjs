import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Introductions } from '../bridge/introductions.mjs'
import { MobileLink } from '../bridge/mobile-link.mjs'
import { PeerMesh } from '../bridge/peer-mesh.mjs'

async function until(check, what) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(20)) if (check()) return
  assert.fail(`Timed out: ${what}`)
}

// Real encrypted connections over loopback, wired the way the desktop bridge and the server daemon do it.
async function network(t) {
  const root = await mkdtemp(join(tmpdir(), 'hs-intro-')), all = []
  t.after(async () => {
    for (const n of all) { await n.mesh.dispose(); n.link.dispose() }
    await Promise.all(all.map((n) => n.link.saveChain))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return async (name, { headless = false } = {}) => {
    const node = { name }
    node.link = new MobileLink({
      homeDir: join(root, name), hostName: name, headless, lanHost: '127.0.0.1', lanPort: 0, lanAdvertiseHost: '127.0.0.1', advertiseLan: false, defaultRelay: '',
      dispatch: async () => ({ ok: name }), subscribeEvents: () => () => {}, listMeshPeers: () => node.mesh.status().peers,
      onStatus: () => node.intro?.sync(), onReciprocalPeerReady: (host) => void node.mesh.addAuthorizedPeer(host).catch(() => {}),
    })
    node.mesh = new PeerMesh({
      homeDir: join(root, name), localName: name, ensureIdentity: () => node.link.ensureIdentity(), onStatus: () => node.intro?.sync(),
      authorizeInboundPeer: (a) => node.link.authorizePeerDevice(a),
      getLocalRoutes: () => ({ name, headless, addresses: node.link.currentLanAddresses(), relays: [] }),
    })
    all.push(node)
    await node.link.init({ autoStart: false })
    await node.link.setEnabled({ enabled: true })
    await node.mesh.init()
    node.id = node.link.identity.hostId
    node.lets = () => node.link.devices.map((d) => d.name).sort()
    if (!headless) {
      node.intro = new Introductions({ mobileLink: node.link, peerMesh: node.mesh })
      node.link.introductions = node.intro
      node.link.onHostIntroduced = (host) => { if (node.mesh.saved.get(host?.hostId)?.revoked !== false) void node.mesh.addAuthorizedPeer(host).catch(() => {}) }
    }
    return node
  }
}
async function pair(from, to, grant = 'full', back = 'full') {
  await from.mesh.pairWithLink(to.link.createPairing().link, { bidirectional: true, reciprocalGrant: back })
  await until(() => to.link.status().requests.length, 'a pairing request')
  // Every process here reports the same platform; servers are told apart by being headless.
  await to.link.approvePairing({ requestId: to.link.status().requests[0].requestId, approve: true, grant })
  await until(() => from.mesh.status().peers.find((p) => p.hostId === to.id)?.online, `${from.name} reaches ${to.name}`)
}
const reaches = (a, b) => a.mesh.status().peers.some((p) => p.hostId === b.id && p.online && !p.revoked)

test('paired once with one computer, the others reach each other directly', async (t) => {
  const make = await network(t)
  const mac = await make('mac'), win = await make('win'), server = await make('server', { headless: true })
  await pair(mac, server)
  assert.deepEqual(mac.lets(), [], 'the server was not let in')
  await pair(win, mac)
  await until(() => reaches(win, server), 'win reaches the server without pairing with it')
  assert.deepEqual(server.lets(), ['mac', 'win'])

  // Direct means direct: it still works when the computer that introduced them is off.
  const phone = win.link.devices.concat(mac.link.devices).find((d) => d.name === 'win')
  assert.ok(mac.intro.route(server.id, phone.deviceId).addresses.length)
  assert.equal(mac.intro.route(server.id, 'someone else'), null)
  mac.link.disconnect(); await mac.mesh.dispose()
  assert.equal((await win.mesh.callPeer(server.id, 'peer.info', {}, 3000)).hostName, 'server')
  assert.ok(!win.lets().includes('server'), 'control stays one way')
})

test('removing or limiting a device at the introducer reaches the server too', async (t) => {
  const make = await network(t)
  const mac = await make('mac'), win = await make('win'), server = await make('server', { headless: true })
  await pair(mac, server)
  await pair(win, mac)
  await until(() => reaches(win, server), 'win reaches the server')
  const id = mac.link.devices.find((d) => d.name === 'win').deviceId, there = () => server.link.devices.find((d) => d.deviceId === id)
  await mac.link.setDeviceGrant(id, 'readonly')
  await until(() => there().grant === 'readonly', 'the lower grant arrives')
  // The server's own, lower choice is kept when the introducer gives more again.
  await server.link.setDeviceGrant(id, 'readonly')
  await mac.link.setDeviceGrant(id, 'full')
  await sleep(200)
  assert.equal(there().grant, 'readonly')
  await mac.link.revokeDevice(id)
  await until(() => !there() && !reaches(win, server), 'the server drops it')
})

test('only a computer with full access may introduce, never a server, and a removed device stays away', async (t) => {
  const make = await network(t)
  const mac = await make('mac'), server = await make('server', { headless: true })
  await pair(mac, server, 'confirm_writes')
  mac.intro = null // this test sends the lists itself
  const me = { deviceId: server.link.devices[0].deviceId }, guest = { staticKey: Buffer.alloc(32, 7).toString('base64url'), role: 'mobile', name: 'x', grant: 'full' }
  await assert.rejects(server.link._introduce(me, { devices: [guest] }), /完全访问/)
  await server.link.setDeviceGrant(me.deviceId, 'full')
  const { accepted } = await server.link._introduce(me, { devices: [guest, { ...guest, staticKey: Buffer.alloc(32, 8).toString('base64url'), platform: 'linux' }] })
  assert.equal(accepted.length, 1, 'servers are not introduced')
  assert.equal(server.link.devices.find((d) => d.deviceId === accepted[0]).remoteControl, false)
  await server.link.revokeDevice(accepted[0])
  assert.deepEqual((await server.link._introduce(me, { devices: [guest] })).accepted, [])
  await assert.rejects(server.link._introduce({ deviceId: accepted[0] }, { devices: [] }), /完全访问/)

  // A personal computer does not take introductions from a server.
  await mac.link.authorizePeerDevice({ staticKey: Buffer.alloc(32, 9), name: 'srv', platform: 'linux', grant: 'full' })
  await assert.rejects(mac.link._introduce({ deviceId: mac.link.devices[0].deviceId }, { devices: [guest] }), /服务器不能/)
})
