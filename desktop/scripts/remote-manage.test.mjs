import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MobileLink } from '../bridge/mobile-link.mjs'
import { PROVIDER_METHODS } from '../bridge/provider-switch.mjs'
import { WorkbenchManager } from '../bridge/workbench-manager.mjs'

const hostId = 'a'.repeat(26)

function makeLink(t, grant, { role = 'mobile', dispatch, ...options } = {}) {
  const calls = []
  const link = new MobileLink({
    dispatch: async (method, params) => { calls.push({ method, params }); return dispatch ? dispatch(method, params) : {} },
    subscribeEvents: () => () => {}, ...options,
  })
  link.identity = { hostId }
  link.mutateDevices = async (fn) => {
    const result = await fn(link.devices)
    if (result.changed) link.devices = result.devices
    return result
  }
  const peer = { role, grant, deviceId: 'phone', stage: 'open' }
  link.devices = [{ role, grant, deviceId: 'phone', name: 'iPhone' }]
  t.after(() => link.dispose())
  return { link, peer, calls, call: (method, params = {}) => link.handleMethod(peer, method, { expectedHostId: hostId, ...params }) }
}

test('This computer can give a phone full access, and the phone cannot raise itself', async (t) => {
  const { link, call, calls } = makeLink(t, 'confirm_writes')
  await assert.rejects(call('acp.prompt', { text: 'x', permissionMode: 'full' }), { code: 'restricted' })
  await assert.rejects(call('mobile.setGrant', { deviceId: 'phone', grant: 'full' }), { code: 'restricted' })
  await assert.rejects(call('mobile.setRemote', { deviceId: 'phone', enabled: true }), { code: 'restricted' })
  assert.deepEqual(await link.setDeviceGrant('phone', 'full'), { ok: true, grant: 'full' })
  assert.equal(link.getDeviceGrantState('phone').grant, 'full')
  link.devices[0].grant = 'full'
  const { link: next, call: send, calls: sent } = makeLink(t, 'full')
  await send('acp.prompt', { text: 'x', permissionMode: 'full' })
  assert.equal(sent[0].params.permissionMode, 'full')
  assert.equal(sent[0].params.permissionCeiling, 'full')
  // A readonly ceiling from an earlier hop still wins.
  await assert.rejects(send('plugins.toggle', { id: 'x', enabled: true, permissionCeiling: 'readonly' }), { code: 'grant_required' })
  await next.setDeviceGrant('phone', 'readonly')
  await assert.rejects(send('plugins.toggle', { id: 'x', enabled: true }), { code: 'grant_required' })
  assert.equal(calls.length, 0)
})

test('Management follows the grant and never reaches unlisted methods', async (t) => {
  const readonly = makeLink(t, 'readonly')
  await readonly.call('plugins.list')
  await assert.rejects(readonly.call('auth.overview'), { code: 'grant_required' })
  await assert.rejects(readonly.call('config.list'), { code: 'grant_required' })
  const confirm = makeLink(t, 'confirm_writes')
  await confirm.call('mcp.check', { id: 'm' })
  for (const method of ['plugins.toggle', 'mcp.add', 'marketplace.install', 'auth.use', 'auth.logout', 'config.set',
    'projects.add', 'projects.readFile', 'acp.installAgent', 'browser.launchSubAccount', 'workspace.instructions']) {
    await assert.rejects(confirm.call(method, { id: 'x' }), { code: 'grant_required' }, method)
  }
  assert.deepEqual(confirm.calls.map((c) => c.method), ['mcp.check'])
  const full = makeLink(t, 'full')
  for (const method of ['auth.login', 'browser.connect', 'mcp.install', 'relay.save', 'updater.setPrefs', 'command.run', 'cli.exec',
    'mobile.approvePairing', 'updater.install', 'constructor', 'toString']) {
    await assert.rejects(full.call(method), { code: 'restricted' }, method)
  }
  assert.equal(full.calls.length, 0)
})

