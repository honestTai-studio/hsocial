import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAgentFile, readAgentFile, sessionMentionsFile } from '../bridge/agent-files.mjs'
import { MobileLink } from '../bridge/mobile-link.mjs'
import { WorkbenchManager } from '../bridge/workbench-manager.mjs'
import { extractPreviewableFilesFromText, isPreviewableFileReference, resolveChatFileTarget } from '../src/lib/file-preview-utils.ts'

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3])

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hsocial-agent-files-')))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = join(root, '.hsocial')
  for (const dir of ['.hsocial/workspace', '.hsocial/auth', 'proj/web/public', 'proj/other', 'out/.hidden']) mkdirSync(join(root, dir), { recursive: true })
  const manager = new WorkbenchManager({ homeDir: join(root, 'state'), skillRoots: [] })
  t.after(() => {
    manager.dispose()
    if (previous == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(root, { recursive: true, force: true })
  })
  await manager.init()
  const project = await manager.addProject({ path: join(root, 'proj') })
  const session = { entries: [] }
  const context = { manager, store: { getSession: (id) => (id === 'sess_1' ? session : null) } }
  const say = (text) => session.entries.push({ kind: 'assistant', text })
  return { root, project, session, context, say, read: (target, extra) => readAgentFile({ target, ...extra }, context) }
}

test('Project images, PDFs and unknown binaries preview from anywhere in the project', async (t) => {
  const { root, project, read, context } = await setup(t)
  const dir = join(root, 'proj')
  writeFileSync(join(dir, 'web/public/boost.jpg'), JPG)
  writeFileSync(join(dir, 'data.bin'), JPG)
  writeFileSync(join(dir, 'run.command'), 'echo hi')
  const target = `project-files/${project.id}/web/public/boost.jpg`
  const res = await read(target)
  assert.deepEqual([res.file.kind, res.file.mime, res.file.id, res.file.relPath], ['image', 'image/jpeg', target, 'web/public/boost.jpg'])
  assert.deepEqual(Buffer.from(res.base64, 'base64'), JPG)
  assert.deepEqual(await read(target, { known: `${res.file.updatedAt}:${res.file.size}` }), { unchanged: true })
  assert.equal((await read(`project-files/${project.id}/data.bin`)).file.kind, 'binary')
  await assert.rejects(openAgentFile(`project-files/${project.id}/run.command`, false, context), /只能在文件夹中定位/)
  await assert.rejects(read(`project-files/${project.id}/../out/x.png`))
  await assert.rejects(read('project-files/prj_missing/a.png'))
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'out'), join(dir, 'link'))
    writeFileSync(join(root, 'out/x.png'), JPG)
    await assert.rejects(read(`project-files/${project.id}/link/x.png`))
  }
})

test('A file cited only by its name is found in the repository', async (t) => {
  const { root, project, read, context } = await setup(t)
  const dir = join(root, 'proj')
  execFileSync('git', ['init', '-q', dir])
  writeFileSync(join(dir, 'web/public/boost.jpg'), JPG)
  assert.equal((await read(`project-files/${project.id}/boost.jpg`)).file.relPath, 'web/public/boost.jpg')
  writeFileSync(join(dir, 'other/boost.jpg'), JPG)
  assert.equal((await read(`project-files/${project.id}/boost.jpg`)).file.ambiguousCandidates.length, 2)
  writeFileSync(join(dir, 'other/calendar.ts'), 'export {}')
  assert.equal((await context.manager.readProjectFile(project.id, 'calendar.ts')).relPath, 'other/calendar.ts')
  await assert.rejects(read(`project-files/${project.id}/oost.jpg`))
})

