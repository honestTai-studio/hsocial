import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { SimulatorStream } from '../bridge/simulator-stream.mjs'
import { hasXcodeProject, WorkbenchManager } from '../bridge/workbench-manager.mjs'
import { WorkspaceSimulator } from '../bridge/workspace-simulator.mjs'

const UDID = '2DD94F0E-E90F-496A-A8EC-F625F346C01B'
const packet = (type, ...parts) => {
  const body = Buffer.concat([Buffer.from([type]), ...parts])
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const json = (o) => Buffer.from(JSON.stringify(o))
const tick = () => new Promise((r) => setTimeout(r, 15))

/** Stands in for native/SimulatorStream.m. */
function fakeHelper({ input = true } = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, kill() {} })
  const got = []
  let rest = ''
  child.stdin.on('data', (d) => {
    rest += d
    const lines = rest.split('\n')
    rest = lines.pop()
    for (const o of lines.map((l) => JSON.parse(l))) {
      got.push(o)
      if (o.id) child.stdout.write(packet(2, json({ type: 'reply', id: o.id })))
    }
  })
  child.stdin.on('end', () => { child.exitCode = 0; child.emit('exit', 0) })
  setImmediate(() => child.stdout.write(packet(2, json({ type: 'ready', input, width: 1206, height: 2622 }))))
  return { child, got, frame: (n) => packet(1, u32(n), Buffer.from(`F${n}`)) }
}

test('Pictures survive any packet split, and a slow panel holds back new ones instead of queueing', async () => {
  const fake = fakeHelper()
  const stream = new SimulatorStream(UDID, async () => fake.child)
  await stream.ready
  const seen = []
  const viewer = stream.addViewer((p) => seen.push(p.subarray(5).toString()))
  stream.setView(viewer, true, 1200)
  const bytes = Buffer.concat([1, 2, 3].map(fake.frame))
  for (const byte of bytes) fake.child.stdout.write(Buffer.from([byte]))
  await tick()
  assert.deepEqual(seen, ['F1', 'F2'])
  const acks = () => fake.got.filter((o) => o.op === 'ack').length
  assert.equal(acks(), 1, 'only pictures the panel had room for are answered')
  stream.acked(viewer)
  await tick()
  assert.deepEqual(seen, ['F1', 'F2', 'F3'], 'the newest picture is never lost')
  stream.acked(viewer)
  await tick()
  assert.equal(acks(), 3)
  assert.deepEqual(fake.got.filter((o) => o.op === 'view').at(-1), { op: 'view', on: true, height: 1200 })
  stream.removeViewer(viewer)
  await tick()
  assert.equal(fake.got.filter((o) => o.op === 'view').at(-1).on, false)
  const waiting = stream.ask({ op: 'never' }).catch((e) => e.message)
  stream.close()
  assert.ok(await waiting === undefined || typeof await waiting === 'string')
})

test('The panel sends the live picture as it is and passes touches, keys and pasted text on', async (t) => {
  const fake = fakeHelper()
  const calls = []
  const list = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [{ udid: UDID, name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] } }
  const sim = new WorkspaceSimulator(async (args, opts) => {
    if (args[0] === 'io') throw new Error('no screenshot')
    calls.push([...args, ...(opts?.input !== undefined ? [opts.input] : [])])
    return { stdout: args[0] === 'list' ? JSON.stringify(list) : args[0] === 'pbpaste' ? 'mine' : '' }
  }, async () => fake.child)
  t.after(() => sim.dispose())
  const ws = new WebSocket((await sim.call({ agent: false, session: 's' }, 'stream')).url)
  ws.binaryType = 'arraybuffer'
  const states = [], pictures = []
  ws.onmessage = ({ data }) => (typeof data === 'string' ? states.push(JSON.parse(data)) : pictures.push(Buffer.from(data).subarray(5).toString()))
  const until = async (ready) => { for (let i = 0; i < 100 && !ready(); i++) await tick(); assert.ok(ready(), JSON.stringify({ states: states.at(-1), pictures, got: fake.got, calls })) }
  await until(() => states.some((s) => s.input))
  fake.child.stdout.write(fake.frame(7))
  await until(() => pictures.length)
  assert.deepEqual(pictures, ['F7'])
  for (const o of [{ op: 'down', x: 0.5, y: 0.2 }, { op: 'down', x: 'a', y: 1 }, { op: 'up', x: 0.5, y: 0.2 }, { op: 'key', usage: 4, down: true }, { op: 'key', usage: 9999, down: true }, { op: 'paste', text: '你好' }]) ws.send(JSON.stringify(o))
  await until(() => calls.filter((c) => c[0] === 'pbcopy').length === 2)
  assert.deepEqual(fake.got.filter((o) => ['down', 'up', 'key'].includes(o.op)), [{ op: 'down', x: 0.5, y: 0.2 }, { op: 'up', x: 0.5, y: 0.2 }, { op: 'key', usage: 4, down: true }])
  assert.deepEqual(calls.filter((c) => c[0] === 'pbcopy').map((c) => c[2]), ['你好', 'mine'], 'the clipboard is put back')
  ws.close()
})

test("Xcode's own tools are mounted for every agent, only in projects that have an Xcode project", async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hsocial-xcode-'))
  for (const dir of ['app/ios/App.xcodeproj', 'web/node_modules/x/Y.xcodeproj', 'state']) mkdirSync(join(root, dir), { recursive: true })
  assert.equal(hasXcodeProject(join(root, 'app')), true)
  assert.equal(hasXcodeProject(join(root, 'web')), false)
  const manager = new WorkbenchManager({ homeDir: join(root, 'state'), skillRoots: [] })
  manager.hasXcodeTools = () => true
  await manager.init()
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }) })
  const [app, web] = [await manager.addProject({ path: join(root, 'app') }), await manager.addProject({ path: join(root, 'web') })]
  const servers = (projectId, agentId) => manager.resolveRuntimeMcpServers({ projectId, agentId }).filter((s) => s.id === 'xcode')
  for (const agentId of ['claude-code', 'codex', 'antigravity']) assert.deepEqual(servers(app.id, agentId).map((s) => [s.command, ...s.args]), [['/usr/bin/xcrun', 'mcpbridge']])
  assert.equal(servers(web.id, 'codex').length + servers(null, 'codex').length, 0)
  manager.hasXcodeTools = () => false
  assert.equal(servers(app.id, 'codex').length, 0)
})
