import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AccountAndRelayStore, selectRelayTargets } from '../bridge/account-store.mjs'
import { createHeadlessDaemon } from '../bridge/daemon.mjs'
import { MobileLink } from '../bridge/mobile-link.mjs'
import { decodePairingLink } from '../bridge/mobile-noise.mjs'
import { PeerConnection, orderRelays, probeRelay, redeemShortCode, shouldUpgradeRelay } from '../bridge/peer-client.mjs'
import { PeerMesh } from '../bridge/peer-mesh.mjs'
import { createRelayServer, generateRelayAccessKey } from '../bridge/relay-server.mjs'

async function until(check, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await sleep(15)
  }
  assert.fail('Timed out waiting for local route')
}

async function fixture(context, capacities = [10, 10]) {
  const root = await mkdtemp(join(tmpdir(), 'hsocial-relays-'))
  const logs = []
  const log = (...args) => logs.push(args)
  const relays = []
  const links = []
  const clients = []
  context.after(async () => {
    for (const client of clients) await client.dispose()
    for (const link of links) link.dispose()
    await Promise.all(relays.map((relay) => relay.close()))
    await Promise.all(links.map((link) => link.saveChain))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const maxPairCodes of capacities) {
    const accessKey = generateRelayAccessKey()
    const server = createRelayServer({ accessKey, limits: { maxPairCodes }, log })
    const { port } = await server.listen(0, '127.0.0.1')
    const origin = `http://127.0.0.1:${port}`
    let stopped = false
    relays.push({ origin, accessKey, server, close: async () => {
      if (!stopped) await server.close()
      stopped = true
    } })
  }
  const link = (name) => {
    const value = new MobileLink({
      homeDir: join(root, name), hostName: name, lanHost: '127.0.0.1', lanPort: 0,
      advertiseLan: false, defaultRelay: '', log, dispatch: async () => ({}), subscribeEvents: () => () => {},
    })
    links.push(value)
    return value
  }
  const host = link('host')
  const peer = link('peer')
  const start = async (targets = relays) => {
    await host.init({ autoStart: false })
    await host.setRelays(targets)
    await host.setEnabled({ enabled: true })
    await until(() => host.status().relays.every((entry) => entry.connection === 'online' && entry.latencyMs > 0))
  }
  const connect = async (origins, measureRelay) => {
    await peer.init()
    const identity = await peer.ensureIdentity()
    const pairing = decodePairingLink(host.createPairing().link)
    const client = new PeerConnection({
      identity, pairing, localHostId: identity.hostId, log, measureRelay,
      host: { ...pairing, addresses: [], relays: origins },
    })
    clients.push(client)
    client.start()
    const request = await until(() => host.status().requests[0])
    await host.approvePairing({ requestId: request.code, approve: true })
    await until(() => client.snapshot().online)
    return client
  }
  return { root, host, peer, logs, relays, clients, start, connect, origins: relays.map((entry) => entry.origin) }
}

test('stable latency order, hysteresis, saved targets and untrusted ping', async () => {
  const latencies = new Map([['slow', 150], ['fast', 20], ['broken', NaN]])
  assert.deepEqual(orderRelays(['slow', 'broken', 'fast', 'fast', 'unknown'], latencies), ['fast', 'slow', 'broken', 'unknown'])
  assert.equal(shouldUpgradeRelay(100, 70), true)
  assert.equal(shouldUpgradeRelay(100, 71), false)
  assert.equal(shouldUpgradeRelay(40, 12), false)
  assert.equal(shouldUpgradeRelay(200, 160), false)
  assert.equal(shouldUpgradeRelay(100, null), false)
  const saved = [5, 4, 3, 2, 1].map((value) => ({ url: `https://r${value}.example`, lastStatus: 'ok', lastLatencyMs: value }))
  const targets = selectRelayTargets(saved, [{ origin: 'https://only.example' }])
  assert.deepEqual(targets.map((item) => item.origin), ['https://only.example', 'https://r1.example', 'https://r2.example', 'https://r3.example'])
  let cancelled = false
  const latency = await probeRelay('https://relay.example#key=not-for-network', async (url, options) => {
    assert.equal(url, 'https://relay.example/v1/ping')
    assert.equal(options.redirect, 'error')
    return new Response(new ReadableStream({ cancel() { cancelled = true } }))
  })
  assert.ok(cancelled && latency > 0)
})

test('old settings migrate, deduplicate, cap at four and retain the first key for downgrades', async (context) => {
  const { host } = await fixture(context, [])
  await host.init()
  const accessKey = generateRelayAccessKey()
  await writeFile(host.files.settings, JSON.stringify({ relayUrl: 'https://old.example', accessKey }), { mode: 0o600 })
  await host.init()
  assert.equal(host.status().relayHasKey, true)
  const migrated = JSON.parse(await readFile(host.files.settings, 'utf8'))
  assert.ok(migrated.relays[0].accessKey === accessKey)
  await host.setRelays([...host.settings.relays, 'https://old.example', ...[1, 2, 3, 4].map((id) => `https://r${id}.example`)])
  const settings = JSON.parse(await readFile(host.files.settings, 'utf8'))
  assert.equal(settings.relays.length, 4)
  assert.equal(settings.relay, 'https://old.example')
  assert.ok(settings.accessKey === accessKey && settings.relays[0].accessKey === accessKey)
  if (process.platform !== 'win32') assert.equal((await stat(host.files.settings)).mode & 0o777, 0o600)
  await host.setEnabled({ enabled: false, relayUrl: settings.relay })
  assert.equal(host.status().relays.length, 1)
  await host.setEnabled({ enabled: false, relayUrl: '' })
  assert.deepEqual(host.advertisedRelays(), [])
})

test('concurrent settings writes preserve the name, key and enabled flag; edits retire the old origin', async (context) => {
  const { host, root, relays, origins } = await fixture(context)
  await host.init()
  const store = new AccountAndRelayStore({ homeDir: root })
  const [saved] = await Promise.all([
    store.saveRelay({ url: origins[0], accessKey: relays[0].accessKey }, host),
    host.setHostName('local-name'),
    host.setEnabled({ enabled: true }),
  ])
  await until(() => host.status().relayConnection === 'online')
  assert.equal(host.status().hostName, 'local-name')
  await store.saveRelay({ id: saved.id, url: origins[1], accessKey: relays[1].accessKey }, host)
  await until(() => host.status().relayConnection === 'online')
  assert.deepEqual(host.advertisedRelays(), [origins[1]])
  const savedSettings = JSON.parse(await readFile(host.files.settings, 'utf8'))
  assert.equal(savedSettings.hostName, 'local-name')
  assert.equal(savedSettings.enabled, true)
  assert.ok(savedSettings.accessKey === relays[1].accessKey)
})

test('single relay skips client probes, pending RPC prevents LAN migration', async (context) => {
  const { start, connect, origins } = await fixture(context, [10])
  await start()
  let probes = 0
  const client = await connect(origins, () => { probes++; return 100 })
  const request = client.call('peer.info')
  await client._checkRoute(client.generation)
  await request
  assert.equal(probes, 0)
  assert.equal(client.snapshot().transport, 'relay')
})

test('two simultaneous logins, short code on both, no key in status, list or logs', async (context) => {
  const { host, start, root, relays, origins, logs } = await fixture(context)
  await start()
  const store = new AccountAndRelayStore({ homeDir: root })
  for (const relay of relays) await store.saveRelay({ url: relay.origin, accessKey: relay.accessKey })
  const pair = host.createPairing()
  await until(() => relays.every(({ server }) => server.stats().pairCodes === 1))
  for (const origin of origins) {
    const { parsed } = await redeemShortCode(pair.shortCode, origin)
    assert.deepEqual(parsed.relays, origins)
  }
  const status = host.status()
  const list = await store.listRelays(status)
  assert.ok(list.relays.every((entry) => entry.online && entry.isActive && entry.lastLatencyMs > 0))
  assert.equal(status.relayUrl, status.relays.sort((left, right) => left.latencyMs - right.latencyMs)[0].url)
  const serialized = JSON.stringify({ status, logs, list })
  assert.ok(relays.every((entry) => !serialized.includes(entry.accessKey)))
  await host.setRelays([relays[0], { origin: origins[1], accessKey: generateRelayAccessKey() }])
  await until(() => host.status().relays[1].connection === 'error')
  assert.equal(host.status().relayConnection, 'online')
  assert.equal(host.status().error, null)
})

test('a single short code conflict does not invalidate another registration', async (context) => {
  const { host, start, relays } = await fixture(context, [0, 10])
  await start()
  host.createPairing()
  await until(() => host.pairing.rejected.size && relays[1].server.stats().pairCodes)
  assert.equal(host.status().pairing.hasShortCode, true)
  await host.setRelays([relays[0]])
  host.createPairing()
  await until(() => !host.status().pairing.hasShortCode)
})

test('client picks fastest, fails over without backoff, respects streams and returns to LAN', async (context) => {
  const { host, start, connect, relays, origins } = await fixture(context)
  await start()
  const addresses = host.currentLanAddresses()
  host.currentLanAddresses = () => []
  let probes = 0
  const client = await connect(origins, async (origin) => {
    probes++
    return origin === origins[1] ? 10 : 95
  })
  assert.equal(client.snapshot().routeLabel, origins[1])
  assert.ok(client.snapshot().latencyMs > 0)
  await relays[1].close()
  await until(() => client.snapshot().online && client.snapshot().routeLabel === origins[0], 800)
  assert.equal(probes, 2)
  client.host.addresses = addresses
  const stream = client.mux.view({})
  await client._checkRoute(client.generation)
  assert.equal(client.snapshot().transport, 'relay')
  stream.close()
  const accepted = client.mux.accept(12, {})
  await client._checkRoute(client.generation)
  assert.equal(client.snapshot().transport, 'relay')
  accepted.close()
  client._scheduleRouteCheck(client.generation, 10)
  await until(() => client.snapshot().online && client.snapshot().transport === 'lan')
  assert.equal(client.routeTimer, null)
})

test('4404 falls through during pairing; idle client upgrades only when both thresholds pass', async (context) => {
  const { host, start, connect, relays, origins } = await fixture(context, [10, 10, 10])
  await start(relays.slice(1))
  host.currentLanAddresses = () => []
  const costs = [1, 40, 75]
  const client = await connect(origins, async (origin) => costs[origins.indexOf(origin)])
  assert.equal(client.snapshot().routeLabel, origins[1])
  costs[1] = 150
  client.probeCache.clear()
  client.reverseInflight++
  await client._checkRoute(client.generation)
  assert.equal(client.snapshot().routeLabel, origins[1])
  client.reverseInflight--
  await client._checkRoute(client.generation)
  await until(() => client.snapshot().online && client.snapshot().routeLabel === origins[2])
  client.dispose()
  assert.equal(client.routeTimer, null)
})

test('LAN peer and unchanged control survive relay removal; route updates persist including empty lists', async (context) => {
  const { host, peer, start, clients, relays, origins } = await fixture(context)
  await start()
  await peer.init()
  const mesh = new PeerMesh({ homeDir: peer.dir, ensureIdentity: () => peer.ensureIdentity() })
  clients.push(mesh)
  await mesh.init()
  const pair = host.createPairing()
  await until(() => relays.every((entry) => entry.server.stats().pairCodes === 1))
  await redeemShortCode(pair.shortCode, origins[0])
  await mesh.pairWithShortCode(pair.shortCode, origins.join(','))
  const request = await until(() => host.status().requests[0])
  await host.approvePairing({ requestId: request.code, approve: true })
  await until(() => mesh.status().peers[0]?.transport === 'lan')
  const hostId = host.identity.hostId
  const socket = mesh.connections.get(hostId).activeTransport
  const control = host.controls.get(origins[1]).ws
  await host.setRelays([relays[1]])
  await until(() => mesh.saved.get(hostId).relays.length === 1)
  assert.ok(host.controls.get(origins[1]).ws === control)
  await host.setRelays([])
  await until(() => mesh.saved.get(hostId).relays.length === 0)
  assert.ok(mesh.connections.get(hostId).activeTransport === socket)
  assert.equal(host.status().devices[0].transport, 'lan')
})

test('daemon combines embedded public origin and comma-separated targets; rotation preserves others', async (context) => {
  const { root, relays, origins, clients } = await fixture(context)
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = root
  context.after(() => {
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
  })
  const daemon = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: root, lanHost: '127.0.0.1', lanPort: 0, withRelay: true, relayPort: 0, relayBind: '127.0.0.1',
    advertiseLan: false, startRoutines: false, quiet: true, scrubProcessEnv: false,
    relayPublicOrigin: 'https://embedded.example', relayUrl: relays.map((item) => `${item.origin}#key=${item.accessKey}`).join(','),
  })
  clients.push(daemon)
  const online = () => daemon.mobileLink.status().relays.filter((entry) => entry.connection === 'online').length === 3
  await until(online)
  const ws = daemon.mobileLink.controls.get(origins[0]).ws
  await daemon.handleControl('relay-rotate-key')
  await until(online)
  assert.ok(daemon.mobileLink.controls.get(origins[0]).ws === ws)
  assert.deepEqual(daemon.mobileLink.advertisedRelays(), ['https://embedded.example', ...origins])
})

