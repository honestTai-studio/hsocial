import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserManager, systemChromeCandidates } from '../../dist/browser/manager.js'
import { AcpHost, withoutScreenTexts } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { digestSession, remoteSessionResult } from '../bridge/mobile-link.mjs'
import { runHelper } from '../bridge/workspace-computer.mjs'
import { WorkspaceTools } from '../bridge/workspace-tools.mjs'

function setup(t) {
  const previous = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-tools-'))
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  const project = { id: 'demo', name: 'Demo', path: home }
  host.attachWorkbench({
    getProjectSync: (id) => id === 'demo' ? project : null,
    resolveProjectDir: async () => ({ dir: home }),
  })
  const tools = new WorkspaceTools(host, [], { headlessOnly: true })
  host.workspaceTools = tools
  const session = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'confirm_writes' })
  const run = { permissionMode: 'confirm_writes', abort() {} }
  host.activeRuns.set(session.id, run)
  const agent = (tool, action, props) => host._handleCollabCall({ tool, args: { action, ...props }, callerSessionId: session.id })
  const user = (tool, action, props) => tools.call(tool, { sessionId: session.id, projectId: 'demo', action, ...props })
  const allow = (decision = 'allow_once', remote = false) => {
    const permissionId = [...host.pendingPermissions.keys()][0]
    assert.ok(permissionId)
    return host.respondPermission({ decision, permissionId, sessionId: session.id, remote })
  }
  t.after(async () => {
    await tools.dispose()
    await host.dispose()
    store.saveNow()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return { user, agent, allow, run, host, home, session, tools }
}

test('Single-use approvals survive projection without conferring future access, stale approvals expire on restart', async (t) => {
  const { session, host, allow } = setup(t)
  const first = host._promptUserPermission(session, 'MCP · demo / stats', { onceOnly: true })
  const [permissionId] = host.pendingPermissions.keys()
  assert.equal(digestSession(host.getSanitizedSession(session.id), true).pending[0].onceOnly, true)
  assert.equal(host.respondPermission({ sessionId: 'other', permissionId, decision: 'allow_once' }).ok, false)
  allow('allow_always', true)
  assert.equal(await first, 'allow_once')
  assert.equal(host.alwaysAllowedSessions.has(session.id), false)
  assert.equal(host.respondPermission({ sessionId: session.id, permissionId, decision: 'allow_once' }).ok, false)
  const controller = new AbortController()
  const next = host._promptUserPermission(session, 'private-local-window', {
    localOnly: true, onceOnly: true, signal: controller.signal,
  })
  assert.throws(() => allow('allow_once', true), /执行设备/)
  assert.doesNotMatch(JSON.stringify(host.getSessionEventBatch({ sessionId: session.id })), /private-local-window/)
  assert.equal(host.store.saveNow(), true)
  const restored = new DashboardStore(() => {}).getSession(session.id)
  assert.equal(restored.entries[0].onceOnly, true)
  assert.equal(restored.entries[0].status, 'approved')
  assert.equal(restored.entries[1].onceOnly, true)
  assert.equal(restored.entries[1].localOnly, true)
  assert.equal(restored.entries[1].status, 'cancelled')
  assert.match(restored.entries[1].command, /private-local-window/)
  assert.doesNotMatch(JSON.stringify(remoteSessionResult({ session: restored })), /private-local-window/)
  assert.deepEqual(digestSession(restored, false).pending, [])
  controller.abort()
  assert.equal(await next, 'reject')
  assert.equal(host.pendingPermissions.size, 0)
})

test('Local PTY starts in the registered project, accepts input, resizes, exits and replays by cursor', { skip: process.platform === 'win32' }, async (t) => {
  const { user, agent, home, host, session } = setup(t)
  writeFileSync(join(home, 'demo.txt'), 'correct-working-directory')
  const { id } = await user('terminal', 'run')
  assert.deepEqual(await agent('terminal', 'list'), { terminals: [] })
  await assert.rejects(agent('terminal', 'read', { id }), /不可用/)
  await assert.rejects(user('terminal', 'read', { id, projectId: 'missing' }))
  host.cancelPrompt(session.id)
  assert.equal((await user('terminal', 'list')).terminals[0].id, id)
  await user('terminal', 'resize', { id, cols: 100, rows: 35 })
  await user('terminal', 'input', { id, data: 'test -t 0 && cat demo.txt && exit 7\r' })
  let r
  for (let i = 0; i < 100; i++) {
    r = await user('terminal', 'read', { id })
    if (r.exitCode !== null) break
    await sleep(50)
  }
  assert.equal(r.exitCode, 7)
  assert.match(r.output, /correct-working-directory/)
  assert.equal((await user('terminal', 'read', { id, cursor: r.cursor })).output, '')
  await user('terminal', 'close', { id })
  assert.deepEqual(await user('terminal', 'list'), { terminals: [] })
})

test('Agent PTY requires a live turn, per-command approval, redaction and honors user takeover', { skip: process.platform === 'win32' }, async (t) => {
  const { user, agent, allow, run, host, session } = setup(t)
  const start = () => agent('terminal', 'run', { command: 'printf "success token=private_example"' })
  for (const hidden of ['\u202e', '\u200b', '\u2028', '\x1b']) {
    await assert.rejects(agent('terminal', 'run', { command: `echo one${hidden}two` }), /单行命令/)
  }
  run.permissionMode = 'readonly'
  await assert.rejects(start(), /只读/)
  run.permissionMode = 'confirm_writes'
  await assert.rejects(
    host._handleCollabCall({ tool: 'terminal', args: { action: 'run', command: 'echo x' }, callerSessionId: session.id, peerDeviceId: 'peer' }),
    /本机会话/,
  )
  const refused = start()
  allow('reject', true)
  await assert.rejects(refused, /拒绝/)
  const approved = start()
  allow('allow_always', true)
  const { id } = await approved
  assert.equal(host.alwaysAllowedSessions.has(session.id), false)
  const result = await agent('terminal', 'read', { id, waitMs: 5000 })
  assert.equal(result.exitCode, 0)
  assert.match(result.output, /success/)
  assert.doesNotMatch(result.output, /private_example/)
  await user('terminal', 'take', { id })
  await assert.rejects(agent('terminal', 'read', { id }), /接管/)
  await assert.rejects(agent('terminal', 'release', { id }), /接管/)
  assert.equal((await user('terminal', 'release', { id })).held, false)
  assert.match((await agent('terminal', 'read', { id })).output, /success/)
  await assert.rejects(agent('terminal', 'release', { id }), /用户/)
  const stale = start()
  run.cancelled = true
  allow()
  await assert.rejects(stale, /变更/)
  host.deleteSession(session.id)
  assert.equal(host.workspaceTools.terminals.sessions.size, 0)
})

test('A command run from a reply gets its own terminal the agent cannot see', { skip: process.platform === 'win32' }, async (t) => {
  const { user, agent } = setup(t)
  const { id } = await user('terminal', 'run', { command: 'echo "one $((40 + 2))"\necho two; exit 3' })
  let result
  for (let i = 0; i < 100 && (result?.exitCode ?? null) === null; i++) { await sleep(50); result = await user('terminal', 'read', { id }) }
  assert.equal(result.exitCode, 3)
  assert.match(result.output, /one 42[\s\S]*two/)
  assert.deepEqual((await agent('terminal', 'list')).terminals, [])
  for (const command of ['', '  ', 'echo a\u202eb', 'echo a\rb', 'echo \x1b[2J', 'x'.repeat(8001)]) {
    await assert.rejects(user('terminal', 'run', { command }), /无法直接运行/)
  }
})

test('Tool activity reports real agent use, ignores approval waits and shows user takeover', { skip: process.platform === 'win32' }, async (t) => {
  const { user, agent, allow, session, tools } = setup(t)
  const state = () => tools.activity({ sessionId: session.id })
  const idle = { browser: null, terminal: null, computer: null }
  assert.deepEqual(state(), idle)
  assert.deepEqual(tools.activity({ sessionId: 'missing' }), idle)
  await user('terminal', 'run')
  assert.deepEqual(state(), idle, "the user's own shell is not agent use")

  const started = agent('terminal', 'run', { command: 'sleep 30' })
  await sleep(20)
  assert.equal(state().terminal, null, 'waiting for approval is not using')
  allow()
  const { id } = await started
  assert.equal(state().terminal, 'using')
  await user('terminal', 'take', { id })
  assert.equal(state().terminal, 'taken')
  await user('terminal', 'release', { id })
  assert.equal(state().terminal, 'using')

  const key = JSON.stringify(['local', 'demo', session.id])
  tools.browser.pages.set(key, { held: true, agentUsed: false })
  assert.equal(state().browser, null, 'a page the user opened was not taken from the agent')
  tools.browser.pages.set(key, { held: true, agentUsed: true })
  assert.equal(state().browser, 'taken')
  tools.browser.pages.delete(key)
})

test('Isolated browser refuses privileged URLs, the bridge and other origins', async (t) => {
  const { user } = setup(t)
  for (const url of ['file:///tmp/demo', 'javascript:alert(1)', 'http://localhost:18621', 'http://127.0.0.1:18620', 'http://a:b@localhost:3000', 'localhost:18621']) {
    await assert.rejects(user('browser', 'navigate', { url }))
  }
  await assert.rejects(user('browser', 'frame', { hostId: 'other' }), /执行设备/)
  assert.deepEqual(await user('browser', 'frame'), { open: false })
  const listed = await user('browser', 'listProfiles')
  assert.ok(Array.isArray(listed.profiles) && listed.profiles.includes('default'))
  assert.ok(Array.isArray(listed.external))
  await assert.rejects(user('browser', 'importProfile', { browserId: 'unknown', profileDirName: 'Default' }), /未识别/)
  await assert.rejects(user('browser', 'importProfile', { browserId: 'chrome', profileDirName: '../etc' }), /非法/)
  await assert.rejects(user('browser', 'clearProfile', { profile: '../bad' }), /仅支持/)
})

test('Persistent workspace browser profile survives close and clears explicitly on request', { skip: !systemChromeCandidates().some(existsSync) }, async (t) => {
  const { user, tools } = setup(t)
  const http = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<title>PersistDemo</title><p>Persistent</p>')
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => { http.closeAllConnections(); http.close() })
  const url = `localhost:${http.address().port}`
  await user('browser', 'navigate', { url, profile: 'work-persist', width: 640, height: 480 })
  const page = [...tools.browser.pages.values()][0]
  assert.equal(page.mode, 'persistent')
  assert.equal(page.profileName, 'work-persist')
  const frame = await user('browser', 'frame')
  assert.equal(frame.open, true)
  assert.equal(frame.title, 'PersistDemo')
  assert.equal(frame.width, 640)
  assert.ok(Array.isArray(frame.tabs) && frame.tabs.length >= 1)
  const profileDir = page.dir
  await user('browser', 'close')
  assert.equal(existsSync(profileDir), true)
  const cleared = await user('browser', 'clearProfile', { profile: 'work-persist' })
  assert.equal(cleared.cleared, true)
  assert.equal(existsSync(profileDir), false)
})