test('Files outside the project need a reference from the same session', async (t) => {
  const { root, session, read, say, context } = await setup(t)
  const file = join(root, 'out', 'chart.png')
  writeFileSync(file, JPG)
  writeFileSync(join(root, 'out', 'secret.txt'), 'x')
  await assert.rejects(read(`session-files/sess_1/${file}`), /只能预览/)
  session.entries.push({ kind: 'user', text: file }, { kind: 'tool', category: 'shell', command: `cat ${file}` })
  await assert.rejects(read(`session-files/sess_1/${file}`), /只能预览/)
  session.entries.push({ kind: 'tool', category: 'write', command: `Write ${file}` })
  assert.equal((await read(`session-files/sess_1/${file}`)).file.kind, 'image')
  await assert.rejects(read(`session-files/sess_2/${file}`), /只能预览/)
  await assert.rejects(read(`session-files/sess_1/${join(root, 'out', 'secret.txt')}`), /只能预览/)

  const auth = join(root, '.hsocial/auth/account.json')
  const hidden = join(root, 'out/.hidden/a.txt')
  const script = join(root, '.hsocial/workspace/tool.py')
  for (const path of [auth, hidden, script]) writeFileSync(path, 'text')
  say(`见 \`${auth}\`、\`${hidden}\``)
  await assert.rejects(read(`session-files/sess_1/${auth}`), /应用数据目录/)
  assert.equal((await read(`session-files/sess_1/${hidden}`)).text, 'text')
  const remote = (target) => readAgentFile({ target }, { ...context, remote: true })
  await assert.rejects(remote(`session-files/sess_1/${hidden}`), /隐藏目录/)
  assert.equal((await remote('session-files/sess_1/workspace/tool.py')).text, 'text')
  await assert.rejects(read('session-files/sess_1/../auth/account.json'))
})

test('An attachment opens in the preview panel whatever project is active', () => {
  const target = `attachment/ft_${'a'.repeat(8)}-bbbb-cccc-dddd-${'e'.repeat(12)}`
  assert.deepEqual(resolveChatFileTarget(target, { id: 'prj', path: '/p' }, 'sess_1'), { mode: 'preview', target })
})

test('A mention must be the whole path', () => {
  const says = (text) => sessionMentionsFile({ entries: [{ kind: 'assistant', text }] }, '/a/b 1.png')
  assert.equal(says('见 `/a/b 1.png`。'), true)
  assert.equal(says('[图](file:///a/b%201.png)'), true)
  assert.equal(says('/a/b 1.png.'), true)
  for (const text of ['/x/a/b 1.png', '/a/b 1.png.key', '/a/b 1.pngx', '~/a/b 1.png']) assert.equal(says(text), false, text)
})

test('Only a fully authorized device can read agent files remotely', async (t) => {
  const calls = []
  const link = new MobileLink({ dispatch: async (...args) => { calls.push(args); return { file: { size: 1 } } }, subscribeEvents: () => () => {} })
  t.after(() => link.dispose())
  const call = (role, grant) => {
    link.devices = [{ deviceId: 'd', role, grant }]
    return link.handleMethod({ role, grant, deviceId: 'd' }, 'files.readAgent', { target: 't', remote: false })
  }
  for (const role of ['mobile', 'peer']) {
    await assert.rejects(call(role, 'confirm_writes'), { code: 'grant_required' })
    await call(role, 'full')
    assert.equal(calls.pop()[1].remote, true)
  }
  assert.equal(calls.length, 0)
})

test('Clicked files open where they can be shown', () => {
  const proj = { id: 'prj_1', path: '/w/app' }
  const at = (target, project = proj, session = 'sess_1') => { const r = resolveChatFileTarget(target, project, session); return r.target ?? `source:${r.relPath}` }
  assert.equal(at('/w/app/web/boost.jpg'), 'project-files/prj_1/web/boost.jpg')
  assert.equal(at('boost.jpg'), 'project-files/prj_1/boost.jpg')
  assert.equal(at('src/calendar.ts'), 'source:src/calendar.ts')
  assert.equal(at('/tmp/x/chart.png'), 'session-files/sess_1//tmp/x/chart.png')
  assert.equal(at('~/Desktop/chart.png'), 'session-files/sess_1/~/Desktop/chart.png')
  assert.equal(at('file:///C:/tmp/chart.png'), 'session-files/sess_1/C:/tmp/chart.png')
  assert.equal(at('exports/a.pdf'), 'project-exports/prj_1/a.pdf')
  assert.equal(at('workspace/a.pdf'), 'workspace/a.pdf')
  assert.equal(at('workspace/a.py'), 'session-files/sess_1/workspace/a.py')
  assert.equal(at('report.pdf', null), 'report.pdf')
  assert.equal(at('project-files/prj_1/a.png'), 'project-files/prj_1/a.png')
  for (const name of ['calendar.ts', '288_weekly.sql', 'src/app.js', '~/Desktop/a.png']) assert.equal(isPreviewableFileReference(name), true, name)
  for (const name of ['Node.js', 'Next.js', 'node.js', '~/.ssh/a.txt', 'foo.bar']) assert.equal(isPreviewableFileReference(name), false, name)
  assert.deepEqual(extractPreviewableFilesFromText('改了 `src/calendar.ts`，图 `web/a.jpg`'), ['web/a.jpg'])
})
