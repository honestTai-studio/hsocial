import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync, mkdirSync, linkSync, lstatSync, writeFileSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTransfers } from '../bridge/file-transfers.mjs'
import { MobileLink } from '../bridge/mobile-link.mjs'
import { AcpHost, sanitizeSessionForClient } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { BotManager } from '../bridge/bot-manager.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'hsocial-transfer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const meta = (buf) => ({ name: '../测试/附件.pdf', mime: 'application/pdf', size: buf.length, sha256: hash(buf), requestId: randomUUID() })
const call = (service, source = {}) => (op, p) => service.dispatch(`transfers.${op}`, { ...p, ...source })
async function upload(run, buf, request = meta(buf)) {
  const { id, offset, chunkBytes } = await run('begin', request)
  for (let pos = offset; pos < buf.length; pos += chunkBytes) {
    const data = buf.subarray(pos, pos + chunkBytes)
    assert.equal((await run('write', { id, offset: pos, data: data.toString('base64') })).offset, pos + data.length)
  }
  const done = await run('finish', { id })
  assert.equal(done.sha256, hash(buf))
  assert.equal(done.path, undefined)
  assert.doesNotMatch(done.name, /[/\\]/)
  return done
}

test('Transfer resume after restart, duplicate ACK, collision-safe names, bounded chunk and verified download', async (t) => {
  const root = setup(t)
  const buf = randomBytes(134513)
  const request = meta(buf)
  const a = call(new FileTransfers(root))
  const { id } = await a('begin', request)
  assert.equal(lstatSync(join(root, `${id}.part`)).mode & 0o777, 0o600)
  await assert.rejects(a('write', { id, offset: 0, data: buf.toString('base64') }))
  const block = { id, offset: 0, data: buf.subarray(0, 131).toString('base64') }
  const writes = await Promise.allSettled([a('write', block), a('write', block)])
  assert.equal(writes.filter((r) => r.status === 'fulfilled').length, 1)
  await assert.rejects(a('finish', { id }))
  const b = call(new FileTransfers(root))
  assert.equal((await b('begin', request)).offset, 131)
  const done = await upload(b, buf, request)
  assert.equal(done.id, id)
  assert.deepEqual(await b('finish', { id }), done)
  const other = await upload(b, buf)
  assert.notEqual(other.id, id)
  let result = Buffer.alloc(0)
  while (result.length < buf.length) {
    const part = await b('read', { id, offset: result.length })
    result = Buffer.concat([result, Buffer.from(part.data, 'base64')])
    assert.equal(part.offset, result.length)
  }
  assert.deepEqual(result, buf)
  assert.equal((await b('list')).files.length, 2)
  await b('remove', { id, confirmed: true })
  await assert.rejects(b('read', { id, offset: 0 }))
  assert.equal((await b('list')).files.length, 1)
})

test('Reserved extensions stay intact and either interruption of the atomic publish is recoverable', async (t) => {
  const root = setup(t)
  const bytes = randomBytes(123)
  for (const ext of ['json', 'PART', 'xlsx']) {
    const request = { ...meta(bytes), name: `document.${ext}` }
    const before = new FileTransfers(root)
    const { id } = await call(before)('begin', request)
    await call(before)('write', { id, data: bytes.toString('base64'), offset: 0 })
    before.dispose()
    const partial = join(root, id + '.part')
    const finished = join(root, id + (ext === 'xlsx' ? '.' : '.data.') + ext)
    linkSync(partial, finished)
    const middle = new FileTransfers(root)
    assert.equal((await upload(call(middle), bytes, request)).id, id)
    middle.dispose()
    linkSync(finished, partial)
    const after = new FileTransfers(root)
    const [f] = await after.attachments([id], {})
    assert.equal(f.name, request.name)
    assert.deepEqual(readFileSync(f.path), bytes)
    assert.equal(lstatSync(finished).nlink, 1)
    await call(after)('remove', { id, confirmed: true })
    after.dispose()
  }
  assert.deepEqual(readdirSync(root), [])
})

test('Cancellation, quota, corrupted data, stale epoch and symlink are rejected before use', async (t) => {
  const root = setup(t)
  const state = { valid: true, grant: 'confirm_writes', epoch: 3 }
  const spool = new FileTransfers(root, { validate: () => state })
  const run = call(spool, { sourceDeviceId: 'paired', sourceGrantEpoch: 3 })
  const buf = randomBytes(17)
  const { id } = await run('begin', { ...meta(buf), sha256: '0'.repeat(64) })
  await run('write', { id, offset: 0, data: buf.toString('base64') })
  await assert.rejects(run('finish', { id }), /校验/)
  assert.deepEqual(readdirSync(root), [])
  await assert.rejects(run('begin', { ...meta(buf), size: 65 * 1024 * 1024 }))
  const pending = await Promise.all([1, 2, 3].map(() => run('begin', meta(buf))))
  await assert.rejects(run('begin', meta(buf)), /同时/)
  for (const task of pending) await run('cancel', { id: task.id })
  assert.deepEqual(readdirSync(root), [])
  const done = await upload(run, buf)
  const file = join(root, `${done.id}.pdf`)
  const target = join(root, 'other')
  writeFileSync(target, randomBytes(buf.length))
  unlinkSync(file)
  symlinkSync(target, file)
  await assert.rejects(run('read', { id: done.id, offset: 0 }))
  await assert.rejects(spool.attachments([done.id], {}))
  state.epoch++
  await assert.rejects(run('list'), /权限/)
})