test('Real Chrome: exact dev origin, DOM action, image, takeover and cleanup', { skip: !systemChromeCandidates().some(existsSync) }, async (t) => {
  const { user, agent, allow, tools } = setup(t)
  const http = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<title>Demo</title><input><button onclick="document.title=document.querySelector(\'input\').value">Run</button>')
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => { http.closeAllConnections(); http.close() })
  const url = `http://127.0.0.1:${http.address().port}/`
  const launch = agent('browser', 'navigate', { url })
  allow()
  const snapshot = await launch
  assert.equal(snapshot.title, 'Demo')
  const page = [...tools.browser.pages.values()][0]
  assert.ok(page.chrome instanceof BrowserManager)
  await assert.rejects(page.chrome.navigate(page.id, 'http://127.0.0.1:18621'), /私有网络/)
  const refs = [...snapshot.snapshot.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1])
  await agent('browser', 'type', { ref: refs[0], text: 'VERIFIED' })
  await agent('browser', 'click', { ref: refs[1] })
  assert.equal((await agent('browser', 'snapshot')).title, 'VERIFIED')
  const frame = await user('browser', 'frame')
  assert.ok(frame.image.length > 1000)
  await user('browser', 'take')
  tools.browser.waitMs = 200
  await assert.rejects(agent('browser', 'snapshot'), /接管/)
  await user('browser', 'close')
  assert.equal(page.profileName, 'default')
  assert.equal(existsSync(page.dir), true, 'sign-ins in the separate browser are kept')

  await user('browser', 'setProfile', { profile: 'ephemeral' })
  const again = agent('browser', 'navigate', { url })
  allow()
  await again
  const throwaway = [...tools.browser.pages.values()][0]
  assert.equal(throwaway.mode, 'ephemeral')
  await user('browser', 'close')
  assert.equal(existsSync(throwaway.dir), false)
})

test('Window control is opt-in, per session and invalidates approvals when the user takes over', async (t) => {
  const { user, agent, allow, tools, host, run } = setup(t)
  const actions = []
  tools.computer.driver = async ({ action }) => {
    actions.push(action)
    if (action === 'status') return { trusted: true }
    if (action === 'apps') return { apps: [{ pid: 7, name: 'Editor', bundle: 'test', launch: 1 }] }
    if (action === 'windows') return { windows: [{ index: 0, title: 'Note' }] }
    if (action === 'snapshot') return { elements: [{ index: 0, label: 'Add', click: true, type: false }] }
    return { ok: true }
  }
  await assert.rejects(agent('computer', 'snapshot'), /选择/)
  await assert.rejects(agent('computer', 'enable'), /选择/)
  assert.deepEqual(actions, [])
  const params = { pid: 7, window: 0, title: 'Note' }
  await user('computer', 'enable', params)
  const snap = await agent('computer', 'snapshot')
  const click = () => agent('computer', 'click', { snapshot: snap.snapshot, index: 0 })
  await assert.rejects(agent('computer', 'click', { snapshot: 'stale' }), /重新读取/)
  const pending = click()
  await user('computer', 'take')
  allow()
  await assert.rejects(pending, /接管/)
  assert.equal(actions.includes('click'), false)
  await user('computer', 'release')
  await assert.rejects(click(), /重新读取/)
  const current = await agent('computer', 'snapshot')
  const approved = agent('computer', 'click', { snapshot: current.snapshot, index: 0 })
  allow()
  assert.equal((await approved).ok, true)
  await user('computer', 'stop')
  await assert.rejects(agent('computer', 'snapshot'), /选择/)
  assert.equal(actions.filter((a) => a === 'click').length, 1)
})

test('Default workspace preserves custom guides and MCP configuration, and preferences do not leak to workbench snapshots', async (t) => {
  const { home } = setup(t)
  const { resolveWorkspaceRuntime, ensureIsolatedAgentWorkspace } = await import('../bridge/cli-runner.mjs')
  const { WorkbenchManager } = await import('../bridge/workbench-manager.mjs')
  const { buildHsocialSystemPreamble } = await import('../bridge/acp-host.mjs')
  const { readFileSync } = await import('node:fs')
  const dir = ensureIsolatedAgentWorkspace()
  const config = join(dir, '.mcp.json'), guide = join(dir, 'AGENTS.md')
  assert.match(readFileSync(guide, 'utf8'), /Git 分支/)
  assert.equal(existsSync(config), false)
  writeFileSync(config, '{"mcpServers":{}}')
  writeFileSync(guide, 'custom guide')
  assert.deepEqual((await resolveWorkspaceRuntime()).mcpArgs, [])
  assert.equal(readFileSync(guide, 'utf8'), 'custom guide')
  assert.equal(readFileSync(config, 'utf8'), '{"mcpServers":{}}')
  const options = { homeDir: join(home, 'preferences'), skillRoots: [] }
  const manager = new WorkbenchManager(options)
  await manager.init()
  assert.equal(manager.isPluginEnabled('chrome-devtools'), false)
  await manager.setInstructions('test-preference-unique')
  assert.doesNotMatch(JSON.stringify(manager.getSnapshot()), /test-preference-unique/)
  manager.dispose()
  const restored = new WorkbenchManager(options)
  await restored.init()
  const prompt = buildHsocialSystemPreamble('confirm_writes', { desktopTools: true, personal: restored.instructions })
  assert.match(prompt, /test-preference-unique/)
  assert.match(prompt, /terminal/)
  assert.doesNotMatch(buildHsocialSystemPreamble('readonly', { desktopTools: true }), /terminal/)
  assert.doesNotMatch(prompt, /auto-bind/)
  restored.dispose()
})

