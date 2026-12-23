import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AcpHost } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { describeWorkspace, sessionTools } from '../bridge/execution-context.mjs'
import { digestSession, MobileLink, remoteSessionResult } from '../bridge/mobile-link.mjs'

test('ACP approvals never grant persistent permission for a read or treat command text as a trusted MCP call', async () => {
  const ctx = { _effectiveTurnPermission: () => 'readonly' }
  const ask = (toolCall, options) => AcpHost.prototype._handleAcpPermissionRequest.call(ctx, {}, { toolCall, options })
  const options = [
    { kind: 'allow_always', optionId: 'always' },
    { kind: 'allow_once', optionId: 'once' },
    { kind: 'reject_once', optionId: 'no' },
  ]
  const read = { title: 'list_agents', kind: 'read' }
  assert.equal((await ask(read, options)).outcome.optionId, 'once')
  assert.equal((await ask(read, options.slice(0, 1))).outcome.outcome, 'cancelled')
  assert.equal((await ask({ ...read, rawInput: { command: 'echo list_agents' } }, options)).outcome.optionId, 'no')
  assert.equal((await ask({ title: 'workbench_agents', kind: 'execute' }, options)).outcome.optionId, 'no')
})

test('Model retries remain transient, Claude failures cannot leak provider output or silently succeed', {
  skip: process.platform === 'win32', timeout: 15_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-retry-'))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = home
  const events = []
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: (e) => events.push(e) })
  t.after(async () => {
    await host.dispose()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  const binary = join(home, 'provider.cjs')
  const agent = { id: 'claude-code', name: 'Claude Code', protocol: 'claude', binary, installed: true, models: [] }
  const session = host.createSession({ agentId: agent.id, mcpServerIds: [] })
  const run = (first, last, provider = agent) => {
    writeFileSync(binary, `#!${process.execPath}
      require('node:fs').readFileSync(0,'utf8')
      console.log(${JSON.stringify(JSON.stringify(first))})
      setTimeout(() => { for (const event of ${JSON.stringify(last)}) console.log(JSON.stringify(event)) }, 180)
    `, { mode: 0o700 })
    return host._executeTurn(session, provider, 'test')
  }
  const retry = { type: 'system', subtype: 'api_retry', error_status: 503, attempt: 2, error: 'private-provider-info' }
  await run(retry, [
    { type: 'assistant', error: 'api_error', message: { content: [{ type: 'text', text: 'private-provider-info' }] } },
    { type: 'result', is_error: true, result: 'private-provider-info' },
  ])
  const progress = events.find((e) => e.session?.retry)
  assert.deepEqual(progress?.session.retry, { attempt: 2, status: 503 })
  assert.match(digestSession(progress.session, true).line, /第 2 次重试/)
  assert.equal(session.entries.at(-1).kind, 'error')
  assert.match(session.entries.at(-1).text, /服务端暂时繁忙/)
  assert.doesNotMatch(JSON.stringify([events, store.state]), /private-provider-info/)
  assert.equal(host.getSanitizedSession(session.id).retry, undefined)
  const success = { type: 'result', subtype: 'success', result: 'recovered' }
  await run(retry, [success])
  assert.equal(session.entries.at(-1).text, 'recovered')
  assert.equal(host.getSanitizedSession(session.id).retry, undefined)
  await run(retry, [
    { type: 'assistant', message: { id: 'a', content: [{ type: 'text', text: 'one reply' }] } },
    success,
  ])
  assert.equal(session.entries.at(-1).text, 'one reply')
  assert.equal(session.entries.filter((e) => e.kind === 'assistant').length, 2)
  events.length = 0
  const pending = run({ type: 'error', message: 'Reconnecting... 3/5' }, [{ type: 'turn.completed' }],
    { ...agent, id: 'codex', protocol: 'codex' })
  for (let i = 0; i < 80 && !host.getSanitizedSession(session.id).retry; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.deepEqual(host.getSanitizedSession(session.id).retry, { attempt: 3 })
  host.cancelPrompt(session.id)
  await pending
  assert.equal(host.getSanitizedSession(session.id).retry, undefined)
})

test('Remote sessions keep the state but omit private workstation approval details', async (t) => {
  const result = { session: { id: 's', entries: [
    { kind: 'permission', id: 'local', command: 'private-label', localOnly: true, status: 'pending' },
    { kind: 'permission', id: 'edit', command: 'edit', status: 'pending' },
  ] }, running: true }
  const link = new MobileLink({ dispatch: async () => result, subscribeEvents: () => () => {} })
  t.after(() => link.dispose())
  const phone = { role: 'mobile', grant: 'confirm_writes', deviceId: 'phone' }
  link.devices = [phone]
  for (const method of ['acp.getSession', 'acp.updateSession']) {
    const data = await link.handleMethod(phone, method, { sessionId: 's' })
    assert.doesNotMatch(JSON.stringify(data), /private-label/)
    assert.deepEqual(data, remoteSessionResult(result))
    assert.equal(data.session.entries[0].localOnly, true)
  }
  assert.deepEqual(digestSession(result.session, true).pending.map((p) => p.id), ['edit'])
  assert.equal(result.session.entries[0].command, 'private-label')
})

const workspace = {
  getProjectSync: (id) => id === 'demo' ? { id, name: 'Demo', path: '/private/demo' } : null,
  async getEnrichedProjects() { return [this.getProjectSync('demo')] },
  async resolveProjectDir(id) { return id === 'demo' ? { dir: '/private/demo' } : null },
  isPluginEnabled: () => true,
  skills: [{ id: 'deck', name: 'Slides', path: '/private/skill' }],
  resolveRuntimeMcpServers: ({ projectId, agentId }) => projectId === 'demo' && agentId === 'codex'
    ? [{ id: 'media', name: 'media', command: 'private', args: ['private'], env: { TEST: 'private' } }]
    : [],
}

test('Workspace resolves scoped tools without exporting credentials or command configuration', async () => {
  const scope = { agentId: 'codex', projectId: 'demo' }
  const meta = await describeWorkspace(workspace, scope)
  assert.doesNotMatch(JSON.stringify(meta), /private|TEST|command/)
  assert.deepEqual(meta.mcpServers.map((s) => s.id), ['chrome-devtools', 'media'])
  assert.deepEqual(sessionTools(workspace, { ...scope, mcpServerIds: [] }), { chrome: false, servers: [] })
  assert.throws(() => sessionTools(workspace, { ...scope, agentId: 'other', mcpServerIds: ['media'] }))
  assert.throws(() => sessionTools(workspace, { ...scope, mcpServerIds: ['../other'] }))
})

test('Duplicate starts share a turn and project bindings survive restart, with no fallback on a missing directory', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-test-workspace-'))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  t.after(async () => {
    await host.dispose()
    store.saveNow()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  host.attachWorkbench(workspace)
  host.listAgents = async () => ({ agents: [{ id: 'codex', installed: true, binary: 'stub', models: [] }] })
  const runs = []
  host._executeTurn = async (s) => { runs.push(s.id); host.activeRuns.delete(s.id) }
  const args = { agentId: 'codex', text: 'review', projectId: 'demo', mcpServerIds: ['media'], clientRequestId: 'first-turn' }
  const [a, b] = await Promise.all([host.sendPrompt(args), host.sendPrompt(args)])
  assert.equal(a.sessionId, b.sessionId)
  const retry = await host.sendPrompt(Object.fromEntries(Object.entries(args).reverse()))
  assert.equal(retry.sessionId, a.sessionId)
  assert.deepEqual(runs, [a.sessionId])
  await assert.rejects(host.sendPrompt({ ...args, text: 'other' }), /相同请求/)
  await assert.rejects(host.sendPrompt({ text: 'continue', sessionId: 'missing' }), /找不到/)
  await assert.rejects(host.sendPrompt({ text: 'start', projectId: 'missing' }), /找不到/)
  assert.equal(store.state.acpSessions.length, 1)
  assert.throws(() => host.updateSessionConfig({ sessionId: a.sessionId, agentId: 'claude-code' }), /MCP/)
  assert.throws(() => host.updateSessionConfig({ sessionId: a.sessionId, projectId: null }), /MCP/)
  assert.equal(store.getSession(a.sessionId).agentId, 'codex')
  host.updateSessionConfig({ sessionId: a.sessionId, permissionMode: 'readonly' })
  assert.equal(store.getSession(a.sessionId).agentPermissionMode, 'read-only')
  host.updateSessionConfig({ sessionId: a.sessionId, permissionMode: 'confirm_writes' })
  assert.equal(store.getSession(a.sessionId).agentPermissionMode, 'workspace-write')
  assert.ok(store.saveNow())
  const loaded = new DashboardStore(() => {}).getSession(a.sessionId)
  assert.deepEqual(loaded.mcpServerIds, ['media'])
  assert.equal(await host._resolveSessionCwd(loaded, '/wrong'), '/private/demo')
  host.attachWorkbench({ ...workspace, resolveProjectDir: async () => null })
  await assert.rejects(host._resolveSessionCwd(loaded, '/wrong'), /不可用/)
  host.deleteSession(a.sessionId)
  await assert.rejects(host.sendPrompt(args), /已删除/)
  assert.deepEqual(runs, [a.sessionId])
})