test('Direct and proxied inbox ownership, explicit PC to phone delivery and per-hop write ceiling', async (t) => {
  const root = setup(t)
  const hostId = 'a'.repeat(26)
  const hubPeer = { role: 'peer', deviceId: 'pc', grant: 'full' }
  const a = { role: 'mobile', deviceId: 'a', name: 'iPhone', grant: 'confirm_writes' }
  const b = { ...a, deviceId: 'b' }
  function link(name, devices, callMeshPeer) {
    const l = new MobileLink({ homeDir: join(root, name), dispatch: async (_, p) => p, subscribeEvents: () => () => {}, callMeshPeer })
    l.devices = devices
    l.identity = { hostId }
    t.after(() => l.dispose())
    return l
  }
  const cloud = link('cloud', [hubPeer])
  const hub = link('hub', [a, b], (_, method, params) => cloud.handleMethod(hubPeer, method, params))
  const route = (device, method, params) => hub.handleMethod(device, 'mobile.peers.call', { hostId, method, params })
  const proxy = (device) => (op, p) => route(device, `transfers.${op}`, { ...p, viaDeviceId: 'a', sourceDeviceId: 'other' })
  const content = randomBytes(83021)
  const file = await upload(proxy(a), content)
  assert.equal((await proxy(b)('list')).files.length, 0)
  await assert.rejects(proxy(b)('read', { id: file.id, offset: 0 }))
  const params = await route(a, 'acp.prompt', { attachmentIds: [file.id] })
  const [attachment] = await cloud.transfers.attachments(params.attachmentIds, params)
  assert.deepEqual(readFileSync(attachment.path), content)
  await assert.rejects(cloud.transfers.attachments(params.attachmentIds, { ...params, viaDeviceId: 'b' }))
  await assert.rejects(route(a, 'acp.prompt', { attachments: [{ path: '/raw-path' }] }))
  await assert.rejects(route(a, 'transfers.list', { expectedHostId: 'wrong' }))
  const sent = await upload(call(hub.transfers), content, { ...meta(content), recipientDeviceId: a.deviceId })
  const direct = (device, op, p = {}) => hub.handleMethod(device, `transfers.${op}`, { expectedHostId: hostId, ...p })
  assert.equal((await direct(a, 'list')).files[0].id, sent.id)
  assert.equal((await direct(b, 'list', { viaDeviceId: 'a' })).files.length, 0)
  await assert.rejects(direct(a, 'remove', { id: sent.id, confirmed: true }))
  const prompts = []
  const botHost = {
    transfers: hub.transfers,
    createSession: () => ({ id: 'mock' }),
    sendPrompt: async (p) => prompts.push(await hub.transfers.attachments(p.attachmentIds, p)),
  }
  const destination = { hostId, name: 'Cloud', online: true, grant: 'full' }
  const manager = new BotManager({ homeDir: join(root, 'bots'), acpHost: botHost, peerMesh: {
    status: () => ({ peers: [destination] }),
    async callPeer(id, method, p) {
      assert.equal(id, hostId)
      const ctx = await cloud.handleMethod(hubPeer, method, p)
      prompts.push(await cloud.transfers.attachments(ctx.attachmentIds, ctx))
      return { sessionId: 'remote-task' }
    },
  } })
  t.after(() => manager.dispose())
  await manager.init()
  const bot = await manager.upsertBot({ templateId: 'office', handle: 'remote' })
  const chat = async (phone, id, dest) => manager.sendChatMessage(await hub.handleMethod(phone, 'bots.chat', {
    expectedHostId: hostId, botId: bot.id, background: true, targetHostId: dest, text: 'read', attachmentIds: [id],
  }))
  await chat(a, sent.id, 'local')
  await chat(a, file.id, hostId)
  assert.deepEqual(prompts.map(([f]) => f.id), [sent.id, file.id])
  await assert.rejects(chat(b, file.id, hostId), /无权/)
  destination.online = false
  await assert.rejects(chat(a, file.id, hostId), /离线/)
  assert.equal(prompts.length, 2)
  hubPeer.grant = 'readonly'
  await assert.rejects(proxy(a)('begin', meta(content)), /只读/)
  hubPeer.grant = 'full'
  a.grant = 'readonly'
  await assert.rejects(proxy(a)('begin', meta(content)), /只读/)
  await assert.rejects(direct(a, 'begin', meta(content)), /只读/)
})