test('Switching a running turn to full access approves what is waiting and keeps the turn alive', { skip: process.platform === 'win32' }, async (t) => {
  const { agent, run, host, session } = setup(t)
  let aborted = false
  run.abort = () => { aborted = true }
  const handle = { agentId: 'antigravity', permissionMode: 'confirm_writes', child: {}, terminals: new Map(), conn: { close() { aborted = true } }, invalidatePermission() { aborted = true } }
  host.liveAcpConnections.set(session.id, handle)
  t.after(() => host.liveAcpConnections.delete(session.id))
  const params = { toolCall: { kind: 'edit', title: 'Write a.txt' }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] }
  const waiting = host._handleAcpPermissionRequest(session, params)
  const command = agent('terminal', 'run', { command: 'printf one' })
  const transfer = host._promptUserPermission(session, '发送附件', { onceOnly: true, explicitOnly: true })
  await sleep(20)
  assert.equal(host.pendingPermissions.size, 3)

  host.updateSessionConfig({ sessionId: session.id, permissionMode: 'full' })
  assert.equal((await waiting).outcome.optionId, 'yes')
  assert.ok((await command).id)
  assert.equal(host.pendingPermissions.size, 1, 'sending a file to another device still needs its own answer')
  assert.equal((await host._handleAcpPermissionRequest(session, params)).outcome.optionId, 'yes')
  assert.ok((await agent('terminal', 'run', { command: 'printf two' })).id)
  assert.equal(host.pendingPermissions.size, 1)
  assert.equal(run.permissionMode, 'full')
  assert.equal(aborted || Boolean(handle.tainted), false)
  assert.equal(host.liveAcpConnections.get(session.id), handle)

  // Taking access away still stops the turn at once.
  host.agentProcesses.stop = () => {}
  host.updateSessionConfig({ sessionId: session.id, permissionMode: 'readonly' })
  assert.equal(await transfer, 'reject')
  assert.equal(handle.tainted, true)
  assert.equal(aborted, true)
})

test('Raising a session does not raise a turn another device started, nor let a device answer a local approval', async (t) => {
  const { run, host, session } = setup(t)
  run.sourceDeviceId = 'phone'
  const first = host._promptUserPermission(session, 'write')
  host.updateSessionConfig({ sessionId: session.id, permissionMode: 'full' })
  assert.equal(run.permissionMode, 'confirm_writes')
  assert.equal(host._effectiveTurnPermission(session), 'confirm_writes')
  assert.equal(host.pendingPermissions.size, 1)
  host.respondPermission({ permissionId: [...host.pendingPermissions.keys()][0], decision: 'reject' })
  assert.equal(await first, 'reject')

  host.updateSessionConfig({ sessionId: session.id, permissionMode: 'confirm_writes' })
  delete run.sourceDeviceId
  host.activeRuns.set(session.id, run)
  const local = host._promptUserPermission(session, 'local', { localOnly: true })
  host.updateSessionConfig({ sessionId: session.id, permissionMode: 'full', remote: true })
  assert.equal(host.pendingPermissions.size, 1)
  host.respondPermission({ permissionId: [...host.pendingPermissions.keys()][0], decision: 'reject' })
  assert.equal(await local, 'reject')
})

function desktop(tools) {
  const seen = []
  const apps = [
    { pid: 7, name: 'Notes', bundle: 'com.apple.Notes', launch: 1 },
    { pid: 8, name: 'Terminal', bundle: 'com.apple.Terminal', launch: 1 },
  ]
  tools.computer.driver = async (req) => {
    seen.push(req)
    if (req.action === 'status') return { trusted: true, screenRecording: true }
    if (req.action === 'apps') return { apps }
    if (req.action === 'windows') return { windows: [{ index: 0, title: 'Main' }] }
    if (req.action === 'open') return { app: apps.find((a) => a.name === req.name), windows: [{ index: 0, title: 'Main' }] }
    return { ok: true }
  }
  return seen
}

test('One approval lets a session use the whole computer, except terminals and what the agent asks about', async (t) => {
  const { user, agent, allow, tools, host } = setup(t)
  const seen = desktop(tools)
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), /request_control/)
  const asked = agent('computer', 'request_control')
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), /request_control/)
  allow()
  assert.equal((await asked).whole, true)
  await assert.rejects(agent('computer', 'click_at', { x: 1, y: 1 }), /选择一个窗口/)

  assert.equal((await agent('computer', 'open_app', { appName: 'Notes' })).app, 'Notes')
  await agent('computer', 'click_at', { x: 1, y: 1 })
  await agent('computer', 'type', { text: 'milk' })
  assert.equal(host.pendingPermissions.size, 0)
  assert.equal(seen.at(-1).agent, true)
  for (const [key, modifiers] of [['space', ['cmd']], ['tab', ['command']], ['q', ['ctrl', 'cmd']]]) {
    await assert.rejects(agent('computer', 'key', { key, modifiers }), /离开当前窗口/)
  }

  const confirming = agent('computer', 'confirm', { text: '删除备忘录「旧清单」' })
  allow('reject')
  await assert.rejects(confirming, /拒绝/)

  await agent('computer', 'request_window', { appName: 'Terminal' })
  assert.equal(host.pendingPermissions.size, 0, 'switching windows does not ask again')
  const command = agent('computer', 'type', { text: 'ls' })
  await sleep(10)
  assert.equal(host.pendingPermissions.size, 1, 'typing in a terminal still asks')
  allow('reject')
  await assert.rejects(command, /拒绝/)
  assert.equal(seen.filter((r) => r.action === 'type').length, 1)

  assert.equal((await user('computer', 'stop')).active, null)
  assert.equal((await user('computer', 'allow')).active.whole, true)
})

test('The setting lets every session use any app without asking, until the user stops it', async (t) => {
  const { user, agent, allow, run, tools, host } = setup(t)
  desktop(tools)
  let on = true
  tools.computer.allowed = () => on
  assert.equal((await agent('computer', 'open_app', { appName: 'Notes' })).app, 'Notes')
  assert.equal(tools.computer.lease.whole, true)
  assert.equal(host.pendingPermissions.size, 0)
  await user('computer', 'stop')
  const again = agent('computer', 'open_app', { appName: 'Notes' })
  await sleep(10)
  assert.equal(host.pendingPermissions.size, 1, 'after a stop it asks')
  allow()
  await again
  run.permissionMode = 'readonly'
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), /只读/)
  run.permissionMode = 'confirm_writes'
  on = false
  tools.computer.clear()
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), /request_control/)
})

test('An agent cannot end a takeover, and asks again after the user stopped it, even with full access', async (t) => {
  const { user, agent, allow, run, session, tools, host } = setup(t)
  desktop(tools)
  session.permissionMode = 'full'
  run.permissionMode = 'full'
  await agent('computer', 'request_control')
  await agent('computer', 'open_app', { appName: 'Notes' })
  await user('computer', 'take')
  for (const [action, props] of [['request_window', { appName: 'Notes' }], ['request_control', {}], ['open_app', { appName: 'Notes' }]]) {
    await assert.rejects(agent('computer', action, props), /接管/)
  }
  assert.equal(tools.computer.lease.held, true)
  await user('computer', 'release')
  await agent('computer', 'click_at', { x: 1, y: 1 })

  await user('computer', 'stop')
  const again = agent('computer', 'request_window', { appName: 'Notes' })
  await sleep(10)
  assert.equal(host.pendingPermissions.size, 1)
  assert.equal(tools.computer.lease, null)
  allow()
  assert.equal((await again).ok, true)
})

test('Taking over by clicking stops the action the agent already started', async (t) => {
  const { user, agent, tools } = setup(t)
  desktop(tools)
  await user('computer', 'allow')
  await agent('computer', 'open_app', { appName: 'Notes' })
  const drive = tools.computer.driver
  tools.computer.driver = (req, signal) => req.agent
    ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('本次控制已停止'))))
    : drive(req, signal)
  const typing = agent('computer', 'type', { text: 'x' })
  const stopped = assert.rejects(typing, /停止/)
  await sleep(10)
  await user('computer', 'click_at', { x: 1, y: 1 })
  await stopped
  assert.equal(tools.computer.lease.held, true)
})