test('daemon accepts multiple relays from the environment without an embedded relay', async (context) => {
  const { root, relays, origins, clients } = await fixture(context)
  const original = { HSOCIAL_HOME: process.env.HSOCIAL_HOME, HSOCIAL_MOBILE_RELAY_URL: process.env.HSOCIAL_MOBILE_RELAY_URL }
  process.env.HSOCIAL_HOME = root
  process.env.HSOCIAL_MOBILE_RELAY_URL = relays.map((item) => `${item.origin}#key=${item.accessKey}`).join(', ')
  context.after(() => {
    for (const key of ['HSOCIAL_HOME', 'HSOCIAL_MOBILE_RELAY_URL']) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
  })
  const daemon = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: root, lanHost: '127.0.0.1', lanPort: 0, advertiseLan: false,
    startRoutines: false, quiet: true, scrubProcessEnv: false,
  })
  clients.push(daemon)
  await until(() => daemon.mobileLink.status().relays.filter((entry) => entry.connection === 'online').length === 2)
  assert.deepEqual(daemon.mobileLink.advertisedRelays(), origins)
})

function startBridge(clients, root, relays) {
  const preload = `import { MobileLink } from '${new URL('../bridge/mobile-link.mjs', import.meta.url)}';
    const start = MobileLink.prototype.startLanServer;
    MobileLink.prototype.startLanServer = function () {
      this.lanPort = 0; this.lanHost = '127.0.0.1'; this.advertiseLan = false; return start.call(this)
    }`
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    fileURLToPath(new URL('../bridge/server.mjs', import.meta.url)), '--stdio'], {
    env: { ...process.env, HOME: root, HSOCIAL_HOME: root, HSOCIAL_TEST_SKIP_UPDATER: '1', HSOCIAL_MOBILE_RELAY_URL: '' },
  })
  const lines = createInterface({ input: child.stdout })
  const replies = new Map()
  let leaked = false
  const inspect = (line) => { leaked ||= relays.some((item) => String(line).includes(item.accessKey)) }
  child.stderr.on('data', inspect)
  lines.on('line', (line) => {
    inspect(line)
    const message = JSON.parse(line)
    if (message.id) replies.set(message.id, message)
  })
  const closed = once(child, 'close')
  clients.push({ async dispose() {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 1500)
    await closed
    clearTimeout(timer)
    assert.equal(leaked, false)
  } })
  let nextId = 0
  const rpc = async (method, params = {}) => {
    const id = ++nextId
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    // The first reply waits for a whole bridge process to start, which is slow on a busy machine.
    const reply = await until(() => replies.get(id), 20_000)
    assert.ok(reply.ok, method)
    return reply.result
  }
  return rpc
}

