import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpHost, buildHsocialSystemPreamble, sanitizeSessionForClient } from '../bridge/acp-host.mjs'
import { readAgentFile } from '../bridge/agent-files.mjs'
import { isArtifactCall, MAX_ARTIFACTS, sanitizeArtifacts } from '../bridge/artifacts.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { invalidatePreviewFileCache, listPreviewableFiles, readPreviewFilePayload } from '../bridge/file-preview.mjs'
import { WorkbenchManager } from '../bridge/workbench-manager.mjs'
import { artifactTarget, extractPreviewableFilesFromText, isImageFile, uniqueFileTargets } from '../src/lib/file-preview-utils.ts'
import { tokenizeInlineMarkdown } from '../src/lib/markdown-inline.ts'
import { indexTurnArtifacts, publishedFile } from '../src/lib/session-artifacts.ts'

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hsocial-artifacts-')))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = join(root, '.hsocial')
  for (const dir of ['.hsocial', 'a/exports', 'a/.secret', 'b/exports']) mkdirSync(join(root, dir), { recursive: true })
  const manager = new WorkbenchManager({ homeDir: join(root, 'state'), skillRoots: [] })
  await manager.init()
  const project = await manager.addProject({ path: join(root, 'a') })
  const other = await manager.addProject({ path: join(root, 'b') })
  const events = []
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: (e) => events.push(e), workbenchManager: manager })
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
  const open = (projectId) => {
    const session = host.createSession({ permissionMode: 'confirm_writes', agentId: 'codex', projectId })
    host.activeRuns.set(session.id, { turnId: 'one', permissionMode: 'confirm_writes' })
    return { session, call: (args) => host._handleCollabCall({ callerSessionId: session.id, tool: 'publish_artifact', args }) }
  }
  return { root, manager, project, other, host, store, events, open }
}

test('Generating an artifact is live only, scoped to one run, and stops on publish or cancellation', async (t) => {
  const { root, project, host, events, open } = await setup(t)
  const { session, call } = open(project.id)
  const other = open(project.id)
  const last = () => events.filter((e) => e.channel === 'acp:session' && e.sessionId === session.id).at(-1).session
  await call({ action: 'list' })
  assert.equal(host.getSanitizedSession(session.id).artifactPending, undefined)
  await call({ action: 'guide' })
  assert.equal(last().artifactPending, true)
  assert.equal(host.getSanitizedSession(session.id).artifactPending, true)
  assert.equal(host.getSanitizedSession(other.session.id).artifactPending, undefined)
  assert.equal('artifactPending' in session, false)
  // A corrected publish within the same run should still finish the open loading card.
  await assert.rejects(call({ action: 'publish', path: 'exports/a.svg' }), /不存在/)
  writeFileSync(join(root, 'a/exports/a.svg'), '<svg/>')
  await call({ action: 'publish', path: 'exports/a.svg' })
  assert.equal(last().artifactPending, undefined)
  assert.equal(last().artifacts[0].kind, 'svg')
  assert.deepEqual(await call({ action: 'begin' }), { generating: true })
  assert.equal(last().artifactPending, true)
  host.activeRuns.get(session.id).cancelled = true
  assert.equal(host.getSanitizedSession(session.id).artifactPending, undefined)
  await assert.rejects(call({ action: 'begin' }), /已结束/)
  host.activeRuns.set(session.id, { turnId: 'two', permissionMode: 'confirm_writes' })
  assert.equal(host.getSanitizedSession(session.id).artifactPending, undefined)
})

test('Chat cards stay with their own turns and respect the device-specific preview target', () => {
  const user = (at) => ({ kind: 'single', entry: { kind: 'user', at: new Date(at).toISOString() } })
  const file = { id: 'art_page', projectId: 'prj_app', relPath: 'exports/board.html', createdAt: 120, updatedAt: 350 }
  const page = { ...file, target: artifactTarget(file, 's', false) }
  const cover = { id: 'art_cover', relPath: 'exports/cover.png', createdAt: 310, updatedAt: 310 }
  const older = { ...file, createdAt: 5, updatedAt: 8 }
  const turns = indexTurnArtifacts([user(100), { kind: 'steps' }, user(200), user(300), { kind: 'steps' }], [page, cover, older])
  assert.deepEqual(turns.map(({ end }) => end), [1, 1, 2, 4, 4])
  assert.deepEqual(turns[1].files, [page])
  assert.deepEqual(turns[2].files, [])
  assert.deepEqual(turns[4].files, [cover, page])
  assert.deepEqual(indexTurnArtifacts([], [page]), [])
  const project = { id: 'prj_app', path: 'C:\\site' }
  for (const path of ['exports/board.html', 'C:\\site\\exports\\board.html', page.target]) {
    assert.equal(publishedFile(path, [page], project, 's')?.target, 'project-exports/prj_app/board.html')
  }
  assert.equal(publishedFile('exports/board.html', [page], { id: 'prj_other' }, 's'), undefined)
  assert.deepEqual(uniqueFileTargets(['C:\\site\\exports\\board.html'], project, 's', [file.relPath]), [])
})