test('A browser or computer step is not asked about twice, while a look-alike command still is', async (t) => {
  const { host, session, allow } = setup(t)
  const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]
  const ask = (toolCall) => host._handleAcpPermissionRequest(session, { toolCall, options })
  for (const title of ['workbench_agents: computer', 'mcp__workbench_agents__browser']) {
    assert.equal((await ask({ kind: 'other', title, rawInput: { action: 'click_at' } })).outcome.optionId, 'yes')
  }
  for (const toolCall of [
    { kind: 'execute', title: 'workbench_agents: computer', rawInput: { command: 'rm a' } },
    { kind: 'other', title: 'workbench_agents: terminal', rawInput: { action: 'run' } },
    { kind: 'other', title: 'other: computer', rawInput: {} },
  ]) {
    const pending = ask(toolCall)
    allow('reject')
    assert.equal((await pending).outcome.optionId, 'no')
  }
  session.permissionMode = 'readonly'
  assert.equal((await ask({ kind: 'other', title: 'workbench_agents: computer', rawInput: {} })).outcome.optionId, 'no')
})

test('Silent computer mode stabilizes leaseId, skips raise under strict mode, prefers non-minimized windows and forwards prefs', async (t) => {
  const { user, agent, tools } = setup(t)
  const seen = []
  const apps = [
    { pid: 7, name: 'WeChat', bundle: 'com.tencent.xinWeChat', launch: 1 },
    { pid: 8, name: 'Notes', bundle: 'com.apple.Notes', launch: 1 },
  ]
  tools.computer.driver = async (req) => {
    seen.push(req)
    if (req.action === 'status') return { trusted: true, screenRecording: true }
    if (req.action === 'apps') return { apps }
    if (req.action === 'windows') {
      return {
        windows: [
          { index: 0, title: 'Hidden', minimized: true },
          { index: 1, title: 'Main', minimized: false },
        ],
      }
    }
    if (req.action === 'open') {
      return {
        app: apps.find((a) => a.name === req.name),
        windows: [
          { index: 0, title: 'Hidden', minimized: true },
          { index: 1, title: 'Main', minimized: false },
        ],
        windowState: 'occluded',
        reused: true,
      }
    }
    return { ok: true, mode: req.silent ? 'background' : 'foreground' }
  }

  let prefs = { silent: true, fallback: 'strict', notifyMode: 'once_silent' }
  tools.computer.allowed = () => true
  tools.computer.prefs = () => prefs

  const opened = await agent('computer', 'open_app', { appName: 'WeChat' })
  assert.equal(opened.window, 1, 'prefers first non-minimized window')
  assert.equal(opened.reused, true)
  assert.equal(opened.windowState, 'occluded')
  assert.equal(seen.at(-1).silent, true)
  assert.equal(seen.at(-1).fallback, 'strict')

  const st1 = await user('computer', 'status')
  assert.ok(st1.active?.leaseId)
  assert.deepEqual(st1.prefs, prefs)

  // Switching app within the same whole lease keeps leaseId stable for notify-once deduplication
  await agent('computer', 'request_window', { appName: 'Notes' })
  const st2 = await user('computer', 'status')
  assert.equal(st2.active?.leaseId, st1.active.leaseId)
  assert.equal(st2.active?.app, 'Notes')

  // Strict silent mode prevents agent raise from popping windows to front
  const raiseBlocked = await agent('computer', 'raise')
  assert.equal(raiseBlocked.ok, false)
  assert.equal(raiseBlocked.raised, false)
  assert.equal(raiseBlocked.needsForeground, true)
  assert.equal(seen.some((r) => r.action === 'raise'), false)

  // Agent click_at forwards silent+fallback; human click_at uses silent:false
  await agent('computer', 'click_at', { x: 10, y: 20 })
  assert.equal(seen.at(-1).silent, true)
  assert.equal(seen.at(-1).fallback, 'strict')
  await user('computer', 'click_at', { x: 10, y: 20 })
  assert.equal(seen.at(-1).silent, false)

  // Silent mode blocks agent raise under both strict and idle_borrow; disabling silent permits raise
  await user('computer', 'release')
  prefs = { silent: true, fallback: 'idle_borrow', notifyMode: 'island_pill' }
  const raiseStillBlocked = await agent('computer', 'raise')
  assert.equal(raiseStillBlocked.ok, false)
  assert.equal(raiseStillBlocked.raised, false)
  assert.equal(seen.some((r) => r.action === 'raise'), false)

  prefs = { silent: false, fallback: 'strict', notifyMode: 'once_silent' }
  const raiseAllowed = await agent('computer', 'raise')
  assert.equal(raiseAllowed.ok, true)
  assert.equal(seen.at(-1).action, 'raise')

  // Stopping and restarting generates a brand new leaseId
  await user('computer', 'stop')
  const st3 = await user('computer', 'allow')
  assert.ok(st3.active?.leaseId)
  assert.notEqual(st3.active.leaseId, st1.active.leaseId)
})

test('Computer calls serialize per lease, block readonly open_app, and skip recording failed undelivered actions', async (t) => {
  const { user, agent, run, tools } = setup(t)
  const apps = [{ pid: 9, name: 'WeChat', bundle: 'com.tencent.xinWeChat', launch: 1 }]
  let activeDrivers = 0
  let maxConcurrent = 0
  const order = []
  tools.computer.driver = async (req) => {
    if (req.action === 'status') return { trusted: true, screenRecording: true }
    if (req.action === 'apps') return { apps }
    if (req.action === 'open') {
      return {
        app: apps[0],
        windows: [{ index: 0, title: 'WeChat', minimized: true }],
        windowState: 'minimized',
        reused: true,
        needsForeground: true,
        note: '最小化未弹窗',
      }
    }
    if (req.action === 'click_at') {
      activeDrivers++
      maxConcurrent = Math.max(maxConcurrent, activeDrivers)
      order.push(`start:${req.x}`)
      await sleep(25)
      order.push(`end:${req.x}`)
      activeDrivers--
      if (req.x === 99) return { ok: false, delivered: false, needsForeground: true }
      return { ok: true, delivered: true, verified: true }
    }
    return { ok: true }
  }
  tools.computer.allowed = () => true

  // Readonly turn cannot open_app even after user manually granted whole-computer lease
  await user('computer', 'allow')
  run.permissionMode = 'readonly'
  await assert.rejects(agent('computer', 'open_app', { appName: 'WeChat' }), /只读/)
  run.permissionMode = 'full'

  // Minimized strict open_app surfaces ok:false + needsForeground:true
  const opened = await agent('computer', 'open_app', { appName: 'WeChat' })
  assert.equal(opened.ok, false)
  assert.equal(opened.needsForeground, true)
  assert.equal(opened.windowState, 'minimized')

  // Concurrent click_at calls must execute strictly sequentially
  const [r1, r2] = await Promise.all([
    agent('computer', 'click_at', { x: 10, y: 10 }),
    agent('computer', 'click_at', { x: 20, y: 20 }),
  ])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(maxConcurrent, 1)
  assert.deepEqual(order, ['start:10', 'end:10', 'start:20', 'end:20'])

  // Undelivered failed action must not overwrite lastAction
  const beforeLast = (await user('computer', 'status')).active.lastAction
  const failed = await agent('computer', 'click_at', { x: 99, y: 99 })
  assert.equal(failed.ok, false)
  const afterLast = (await user('computer', 'status')).active.lastAction
  assert.equal(afterLast.label, beforeLast.label)
})