test('enabled bridge startup merges previously saved relays and a settings-only origin', { timeout: 12000 }, async (context) => {
  const { root, relays, origins, clients } = await fixture(context)
  const store = new AccountAndRelayStore({ homeDir: root })
  await store.saveRelay({ url: origins[1], accessKey: relays[1].accessKey })
  await mkdir(join(root, 'mobile'), { mode: 0o700 })
  await writeFile(join(root, 'mobile', 'settings.json'), JSON.stringify({
    enabled: true, relay: origins[0], accessKey: relays[0].accessKey,
  }), { mode: 0o600 })
  const rpc = startBridge(clients, root, relays)
  await rpc('relay.list')
  await until(async () => (await rpc('mobile.status')).relays.filter((entry) => entry.connection === 'online').length === 2)
})

test('stdio bridge syncs save, enable, delete, legacy activation and quickSetup without leaking keys', { timeout: 12000 }, async (context) => {
  const { root, relays, origins, clients } = await fixture(context)
  const rpc = startBridge(clients, root, relays)
  const save = (index) => rpc('relay.save', { url: origins[index], accessKey: relays[index].accessKey })
  const saved = await save(0)
  assert.equal((await rpc('mobile.status')).enabled, false)
  await rpc('mobile.setEnabled', { enabled: true })
  await save(1)
  await until(async () => (await rpc('relay.list')).relays.filter((item) => item.isActive).length === 2)
  await rpc('relay.delete', { id: saved.id })
  assert.deepEqual((await rpc('mobile.status')).relays.map((item) => item.url), [origins[1]])
  await rpc('relay.activate', { mode: 'off' })
  await rpc('mobile.setEnabled', { enabled: false, relayUrl: `${origins[0]}#key=${relays[0].accessKey}` })
  const setup = await rpc('mobile.quickSetup', { mode: 'lan' })
  assert.deepEqual(new Set(decodePairingLink(setup.pairing.link).relays), new Set(origins))
  for (const mode of ['lan', 'custom']) {
    const result = await rpc('relay.activate', { mode, id: saved.id })
    assert.equal(result.status.relays.length, 2)
    assert.equal(result.relays.relays.length, 1)
  }
})