test('Phone via PC to cloud keeps the least privilege, device identity and project on the final hop', async (t) => {
  const hostId = 'a'.repeat(26)
  const phone = { role: 'mobile', deviceId: 'phone', grant: 'readonly' }
  const pc = { role: 'peer', deviceId: 'pc', grant: 'full' }
  const makeLink = (device, callMeshPeer) => {
    const l = new MobileLink({ dispatch: async (method, params) => ({ method, params }), subscribeEvents: () => () => {}, callMeshPeer })
    l.devices = [device]
    t.after(() => l.dispose())
    return l
  }
  const cloud = makeLink(pc)
  cloud.identity = { hostId }
  const hub = makeLink(phone, (id, method, params) => {
    assert.equal(id, hostId)
    return cloud.handleMethod(pc, method, params)
  })
  const send = (method, params = {}) => hub.handleMethod(phone, 'mobile.peers.call', { hostId, method, params })
  const result = await send('acp.prompt', { projectId: 'demo', agentPermissionMode: 'full', permissionMode: 'full', mcpServerIds: [] })
  assert.equal(result.params.permissionCeiling, 'readonly')
  assert.equal(result.params.permissionMode, 'readonly')
  assert.equal(result.params.agentPermissionMode, undefined)
  assert.equal(result.params.projectId, 'demo')
  assert.deepEqual(result.params.mcpServerIds, [])
  await assert.rejects(send('acp.prompt', { expectedHostId: 'wrong' }))
  await assert.rejects(send('acp.permission', { decision: 'allow_once' }))
  await assert.rejects(send('bots.chat'))
  await assert.rejects(send('projects.readFile'))
  assert.equal((await send('projects.gitBranches')).method, 'projects.gitBranches')
  await assert.rejects(send('projects.gitReview', { projectId: 'demo', permissionCeiling: 'full' }), /只读/)
  await assert.rejects(send('projects.gitSwitch', { confirmed: true, permissionCeiling: 'full' }), /只读/)
  phone.grant = 'confirm_writes'
  await assert.rejects(send('projects.shareGit', { id: 'demo', enabled: true }))
  await assert.rejects(send('projects.gitReview', { expectedHostId: 'wrong' }), /不一致/)
  assert.equal((await send('projects.gitReview', { projectId: 'demo' })).params.projectId, 'demo')
  const interrupted = send('projects.gitReview', { projectId: 'demo' })
  hub.deviceGrantEpochs.set(phone.deviceId, 2)
  await assert.rejects(interrupted, /变更/)
  await assert.rejects(send('projects.gitSwitch', { confirmed: false }), /确认/)
  const switchRequest = await send('projects.gitSwitch', { confirmed: true, permissionCeiling: 'full' })
  assert.equal(switchRequest.params.permissionCeiling, 'confirm_writes')
  assert.equal(switchRequest.params.sourceDeviceId, 'pc')
  pc.grant = 'readonly'
  await assert.rejects(send('projects.gitReview', { projectId: 'demo' }), /只读/)
  await assert.rejects(send('projects.gitSwitch', { confirmed: true }), /只读/)
  pc.grant = 'full'
  assert.equal((await send('acp.prompt', { permissionCeiling: 'readonly' })).params.permissionCeiling, 'readonly')
  cloud.listMeshPeers = () => [
    { hostId: 'hub', name: 'PC', online: true, system: 'private' },
    { hostId: 'revoked', revoked: true }, { hostId: 'other' },
  ]
  assert.deepEqual(await send('bots.targets', { hostIds: ['hub', 'revoked'] }),
    { peers: [{ hostId: 'hub', name: 'PC', online: true }] })
  assert.equal((await send('bots.chat', { permissionCeiling: 'full' })).params.permissionCeiling, 'confirm_writes')
  assert.equal((await send('acp.workspace')).method, 'acp.workspace')
})