test('Only named parameters reach this computer', async (t) => {
  const { call, calls } = makeLink(t, 'full')
  await call('marketplace.install', { id: 'weibo', packageUrl: 'https://example.invalid/a.tgz', packagePath: '/tmp/a.tgz' })
  assert.deepEqual(calls.at(-1).params, { id: 'weibo' })
  await assert.rejects(call('marketplace.install', { packageUrl: 'https://example.invalid/a.tgz' }), { code: 'invalid_params' })
  await call('auth.use', { platform: 'x', account: 'main', cookie: 'c' })
  assert.deepEqual(calls.at(-1).params, { platform: 'x', account: 'main', confirm: true })
  await assert.rejects(call('auth.logout', { platform: 'x' }), { code: 'invalid_params' })
  await call('browser.captureOneClick', { platform: 'x', cdpUrl: 'http://127.0.0.1:1', profile: 'p', overwrite: true })
  assert.deepEqual(calls.at(-1).params, { platform: 'x', openLoginIfNeeded: false, accountMode: 'auto', confirm: true })
  await assert.rejects(call('browser.close', { sessionId: 'default' }), { code: 'restricted' })
  await call('files.readAgent', { target: 'project-files/p/a', remote: false })
  assert.equal(calls.at(-1).params.remote, true)
  await assert.rejects(call('plugins.list', { expectedHostId: 'b'.repeat(26) }), { code: 'invalid_target' })
})

test('Lists leave out commands, paths, secrets and cookie details', async (t) => {
  const results = {
    'plugins.list': {
      plugins: [], projects: [{ path: '/private/p' }],
      customPlugins: [{ id: 'm', name: 'M', command: 'private-cmd', args: ['private-arg'], url: 'https://private', envKeys: ['TOKEN'], envRefs: { TOKEN: '$PRIVATE' }, enabled: true, lastCheck: { status: 'connected', stderrTail: 'private', tools: [{ name: 'a' }] } }],
      discoveredMcps: [{ id: 'd', name: 'D', command: 'private', sources: [{ agentName: 'Codex', configPath: '/private' }] }],
      mcpCatalog: [{ id: 'c', name: 'C', command: 'private' }], skills: [{ id: 's', name: 'S', path: '/private/s' }],
    },
    'auth.overview': { summary: {}, isolatedProfiles: ['private'], platforms: [{ platformId: 'x', name: 'X', accounts: [{ platform: 'x', account: 'main', status: 'healthy', browser_profile: 'private', cookie_count: 3, key_cookies: { present: ['private'] }, fingerprint: { ua: 'private' }, user: { id: '1', name: 'N', avatar: 'private' } }] }] },
    'marketplace.list': { catalog: [{ id: 'w', downloadUrl: 'https://private', mcpSpec: { env: 'private' } }], platforms: [] },
  }
  const { call } = makeLink(t, 'full', { dispatch: (method) => results[method] })
  for (const method of Object.keys(results)) assert.doesNotMatch(JSON.stringify(await call(method)), /private/i, method)
  const tools = await call('plugins.list')
  assert.deepEqual(tools.customPlugins[0].envKeys, ['TOKEN'])
  assert.deepEqual(tools.customPlugins[0].lastCheck.tools.map((x) => x.name), ['a'])
  assert.equal((await call('auth.overview')).platforms[0].accounts[0].user.name, 'N')
})

test('Providers on another computer: viewing needs write access, changing needs full, and extras are dropped', async (t) => {
  const readonly = makeLink(t, 'readonly')
  await assert.rejects(readonly.call('providers.list'), { code: 'grant_required' })
  const confirm = makeLink(t, 'confirm_writes')
  await confirm.call('providers.list')
  for (const method of PROVIDER_METHODS.filter((m) => m !== 'providers.list')) await assert.rejects(confirm.call(method, { agentId: 'codex', id: 'x' }), { code: 'grant_required' }, method)
  assert.equal(confirm.calls.length, 1)
  const full = makeLink(t, 'full')
  for (const method of PROVIDER_METHODS) await full.call(method, { agentId: 'codex', id: 'x' })
  await full.call('providers.save', { agentId: 'codex', provider: { name: 'P', key: 'k', extra: { ref: 'other' } } })
  assert.deepEqual(full.calls.at(-1).params, { agentId: 'codex', provider: { name: 'P', key: 'k' } })
})