test('A waiting computer call never runs on a window chosen after it, so terminal approval cannot be skipped', async (t) => {
  const { agent, allow, tools } = setup(t)
  const seen = desktop(tools)
  const drive = tools.computer.driver
  tools.computer.driver = async (req) => {
    if (req.action === 'open') await sleep(25)
    return drive(req)
  }
  tools.computer.allowed = () => true
  await agent('computer', 'open_app', { appName: 'Notes' })
  const opening = agent('computer', 'open_app', { appName: 'Terminal' })
  const typing = agent('computer', 'type', { text: 'echo hi', submit: true })
  await assert.rejects(typing, /目标窗口已切换/)
  assert.equal((await opening).app, 'Terminal')
  assert.equal(seen.some((r) => r.action === 'type'), false)

  // On the terminal itself the same text still asks first.
  const asked = agent('computer', 'type', { text: 'echo hi' })
  await sleep(10)
  assert.equal(seen.some((r) => r.action === 'type'), false)
  allow()
  await asked
  assert.equal(seen.at(-1).name, 'Terminal')
})

test('Choosing a window and acting on it return a picture, so agents need no extra screenshot', async (t) => {
  const { agent, user, tools } = setup(t)
  const seen = desktop(tools)
  const drive = tools.computer.driver
  tools.computer.driver = async (req) => ({ ...(await drive(req)), ...(req.look ? { image: 'jpg', width: 800, height: 600, imageWidth: 800, imageHeight: 600, focused: true } : {}) })
  tools.computer.allowed = () => true
  let silent = true
  tools.computer.prefs = () => ({ silent, fallback: 'strict', notifyMode: 'once_silent' })

  assert.equal((await agent('computer', 'open_app', { appName: 'Notes' })).image, 'jpg')
  assert.equal(seen.at(-1).action, 'screenshot', 'silent mode never shows the window')
  silent = false
  assert.equal((await agent('computer', 'request_window', { appName: 'Notes' })).image, 'jpg')
  assert.equal(seen.at(-1).action, 'raise')
  assert.equal(seen.at(-1).agent, true, 'the helper decides whether the user is busy')

  const clicked = await agent('computer', 'click_at', { x: 1, y: 1 })
  assert.deepEqual(clicked, { ok: true, image: 'jpg', width: 800, height: 600 })
  assert.equal(seen.at(-1).real, undefined)
  assert.equal((await agent('computer', 'click_at', { x: 1, y: 1, look: false, real: true })).image, undefined)
  assert.equal(seen.at(-1).real, true)
  await user('computer', 'click_at', { x: 1, y: 1 })
  assert.equal(seen.at(-1).look, undefined, 'the panel has its own live picture')
})

test('Steps run in order with one picture, and stop before typing into the wrong place', async (t) => {
  const { agent, user, allow, run, tools, host } = setup(t)
  const seen = desktop(tools)
  const drive = tools.computer.driver
  let verified = true
  tools.computer.driver = async (req) => {
    const base = await drive(req)
    if (req.action === 'screenshot') return { image: 'now', width: 8, height: 6 }
    return ['click_at', 'type', 'key'].includes(req.action) ? { ok: true, mode: 'background', delivered: true, verified, ...(req.look ? { image: 'end', width: 8, height: 6 } : {}) } : base
  }
  tools.computer.allowed = () => true
  await assert.rejects(agent('computer', 'steps', { steps: [{ action: 'wait', ms: 50 }] }), /request_control/)
  await agent('computer', 'open_app', { appName: 'Notes' })
  const send = [{ action: 'click_at', x: 1, y: 1 }, { action: 'type', text: 'hi' }, { action: 'key', key: 'return' }]
  const acted = () => seen.splice(0).filter((r) => ['click_at', 'type', 'key'].includes(r.action))
  acted()

  const all = await agent('computer', 'steps', { steps: send })
  assert.deepEqual([all.ok, all.done, all.total, all.image], [true, 3, 3, 'end'])
  assert.deepEqual(acted().map((r) => [r.action, r.look]), [['click_at', false], ['type', false], ['key', true]])

  // A click into a field that has the cursor already changes nothing. The helper is told where it went and types
  // only if the text shows up there.
  verified = false
  const kept = await agent('computer', 'steps', { steps: [send[0], { action: 'wait', ms: 50 }, send[1], send[2]] })
  assert.deepEqual([kept.ok, kept.done], [true, 4])
  assert.deepEqual(acted().map((r) => [r.action, r.near]), [['click_at', undefined], ['type', [1, 1]], ['key', undefined]])
  assert.equal((await agent('computer', 'click_at', { x: 1, y: 1 })).ok, true)
  await agent('computer', 'type', { text: 'hi' })
  assert.equal(acted().at(-1).near, undefined, 'only within a batch is it known what the click was for')
  // Nothing shows where a key would go, and text that begins with a line break could send what is there.
  for (const next of [send[2], { action: 'type', text: '\nhi' }]) {
    const halted = await agent('computer', 'steps', { steps: [send[0], next] })
    assert.deepEqual([halted.ok, halted.done, halted.image], [false, 1, 'now'])
    assert.match(halted.stopped, /没有变化/)
    assert.deepEqual(acted().map((r) => r.action), ['click_at'])
  }
  // The text went somewhere else: nothing after it runs.
  const honest = tools.computer.driver
  tools.computer.driver = async (req) => ({ ...(await honest(req)), ...(req.near ? { ok: false, typed: true, note: '文字没有出现在点击的位置' } : {}) })
  const astray = await agent('computer', 'steps', { steps: send })
  assert.deepEqual([astray.ok, astray.done, astray.stopped], [false, 2, '文字没有出现在点击的位置'])
  assert.deepEqual(acted().map((r) => r.action), ['click_at', 'type'])
  tools.computer.driver = honest
  // A hidden window may not have been redrawn: the agent is told, or it would do the step again.
  const steady = tools.computer.driver
  tools.computer.driver = async (req) => ({ ...(await steady(req)), covered: true })
  const hidden = await agent('computer', 'steps', { steps: send })
  assert.deepEqual([hidden.covered, hidden.steps[0].covered], [true, true])
  assert.match(hidden.stopped, /不是最新/)
  // Only the user can uncover it. The agent is not sent to bring it forward over what the user is doing.
  assert.match(hidden.stopped, /请用户露出/)
  tools.computer.driver = steady
  acted()
  verified = true

  for (const steps of [[], Array(9).fill(send[0]), [{ action: 'confirm', text: 'x' }], [{ action: 'steps', steps: send }], [send[0], { action: 'wait', ms: 60_000 }]]) {
    await assert.rejects(agent('computer', 'steps', { steps }))
  }
  await assert.rejects(agent('computer', 'steps', { steps: [{ action: 'key', key: 'tab', modifiers: ['cmd'] }] }), /离开当前窗口/)
  assert.deepEqual(acted(), [], 'nothing runs when the list is not valid')

  const taken = agent('computer', 'steps', { steps: [send[0], { action: 'wait', ms: 150 }, send[1]] })
  await sleep(60)
  await user('computer', 'take')
  assert.match((await taken).stopped, /接管/)
  assert.deepEqual(acted().map((r) => r.action), ['click_at'])
  await user('computer', 'release')

  // Handing it back in the meantime does not revive steps from before.
  const returned = agent('computer', 'steps', { steps: [send[0], { action: 'wait', ms: 150 }, send[1]] })
  await sleep(60)
  await user('computer', 'take')
  await user('computer', 'release')
  assert.match((await returned).stopped, /接管/)
  assert.deepEqual(acted().map((r) => r.action), ['click_at'])

  // A window chosen meanwhile is not the one these steps were meant for.
  const moved = agent('computer', 'steps', { steps: [send[0], { action: 'wait', ms: 150 }, send[1]] })
  await sleep(60)
  await agent('computer', 'request_window', { appName: 'Terminal' })
  assert.match((await moved).stopped, /目标窗口已切换/)
  assert.deepEqual(acted().map((r) => r.action), ['click_at'])

  // In a terminal every step still asks.
  const typing = agent('computer', 'steps', { steps: [send[1], send[2]] })
  await sleep(10)
  assert.equal(host.pendingPermissions.size, 1)
  allow('reject')
  await assert.rejects(typing, /拒绝/)
  assert.deepEqual(acted(), [])
  run.permissionMode = 'readonly'
  await assert.rejects(agent('computer', 'steps', { steps: [send[0]] }), /只读/)
})

