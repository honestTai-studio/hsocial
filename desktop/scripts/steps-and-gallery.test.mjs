import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpHost } from '../bridge/acp-host.mjs'
import { readAgentFile } from '../bridge/agent-files.mjs'
import { planFromToolInput, sanitizePlan } from '../bridge/agent-telemetry.mjs'
import { galleryThumb, listGallery, probeTargets } from '../bridge/artifact-gallery.mjs'
import { isArtifactCall } from '../bridge/artifacts.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { invalidatePreviewFileCache, PREVIEW_CHUNK_BYTES, readItemChunk, readPreviewFilePayload, resolvePreviewTarget } from '../bridge/file-preview.mjs'
import { WorkbenchManager } from '../bridge/workbench-manager.mjs'
import { uniqueFileTargets } from '../src/lib/file-preview-utils.ts'
import { describeStep, groupSteps, summarizeTools } from '../src/lib/step-format.ts'

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hsocial-gallery-')))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = join(root, '.hsocial')
  for (const dir of ['.hsocial/workspace', 'a/exports', 'a/docs']) mkdirSync(join(root, dir), { recursive: true })
  const manager = new WorkbenchManager({ homeDir: join(root, 'state'), skillRoots: [] })
  await manager.init()
  const project = await manager.addProject({ path: join(root, 'a') })
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: () => {}, workbenchManager: manager })
  host.workbenchManager = manager
  t.after(async () => {
    await host.dispose()
    store.saveNow()
    manager.dispose()
    invalidatePreviewFileCache()
    if (previous == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(root, { recursive: true, force: true })
  })
  const session = host.createSession({ permissionMode: 'confirm_writes', agentId: 'codex', projectId: project.id })
  host.activeRuns.set(session.id, { turnId: 'one', permissionMode: 'confirm_writes' })
  return { root, manager, project, store, host, session }
}

test('Step lists are read from every form agents report them in', () => {
  const steps = [{ status: 'done', title: 'A' }, { status: 'in_progress', title: 'B' }, { status: 'pending', title: 'C' }]
  const expected = ['completed', 'in_progress', 'pending']
  const statuses = (name, input) => sanitizePlan(planFromToolInput(name, input))?.entries.map((e) => e.status)
  assert.deepEqual(statuses('Run update_steps', { steps }), expected)
  assert.deepEqual(statuses('update_steps', JSON.stringify({ steps })), expected)
  assert.deepEqual(statuses('TodoWrite', { todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }, { content: 'C', status: 'pending' }] }), expected)
  // The browser and computer tools take `steps` too.
  assert.equal(planFromToolInput('computer', { steps: [{ action: 'click_text', text: 'Send' }] }), null)
  assert.equal(planFromToolInput('update_steps', null), null)
})

test('Agents without a step tool report through ours, without an approval', async (t) => {
  const { host, store, session } = await setup(t)
  const call = (args) => host._handleCollabCall({ callerSessionId: session.id, tool: 'update_steps', args })
  await call({ steps: [{ title: 'A', status: 'completed' }, { title: 'B', status: 'in_progress' }] })
  assert.deepEqual(session.plan.entries.map((e) => e.status), ['completed', 'in_progress'])
  assert.equal(store.listSessions().find((s) => s.id === session.id).plan.entries.length, 2)
  await assert.rejects(call({ steps: [] }))
  host.activeRuns.get(session.id).permissionMode = session.permissionMode = 'readonly'
  const options = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }]
  const ask = async (title, rawInput = {}) => (await host._handleAcpPermissionRequest(session, { options, toolCall: { title, kind: 'other', rawInput } })).outcome.optionId
  assert.equal(await ask('mcp__workbench_agents__update_steps'), 'yes')
  assert.equal(await ask('mcp__workbench_agents__update_steps', { command: 'rm x' }), 'no')
  assert.equal(await ask('mcp__workbench_agents__publish_artifact'), 'no')
  host.activeRuns.delete(session.id)
  await assert.rejects(call({ steps: [{ title: 'A', status: 'completed' }] }))
  assert.ok(isArtifactCall({ title: 'mcp__workbench_agents__update_steps', kind: 'other', rawInput: {} }, 'update_steps'))
  assert.equal(isArtifactCall({ title: 'mcp__workbench_agents__update_steps', kind: 'other', rawInput: { command: 'x' } }, 'update_steps'), false)
  assert.equal(isArtifactCall({ title: 'mcp__workbench_agents__update_steps', kind: 'other', rawInput: {} }), false)
})