test('Local Markdown image paths render once, without fetching code samples or external resources', () => {
  const md = '![效果图](exports/封面%201.PNG)'
  assert.deepEqual(extractPreviewableFilesFromText(`${md} 和 \`exports/封面 1.PNG\``), ['exports/封面 1.PNG'])
  const [node] = tokenizeInlineMarkdown(md)
  assert.equal(node.isFile, true)
  assert.equal(node.label, '效果图')
  assert.equal(node.href, 'exports/封面 1.PNG')
  assert.ok(isImageFile(node.href))
  assert.ok(isImageFile('图.svg'))
  assert.ok(!isImageFile('x.png.html'))
  assert.deepEqual(extractPreviewableFilesFromText('```md\n![fake](exports/sample.jpg)\n```\n`exports/actual.webp`\n```\nwrong.png'), ['exports/actual.webp'])
  for (const input of ['![x](https://example.org/pixel.png)', '![x](../secret.png)', '![x](file://server/a.jpg)']) {
    assert.deepEqual(extractPreviewableFilesFromText(input), [])
    assert.notEqual(tokenizeInlineMarkdown(input)[0]?.isFile, true)
  }
})

test('Publishing records the file on its own conversation, and publishing it again updates that record', async (t) => {
  const { root, project, host, store, events, manager, open } = await setup(t)
  const one = open(project.id), two = open(project.id)
  writeFileSync(join(root, 'a/exports/page.html'), '<!doctype html><title>x</title>')
  const first = await one.call({ action: 'publish', path: 'exports/page.html', title: '  首页\n设计 ' })
  assert.deepEqual([first.updated, first.title, first.kind, first.path], [false, '首页 设计', 'html', 'exports/page.html'])
  const id = one.session.artifacts[0].id
  const again = await one.call({ action: 'publish', path: join(root, 'a/exports/page.html') })
  assert.deepEqual([again.updated, again.title, one.session.artifacts.length, one.session.artifacts[0].id], [true, '首页 设计', 1, id])
  assert.ok(one.session.artifacts[0].updatedAt > one.session.artifacts[0].createdAt)
  assert.equal(two.session.artifacts, undefined)
  assert.deepEqual(events.filter((e) => e.channel === 'acp:session').at(-1).session.artifacts, one.session.artifacts)
  assert.deepEqual((await one.call({ action: 'list' })).artifacts, [{ title: '首页 设计', kind: 'html', path: 'exports/page.html' }])

  // Survives a restart, and opens through the target the panel builds.
  store.saveNow()
  assert.deepEqual(new DashboardStore(() => {}).getSession(one.session.id).artifacts, one.session.artifacts)
  const target = artifactTarget(one.session.artifacts[0], one.session.id)
  assert.match((await readAgentFile({ target }, { manager, store })).text, /doctype/)
  host.activeRuns.delete(one.session.id)
  await assert.rejects(one.call({ action: 'publish', path: 'exports/page.html' }), /已结束/)
})

test('Only visible, previewable files inside the working directory can be published', async (t) => {
  const { root, project, store, manager, host, open } = await setup(t)
  const { session, call } = open(project.id)
  writeFileSync(join(root, 'b/exports/other.html'), 'x')
  writeFileSync(join(root, 'a/.secret/x.html'), 'x')
  writeFileSync(join(root, 'a/run.command'), 'x')
  const publish = (path) => call({ action: 'publish', path })
  await assert.rejects(publish(''), /path/)
  await assert.rejects(publish('exports/missing.html'), /不存在/)
  await assert.rejects(publish('../b/exports/other.html'), /工作目录/)
  await assert.rejects(publish(join(root, 'b/exports/other.html')), /工作目录/)
  await assert.rejects(publish('.secret/x.html'), /隐藏/)
  await assert.rejects(publish('run.command'), /无法预览/)
  await assert.rejects(publish('exports'), /普通文件/)
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'b/exports/other.html'), join(root, 'a/exports/link.html'))
    symlinkSync(join(root, 'b/exports'), join(root, 'a/linked'))
    await assert.rejects(publish('exports/link.html'), /链接/)
    await assert.rejects(publish('linked/other.html'), /工作目录/)
  }
  assert.equal(session.artifacts, undefined)
  await assert.rejects(host._handleCollabCall({ callerSessionId: session.id, tool: 'publish_artifact', args: { action: 'list' }, peerDeviceId: 'x' }))

  const free = open(null)
  mkdirSync(join(root, '.hsocial/workspace/exports'), { recursive: true })
  writeFileSync(join(root, '.hsocial/workspace/exports/note.md'), '# hi')
  await free.call({ action: 'publish', path: 'exports/note.md' })
  const [artifact] = free.session.artifacts
  assert.equal((await readAgentFile({ target: artifactTarget(artifact, free.session.id) }, { manager, store })).text, '# hi')
  assert.equal((await readPreviewFilePayload(artifactTarget(artifact, free.session.id, false))).text, '# hi')
})

