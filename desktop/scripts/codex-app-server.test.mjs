import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { mcpApprovalLabel, runCodexServer } from '../bridge/codex-app-server.mjs'

const cwd = process.cwd()
const owner = { threadId: 'thread-a', turnId: 'turn-a' }
const mcp = 'mcpServer/elicitation/request'
const request = {
  ...owner, mode: 'form', serverName: 'media', requestedSchema: { type: 'object', properties: {} },
  _meta: {
    codex_approval_kind: 'mcp_tool_call', tool_name: 'post',
    tool_params: { platform: 'demo', account: 'test', token: 'private', nested: { name: 'private' } },
    tool_params_display: [{ label: 'untrusted', value: 'private' }],
  },
}

function connect(t, options = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
  })
  const sent = [], events = [], abortCallbacks = []
  child.stdin.on('data', (line) => sent.push(JSON.parse(line)))
  const send = (data) => child.stdout.write(JSON.stringify(data) + '\n')
  const done = runCodexServer(child, {
    cwd, sandbox: 'workspace-write', prompt: 'test', abortCallbacks,
    onEvent: (e) => events.push(e), approve: async () => false, ...options,
  })
  const stop = () => abortCallbacks[0]()
  t.after(stop)
  assert.equal(sent[0].method, 'initialize')
  send({ id: 1, result: {} })
  assert.equal(sent[1].method, 'initialized')
  const start = (overrides = {}) => send({ id: 2, result: {
    thread: { id: owner.threadId }, cwd, sandbox: { type: 'workspaceWrite' },
    approvalPolicy: 'on-request', approvalsReviewer: 'user', ...overrides,
  } })
  const turn = () => send({ id: 3, result: { turn: { id: owner.turnId } } })
  const complete = () => send({ method: 'turn/completed', params: {
    threadId: owner.threadId, turn: { id: owner.turnId, status: 'completed' },
  } })
  return { child, done, send, sent, events, start, turn, complete, stop }
}

test('Resume verifies the original thread and replays only the current turn’s early notifications', async (t) => {
  const { sent, events, send, start, turn, complete, done } = connect(t, { threadId: owner.threadId })
  assert.equal(sent[2].method, 'thread/resume')
  assert.equal(sent[2].params.threadId, owner.threadId)
  assert.equal(sent[2].params.sandbox, 'workspace-write')
  start()
  const delta = (text, fields = {}) => send({ method: 'item/agentMessage/delta', params: {
    ...owner, itemId: 'a', delta: text, ...fields,
  } })
  delta('foreign', { threadId: 'thread-b' })
  delta('old', { turnId: 'old' })
  delta('早')
  assert.equal(events.length, 1)
  turn()
  delta('安')
  send({ method: 'item/completed', params: { ...owner, item: { id: 'a', type: 'agentMessage' } } })
  complete()
  await done
  assert.deepEqual(events.map((e) => e.item?.text).filter(Boolean), ['早', '早安', '早安'])
  assert.equal(events.at(-1).type, 'turn.completed')
  assert.equal(sent.filter((m) => m.method === 'turn/start').length, 1)
})

test('Refuse unexpected workspace, thread, sandbox, or reviewer before submitting the prompt', async (t) => {
  for (const invalid of [
    { thread: { id: 'thread-b' } }, { cwd: join(cwd, '..') }, { sandbox: { type: 'dangerFullAccess' } },
    { approvalPolicy: 'never' }, { approvalsReviewer: 'auto_review' }, { approvalsReviewer: 'guardian_subagent' },
  ]) {
    const { sent, start, done } = connect(t, { threadId: owner.threadId })
    start(invalid)
    await assert.rejects(done, /permission denied/)
    assert.equal(sent.some((m) => m.method === 'turn/start'), false)
  }
})

test('MCP approval shows target fields, applies once and declines unsupported forms or wrong owners', async (t) => {
  const labels = []
  const { send, sent, start, turn, complete, done } = connect(t, {
    approve: async (action) => labels.push(mcpApprovalLabel(action)) === 1,
  })
  assert.equal(sent[2].method, 'thread/start')
  start()
  const ask = (id, overrides) => send({ id, method: mcp, params: { ...request, ...overrides } })
  ask(11)
  assert.deepEqual(labels, [])
  turn()
  ask(12)
  ask(13, { turnId: 'other' })
  ask(14, { threadId: 'other' })
  ask(15, { mode: 'url' })
  ask(16, { requestedSchema: { type: 'object', properties: { value: { type: 'string' } } } })
  ask(17, { requestedSchema: { type: 'object', required: ['x'] } })
  ask(18, { _meta: { tool_name: 'post' } })
  await setImmediate()
  assert.deepEqual(labels, Array(2).fill('MCP · media / post · platform=demo · account=test'))
  const result = (id) => sent.find((m) => m.id === id).result
  assert.deepEqual(result(11), { action: 'accept', content: {} })
  for (let id = 12; id <= 18; id++) assert.deepEqual(result(id), { action: 'decline', content: null })
  complete()
  await done
})

test('Read-only turns cannot escalate via MCP, commands, permission requests or forms', async (t) => {
  let asked = false
  const { sent, send, start, turn, complete, done } = connect(t, {
    sandbox: 'read-only', approve: async () => { asked = true; return true },
  })
  start({ sandbox: { type: 'readOnly' } })
  turn()
  send({ id: 10, method: mcp, params: request })
  send({ id: 11, method: 'item/commandExecution/requestApproval', params: { ...owner, command: 'run' } })
  send({ id: 12, method: 'item/permissions/requestApproval', params: owner })
  send({ id: 13, method: 'item/tool/requestUserInput', params: owner })
  send({ id: 14, method: 'unsupported', params: owner })
  assert.equal(asked, false)
  assert.deepEqual(sent.slice(-5).map((m) => m.result ?? m.error.code), [
    { action: 'decline', content: null }, { decision: 'decline' }, { permissions: {} }, { answers: {} }, -32601,
  ])
  complete()
  await done
})