test('Only the addressed phone receives an inbox change, with no file metadata or duplicate delivery', async (t) => {
  const local = []
  const host = new MobileLink({ homeDir: setup(t), onInboxChange: (notice) => local.push(notice) })
  t.after(() => { host.peers.clear(); host.dispose() })
  const messages = []
  for (const deviceId of ['first', 'second']) {
    host.devices.push({ deviceId, role: 'mobile', grant: 'readonly' })
    host.peers.add({ deviceId, role: 'mobile', stage: 'open', channel: { sendJson: (msg) => messages.push([deviceId, msg]) } })
  }
  const run = call(host.transfers)
  const data = randomBytes(135)
  const file = await upload(run, data, { ...meta(data), recipientDeviceId: 'first' })
  await run('finish', { id: file.id })
  await run('remove', { id: file.id, confirmed: true })
  assert.deepEqual(messages, [true, false].map((added) => ['first', { type: 'event', event: { channel: 'transfers:changed', added } }]))
  assert.deepEqual(local, [true, false].map((added) => ({ channel: 'transfers:changed', incoming: false, added })))
  await upload(call(host.transfers, { sourceDeviceId: 'first', sourceGrantEpoch: 1, permissionCeiling: 'confirm_writes' }), data)
    .then(() => assert.fail('readonly upload accepted'), (err) => assert.match(err.message, /权限/))
  host.devices[0].grant = 'confirm_writes'
  await upload(call(host.transfers, { sourceDeviceId: 'first', sourceGrantEpoch: 1 }), data)
  assert.equal(local.at(-1).incoming, true)
  assert.equal(messages.length, 2)
})

test('Shared large originals use the export index and stop serving immediately on unshare', async (t) => {
  const root = setup(t)
  const project = { path: root, name: 'Demo', id: 'prj_test' }
  const buf = randomBytes(11 * 1024 * 1024)
  mkdirSync(join(root, 'exports'))
  writeFileSync(join(root, 'exports', 'report.pptx'), buf)
  let shared = [project]
  const run = call(new FileTransfers(join(root, 'spool'), { projects: () => shared }))
  await assert.rejects(run('openExport', { target: join(root, 'exports', 'report.pptx') }))
  const f = await run('openExport', { target: 'project-exports/prj_test/report.pptx' })
  assert.equal(f.sha256, hash(buf))
  assert.equal((await run('read', { id: f.id, offset: 0 })).offset, 65536)
  shared = []
  await assert.rejects(run('read', { id: f.id, offset: 65536 }))
})

test('Agent receives a verified local file on initial send, live follow-up and persistent queue, no paths in transcript', async (t) => {
  const root = setup(t)
  const prev = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = root
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  t.after(async () => { await host.dispose(); store.saveNow(); if (prev) process.env.HSOCIAL_HOME = prev; else delete process.env.HSOCIAL_HOME })
  host.transfers = new FileTransfers(join(root, 'mobile', 'inbox'))
  t.after(() => host.transfers.dispose())
  const file = await upload(call(host.transfers), Buffer.from('sample data'))
  host.listAgents = async () => ({ agents: [{ id: 'codex', installed: true, binary: 'test', models: [] }] })
  let prompt
  host._executeTurn = async (_, __, text) => { prompt = text }
  const params = { agentId: 'codex', text: 'analyze', attachmentIds: [file.id] }
  const { sessionId } = await host.sendPrompt(params)
  assert.ok(prompt.includes(`${file.id}.pdf`))
  const run = host.activeRuns.get(sessionId)
  run.steerer = async (text, full) => { assert.equal(text, 'analyze'); assert.equal(full, prompt); return true }
  assert.equal((await host.sendPrompt({ ...params, sessionId })).steered, true)
  run.steerer = null
  assert.equal((await host.sendPrompt({ ...params, sessionId })).queued, true)
  assert.ok(store.saveNow())
  const session = new DashboardStore(() => {}).getSession(sessionId)
  assert.deepEqual(session.queuedPrompts[0].attachmentIds, [file.id])
  assert.equal(session.entries.find((e) => e.kind === 'user').attachments[0].name, file.name)
  const live = store.getSession(sessionId)
  const path = (await host.transfers.attachments([file.id], {}))[0].path
  live.entries.push({ id: 'log', kind: 'tool', command: `cat ${path}`, output: path })
  assert.ok(!JSON.stringify(sanitizeSessionForClient(live)).includes(root))
  host.activeRuns.delete(sessionId)
})