test('One list of controls serves a whole batch, and nothing after it', async (t) => {
  const { agent, tools } = setup(t)
  const seen = desktop(tools)
  const drive = tools.computer.driver
  const elements = ['1', '2', '='].map((label, index) => ({ index, role: 'AXButton', label, click: true, type: false }))
  tools.computer.driver = async (req) => {
    const base = await drive(req)
    if (req.action === 'snapshot') return { elements }
    if (req.action === 'click' && req.expected.label === '=') throw new Error('控件已变化，请重新读取窗口')
    return req.action === 'click' ? { ok: true, mode: 'ax', delivered: true, verified: true, ...(req.look ? { image: 'end', width: 8, height: 6 } : {}) } : base
  }
  tools.computer.allowed = () => true
  await agent('computer', 'open_app', { appName: 'Notes' })
  const { snapshot } = await agent('computer', 'snapshot')
  const click = (index, list = snapshot) => ({ action: 'click', snapshot: list, index })
  const clicks = () => seen.splice(0).filter((r) => r.action === 'click').map((r) => [r.expected.label, Boolean(r.moved)])

  assert.equal((await agent('computer', 'steps', { steps: [click(0), click(1), click(0)] })).ok, true)
  assert.deepEqual(clicks(), [['1', false], ['2', true], ['1', true]], 'later steps are looked up by name: a number can belong to another control by then')
  await assert.rejects(agent('computer', 'click', click(0)), /重新读取/)
  await assert.rejects(agent('computer', 'steps', { steps: [click(0)] }), /重新读取/)

  const fresh = (await agent('computer', 'snapshot')).snapshot
  const gone = await agent('computer', 'steps', { steps: [click(0, fresh), click(2, fresh), click(1, fresh)] })
  assert.deepEqual([gone.done, gone.stopped], [1, '控件已变化，请重新读取窗口'])
  assert.deepEqual(clicks(), [['1', false], ['=', true]])
})

test('What the windows of the user say stays out of the stored conversation', () => {
  const result = { ok: true, texts: [['quote "]] end', 1, 2], ['第二行 C:\\', 3, 4]], width: 5 }
  const kept = JSON.stringify({ ...result, texts: '…' })
  assert.equal(withoutScreenTexts(JSON.stringify(result)), kept)
  const inside = (value) => JSON.stringify({ text: value })
  assert.equal(withoutScreenTexts(inside(JSON.stringify(result))), inside(kept), 'also inside another answer')
  assert.equal(withoutScreenTexts(inside(inside(JSON.stringify(result)))), inside(inside(kept)))
  assert.equal(withoutScreenTexts(JSON.stringify({ ...result, texts: Array(200_000).fill(result.texts[0]) })), kept, 'however long it is')
  assert.equal(withoutScreenTexts(`${JSON.stringify(result)}\n[Resource offloaded]\n${JSON.stringify(result)}`), `${kept}\n[Resource offloaded]\n${kept}`)
  assert.deepEqual(JSON.parse(withoutScreenTexts(JSON.stringify(result, null, 2))), JSON.parse(kept))
  for (let end = 24; end < 60; end++) assert.doesNotMatch(withoutScreenTexts(JSON.stringify(result).slice(0, end)), /quote|第二/, 'a cut-off answer')
  const other = '{"texts":["a","b"],"n":[[1,2],[3,4]]} "texts" '
  assert.equal(withoutScreenTexts(other), other)
})

test('A window an agent focused is released when it moves on, is stopped or taken over', async (t) => {
  const { agent, user, tools } = setup(t)
  const seen = desktop(tools)
  const drive = tools.computer.driver
  const order = []
  tools.computer.driver = async (req) => {
    if (req.action === 'blur') await sleep(30)
    const res = await drive(req)
    order.push(`${req.action}:${req.pid ?? ''}`)
    return req.action === 'click_at' && req.agent ? { ...res, focused: true } : res
  }
  tools.computer.allowed = () => true
  const blurs = () => seen.filter((r) => r.action === 'blur').map((r) => r.pid)
  const click = () => agent('computer', 'click_at', { x: 1, y: 1 })
  await agent('computer', 'open_app', { appName: 'Notes' })
  assert.equal('focused' in (await click()), false)
  await click()
  assert.deepEqual(blurs(), [], 'the focus stays between steps')
  await agent('computer', 'request_window', { appName: 'Notes' })
  assert.deepEqual(blurs(), [])

  await agent('computer', 'request_window', { appName: 'Terminal', look: false })
  await agent('computer', 'scroll', { deltaY: 10 })
  assert.deepEqual(order.slice(-2), ['blur:7', 'scroll:8'], 'the next step waits for it')

  await agent('computer', 'request_window', { appName: 'Notes' })
  await click()
  await user('computer', 'take')
  await tools.computer.blurring
  assert.deepEqual(blurs(), [7, 7])
  await user('computer', 'release')
  await click()
  await user('computer', 'stop')
  await tools.computer.blurring
  assert.deepEqual(blurs(), [7, 7, 7])
  await user('computer', 'stop')
  assert.equal(blurs().length, 3)
})

test('Live frames do not wait for a slow agent step', async (t) => {
  const { user, agent, tools } = setup(t)
  desktop(tools)
  const drive = tools.computer.driver
  let finishClick
  tools.computer.driver = (req) => req.action === 'click_at' ? new Promise((done) => { finishClick = () => done({ ok: true }) }) : drive(req)
  tools.computer.allowed = () => true
  await agent('computer', 'open_app', { appName: 'Notes' })
  const click = agent('computer', 'click_at', { x: 1, y: 1 })
  await sleep(10)
  assert.equal((await user('computer', 'frame')).open, true)
  finishClick()
  await click
})

test('A helper that cleans up on SIGTERM is reported as a timeout or a stop, after it has exited', async () => {
  const helper = (onTerm) => ['-e', `process.on('SIGTERM', () => { ${onTerm} }); setInterval(() => {}, 1000)`]
  await assert.rejects(runHelper(process.execPath, helper('process.exit(0)'), {}, { timeout: 500 }), /超时，操作结果未知/)
  // One that never finishes its cleanup is ended for good.
  await assert.rejects(runHelper(process.execPath, helper(''), {}, { timeout: 500, graceMs: 200 }), /超时，操作结果未知/)

  const stop = new AbortController()
  const stopped = runHelper(process.execPath, helper('setTimeout(() => process.exit(0), 150)'), {}, { signal: stop.signal })
  await sleep(500)
  const at = Date.now()
  stop.abort()
  await assert.rejects(stopped, /已停止/)
  // Windows ends a process at once: there is no signal it could clean up on.
  if (process.platform !== 'win32') assert.ok(Date.now() - at >= 120, 'waits for the cleanup')
  await assert.rejects(runHelper('/nonexistent/helper', [], {}), /无法启动/)
})

test('Paired phones and remote PCs share PC workspace tool parity while respecting device grants', async (t) => {
  const { agent, allow, run, host, session, tools } = setup(t)
  desktop(tools)
  let grantState = { valid: true, grant: 'full', epoch: 2 }
  host.attachDeviceGrantValidator(() => grantState)
  session.permissionMode = 'full'
  run.permissionMode = 'full'
  run.sourceDeviceId = 'phone'
  run.sourceGrantEpoch = 2
  run.viaDeviceId = 'handset'

  // Full-grant phone/relayed turn controls desktop apps seamlessly like local PC.
  assert.equal((await agent('computer', 'request_control')).whole, true)
  assert.equal((await agent('computer', 'open_app', { appName: 'Notes' })).app, 'Notes')
  await agent('computer', 'click_at', { x: 10, y: 20 })

  // A tighter device grant (confirm_writes) still asks confirmation, and the phone can approve it (single-use).
  tools.computer.clear()
  grantState = { valid: true, grant: 'confirm_writes', epoch: 2 }
  const askControl = agent('computer', 'request_control')
  await sleep(10)
  assert.equal(host.pendingPermissions.size, 1)
  assert.equal(digestSession(host.getSanitizedSession(session.id), true).pending.length, 1)
  allow('allow_always', true)
  assert.equal((await askControl).whole, true)
  assert.equal(host.alwaysAllowedSessions.has(session.id), false)

  // Read-only grant, grant epoch change, or revocation immediately blocks workspace tools.
  grantState = { valid: true, grant: 'readonly', epoch: 2 }
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), /只读/)
  grantState = { valid: true, grant: 'full', epoch: 3 }
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), { code: 'GRANT_CHANGED' })
  grantState = { valid: false, grant: 'full', epoch: 2 }
  await assert.rejects(agent('computer', 'open_app', { appName: 'Notes' }), { code: 'DEVICE_REVOKED' })
})

