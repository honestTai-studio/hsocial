import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpHost } from '../bridge/acp-host.mjs'
import { BotManager } from '../bridge/bot-manager.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { forgetUpdate, keepForUpdate, restoreAfterUpdate } from '../src/lib/update-resume.ts'

const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(fn()) }

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-resume-'))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = home
  const hosts = []
  t.after(async () => {
    for (const h of hosts) await h.dispose()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  const grants = { phone: { valid: true, grant: 'confirm_writes', epoch: 1 } }
  // Each boot reads what the previous one left on disk.
  const boot = () => {
    const store = new DashboardStore(() => {})
    const host = new AcpHost({ store, emitEvent() {} })
    hosts.push(host)
    host.attachDeviceGrantValidator((id) => grants[id] || { valid: false, grant: null, epoch: 1 })
    host.listAgents = async () => ({ agents: [{ id: 'codex', name: 'Codex', installed: true, binary: 'stub', models: [] }] })
    const turns = []
    host._executeTurn = async (session, _agent, prompt, _prior, turnId, meta) => {
      host.activeRuns.set(session.id, { turnId, cancelled: false, abort() { this.cancelled = true }, permissionCeiling: null, ...meta })
      turns.push({ id: session.id, prompt, meta })
    }
    return { store, host, turns, session: (id) => store.getSession(id) }
  }
  const restart = async (from) => { from.host.suspendForUpdate(); await from.host.dispose(); return boot() }
  return { boot, restart, grants }
}

test('A running turn and its queue continue once after an update', async (t) => {
  const { boot, restart } = setup(t)
  const a = boot()
  const { sessionId: id } = await a.host.sendPrompt({ agentId: 'codex', text: '重构登录模块', permissionMode: 'confirm_writes' })
  a.session(id).entries.push({ id: 'tool_1', kind: 'tool', command: 'git push', status: 'running', at: new Date().toISOString() })
  a.session(id).remoteSessionId = 'native-1'
  await a.host.sendPrompt({ sessionId: id, text: '然后写测试' })
  assert.equal(a.session(id).queuedPrompts.length, 1)

  const b = await restart(a)
  assert.equal(b.session(id).entries.find((e) => e.id === 'tool_1').status, 'cancelled')
  assert.equal(b.session(id).remoteSessionId, 'native-1')
  assert.equal(b.host.resumeSuspended(), 1)
  await until(() => b.turns.length === 1)
  assert.match(b.turns[0].prompt, /先核对/)
  assert.match(b.turns[0].prompt, /重构登录模块/)
  assert.equal(b.turns[0].meta.permissionMode, 'confirm_writes')
  const shown = b.session(id).entries.at(-1)
  assert.deepEqual([shown.kind, shown.auto, shown.text], ['user', 'update', '更新完成，继续之前的任务'])
  assert.equal(b.session(id).queuedPrompts.length, 1)
  assert.equal(b.host.resumeSuspended(), 0)

  // Interrupted again: the original request is still what the agent is reminded of.
  const c = await restart(b)
  c.host.resumeSuspended()
  await until(() => c.turns.length === 1)
  assert.match(c.turns[0].prompt, /重构登录模块/)
  // A crash, unlike an update, never starts anything by itself.
  await c.host.dispose()
  const d = boot()
  assert.equal(d.host.resumeSuspended(), 0)
  assert.deepEqual(d.turns, [])
})

test('A prompt accepted but not started yet is sent as it was', async (t) => {
  const { boot, restart } = setup(t)
  const a = boot()
  const session = a.host.createSession({ agentId: 'codex', permissionMode: 'readonly' })
  a.host.listAgents = () => new Promise(() => {})
  void a.host.sendPrompt({ sessionId: session.id, text: '看看日志' })
  await until(() => a.host.activeRuns.size === 1)
  const b = await restart(a)
  assert.equal(b.host.resumeSuspended(), 1)
  await until(() => b.turns.length === 1)
  assert.equal(b.turns[0].prompt, '看看日志')
  assert.equal(b.session(session.id).entries.at(-1).auto, undefined)
})

test('A device keeps its limits across the update, and a revoked one does not continue', async (t) => {
  const { boot, grants } = setup(t)
  const a = boot()
  const session = a.host.createSession({ agentId: 'codex', permissionMode: 'full' })
  grants.phone.epoch = 4
  await a.host.sendPrompt({ sessionId: session.id, text: '改一下', permissionMode: 'confirm_writes', permissionCeiling: 'confirm_writes', sourceDeviceId: 'phone', sourceGrantEpoch: 4 })
  a.host.suspendForUpdate()
  await a.host.dispose()
  // Grant generations start over with the process.
  grants.phone.epoch = 1
  const b = boot()
  b.host.resumeSuspended()
  await until(() => b.turns.length === 1)
  assert.deepEqual([b.turns[0].meta.permissionMode, b.turns[0].meta.sourceDeviceId], ['confirm_writes', 'phone'])

  for (const changed of [{ valid: true, grant: 'readonly', epoch: 1 }, { valid: false, grant: null, epoch: 1 }]) {
    grants.phone = { valid: true, grant: 'confirm_writes', epoch: 1 }
    const before = boot()
    before.host.resumeSuspended()
    const other = before.host.createSession({ agentId: 'codex', permissionMode: 'full' })
    await before.host.sendPrompt({ sessionId: other.id, text: '改一下', permissionMode: 'confirm_writes', permissionCeiling: 'confirm_writes', sourceDeviceId: 'phone', sourceGrantEpoch: 1 })
    before.host.suspendForUpdate()
    await before.host.dispose()
    grants.phone = changed
    const after = boot()
    after.host.resumeSuspended()
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(after.turns, [])
  }
})

test('Delegated children are left to their parent, and old notes are not acted on', async (t) => {
  const { boot, restart } = setup(t)
  const a = boot()
  const parent = await a.host.sendPrompt({ agentId: 'codex', text: '父任务' })
  const child = await a.host.sendPrompt({ agentId: 'codex', text: '子任务' })
  a.host._turnChildSessions.set(parent.sessionId, new Set([child.sessionId]))
  const b = await restart(a)
  assert.ok(b.session(parent.sessionId).resume)
  assert.equal(b.session(child.sessionId).resume, undefined)
  assert.equal(b.host.resumeSuspended(Date.now() + 2 * 60 * 60_000), 0)
  assert.deepEqual(b.turns, [])
  assert.match(b.session(parent.sessionId).entries.at(-1).text, /没有自动继续/)
})

test('A session continues by itself when the sessions it waits for are done', async (t) => {
  const { boot, restart } = setup(t)
  const a = boot()
  const ask = async (text) => (await a.host.sendPrompt({ agentId: 'codex', text, permissionMode: 'confirm_writes' })).sessionId
  const end = (b, id) => { b.host.activeRuns.delete(id); b.host._checkWatches() }
  const [me, other] = [await ask('部署'), await ask('写功能')]
  const watch = (b, id, args) => b.host._handleCollabCall({ tool: 'watch_sessions', args, callerSessionId: id })
  await assert.rejects(watch(a, me, { session_ids: [me], prompt: 'x' }), /不能等待自己/)
  await assert.rejects(watch(a, me, { session_ids: ['nope'], prompt: 'x' }), /未找到/)
  assert.equal((await watch(a, me, { session_ids: [other], prompt: '打包安装' })).watching, true)
  await assert.rejects(watch(a, other, { session_ids: [me], prompt: 'x' }), /不能等待/)
  await a.host.sendPrompt({ sessionId: other, text: '再改一处' })
  end(a, me)
  a.host.activeRuns.delete(other)
  a.host._checkWatches()
  assert.ok(a.session(me).watch, 'a queued prompt still counts as work')
  a.session(other).queuedPrompts = []
  a.host.activeRuns.set(other, { permissionMode: 'readonly', abort() {}, request: { text: '写功能' } })

  // Across an update both the watch and the work it waits for carry on.
  const b = await restart(a)
  b.host.resumeSuspended()
  await until(() => b.turns.length === 1)
  b.host._checkWatches()
  assert.ok(b.session(me).watch)
  end(b, other)
  await until(() => b.turns.length === 2)
  assert.equal(b.turns[1].id, me)
  assert.match(b.turns[1].prompt, /打包安装/)
  assert.equal(b.turns[1].meta.permissionMode, 'confirm_writes')
  assert.equal(b.session(me).watch, undefined)
  end(b, me)
  assert.equal(b.turns.length, 2)
})

test('A watch does not fire after a crash, or once it is cancelled', async (t) => {
  const { boot } = setup(t)
  const a = boot()
  const run = async (text) => (await a.host.sendPrompt({ agentId: 'codex', text })).sessionId
  const [me, other] = [await run('一'), await run('二')]
  const args = { session_ids: [other], prompt: '继续' }
  a.host.watchSessions(a.session(me), a.host.activeRuns.get(me), args)
  assert.equal(a.host.cancelWatch(me), true)
  a.host.watchSessions(a.session(me), a.host.activeRuns.get(me), args)
  a.host.activeRuns.delete(me)
  await a.host.dispose()
  const b = boot()
  b.host.resumeSuspended()
  b.host._checkWatches()
  assert.deepEqual(b.turns, [])
  assert.equal(b.session(me).watch, undefined)
  assert.match(b.session(me).entries.at(-1).text, /没有自动继续/)
})

test('A request cannot supply its own hidden continuation', async (t) => {
  const { boot } = setup(t)
  const a = boot()
  await a.host.sendPrompt({ agentId: 'codex', text: '可见的话', continuation: '隐藏的话' })
  await until(() => a.turns.length === 1)
  assert.equal(a.turns[0].prompt, '可见的话')
})

test('A bot job interrupted by an update is not reported as finished', () => {
  const item = { id: 'w', sessionId: 's', status: 'running' }
  const bots = { bots: [{ id: 'b', workLedger: [item] }], activeSessionMap: new Map(), acpHost: { store: { getSession: () => ({ entries: [], resume: { at: 1 } }) } } }
  BotManager.prototype._rebuildActiveSessionMap.call(bots)
  assert.equal(item.status, 'running')
  assert.equal(bots.activeSessionMap.get('s').ledgerId, 'w')
})

test('The open session and drafts cross the restart once', () => {
  const storage = () => { const m = new Map(); return { get length() { return m.size }, key: (i) => [...m.keys()][i] ?? null, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) } }
  globalThis.localStorage = storage()
  globalThis.sessionStorage = storage()
  const key = 'hsocial:draft:["local","session","s"]'
  sessionStorage.setItem(key, '{"text":"没写完"}')
  sessionStorage.setItem('other', 'x')
  const view = { hostId: 'local', sessionId: 's' }
  keepForUpdate('0.5.0', 2, view, 1000)
  globalThis.sessionStorage = storage()
  assert.deepEqual(restoreAfterUpdate(2000), { fromVersion: '0.5.0', tasks: 2 })
  assert.equal(sessionStorage.getItem(key), '{"text":"没写完"}')
  assert.equal(sessionStorage.getItem('other'), null)
  assert.deepEqual(JSON.parse(sessionStorage.getItem('hsocial:resume-view')), view)
  assert.equal(restoreAfterUpdate(3000), null)
  keepForUpdate('0.5.0', 0, null)
  forgetUpdate()
  assert.equal(restoreAfterUpdate(), null)
  delete globalThis.localStorage
  delete globalThis.sessionStorage
})