test('Delegation lists only current-turn attachments and requires approval before cross-host copy', async (t) => {
  const root = setup(t)
  const prev = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = root
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  const other = new FileTransfers(join(root, 'target'))
  host.transfers = new FileTransfers(join(root, 'source'))
  t.after(async () => {
    other.dispose(); host.transfers.dispose(); await host.dispose(); store.saveNow()
    if (prev) process.env.HSOCIAL_HOME = prev; else delete process.env.HSOCIAL_HOME
  })
  const buf = randomBytes(100002)
  const file = await upload(call(host.transfers), buf)
  const hidden = await upload(call(host.transfers), randomBytes(1))
  const session = host.createSession({ permissionMode: 'confirm_writes', agentId: 'codex' })
  const active = { turnId: 'one', permissionMode: 'confirm_writes', attachmentIds: new Set([file.id]), sentAttachments: new Map() }
  host.activeRuns.set(session.id, active)
  const target = { hostId: 'a'.repeat(26), online: true, grant: 'confirm_writes', name: 'Server' }
  const calls = []
  host.attachPeerMesh({
    listTargets: async () => ({ targets: [] }),
    status: () => ({ peers: [target] }),
    resolvePeer: (id) => id === target.hostId ? { hostId: id, conn: { host: target } } : null,
    callPeer: async (id, method, params) => {
      assert.equal(id, target.hostId)
      assert.equal(params.expectedHostId, target.hostId)
      assert.ok(!JSON.stringify(params).includes(root))
      calls.push(method)
      if (method === 'peer.collab') return { session_id: 'child', ids: params.args.attachment_ids }
      return other.dispatch(method, params)
    },
  })
  const invoke = (tool, args) => host._handleCollabCall({ callerSessionId: session.id, tool, args })
  const files = await invoke('list_attachments')
  assert.deepEqual(files.files.map((f) => f.id), [file.id])
  assert.ok(!JSON.stringify(files).includes(root))
  const send = (id) => invoke('send_attachment', { host: target.hostId, id })
  await assert.rejects(send(hidden.id), /当前任务/)
  active.permissionMode = 'readonly'
  await assert.rejects(send(file.id), /只读/)
  active.permissionMode = 'confirm_writes'
  const delegate = (id) => invoke('start_session', { host: target.hostId, prompt: 'read', attachment_ids: [id] })
  await assert.rejects(delegate(file.id), /先将附件/)
  host._promptUserPermission = async () => 'reject'
  await assert.rejects(send(file.id), /拒绝/)
  assert.deepEqual(calls, [])
  host._promptUserPermission = async (_, prompt) => { assert.ok(prompt.includes(target.hostId)); return 'allow_once' }
  const copy = await send(file.id)
  assert.notEqual(copy.id, file.id)
  assert.deepEqual(readFileSync((await other.attachments([copy.id], {}))[0].path), buf)
  assert.deepEqual((await delegate(copy.id)).ids, [copy.id])
  host.activeRuns.delete(session.id)
  await assert.rejects(invoke('list_attachments'), /当前任务/)
})

test('Attachments preview by id with their original name, within the same access rules as reading them', async (t) => {
  const root = setup(t)
  const grants = { phone: { valid: true, epoch: 1, grant: 'confirm_writes' }, other: { valid: true, epoch: 1, grant: 'full' } }
  const service = new FileTransfers(root, { validate: (id) => grants[id] })
  t.after(() => service.dispose())
  const local = call(service)
  const phone = call(service, { sourceDeviceId: 'phone', sourceGrantEpoch: 1 })
  const other = call(service, { sourceDeviceId: 'other', sourceGrantEpoch: 1 })
  const png = randomBytes(300)
  const image = await upload(phone, png, { ...meta(png), name: '截图.png' })
  const shown = await local('preview', { id: image.id })
  assert.deepEqual([shown.file.id, shown.file.name, shown.file.kind], [`attachment/${image.id}`, '截图.png', 'image'])
  assert.deepEqual(Buffer.from(shown.base64, 'base64'), png)
  assert.doesNotMatch(JSON.stringify(shown.file), /hsocial-transfer-/)
  assert.equal((await phone('preview', { id: image.id })).file.size, 300)
  await assert.rejects(other('preview', { id: image.id }), /无权访问/)

  const code = Buffer.from('export const a = 1')
  const source = await upload(local, code, { ...meta(code), name: 'a.ts' })
  assert.equal((await local('preview', { id: source.id })).text, 'export const a = 1')
  const large = Buffer.alloc(8 * 1024 * 1024 + 1, 65)
  const big = await upload(phone, large, { ...meta(large), name: 'big.txt' })
  await assert.rejects(phone('preview', { id: big.id }), /跨设备预览上限/)
  assert.equal((await local('preview', { id: big.id })).file.size, large.length)
  await local('remove', { id: image.id, confirmed: true })
  await assert.rejects(local('preview', { id: image.id }), /不存在/)
})
