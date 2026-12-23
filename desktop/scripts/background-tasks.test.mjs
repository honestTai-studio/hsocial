import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpHost, sanitizeSessionForClient } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'

const until = async (check, what) => {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 20)) }
  assert.fail(`timed out: ${what}`)
}

// The updates claude-agent-acp sends for a background command and for a turn Claude Code starts by itself.
// The prompt text picks what happens after the reply.
const AGENT = `import readline from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const update = (u) => send({ method: 'session/update', params: { sessionId: 's', update: u } })
const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const state = (asyncTaskId, state) => update({ sessionUpdate: 'async_task_state_update', asyncTaskId, state })
const spawned = (asyncTaskId, taskType, name, canStop) => update({ sessionUpdate: 'async_task_spawned', asyncTaskId, taskType, name, description: name, showInTranscript: false, canStop })
let caps
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') caps = m.params.clientCapabilities._meta?.jetbrains?.air?.capabilities || []
  if (m.method === 'session/prompt') {
    const text = m.params.prompt[0].text
    if (caps.includes('asyncTasks')) { spawned('cmd', 'shell', 'npm run dev', true); spawned('mon', 'monitor', 'watch log', false) }
    say('started')
    send({ id: m.id, result: { stopReason: 'end_turn' } })
    if (text.includes('WAKE')) setTimeout(() => {
      state('cmd', 'completed'); spawned('turn-1', 'turn', 'Claude is working', true); say('it finished')
      if (!text.includes('HANG')) state('turn-1', 'completed')
    }, 150)
    return
  }
  if (m.method === '_session/async_task/stop') { state(m.params.asyncTaskId, 'stopped'); return send({ id: m.id, result: { stopped: true } }) }
  send({ id: m.id, result: { initialize: { protocolVersion: 1, agentCapabilities: {} }, 'session/new': { sessionId: 's' } }[m.method] || {} })
})`

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-background-'))
  const saved = { HSOCIAL_HOME: process.env.HSOCIAL_HOME, HSOCIAL_TEST_SKIP_UPDATER: process.env.HSOCIAL_TEST_SKIP_UPDATER }
  Object.assign(process.env, { HSOCIAL_HOME: home, HSOCIAL_TEST_SKIP_UPDATER: '1' })
  const script = join(home, 'agent.mjs')
  writeFileSync(script, AGENT)
  const host = new AcpHost({ store: new DashboardStore(() => {}), emitEvent() {} })
  host.listAgents = async () => ({ agents: [{ id: 'claude-code', name: 'Claude Code', protocol: 'acp', installed: true, binary: process.execPath, acpCommand: process.execPath, acpArgs: [script], models: [] }] })
  t.after(async () => {
    await host.dispose()
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(home, { recursive: true, force: true })
  })
  const send = async (text, extra = {}) => {
    const { sessionId } = await host.sendPrompt({ agentId: 'claude-code', text, permissionMode: 'confirm_writes', ...extra })
    await until(() => !host.activeRuns.has(sessionId), 'the first turn')
    return sessionId
  }
  const view = (id) => sanitizeSessionForClient(host.store.getSession(id))
  return { host, send, view }
}

test('Background commands and monitors stay listed after the reply, and can be stopped', async (t) => {
  const { host, send, view } = setup(t)
  const id = await send('go')
  assert.deepEqual(view(id).background.map(({ id, kind, title, canStop }) => ({ id, kind, title, canStop })), [
    { id: 'cmd', kind: 'command', title: 'npm run dev', canStop: true },
    { id: 'mon', kind: 'monitor', title: 'watch log', canStop: false },
  ])
  assert.equal(host.isAgentRunning('claude-code'), true, 'an agent update must not end them')
  host.closeIdleConnectionsForAgent('claude-code')
  assert.ok(host.liveAcpConnections.has(id))

  await host.stopBackgroundTask({ sessionId: id, taskId: 'cmd' })
  await until(() => view(id).background.length === 1, 'the stopped command to leave the list')
  await assert.rejects(host.stopBackgroundTask({ sessionId: id, taskId: 'mon' }), /Agent/)
  assert.deepEqual(await host.stopBackgroundTask({ sessionId: id, taskId: 'gone' }), { ok: true })

  host._closeLiveAcp(id)
  assert.equal(view(id).background, undefined, 'they end with the agent process')
})

test('A turn the agent starts by itself is shown, and ends', async (t) => {
  const { host, send, view } = setup(t)
  const id = await send('WAKE')
  await until(() => view(id).entries.some((e) => e.text === 'it finished') && !host.activeRuns.has(id), 'the wake turn')
  assert.deepEqual(view(id).entries.map((e) => [e.kind, e.auto || e.text]), [
    ['user', 'WAKE'], ['assistant', 'started'], ['user', 'background'], ['assistant', 'it finished'],
  ])
  assert.equal(view(id).entries.at(-1).streaming, false)
  // The session keeps working normally afterwards.
  assert.equal(await send('again', { sessionId: id }), id)
  assert.equal(view(id).entries.at(-1).text, 'started')
})

test('A message sent during such a turn waits for it; stopping or losing the agent ends it', async (t) => {
  const { host, send, view } = setup(t)
  const id = await send('WAKE HANG')
  await until(() => host.activeRuns.has(id), 'the wake turn')
  assert.equal((await host.sendPrompt({ sessionId: id, text: 'next' })).queued, true)
  host.liveAcpConnections.get(id).child.kill('SIGKILL')
  await until(() => view(id).entries.some((e) => e.kind === 'user' && e.text === 'next') && !host.activeRuns.has(id), 'the queued message')
  assert.ok(view(id).entries.some((e) => e.kind === 'error'))

  const other = await send('WAKE HANG')
  await until(() => host.activeRuns.has(other), 'the second wake turn')
  host.cancelPrompt(other)
  assert.equal(host.activeRuns.has(other), false)
  assert.equal(host.liveAcpConnections.has(other), false)
})

test('Background work from another device keeps its limits and ends when access is withdrawn', async (t) => {
  const { host, send, view } = setup(t)
  let grant = { valid: true, grant: 'confirm_writes', epoch: 1 }
  host.attachDeviceGrantValidator(() => grant)
  const remote = { sourceDeviceId: 'phone', permissionCeiling: 'confirm_writes' }
  const id = await send('WAKE HANG', remote)
  await until(() => host.activeRuns.has(id), 'the wake turn')
  assert.equal(host.activeRuns.get(id).sourceDeviceId, 'phone')
  assert.equal(host.activeRuns.get(id).permissionMode, 'confirm_writes')
  host.cancelPrompt(id)

  const idle = await send('go', remote)
  assert.equal(view(idle).background.length, 2)
  grant = { valid: false }
  host.revokeSourceDevice('phone')
  assert.equal(view(idle).background, undefined)
  assert.equal(host.liveAcpConnections.has(idle), false)
})
