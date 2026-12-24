import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpHost } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { MobileLink, remoteSessionResult } from '../bridge/mobile-link.mjs'
import { RemoteControl } from '../bridge/remote-control.mjs'
import { WorkspaceComputer } from '../bridge/workspace-computer.mjs'
import { WorkspaceTools } from '../bridge/workspace-tools.mjs'

const hostId = 'a'.repeat(26)

function setup(t) {
  const previous = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-remote-'))
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  const project = { id: 'demo', name: 'Demo', path: home }
  host.attachWorkbench({
    getProjectSync: (id) => id === 'demo' ? project : null,
    resolveProjectDir: async () => ({ dir: home }),
  })
  const tools = new WorkspaceTools(host)
  const driven = []
  tools.computer = new WorkspaceComputer(async (req) => {
    driven.push(req)
    if (req.action === 'status') return { trusted: true, screenRecording: true }
    if (req.action === 'apps') return { apps: [{ pid: 7, name: 'Notes', bundle: 'notes', launch: 1 }] }
    if (req.action === 'windows') return { windows: [{ index: 0, title: 'Draft' }] }
    if (req.action === 'screenshot') return { image: 'aGk=', width: 800, height: 600, title: 'Draft' }
    return { ok: true, title: 'Draft' }
  })
  host.workspaceTools = tools
  const session = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'full' })
  host.activeRuns.set(session.id, { permissionMode: 'full', abort() {} })
  const agent = (tool, action, props) => host._handleCollabCall({ tool, args: { action, ...props }, callerSessionId: session.id })
  const link = new MobileLink({ dispatch: async (method, params) => ({ ok: true, method, params }), subscribeEvents: () => () => {} })
  link.identity = { hostId }
  link.remote = new RemoteControl(tools)
  // Keep the device list in memory; persistence has its own tests.
  link.mutateDevices = async (fn) => {
    const result = await fn(link.devices)
    if (result.changed) link.devices = result.devices
    return result
  }
  const phone = { role: 'mobile', grant: 'confirm_writes', deviceId: 'phone' }
  link.devices = [{ ...phone }]
  const call = (method, params = {}) => link.handleMethod(phone, `remote.${method}`, { expectedHostId: hostId, ...params })
  t.after(async () => {
    link.dispose()
    await tools.dispose()
    await host.dispose()
    store.saveNow()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return { agent, call, driven, host, link, phone, session, tools }
}

async function readUntil(call, id, pattern) {
  let cursor = 0
  let text = ''
  for (let i = 0; i < 40; i++) {
    const r = await call('terminal', { action: 'read', id, cursor, waitMs: 500 })
    cursor = r.cursor
    text += r.output
    if (pattern.test(text)) return { text, cursor }
  }
  assert.fail(`no ${pattern} in terminal output`)
}

test('Remote control stays off until this computer allows the device', async (t) => {
  const { call, link, phone } = setup(t)
  assert.deepEqual(await call('status'), { allowed: false, reason: 'switch', hop: 'target' })
  await assert.rejects(call('terminal', { action: 'run' }), { code: 'remote_disabled' })
  // The phone has no way to turn it on, and the local-only tools stay closed.
  await assert.rejects(link.handleMethod(phone, 'mobile.setRemote', { deviceId: 'phone', enabled: true }), { code: 'restricted' })
  await assert.rejects(link.handleMethod(phone, 'workspace.terminal', { action: 'run' }), { code: 'restricted' })
  await link.setDeviceRemote('phone', true)
  assert.equal((await call('status')).allowed, true)
  await assert.rejects(link.handleMethod(phone, 'remote.status', {}), { code: 'invalid_target' })
  await assert.rejects(call('status', { expectedHostId: 'other' }), { code: 'invalid_target' })
  assert.equal((await call('status', { permissionCeiling: 'readonly' })).reason, 'readonly')
  link.devices[0].grant = 'readonly'
  assert.equal((await call('status')).reason, 'readonly')
  link.devices = []
  assert.equal((await call('status')).allowed, false)
})

test('Phone terminal runs, resumes from its cursor, and stops with the switch', async (t) => {
  const { call, link } = setup(t)
  await link.setDeviceRemote('phone', true)
  const { id, agent } = await call('terminal', { action: 'run', projectId: 'demo', cols: 50, rows: 20 })
  assert.equal(agent, false)
  await call('terminal', { action: 'input', id, data: 'echo re""mote-ok\r' })
  const { cursor } = await readUntil(call, id, /remote-ok/)
  assert.equal((await call('status')).terminals[0].projectName, 'Demo')
  // Let the prompt settle, then a waiting read must not outlive the permission.
  let end = cursor
  for (let r; (r = await call('terminal', { action: 'read', id, cursor: end, waitMs: 400 })).cursor !== end;) end = r.cursor
  const waiting = assert.rejects(call('terminal', { action: 'read', id, cursor: end, waitMs: 5000 }), { code: 'remote_disabled' })
  await link.setDeviceRemote('phone', false)
  await waiting
  await assert.rejects(call('terminal', { action: 'input', id, data: 'x' }), { code: 'remote_disabled' })
})

test('Phone reads keep surrogate pairs whole across chunks', async (t) => {
  const { call, link, tools } = setup(t)
  await link.setDeviceRemote('phone', true)
  const { id } = await call('terminal', { action: 'run' })
  const rec = tools.terminals.sessions.get(id)
  rec.child.kill()
  while (rec.exitCode === null) await new Promise((r) => setTimeout(r, 20))
  rec.buffer = `${'a'.repeat(65535)}😀z`
  rec.end = rec.buffer.length
  const first = await call('terminal', { action: 'read', id, cursor: 0 })
  assert.equal(first.output.length, 65535)
  assert.equal((await call('terminal', { action: 'read', id, cursor: first.cursor })).output, '😀z')
})

test('An agent terminal is view-only on the phone until an explicit takeover', async (t) => {
  const { agent, call, host, link, session } = setup(t)
  await link.setDeviceRemote('phone', true)
  // Full access runs commands without asking; this covers the approval path.
  session.permissionMode = 'confirm_writes'
  host.activeRuns.get(session.id).permissionMode = 'confirm_writes'
  const started = agent('terminal', 'run', { command: 'echo agent-out; sleep 20' })
  for (let i = 0; i < 300 && !host.pendingPermissions.size; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(host.pendingPermissions.size, 1)
  const [permissionId] = host.pendingPermissions.keys()
  // Opening the agent's terminal can be approved from a paired phone (single-use; read-only phones stay blocked).
  const readonlyPhone = { role: 'mobile', grant: 'readonly', deviceId: 'ro' }
  await assert.rejects(
    link.handleMethod(readonlyPhone, 'acp.permission', { sessionId: session.id, permissionId, decision: 'allow_once' }),
    { code: 'restricted' },
  )
  host.respondPermission({ sessionId: session.id, permissionId, decision: 'allow_always', remote: true })
  assert.equal(host.alwaysAllowedSessions.has(session.id), false)
  const { id } = await started
  await readUntil(call, id, /agent-out/)
  const { agents } = await call('status')
  assert.deepEqual(agents.map((a) => [a.tool, a.state, a.id, a.sessionId]), [['terminal', 'using', id, session.id]])
  for (const [action, extra] of [['input', { data: 'x' }], ['resize', { cols: 40, rows: 20 }], ['close', {}]]) {
    await assert.rejects(call('terminal', { action, id, ...extra }), { code: 'needs_takeover' })
  }
  assert.equal((await call('terminal', { action: 'take', id })).held, true)
  await assert.rejects(agent('terminal', 'read', { id }), /接管/)
  await call('terminal', { action: 'input', id, data: 'x' })
  await call('terminal', { action: 'release', id })
  assert.match((await agent('terminal', 'read', { id })).output, /agent-out/)
})

test('A window chosen on the phone is not usable by agents and ends with the permission', async (t) => {
  const { agent, call, driven, link, tools } = setup(t)
  await link.setDeviceRemote('phone', true)
  await assert.rejects(call('computer', { action: 'frame' }), { code: 'not_found' })
  await assert.rejects(call('computer', { action: 'request_window', pid: 7 }), { code: 'restricted' })
  await call('computer', { action: 'enable', pid: 7, window: 0, title: 'Draft' })
  await assert.rejects(agent('computer', 'screenshot'), /选择并允许/)
  const frame = await call('computer', { action: 'frame', maxDim: 5000, quality: 1 })
  assert.equal(frame.image, 'aGk=')
  assert.deepEqual([driven.at(-1).maxDim, driven.at(-1).quality], [1920, 25])
  const same = await call('computer', { action: 'frame', frameId: frame.frameId })
  assert.equal(same.unchanged, true)
  assert.equal(same.image, undefined)
  await call('computer', { action: 'click_at', x: 5, y: 6 })
  assert.equal(driven.at(-1).action, 'click_at')
  await link.setDeviceRemote('phone', false)
  assert.equal(tools.computer.lease, null)
})

test("An agent's window needs a takeover to operate and a confirmation to replace", async (t) => {
  const { agent, call, driven, link, tools } = setup(t)
  await link.setDeviceRemote('phone', true)
  await agent('computer', 'request_window', { pid: 7 })
  assert.equal((await call('computer', { action: 'frame' })).app, 'Notes')
  const before = driven.length
  await assert.rejects(call('computer', { action: 'type', text: 'hi' }), { code: 'needs_takeover' })
  await assert.rejects(call('computer', { action: 'enable', pid: 7, window: 0 }), { code: 'needs_takeover' })
  assert.equal(driven.length, before)
  await call('computer', { action: 'take' })
  await call('computer', { action: 'type', text: 'hi' })
  await assert.rejects(agent('computer', 'screenshot'), /接管/)
  // Losing the phone must not end a window the agent was given on this computer.
  await link.setDeviceRemote('phone', false)
  assert.ok(tools.computer.lease)
})

test('Phone browser control excludes profiles and respects the agent using a page', async (t) => {
  const { call, link, session, tools } = setup(t)
  await link.setDeviceRemote('phone', true)
  for (const action of ['listProfiles', 'importProfile', 'connectDesktop', 'extract']) {
    await assert.rejects(call('browser', { action }), { code: 'restricted' })
  }
  const seen = []
  const page = { id: 'p1', session: session.id, project: 'demo', held: false, agentUsed: true, mode: 'ephemeral', busy: true }
  tools.browser.pages.set('key', page)
  tools.browser.close = async () => {}
  tools.browser.call = async (scope, action, params) => {
    seen.push([action, scope.session, params.profile])
    if (action === 'take') page.held = true
    return { open: true }
  }
  await call('browser', { action: 'frame', id: 'p1' })
  await assert.rejects(call('browser', { action: 'click_at', id: 'p1', x: 1, y: 1 }), { code: 'needs_takeover' })
  await call('browser', { action: 'take', id: 'p1' })
  await call('browser', { action: 'navigate', id: 'p1', url: 'https://example.com', profile: 'private' })
  assert.deepEqual(seen, [['frame', session.id, undefined], ['take', session.id, undefined], ['navigate', session.id, undefined]])
  await assert.rejects(call('browser', { action: 'frame', id: 'gone' }), { code: 'not_found' })
  tools.browser.pages.clear()
})

test('Forwarded remote control needs both computers to allow it', async (t) => {
  const { link: cloud } = setup(t)
  const pc = { role: 'peer', deviceId: 'pc', grant: 'full' }
  cloud.devices = [{ ...pc }]
  const phone = { role: 'mobile', deviceId: 'phone', grant: 'confirm_writes' }
  const hub = new MobileLink({ dispatch: async () => ({}), subscribeEvents: () => () => {},
    callMeshPeer: (_id, method, params) => cloud.handleMethod(pc, method, params) })
  t.after(() => hub.dispose())
  hub.devices = [{ ...phone }]
  const send = (method, params) => hub.handleMethod(phone, 'mobile.peers.call', { hostId, method, params })
  assert.deepEqual(await send('remote.status'), { allowed: false, reason: 'switch', hop: 'hub' })
  hub.devices[0].remoteControl = true
  // Full access includes it until the user switches it off for that device.
  assert.equal((await send('remote.status')).allowed, true)
  cloud.devices[0].remoteOff = true
  assert.deepEqual(await send('remote.status'), { allowed: false, reason: 'switch', hop: 'target' })
  cloud.devices[0].remoteOff = false
  assert.equal((await send('remote.status')).allowed, true)
  hub.devices[0].remoteControl = false
  await assert.rejects(send('remote.terminal', { action: 'list' }), { code: 'remote_disabled' })
  // A server never controls a personal computer, whatever it was granted.
  assert.equal(cloud._mayRemote({ platform: 'linux', grant: 'full' }), false)
  assert.equal(cloud._mayRemote({ platform: 'win32', grant: 'readonly', remoteControl: true }), false)
})

test('Paired phones answer questions; read-only ones cannot, and secret answers stay local', async (t) => {
  const { link, phone } = setup(t)
  const answer = (params) => link.handleMethod(phone, 'acp.answerQuestion', { sessionId: 's', questionId: 'q', action: 'accept', answers: { a: 'x' }, ...params })
  assert.deepEqual(await answer(), { ok: true })
  await assert.rejects(answer({ action: 'cancel' }), { code: 'invalid_params' })
  await assert.rejects(answer({ answers: { a: 'x'.repeat(20_000) } }), { code: 'too_large' })
  link.dispatch = async () => ({ ok: false })
  await assert.rejects(answer(), { code: 'not_found' })
  phone.grant = 'readonly'
  await assert.rejects(answer(), { code: 'restricted' })
  const entry = { kind: 'question', questions: [{ id: 'k', isSecret: true }, { id: 'n' }], answers: { k: 'hunter2', n: 'ok' } }
  assert.deepEqual(remoteSessionResult({ session: { entries: [entry] } }).session.entries[0].answers, { k: '••••••', n: 'ok' })
  assert.equal(entry.answers.k, 'hunter2')
})