test('Native Vision click_text, OCR screenshots and fast intermediate steps validate and optimize cleanly', async (t) => {
  const { agent, user, tools } = setup(t)
  const seen = desktop(tools)
  const drive = tools.computer.driver
  tools.computer.driver = async (req) => {
    const base = await drive(req)
    if (req.action === 'screenshot') {
      return {
        image: 'ocr-jpg',
        width: 1200,
        height: 800,
        ...(req.ocr ? { texts: [['难民收留所 (3)', 140, 210], ['password: hunter22', 60, 240], ['sk-proj-abc123def456ghi789', 60, 270], ['sk-learn-tutorial-for-beginners', 60, 300]], textsLeftOut: 2 } : {}),
      }
    }
    if (req.action === 'click_text') {
      return {
        ok: true,
        mode: 'background',
        delivered: true,
        verified: true,
        matchedText: req.text,
        x: 312,
        y: 448,
        ...(req.look ? { image: 'clicked-jpg', width: 1200, height: 800 } : {}),
      }
    }
    if (req.action === 'type' || req.action === 'key') {
      return {
        ok: true,
        mode: 'background',
        delivered: true,
        verified: true,
        ...(req.look ? { image: 'typed-jpg', width: 1200, height: 800 } : {}),
      }
    }
    return base
  }
  tools.computer.allowed = () => true
  await agent('computer', 'open_app', { appName: 'Notes' })

  // Validation guards for click_text
  for (const bad of [
    { text: '' },
    { text: '   ' },
    { text: 'bad\u202etext' },
    { text: '引用', region: 'diagonal' },
    { text: '引用', occurrence: 0 },
    { text: '引用', occurrence: 99 },
  ]) {
    await assert.rejects(agent('computer', 'click_text', bad))
  }

  // Every picture for an agent brings the words in it along, without secrets the window may show
  const ocrSnap = await agent('computer', 'screenshot')
  assert.equal(seen.at(-1).ocr, true)
  assert.equal(seen.at(-1).maxDim, 1366)
  assert.equal(seen.at(-1).quality, 50)
  assert.deepEqual(ocrSnap.texts, [['难民收留所 (3)', 140, 210], ['password: ***', 60, 240], ['***', 60, 270], ['sk-learn-tutorial-for-beginners', 60, 300]])
  assert.equal(ocrSnap.textsLeftOut, 2)
  await user('computer', 'frame')
  assert.equal(seen.at(-1).ocr, undefined, 'the live preview does not need them')

  // Direct click_text forwards region, occurrence, button & records matched coordinates
  const clicked = await agent('computer', 'click_text', {
    text: '引用',
    button: 'right',
    region: 'popup',
    occurrence: -1,
  })
  assert.equal(clicked.ok, true)
  assert.equal(clicked.x, 312)
  assert.equal(clicked.y, 448)
  assert.equal(seen.at(-1).region, 'popup')
  assert.equal(seen.at(-1).occurrence, -1)
  assert.equal(seen.at(-1).button, 'right')
  const st = await user('computer', 'status')
  assert.equal(st.active.lastAction.kind, 'click_text')
  assert.equal(st.active.lastAction.x, 312)
  assert.match(st.active.lastAction.label, /右键文字「引用」/)

  // Steps optimize intermediate type/key with fast: true, EXCEPT when @/#// precedes a click* step
  seen.length = 0
  const batch = await agent('computer', 'steps', {
    steps: [
      { action: 'click_text', text: '引用', region: 'popup' },
      { action: 'type', text: '@2' },
      { action: 'click_text', text: '2U', region: 'popup' },
      { action: 'type', text: '你好世界' },
      { action: 'key', key: 'return' },
    ],
  })
  assert.equal(batch.ok, true)
  assert.equal(batch.done, 5)
  assert.equal(batch.steps[0].matchedText, '引用')
  const stepCalls = seen.filter((r) => ['click_text', 'type', 'key'].includes(r.action))
  assert.deepEqual(
    stepCalls.map((r) => [r.action, Boolean(r.fast), Boolean(r.look)]),
    [
      ['click_text', false, false],
      ['type', false, false], // '@2' followed by click_text waits for @ popup to render
      ['click_text', false, false],
      ['type', true, false], // ordinary prose skips settle & image encoding
      ['key', false, true], // final step captures result screenshot
    ],
  )
})

test('Target-window input shield locks only during active Agent turns and unlocks on turn end, approval wait, takeover or stop', async (t) => {
  const { agent, user, allow, session, tools } = setup(t)
  const seen = desktop(tools)
  tools.computer.allowed = () => true
  tools.computer.enableShield = true
  session.permissionMode = 'confirm_writes'

  // Opening & operating an app during an active run stamps lockTarget: true
  await agent('computer', 'open_app', { appName: 'Notes' })
  assert.equal(seen.at(-1).lockTarget, true)
  seen.length = 0

  await agent('computer', 'click_at', { x: 20, y: 30 })
  assert.equal(seen.at(-1).lockTarget, true)

  // Unrelated session finishing does not unlock the active owner's target window
  seen.length = 0
  tools.computer.onTurnEnd('other-session')
  await sleep(10)
  assert.equal(seen.some((r) => r.action === 'unlock'), false)

  // Active session turn finishing immediately dispatches unlock while keeping the lease reusable
  tools.computer.onTurnEnd(session.id)
  await sleep(10)
  assert.equal(seen.some((r) => r.action === 'unlock'), true)
  assert.ok(tools.computer.lease, 'lease stays alive for subsequent turns')

  // Next action re-engages shield; awaiting user confirmation unlocks immediately so user isn't blocked
  seen.length = 0
  await agent('computer', 'click_at', { x: 25, y: 35 })
  assert.equal(seen.at(-1).lockTarget, true)
  const confirming = agent('computer', 'confirm', { text: '确认发送群消息' })
  await sleep(15)
  assert.equal(seen.some((r) => r.action === 'unlock'), true, 'unlocks while waiting for user approval')
  allow()
  assert.equal((await confirming).ok, true)

  // User takeover unlocks immediately and human direct click does NOT set lockTarget
  seen.length = 0
  await agent('computer', 'click_at', { x: 30, y: 40 })
  assert.equal(seen.at(-1).lockTarget, true)
  seen.length = 0
  await user('computer', 'take')
  await sleep(10)
  assert.equal(seen.some((r) => r.action === 'unlock'), true)
  await user('computer', 'release')

  // Stopping computer control also unlocks
  seen.length = 0
  await agent('computer', 'click_at', { x: 35, y: 45 })
  assert.equal(seen.at(-1).lockTarget, true)
  seen.length = 0
  await user('computer', 'stop')
  await sleep(10)
  assert.equal(seen.some((r) => r.action === 'unlock'), true)
})