test('File approval is tied to known edits and cannot grant an entire root', async (t) => {
  const actions = []
  const { sent, send, start, turn, complete, done } = connect(t, {
    approve: async (action) => { actions.push(action); return true },
  })
  start()
  turn()
  const item = { type: 'fileChange', id: 'edit', changes: [{ path: 'demo.txt' }] }
  const ask = (id, props = {}) => send({ id, method: 'item/fileChange/requestApproval', params: { ...owner, itemId: 'edit', ...props } })
  ask(10)
  send({ method: 'item/started', params: { ...owner, item } })
  ask(11, { grantRoot: cwd })
  ask(12)
  await setImmediate()
  send({ method: 'item/completed', params: { ...owner, item } })
  ask(13)
  assert.deepEqual(actions, [{ files: ['demo.txt'] }])
  assert.deepEqual(sent.slice(-4).map((m) => m.result.decision), ['decline', 'decline', 'accept', 'decline'])
  complete()
  await done
})

test('Resolved requests and cancelled turns release pending approval and ignore late decisions', async (t) => {
  const prompts = []
  const { sent, send, start, turn, stop, done } = connect(t, {
    approve: (action, signal) => new Promise((resolve) => prompts.push({ signal, resolve })),
  })
  start()
  turn()
  send({ id: 10, method: mcp, params: request })
  send({ id: 10, method: mcp, params: request })
  send({ id: 11, method: mcp, params: request })
  send({ method: 'serverRequest/resolved', params: { threadId: owner.threadId, requestId: 10 } })
  assert.deepEqual(prompts.map((p) => p.signal.aborted), [true, false])
  stop()
  assert.equal(prompts[1].signal.aborted, true)
  prompts.forEach((p) => p.resolve(true))
  await done
  assert.equal(sent.some((m) => m.id >= 10), false)
  assert.equal(sent.at(-1).method, 'turn/interrupt')
  assert.deepEqual(sent.at(-1).params, owner)
})

test('Dropped stdout aborts the turn without replaying commands or leaking provider errors into progress', async (t) => {
  const { child, send, events, sent, start, turn, done } = connect(t)
  start()
  turn()
  send({ method: 'error', params: { ...owner, error: { message: 'private' }, willRetry: true } })
  assert.equal(events.at(-1).attempt, 1)
  assert.doesNotMatch(JSON.stringify(events), /private/)
  child.stdout.end()
  await assert.rejects(done)
  assert.equal(sent.filter((m) => m.method === 'turn/start').length, 1)
  assert.equal(child.stdin.writableEnded, true)
})

test('Only collaboration queries are advertised as read-only', () => {
  const entry = fileURLToPath(new URL('../bridge/agent-collab-mcp.mjs', import.meta.url))
  const result = execFileSync(process.execPath, [entry], {
    env: { ...process.env, HSOCIAL_DESKTOP_TOOLS: '1' },
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
  })
  const { tools } = JSON.parse(result).result
  assert.deepEqual(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort(), [
    'get_session', 'list_agents', 'list_attachments', 'list_sessions', 'list_skills', 'list_targets', 'list_workspace', 'read_skill',
  ])
})

test('commandExecution streams incremental outputDelta and preserves it on completion', async (t) => {
  const { send, events, start, turn, complete, done } = connect(t)
  start()
  turn()
  send({ method: 'item/started', params: { ...owner, item: { id: 'cmd_1', type: 'commandExecution', command: 'npm test', status: 'inProgress' } } })
  send({ method: 'item/commandExecution/outputDelta', params: { ...owner, itemId: 'cmd_1', delta: 'step 1\n' } })
  send({ method: 'item/commandExecution/outputDelta', params: { ...owner, itemId: 'cmd_1', delta: 'step 2\n' } })
  send({ method: 'item/completed', params: { ...owner, item: { id: 'cmd_1', type: 'commandExecution', command: 'npm test', exitCode: 0, status: 'completed' } } })
  complete()
  await done
  const updates = events.filter((e) => e.type === 'item.updated' && e.item?.type === 'command_execution')
  assert.equal(updates.length, 2)
  assert.equal(updates[0].item.aggregated_output, 'step 1\n')
  assert.equal(updates[1].item.aggregated_output, 'step 1\nstep 2\n')
  const completed = events.find((e) => e.type === 'item.completed' && e.item?.id === 'cmd_1')
  assert.equal(completed.item.aggregated_output, 'step 1\nstep 2\n')
})

test('serviceTier fast is forwarded on thread/start and turn/start and echoed via service.tier event', async (t) => {
  const { sent, events, start, turn, complete, done } = connect(t, { serviceTier: 'fast' })
  assert.equal(sent[2].method, 'thread/start')
  assert.equal(sent[2].params.serviceTier, 'fast')
  start({ serviceTier: 'fast' })
  assert.equal(sent[3].method, 'turn/start')
  assert.equal(sent[3].params.serviceTier, 'fast')
  assert.ok(events.some((e) => e.type === 'service.tier' && e.serviceTier === 'fast'))
  turn()
  complete()
  await done
})