test('Stored records are bounded and cannot point outside the project', () => {
  const ok = { id: 'art_12345', title: 'x', relPath: 'exports/a.html', projectId: 'prj_1', createdAt: 1, updatedAt: 1 }
  assert.equal(sanitizeArtifacts(Array(90).fill(ok)).length, MAX_ARTIFACTS)
  for (const relPath of ['../a.html', '/etc/a.html', 'a.sh', null]) assert.deepEqual(sanitizeArtifacts([{ ...ok, relPath }]), [])
  assert.equal(artifactTarget(ok, 's', false), 'project-exports/prj_1/a.html')
  assert.equal(artifactTarget({ ...ok, relPath: 'docs/a.html' }, 's', false), null)
  assert.equal('artifacts' in sanitizeSessionForClient({ id: 's', entries: [] }), false)
})

test('Publishing needs no approval, while anything that only looks like it still does', () => {
  const claude = { title: 'workbench_agents: publish_artifact', rawInput: { action: 'guide' }, _meta: { claudeCode: { mcpServer: { name: 'workbench_agents' } } } }
  const antigravity = { kind: 'execute', name: 'call_mcp_tool', title: 'MCP Tool publish_artifact', rawInput: { ServerName: 'workbench_agents', ToolName: 'publish_artifact' } }
  assert.ok(isArtifactCall(claude))
  assert.ok(isArtifactCall(antigravity))
  for (const call of [
    undefined,
    { ...claude, _meta: undefined },
    { ...claude, rawInput: { command: 'rm -rf x' } },
    { ...claude, title: 'workbench_agents: publish_artifact; rm x' },
    { ...antigravity, rawInput: { ServerName: 'other', ToolName: 'publish_artifact' } },
    { ...antigravity, rawInput: { ServerName: 'workbench_agents', ToolName: 'send_attachment' } },
  ]) assert.equal(isArtifactCall(call), false)
})

test('The default prompt asks for artifacts, and the guide carries the user\'s own rules', async (t) => {
  const { project, manager, open } = await setup(t)
  assert.match(buildHsocialSystemPreamble('confirm_writes'), /action: "publish"/)
  assert.doesNotMatch(buildHsocialSystemPreamble('readonly'), /Artifact/)
  const { call } = open(project.id)
  assert.doesNotMatch((await call({ action: 'guide' })).text, /用户的设计规范/)
  await manager.setArtifactGuide('主色 #123456')
  assert.match((await call({ action: 'guide' })).text, /用户的设计规范[\s\S]+#123456/)
  assert.doesNotMatch(JSON.stringify(manager.getSnapshot()), /#123456/)
  await assert.rejects(manager.setArtifactGuide('x'.repeat(12_001)), /最多/)
  const restored = new WorkbenchManager({ homeDir: manager.dir, skillRoots: [] })
  await restored.init()
  assert.equal(restored.artifactGuide, '主色 #123456')
  restored.dispose()
})

test('A conversation lists its own project only, and switching projects does not mix the cache', async (t) => {
  const { root, project, other, manager } = await setup(t)
  writeFileSync(join(root, 'a/exports/a.html'), 'a')
  writeFileSync(join(root, 'b/exports/b.html'), 'b')
  utimesSync(join(root, 'b/exports/b.html'), new Date(), new Date(Date.now() + 5000))
  const names = async (scope) => (await listPreviewableFiles({ projects: manager.projects, scope })).map((f) => f.name)
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await names(project.id), ['a.html'])
    assert.deepEqual(await names(other.id), ['b.html'])
    assert.deepEqual(await names(null), [])
    assert.deepEqual(await names(undefined), ['b.html', 'a.html'])
  }
  assert.equal((await readPreviewFilePayload(`project-exports/${project.id}/a.html`, { projects: manager.projects })).text, 'a')
})