test('Multiple sessions on one Mac can control different apps concurrently and hand off idle apps seamlessly', async (t) => {
  const { agent: agentA, host, session: sessionA, tools } = setup(t)
  const apps = [
    { pid: 101, name: 'WeChat', bundle: 'com.tencent.xinWeChat', launch: 1 },
    { pid: 202, name: 'Notes', bundle: 'com.apple.Notes', launch: 1 },
  ]
  let holdWeChatClick = null
  const seen = []
  tools.computer.driver = async (req) => {
    seen.push(req)
    if (req.action === 'status') return { trusted: true, screenRecording: true }
    if (req.action === 'apps') return { apps }
    if (req.action === 'windows') return { windows: [{ index: 0, title: req.name }] }
    if (req.action === 'open') return { app: apps.find((a) => a.name === req.name), windows: [{ index: 0, title: req.name }] }
    if (req.action === 'click_at' && req.pid === 101 && holdWeChatClick) {
      await holdWeChatClick.promise
    }
    return { ok: true }
  }
  tools.computer.allowed = () => true

  // Create a second concurrent active session B on the exact same Mac
  const sessionB = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'full' })
  host.activeRuns.set(sessionB.id, { permissionMode: 'full', abort() {} })
  const agentB = (action, props = {}) =>
    host._handleCollabCall({ tool: 'computer', args: { action, ...props }, callerSessionId: sessionB.id })

  // Session A opens WeChat; Session B opens Notes simultaneously with ZERO conflict!
  assert.equal((await agentA('computer', 'open_app', { appName: 'WeChat' })).app, 'WeChat')
  assert.equal((await agentB('open_app', { appName: 'Notes' })).app, 'Notes')
  const [clickA, clickB] = await Promise.all([
    agentA('computer', 'click_at', { x: 10, y: 20 }),
    agentB('click_at', { x: 30, y: 40 }),
  ])
  assert.equal(clickA.ok, true)
  assert.equal(clickB.ok, true)
  assert.equal(tools.computer.leaseFor(sessionA.id)?.app?.name, 'WeChat')
  assert.equal(tools.computer.leaseFor(sessionB.id)?.app?.name, 'Notes')

  // While Session A is actively in-flight on WeChat, Session B cannot snatch WeChat mid-click
  let releaseClick
  holdWeChatClick = { promise: new Promise((r) => { releaseClick = r }) }
  const inFlightA = agentA('computer', 'click_at', { x: 15, y: 25 })
  await sleep(15)
  await assert.rejects(agentB('open_app', { appName: 'WeChat' }), /正由其他会话操作中/)
  releaseClick()
  holdWeChatClick = null
  assert.equal((await inFlightA).ok, true)

  // Once Session A finishes its click (even while Session A's turn is still running coding/thinking),
  // Session B seamlessly claims WeChat with zero error!
  assert.equal((await agentB('open_app', { appName: 'WeChat' })).app, 'WeChat')
  assert.equal(tools.computer.leaseFor(sessionB.id)?.app?.name, 'WeChat')
  assert.equal(tools.computer.leaseFor(sessionA.id)?.app, null)
})

// macOS lets many apps (WeChat, Chromium) stop drawing once nothing of their window can be seen.
const hasSwift = process.platform === 'darwin' && spawnSync('/usr/bin/xcode-select', ['-p']).status === 0
test('A completely hidden window moves just far enough for an edge to show', { skip: !hasSwift }, (t) => {
  const source = readFileSync(new URL('../native/WorkspaceControl.swift', import.meta.url), 'utf8')
  const part = (name) => source.match(new RegExp(`^func ${name}\\([\\s\\S]*?^}`, 'm'))[0]
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-peek-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'peek.swift'), `import AppKit
struct Case: Decodable { let home: [CGFloat]; let above: [[CGFloat]]; let displays: [[CGFloat]]; let separate: Bool }
var oneDisplayPerWindow = true
${part('shows')}
${part('peekFrame')}
func rect(_ v: [CGFloat]) -> CGRect { CGRect(x: v[0], y: v[1], width: v[2], height: v[3]) }
for c in try JSONDecoder().decode([Case].self, from: Data(CommandLine.arguments[1].utf8)) {
    oneDisplayPerWindow = c.separate
    let above = c.above.map(rect), displays = c.displays.map(rect)
    let to = peekFrame(rect(c.home), above: above, on: displays)
    print(shows(rect(c.home), above: above, on: displays) ? "seen" : to.map { "\\(Int($0.minX)),\\(Int($0.minY))" } ?? "nowhere")
}
`)
  const screen = [0, 0, 1728, 1117]
  const right = [1728, 0, 1920, 1080]
  const chat = [196, 105, 1333, 867]
  const maximized = [0, 34, 1728, 1007]
  const whole = [0, 0, 1728, 1117]
  const at = (above, displays = [screen], separate = true, home = chat) => ({ home, above, displays, separate })
  const cases = [
    [at([maximized]), '196,176', 'below a maximized window, next to the Dock'],
    [at([[180, 90, 1400, 900]]), '178,105', 'the shortest way out'],
    [at([[0, 34, 900, 1007], [900, 34, 828, 1007]]), '196,176', 'hidden by two windows together'],
    [at([[196, 105, 1333, 866]]), 'seen', 'one row of pixels is enough'],
    [at([whole]), 'nowhere', 'no free place on the display'],
    [at([whole], [screen, right]), 'nowhere', 'a strip on the next display is not drawn'],
    [at([whole], [screen, right], false), '397,105', 'unless windows may span displays'],
  ]
  const out = execFileSync('/usr/bin/swift', [join(dir, 'peek.swift'), JSON.stringify(cases.map(([c]) => c))], { encoding: 'utf8' })
  assert.deepEqual(out.trim().split('\n'), cases.map(([, expected]) => expected), cases.map(([, , why]) => why).join('; '))
})

test('Text typed after a click that changed nothing counts only in the field that was clicked', { skip: !hasSwift }, (t) => {
  const source = readFileSync(new URL('../native/WorkspaceControl.swift', import.meta.url), 'utf8')
  const part = (name) => source.match(new RegExp(`^func ${name}\\([\\s\\S]*?^}`, 'm'))[0]
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-field-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A window of 200 x 60: a field under a border (row 19), and to the right of it another one (from column 151). A line
  // across most of the first field (row 40) can be added: the plain area reaches around its ends.
  writeFileSync(join(dir, 'field.swift'), `import Foundation
import CoreGraphics
${part('changedArea')}
${part('reads')}
let width = 200, height = 60
func window(_ ink: [(x: Int, y: Int)] = [], line: Bool = false) -> [UInt8] {
    var p = [UInt8](repeating: 250, count: width * height)
    for x in 0..<width { p[19 * width + x] = 200 }
    for y in 19..<height { p[y * width + 150] = 200 }
    if line { for x in 10..<140 { p[40 * width + x] = 200 } }
    for dot in ink { p[dot.y * width + dot.x] = 20 }
    return p
}
func area(_ before: [UInt8], _ after: [UInt8], _ x: CGFloat, _ y: CGFloat) -> String {
    changedArea(before, after, width: width, around: CGPoint(x: x, y: y)).map { "\\(Int($0.minX)),\\(Int($0.minY)) \\(Int($0.width))x\\(Int($0.height))" } ?? "none"
}
let word = [(x: 4, y: 24), (x: 9, y: 27)]
print(area(window(), window(word), 15, 30))
print(area(window(), window(word), 175, 30))
print(area(window(), window(word), 15, 8))
print(area(window([(x: 5, y: 25)]), window(word), 15, 30))
print(area(window(), window(), 15, 30))
print(area(window(), window(word), 4, 24))
print(area(window(), [UInt8](), 15, 30))
print(area(window(line: true), window(word, line: true), 60, 30))
print(area(window(line: true), window(word, line: true), 60, 50))
for (typed, line) in try JSONDecoder().decode([[String]].self, from: Data(CommandLine.arguments[1].utf8)).map({ ($0[0], $0[1]) }) {
    print(reads(typed, in: ["另一行", line]).map { "\\($0)" } ?? "unknown")
}
`)
  const areas = [
    ['4,24 6x4', 'the typed text, in the field that was clicked'],
    ['none', 'the field next to it was clicked'],
    ['none', 'the area above it was clicked'],
    ['4,24 6x4', 'a placeholder made way for the text'],
    ['none', 'nothing changed'],
    ['4,24 6x4', 'clicked right where the text appears'],
    ['none', 'the window has another size now'],
    ['4,24 6x4', 'a line further down is no obstacle'],
    ['none', 'below a line that does not reach the edges is another field'],
  ]
  const words = [
    [['下午三点见', '下午三点见|'], 'true'],
    [['下午三点见', '下午三占见'], 'true'],
    [['下午三点见', '下午好，明天见'], 'false'],
    [['機密內容', '机密内容'], 'true'],
    [['10 l0', '1O lO'], 'true'],
    [['@Steven 你看下', '＠Steven你看下'], 'true'],
    [['ok', 'OK'], 'true'],
    [['机密内容', '输入消息'], 'false'],
    [['好', ''], 'unknown'],
    [['👍👍👍', ''], 'unknown'],
    [['안녕하세요', ''], 'unknown'],
  ]
  const out = execFileSync('/usr/bin/swift', [join(dir, 'field.swift'), JSON.stringify(words.map(([pair]) => pair))], { encoding: 'utf8' })
  assert.deepEqual(out.trim().split('\n'), [...areas.map(([want]) => want), ...words.map(([, want]) => want)], areas.map(([, why]) => why).join('; '))
})