test('Phone Git review checks direct identity and revocation before returning any patch', async (t) => {
  const phone = { role: 'mobile', deviceId: 'mobile', grant: 'confirm_writes' }
  const link = new MobileLink({ dispatch: async (_method, params) => params, subscribeEvents: () => () => {} })
  t.after(() => link.dispose())
  link.devices = [phone]
  const hostId = 'a'.repeat(26)
  link.identity = { hostId }
  const review = (params) => link.handleMethod(phone, 'projects.gitReview', { projectId: 'demo', expectedHostId: hostId, ...params })
  await assert.rejects(review({ expectedHostId: null }))
  await assert.rejects(review({ expectedHostId: 'other' }))
  await assert.rejects(review({ permissionCeiling: 'readonly' }))
  const reply = await review({ relPath: 'foo.ts', staged: false, includeUntracked: true })
  assert.deepEqual(reply, { projectId: 'demo', relPath: 'foo.ts', staged: false })
  const pending = review()
  link.devices = []
  await assert.rejects(pending, /授权已变更/)
})

test('Open-source device limits share capacity without reserving all seats for peers', async (t) => {
  const link = new MobileLink({ dispatch: async () => {}, subscribeEvents: () => () => {},
    getEntitlements: () => ({ maxMobileDevices: 999, maxPeers: 999, allowPeerMesh: true }) })
  t.after(() => link.dispose())
  const limits = link._effectiveLimits()
  assert.equal(limits.maxCombinedDevices, 32)
  const phone = { deviceId: 'phone', role: 'mobile' }
  const peers = Array.from({ length: 32 }, (_, i) => ({ deviceId: `node-${i}`, role: 'peer' }))
  link.devices = [peers[0], phone]
  assert.equal(link._checkPeerEligibility(phone).ok, true)
  assert.equal(link._checkPeerEligibility(peers[0]).ok, true)
  assert.equal(link._eligibleDeviceIds([...peers, phone]).size, 32)
})