test('Steps read as what was done, and the step list itself is not a step', () => {
  const tool = (id, title, command = title, category) => ({ id, kind: 'tool', toolCallId: id, title, command, category, status: 'done', at: '' })
  const entries = [
    { id: 't', kind: 'thought', text: 'hm' },
    tool('1', 'File desktop/src/App.tsx'), tool('2', 'File desktop/src/App.tsx'), tool('3', 'Run update_steps'),
    tool('4', 'cd /tmp/x && git status'), { id: 'e', kind: 'thought', text: '  ' }, tool('5', 'edit /a/b/c.ts'),
  ]
  const groups = groupSteps(entries)
  assert.deepEqual(groups.map((g) => g.kind), ['text', 'tools'])
  assert.deepEqual(groups[1].tools.map((x) => x.id), ['1', '2', '4', '5'])
  assert.equal(summarizeTools(groups[1].tools, false), '读取 1 个文件，运行 1 条命令，修改 1 个文件')
  assert.deepEqual(describeStep(entries[4]), { kind: 'shell', target: 'git status' })
  assert.deepEqual(describeStep(entries[1]), { kind: 'read', target: 'App.tsx' })
})

test('A reply lists a file once however it is written', () => {
  const project = { id: 'prj_1', path: '/w/app' }
  const refs = ['file:///w/app/exports/a.mp4', 'exports/a.mp4', './exports/a.mp4', 'exports/b.mp4']
  assert.deepEqual(uniqueFileTargets(refs, project, 's').map((f) => f.target), ['project-exports/prj_1/a.mp4', 'project-exports/prj_1/b.mp4'])
  assert.deepEqual(uniqueFileTargets(refs, project, 's', ['/w/app/exports/b.mp4']).length, 1)
})

test('Files over the message limit arrive in pieces, and long tables show their beginning', async (t) => {
  const { root, project, manager, store } = await setup(t)
  const video = join(root, 'a/exports/v.mp4')
  writeFileSync(video, 'head')
  truncateSync(video, 11 * 1024 * 1024)
  const target = `project-exports/${project.id}/v.mp4`
  const projects = manager.projects
  await assert.rejects(readPreviewFilePayload(target, { projects }), /10 MB/)
  const first = await readPreviewFilePayload(target, { projects, stream: true })
  assert.equal(first.encoding, 'stream')
  assert.equal((await readAgentFile({ target: `project-files/${project.id}/exports/v.mp4`, stream: true }, { manager, store })).encoding, 'stream')
  await assert.rejects(readAgentFile({ target: `project-files/${project.id}/exports/v.mp4`, stream: true }, { manager, store, remote: true }))
  const { item } = await resolvePreviewTarget(target, { projects })
  const version = `${first.file.updatedAt}:${first.file.size}`
  let size = 0
  while (size < first.file.size) size += Buffer.from((await readItemChunk(item, size, version)).data, 'base64').length
  assert.equal(size, first.file.size)
  assert.ok(size > PREVIEW_CHUNK_BYTES)
  await assert.rejects(readItemChunk(item, 0, 'other'), /已变更/)
  await assert.rejects(readItemChunk(item, -1, version))

  writeFileSync(join(root, 'a/exports/big.csv'), '用户,金额\n'.repeat(900_000))
  const csv = await readPreviewFilePayload(`project-exports/${project.id}/big.csv`, { projects })
  assert.equal(csv.truncated, true)
  assert.ok(csv.text.endsWith('金额\n') && !csv.text.includes('\uFFFD'))
})

test('The gallery shows each finished file once, with the conversation it came from', async (t) => {
  const { root, project, manager, store, host, session } = await setup(t)
  writeFileSync(join(root, 'a/exports/page.html'), '<h1>x</h1>')
  writeFileSync(join(root, 'a/exports/table.csv'), 'a,b\n')
  writeFileSync(join(root, 'a/exports/data.json'), '{}')
  writeFileSync(join(root, 'a/docs/plan.html'), 'plan')
  const publish = (path, title) => host._handleCollabCall({ callerSessionId: session.id, tool: 'publish_artifact', args: { action: 'publish', path, title } })
  await publish('exports/page.html', '首页')
  await publish('docs/plan.html', '方案')
  session.entries.push({ id: 'x', kind: 'assistant', text: '见 `exports/table.csv`', at: new Date().toISOString() })
  const { items, total } = await listGallery({ manager, store, forceRefresh: true })
  assert.equal(total, 3)
  const by = Object.fromEntries(items.map((i) => [i.name, i]))
  assert.deepEqual([by['page.html'].title, by['page.html'].published, by['page.html'].target], ['首页', true, `project-exports/${project.id}/page.html`])
  assert.deepEqual([by['plan.html'].title, by['plan.html'].target], ['方案', `project-files/${project.id}/docs/plan.html`])
  assert.deepEqual([by['table.csv'].published, by['table.csv'].sessionId, by['table.csv'].agentId], [false, session.id, 'codex'])
  assert.equal(JSON.stringify(items).includes(root), false)
  assert.deepEqual(await galleryThumb(by['page.html'].target, { manager, store }), { html: '<h1>x</h1>' })
  assert.deepEqual(await galleryThumb(by['table.csv'].target, { manager, store }), { text: 'a,b\n' })
  await assert.rejects(galleryThumb('/etc/hosts', { manager, store }))
  const gone = `project-exports/${project.id}/gone.html`
  assert.deepEqual(await probeTargets([by['page.html'].target, gone], { manager, store }), { missing: [gone] })
})
