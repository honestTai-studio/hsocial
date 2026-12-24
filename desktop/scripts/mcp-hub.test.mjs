import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { McpHub } from '../bridge/mcp-hub.mjs'

// Speaks just enough MCP over stdio, and records every start in a file.
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
appendFileSync(process.env.STARTS, process.pid + '\\n')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const waiting = new Map()
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1' } } })
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: [
    { name: 'echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    { name: 'write', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
    { name: 'ask', inputSchema: { type: 'object' } }, { name: 'hidden', inputSchema: { type: 'object' } } ] } })
  if (m.method === 'tools/call') {
    if (m.params.name === 'ask') { waiting.set('q1', m.id); return send({ id: 'q1', method: 'elicitation/create', params: { mode: 'form', message: 'ok?', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } } }) }
    return setTimeout(() => send({ id: m.id, result: { content: [{ type: 'text', text: m.params.name + ':' + (m.params.arguments?.text ?? '') + ':' + process.pid }] } }), m.params.arguments?.wait ?? 0)
  }
  if (m.id === 'q1') send({ id: waiting.get('q1'), result: { content: [{ type: 'text', text: JSON.stringify(m.result) }] } })
})
`

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hsocial-hub-'))
  const starts = join(dir, 'starts')
  await writeFile(join(dir, 'server.mjs'), FAKE_SERVER)
  await writeFile(starts, '')
  const hub = new McpHub(options)
  t.after(async () => { await hub.dispose(); await rm(dir, { recursive: true, force: true }) })
  const spec = { id: 'fake', name: 'fake', transport: 'stdio', command: process.execPath, args: [join(dir, 'server.mjs')], env: { STARTS: starts }, disabledTools: ['hidden'] }
  const open = async (session, specs = [spec]) => {
    const { token, servers } = await hub.connect(session, specs)
    let id = 0
    return async (method, params, { headers = {}, url = servers[0].url, ...init } = {}) => {
      const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), ...init })
      return { status: res.status, body: res.status === 200 ? await res.json() : null }
    }
  }
  return { hub, spec, open, started: async () => (await readFile(starts, 'utf8')).split('\n').filter(Boolean).length }
}
const textOf = (r) => r.body.result.content[0].text

test('every session shares one running server', async (t) => {
  const { open, started } = await setup(t)
  const sessions = await Promise.all(['a', 'b', 'c'].map((s) => open(s)))
  const inits = await Promise.all(sessions.map((call) => call('initialize', { protocolVersion: '2025-06-18' })))
  assert.ok(inits.every((r) => r.body.result.protocolVersion === '2025-06-18' && r.body.result.serverInfo.name === 'fake'))
  // Requests with the same ID in different sessions never swap answers.
  const answers = await Promise.all(sessions.map((call, i) => call('tools/call', { name: 'echo', arguments: { text: `s${i}`, wait: 30 - i * 10 } })))
  assert.deepEqual(answers.map((r) => textOf(r).split(':')[1]), ['s0', 's1', 's2'])
  assert.equal(new Set(answers.map((r) => textOf(r).split(':')[2])).size, 1)
  assert.equal(await started(), 1)
})

test('a token only opens the servers of its own session', async (t) => {
  const { hub, spec, open } = await setup(t)
  const call = await open('a')
  assert.equal((await call('ping', {}, { headers: { authorization: 'Bearer nope' } })).status, 401)
  assert.equal((await call('ping', {}, { headers: { origin: 'https://evil.example' } })).status, 403)
  await hub.connect('b', [{ ...spec, id: 'private' }])
  const { servers } = await hub.connect('b', [{ ...spec, id: 'private' }])
  assert.equal((await call('ping', {}, { url: servers[0].url })).status, 404)
  hub.release('a')
  assert.equal((await call('ping', {})).status, 401)
})

test('disabled tools are hidden and refused, read-only sessions cannot write', async (t) => {
  let mode = 'confirm_writes'
  const { open } = await setup(t, { mode: () => mode })
  const call = await open('a')
  assert.deepEqual((await call('tools/list', {})).body.result.tools.map((x) => x.name), ['echo', 'write', 'ask'])
  assert.equal((await call('tools/call', { name: 'hidden' })).body.result.isError, true)
  assert.match(textOf(await call('tools/call', { name: 'write' })), /^write:/)
  mode = 'readonly'
  assert.match(textOf(await call('tools/call', { name: 'write' })), /只读/)
  assert.match(textOf(await call('tools/call', { name: 'echo' })), /^echo:/)
})

test("a server's question goes to the session that caused it, or to nobody", async (t) => {
  const asked = []
  const { open } = await setup(t, { elicit: async (session, { params }) => { asked.push([session, params.message]); return { action: 'accept', content: { ok: true } } } })
  const [a, b] = [await open('a'), await open('b')]
  assert.match(textOf(await a('tools/call', { name: 'ask' })), /"accept"/)
  assert.deepEqual(asked, [['a', 'ok?']])
  const slow = b('tools/call', { name: 'echo', arguments: { wait: 300 } })
  await new Promise((r) => setTimeout(r, 60))
  assert.match(textOf(await a('tools/call', { name: 'ask' })), /"decline"/)
  assert.equal(asked.length, 1)
  await slow
})

test('a server that stopped starts again on the next call, and an idle one is closed', async (t) => {
  const { open, started } = await setup(t, { idleMs: 60 })
  const call = await open('a')
  const pid = Number(textOf(await call('tools/call', { name: 'echo' })).split(':')[2])
  process.kill(pid, 'SIGKILL')
  await new Promise((r) => setTimeout(r, 40))
  const second = Number(textOf(await call('tools/call', { name: 'echo' })).split(':')[2])
  assert.notEqual(second, pid)
  assert.equal(await started(), 2)
  await new Promise((r) => setTimeout(r, 1500))
  assert.throws(() => process.kill(second, 0))
})

test('a missing program is reported to the agent', async (t) => {
  const { open, spec } = await setup(t)
  const call = await open('a', [{ ...spec, command: '/nonexistent/program' }])
  assert.match(textOf(await call('tools/call', { name: 'echo' })), /没有找到启动命令/)
})

// ---- Remote servers

async function remote(t, { needsLogin }) {
  const { createServer } = await import('node:http')
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    if (needsLogin) return res.writeHead(401).end()
    const m = body ? JSON.parse(body) : {}
    if (m.id === undefined) return res.writeHead(req.method === 'POST' ? 202 : 405).end()
    const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'remote', version: '1' } }
      : { content: [{ type: 'text', text: 'from-url' }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}/mcp`
}

test('an open remote server is used directly, one that needs an account signs in once for everybody', async (t) => {
  const { open, spec, started } = await setup(t)
  const direct = await open('a', [{ ...spec, id: 'open', transport: 'http', url: await remote(t, { needsLogin: false }) }])
  assert.equal(textOf(await direct('tools/call', { name: 'echo' })), 'from-url')
  assert.equal(await started(), 0)
  const locked = { ...spec, id: 'locked', transport: 'http', url: await remote(t, { needsLogin: true }) }
  const [a, b] = [await open('a', [locked]), await open('b', [locked])]
  const answers = await Promise.all([a('tools/call', { name: 'echo' }), b('tools/call', { name: 'echo' })])
  assert.ok(answers.every((r) => /^echo:/.test(textOf(r))))
  assert.equal(await started(), 1)
})