test('usage.sessions is readonly, strips extra params and sanitizes session rows', async (t) => {
  const readonly = makeLink(t, 'readonly', {
    dispatch: (_method, params) => ({
      items: [{
        sessionKey: 's1', agentId: 'codex', model: 'gpt-5', models: ['gpt-5'],
        project: 'demo', sourceKind: 'codex', day: '2026-12-25',
        startedAt: '2026-12-25T01:00:00Z', lastAt: '2026-12-25T02:00:00Z',
        inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 0, totalTokens: 170, requests: 2, cacheHitRate: 17,
        secretPath: '/Users/private/secret',
      }],
      total: 1, page: 1, pageSize: 10, totalPages: 1, scannedAt: '2026-12-25T02:00:00Z',
      echoed: params,
    }),
  })
  const res = await readonly.call('usage.sessions', { range: '7d', page: 1, pageSize: 10, injected: 'bad' })
  assert.equal(res.total, 1)
  assert.equal(res.items[0].project, 'demo')
  assert.ok(!JSON.stringify(res).includes('secretPath'))
  assert.equal(readonly.calls[0].params.injected, undefined)
})

test('A forwarded change needs full access on both computers', async (t) => {
  const target = 'b'.repeat(26)
  const cloud = makeLink(t, 'full', { role: 'peer' })
  cloud.link.identity = { hostId: target }
  const setup = (grant) => makeLink(t, grant, {
    callMeshPeer: (id, method, params) => { assert.equal(id, target); return cloud.link.handleMethod(cloud.peer, method, params) },
  })
  const toggle = (hub) => hub.call('mobile.peers.call', { hostId: target, method: 'plugins.toggle', params: { id: 'x', enabled: false, permissionCeiling: 'full' } })
  await assert.rejects(toggle(setup('confirm_writes')), { code: 'grant_required' })
  assert.equal(cloud.calls.length, 0)
  const hub = setup('full')
  await toggle(hub)
  assert.deepEqual(cloud.calls.at(-1), { method: 'plugins.toggle', params: { id: 'x', enabled: false } })
  cloud.link.devices[0].grant = 'confirm_writes'
  await assert.rejects(toggle(hub), { code: 'grant_required' })
  await assert.rejects(hub.call('mobile.peers.call', { hostId: target, method: 'auth.login' }), { code: 'restricted' })
})

test('A read is dropped when the grant changes while it runs', async (t) => {
  let release
  const { link, call } = makeLink(t, 'full', { dispatch: () => new Promise((r) => { release = r }) })
  const pending = call('projects.readFile', { projectId: 'p', relPath: 'a' })
  await new Promise((r) => setImmediate(r))
  await link.setDeviceGrant('phone', 'confirm_writes')
  release({ text: 'secret' })
  await assert.rejects(pending, { code: 'restricted' })
})

test('Devices are told to re-read agents, without the job details', (t) => {
  const { link, peer } = makeLink(t, 'readonly')
  const sent = []
  link.peers.add(peer)
  link.sendSecure = (_peer, message) => sent.push(message.event)
  link.forwardEvent({ channel: 'agent:lifecycle', reason: 'job_progress', job: {} })
  link.forwardEvent({ channel: 'agent:lifecycle', reason: 'job_completed', job: { message: 'private' } })
  assert.deepEqual(sent, [{ channel: 'agents:changed' }])
  link.peers.clear()
})

test('The marketplace page can add a catalog server and a pasted configuration', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-manage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manager = new WorkbenchManager({ homeDir: dir, skillRoots: [] })
  assert.equal((await manager.addMcpServer({ catalogId: 'io.github.modelcontextprotocol/memory' })).name, 'Memory Graph')
  assert.equal((await manager.addMcpServer({ rawInput: 'npx -y demo-mcp', name: 'demo' })).command.includes('npx'), true)
  await manager.saveChain
  manager.dispose()
})
