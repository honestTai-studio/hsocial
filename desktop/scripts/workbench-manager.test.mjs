import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { findMissingLocalMcpTarget, parseMcpConfigInput, WorkbenchManager } from '../bridge/workbench-manager.mjs'
import { nativeModeToCanonicalTier, resolveAgentPermissionMode } from '../bridge/agent-permissions.mjs'
import { AcpHost, waitForAntigravityNativeMcpsReady } from '../bridge/acp-host.mjs'
import { McpHub } from '../bridge/mcp-hub.mjs'

test('Git branch selection is bound to a registered worktree and never forces checkout', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-git-home-'))
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-git-repo-'))
  const mgr = new WorkbenchManager({ homeDir: home, skillRoots: [] })
  t.after(() => {
    mgr.dispose()
    for (const path of [dir, home]) rmSync(path, { recursive: true, force: true })
  })
  await mgr.init()
  const { id: projectId } = await mgr.addProject({ path: dir })
  const branches = () => mgr.getProjectBranches({ projectId })
  assert.equal((await branches()).isGit, false)
  await assert.rejects(mgr.getProjectBranches({ projectId: dir }))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  assert.equal((await branches()).branch, 'main')
  const file = join(dir, 'file.txt')
  writeFileSync(file, 'one')
  git('add', 'file.txt')
  git('commit', '-qm', 'one')
  git('branch', 'feature/a')
  git('remote', 'add', 'origin', dir)
  git('update-ref', 'refs/remotes/origin/team/demo', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/team/demo')
  writeFileSync(file, 'two')
  git('commit', '-qam', 'two')
  const current = await branches()
  assert.deepEqual(current.local, ['main', 'feature/a'])
  assert.deepEqual(current.remote, ['origin/team/demo'])
  const host = { workbenchManager: mgr, activeRuns: new Map(), store: { getSession: () => ({ projectId }) } }
  const change = (opts) => AcpHost.prototype.switchProjectBranch.call(host, {
    projectId, kind: 'local', name: 'feature/a', expectedBranch: 'main', expectedHead: current.head, confirmed: true, ...opts,
  })
  await assert.rejects(change({ confirmed: false }), /确认/)
  await assert.rejects(change({ name: '-f' }), /有效分支/)
  await assert.rejects(change({ name: 'HEAD~1' }), /本地分支/)
  await assert.rejects(change({ kind: 'create', name: '@{-1}' }), /分支名/)
  await assert.rejects(change({ expectedHead: null }), /已变化/)
  await assert.rejects(change({ sourceDeviceId: 'revoked' }), /授权/)
  host.activeRuns.set('running', {})
  await assert.rejects(change(), /运行的任务/)
  host.activeRuns.clear()
  writeFileSync(file, 'unsaved')
  await assert.rejects(change(), /覆盖/)
  assert.equal(readFileSync(file, 'utf8'), 'unsaved')
  writeFileSync(file, 'two')
  const one = change()
  const two = change()
  const results = await Promise.allSettled([one, two])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(git('branch', '--show-current'), 'feature/a')
  assert.equal(readFileSync(file, 'utf8'), 'one')
  await assert.rejects(change({ name: 'main' }), /已变化/)
  const next = await branches()
  const tracked = await change({ kind: 'remote', name: 'origin/team/demo', expectedBranch: next.branch, expectedHead: next.head })
  assert.equal(tracked.branch, 'team/demo')
  assert.equal(git('rev-parse', '--abbrev-ref', '@{u}'), 'origin/team/demo')
  git('switch', '-q', '--detach')
  assert.equal((await branches()).branch, null)
  const created = await change({ kind: 'create', name: 'work/新需求', expectedHead: tracked.head, expectedBranch: null })
  assert.equal(created.branch, 'work/新需求')
  git('worktree', 'add', '-q', join(home, 'linked'), 'main')
  const linked = await branches()
  assert.deepEqual(linked.occupied, ['main'])
  assert.ok(!JSON.stringify(linked).includes(home))
  await assert.rejects(change({ name: 'main', expectedHead: created.head, expectedBranch: created.branch }), /工作树/)
  assert.equal(mgr.switchingProjects.size, 0)
})

test('Git status, review and diffs ignore the repository inherited by the launcher', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-git-scope-'))
  const mgr = new WorkbenchManager({ homeDir: join(home, 'state'), skillRoots: [] })
  const previous = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    mgr.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await mgr.init()
  for (const name of ['selected', 'other']) {
    const dir = join(home, name)
    execFileSync('git', ['init', '-q', '-b', name, dir])
    writeFileSync(join(dir, 'file.txt'), 'original\n')
    execFileSync('git', ['-C', dir, 'add', 'file.txt'])
    writeFileSync(join(dir, 'file.txt'), `${name}\n`)
    writeFileSync(join(dir, `${name}.md`), `${name}\n`)
  }
  process.env.GIT_DIR = join(home, 'other', '.git')
  process.env.GIT_WORK_TREE = join(home, 'other')
  process.env.GIT_INDEX_FILE = join(home, 'other', '.git', 'index')
  const { id, branch } = await mgr.addProject({ path: join(home, 'selected') })
  assert.equal(branch, 'selected')
  assert.deepEqual((await mgr.getProjectGitStatus(id)).changedFiles.map((f) => f.path), ['file.txt', 'selected.md'])
  assert.match((await mgr.getProjectGitDiff(id, 'selected.md')).diff, /\+selected/)
  await mgr.setProjectSharing(id, 'shareGit', true)
  const { diff } = await mgr.reviewProjectChanges({ projectId: id, relPath: 'file.txt', staged: false })
  assert.match(diff, /\+selected/)
  assert.doesNotMatch(diff, /other/)
})

test('WorkbenchManager: projects CRUD, symlink/root guards & never deletes disk files', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-home-'))
  const projDir = mkdtempSync(join(tmpdir(), 'hsocial-wb-proj-'))
  const linkPath = join(tmpdir(), `hsocial-wb-link-${Date.now()}`)
  symlinkSync(projDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    const mgr = new WorkbenchManager({ homeDir: home })
    await mgr.init()

    await assert.rejects(() => mgr.addProject({ path: '/' }), /根目录/)
    await assert.rejects(() => mgr.addProject({ path: linkPath }), /符号链接/)
    await assert.rejects(() => mgr.addProject({ path: join(home, 'nope') }), /不存在/)

    const added = await mgr.addProject({ path: projDir, name: 'Demo Repo', defaultPermission: 'readonly' })
    assert.equal(added.name, 'Demo Repo')
    assert.equal(added.defaultPermission, 'readonly')
    assert.equal(added.exists, true)

    // Removing unregisters metadata only; directory stays intact
    const removed = await mgr.removeProject(added.id)
    assert.equal(removed, true)
    assert.equal(existsSync(projDir), true)
    assert.equal((await mgr.getEnrichedProjects()).length, 0)

    mgr.dispose()
  } finally {
    rmSync(linkPath, { force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})

test('WorkbenchManager: custom MCP secret redaction & 0600 persistence', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-plugins-'))
  try {
    const mgr = new WorkbenchManager({ homeDir: home })
    await mgr.init()

    const initial = mgr.getSnapshot()
    assert.equal(initial.plugins.some((p) => p.id === 'social-pack'), false)
    assert.ok(initial.plugins.some((p) => p.id === 'github'))
    assert.equal(initial.plugins.some((p) => p.id === 'gmail'), false, 'Gmail comes from the Google sign-in, not from a placeholder')
    assert.ok(initial.plugins.some((p) => p.id === 'office-docs'))

    await assert.rejects(
      () => mgr.addCustomPlugin({ name: 'Bad', command: 'npx; rm -rf /' }),
      /管道|拼接/,
    )

    const fakeSecret = 'sk_test_never_leak_12345'
    const custom = await mgr.addCustomPlugin({
      name: 'Gmail MCP',
      description: 'Read inbox safely',
      command: 'npx',
      args: '-y @example/gmail-mcp',
      env: { GMAIL_API_TOKEN: fakeSecret },
    })
    assert.deepEqual(custom.envKeys, ['GMAIL_API_TOKEN'])
    assert.ok(!JSON.stringify(custom).includes(fakeSecret))
    assert.ok(!JSON.stringify(mgr.getSnapshot()).includes(fakeSecret))

    // Disk file stays private 0600 on POSIX and persists across reload
    const stateFile = join(home, 'workbench.json')
    if (process.platform !== 'win32') {
      assert.equal(statSync(stateFile).mode & 0o777, 0o600)
    }
    assert.ok(readFileSync(stateFile, 'utf8').includes('Gmail MCP'))
    mgr.dispose()

    const mgr2 = new WorkbenchManager({ homeDir: home })
    await mgr2.init()
    const reloaded = mgr2.getSnapshot()
    assert.equal(reloaded.customPlugins.length, 1)
    assert.ok(!JSON.stringify(reloaded).includes(fakeSecret))
    assert.ok(readFileSync(stateFile, 'utf8').includes(fakeSecret), 'the key survives a reload in the private file')

    await mgr2.removeCustomPlugin(custom.id)
    assert.equal(mgr2.getSnapshot().customPlugins.length, 0)

    // Official soft-link MCP resolution (e.g. Cloudflare / Playwright)
    assert.equal(mgr2.resolveRuntimeMcpServers().some((s) => s.id === 'cloudflare'), false)
    await mgr2.togglePlugin('cloudflare', true)
    const runtimeServers = mgr2.resolveRuntimeMcpServers()
    assert.equal(runtimeServers.some((s) => s.id === 'cloudflare' && s.name === 'cloudflare_official'), true)
    await mgr2.togglePlugin('chrome-devtools', false)
    assert.equal(mgr2.isPluginEnabled('chrome-devtools'), false)
    mgr2.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('WorkbenchManager: unified Skills discovery, toggle persistence & prompt index', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-skills-home-'))
  const skillRoot = mkdtempSync(join(tmpdir(), 'hsocial-wb-skills-dir-'))
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const s1 = join(skillRoot, 'deck-builder')
    const s2 = join(skillRoot, 'pr-reviewer')
    mkdirSync(s1, { recursive: true })
    mkdirSync(s2, { recursive: true })
    writeFileSync(
      join(s1, 'SKILL.md'),
      '---\nname: Deck Builder\ndescription: Build clean executive PPTX slides\n---\n# Deck Builder\n',
      'utf8',
    )
    writeFileSync(join(s2, 'SKILL.md'), '# PR Reviewer\nReview pull requests with strict security checks.\n', 'utf8')

    const mgr = new WorkbenchManager({
      homeDir: home,
      skillRoots: [{ source: 'user', label: 'test-skills', dir: skillRoot }],
    })
    await mgr.init()
    const snap = mgr.getSnapshot()
    assert.equal(snap.skills.length, 2)
    const deck = snap.skills.find((s) => s.slug === 'deck-builder')
    assert.equal(deck.name, 'Deck Builder')
    assert.match(deck.description, /PPTX/)
    assert.match(mgr.resolveActiveSkillsSummary(), /Deck Builder/)

    await mgr.toggleSkill(deck.id, false)
    assert.doesNotMatch(mgr.resolveActiveSkillsSummary(), /Deck Builder/)
    assert.match(mgr.resolveActiveSkillsSummary(), /pr-reviewer/i)
    mgr.dispose()

    const mgr2 = new WorkbenchManager({
      homeDir: home,
      skillRoots: [{ source: 'user', label: 'test-skills', dir: skillRoot }],
    })
    await mgr2.init()
    assert.equal(mgr2.getSnapshot().skills.find((s) => s.slug === 'deck-builder')?.enabled, false)
    // readSkillContent reads enabled skill and rejects disabled skill
    const prSkill = await mgr2.readSkillContent('pr-reviewer')
    assert.match(prSkill.content, /strict security checks/)
    await assert.rejects(() => mgr2.readSkillContent('deck-builder'), /未找到已启用/)
    mgr2.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(skillRoot, { recursive: true, force: true })
  }
})

test('WorkbenchManager: sandboxed project files, Git status/diff & social-pack bot template decoupling', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { BotManager } = await import('../bridge/bot-manager.mjs')

  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-git-home-'))
  const repoDir = mkdtempSync(join(tmpdir(), 'hsocial-wb-git-repo-'))
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

    // Modify tracked file + add untracked file
    writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const v = 2\n', 'utf8')
    writeFileSync(join(repoDir, 'README.md'), '# Hello\n', 'utf8')
    writeFileSync(join(repoDir, '复盘 [v2].md'), '中文路径\n')

    const wb = new WorkbenchManager({ homeDir: home })
    await wb.init()
    const proj = await wb.addProject({ path: repoDir, name: 'TestRepo' })
    assert.equal(proj.isGit, true)
    assert.equal(proj.branch, 'main')

    // List & read files safely, reject traversal
    const rootList = await wb.listProjectFiles(proj.id, '')
    assert.ok(rootList.entries.some((e) => e.name === 'src' && e.isDir))
    assert.ok(rootList.entries.some((e) => e.name === 'README.md' && !e.isDir))
    const srcRead = await wb.readProjectFile(proj.id, 'src/index.ts')
    assert.match(srcRead.text, /export const v = 2/)
    await assert.rejects(() => wb.readProjectFile(proj.id, '../etc/passwd'), /非法相对路径/)

    // Git status & unified diff
    const gitSt = await wb.getProjectGitStatus(proj.id)
    assert.equal(gitSt.isGit, true)
    assert.equal(gitSt.branch, 'main')
    assert.ok(gitSt.changedFiles.some((f) => f.path === 'src/index.ts'))
    assert.ok(gitSt.changedFiles.some((f) => f.path === 'README.md' && f.untracked))

    const diff = await wb.getProjectGitDiff(proj.id, 'src/index.ts', false)
    assert.match(diff.diff, /-export const v = 1/)
    assert.match(diff.diff, /\+export const v = 2/)
    assert.ok(gitSt.changedFiles.some((f) => f.path === '复盘 [v2].md'))
    assert.match((await wb.getProjectGitDiff(proj.id, '复盘 [v2].md')).diff, /\+中文路径/)
    assert.equal((await wb.getProjectGitDiff(proj.id, 'src/index.ts', true)).diff, '')
    assert.equal((await wb.getProjectGitDiff(proj.id, 'README.md', true)).diff, '')
    const review = (relPath, staged = false) => wb.reviewProjectChanges({ projectId: proj.id, relPath, staged })
    await assert.rejects(review(), /开启 Git/)
    await wb.setProjectSharing(proj.id, 'shareGit', true)
    assert.equal((await wb.getProjectBranches({ projectId: proj.id, summaryOnly: true })).shareGit, true)
    assert.equal(wb.previewProjects(true).length, 0)
    writeFileSync(join(repoDir, '.env.test'), 'private=example\n')
    execFileSync('git', ['add', '.env.test'], { cwd: repoDir })
    assert.deepEqual((await review()).changedFiles.map((file) => file.path), ['src/index.ts'])
    const [counted] = (await review()).changedFiles
    assert.deepEqual([counted.additions, counted.deletions], [1, 1])
    await assert.rejects(review('.env.test', true), /改动/)
    await assert.rejects(review('README.md'), /改动/)
    await assert.rejects(review('../a.ts'), /改动/)
    await assert.rejects(review('src/index.ts', true), /改动/)
    assert.match((await review('src/index.ts')).diff, /\+export const v = 2/)
    execFileSync('git', ['add', 'src/index.ts'], { cwd: repoDir })
    assert.equal((await wb.getProjectGitDiff(proj.id, 'src/index.ts')).diff, '')
    assert.match((await wb.getProjectGitDiff(proj.id, 'src/index.ts', true)).diff, /\+export const v = 2/)
    assert.match((await review('src/index.ts', true)).diff, /\+export const v = 2/)
    await assert.rejects(review('src/index.ts'), /改动/)
    await wb.setProjectSharing(proj.id, 'shareGit', false)
    await assert.rejects(review('src/index.ts', true), /开启 Git/)

    // Pure open-source core bot templates only (zero closed-source self-media templates)
    const botMgr = new BotManager({ homeDir: join(home, 'bots'), acpHost: {}, workbenchManager: wb })
    await botMgr.init()
    assert.ok(botMgr.listTemplates().some((t) => t.id === 'assistant'))
    assert.ok(botMgr.listTemplates().some((t) => t.id === 'coder'))
    assert.equal(botMgr.listTemplates().some((t) => t.id === 'radar'), false)
    assert.equal(botMgr.listTemplates().some((t) => t.id === 'chief'), false)

    botMgr.dispose()
    wb.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('MCP parser, per-agent/project scoping, real stdio check & agent permission mapping', async () => {
  const { writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-mcp-'))
  try {
    // 1. Smart config parser: URL, claude mcp add, codex mcp add, JSON, command
    const pUrl = parseMcpConfigInput('https://docs.mcp.cloudflare.com/mcp')
    assert.equal(pUrl.transport, 'http')
    assert.equal(pUrl.url, 'https://docs.mcp.cloudflare.com/mcp')
    assert.ok(pUrl.args.includes('mcp-remote'))

    const pClaude = parseMcpConfigInput('claude mcp add -e TOKEN=abc123 mytools -- npx -y @demo/server')
    assert.equal(pClaude.name, 'mytools')
    assert.equal(pClaude.command, 'npx')
    assert.deepEqual(pClaude.args, ['-y', '@demo/server'])
    assert.equal(pClaude.env.TOKEN, 'abc123')

    const pJson = parseMcpConfigInput(JSON.stringify({
      mcpServers: {
        mem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: { API_KEY: '${MY_KEY}' } },
      },
    }))
    assert.equal(pJson.name, 'mem')
    assert.equal(pJson.env.API_KEY, '${MY_KEY}')

    const pCmd = parseMcpConfigInput('npx -y @upstash/context7-mcp@latest')
    assert.equal(pCmd.command, 'npx')
    assert.equal(pCmd.name, 'context7')

    // 2. Real stdio MCP check & per-agent/project scoping
    const mockMcpPath = join(home, 'mock-mcp.mjs')
    writeFileSync(
      mockMcpPath,
      `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n')
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Ping test' }, { name: 'danger_op', description: 'Risky' }] } }) + '\\n')
    }
  } catch {}
})
`,
      'utf8',
    )

    const mgr = new WorkbenchManager({ homeDir: home })
    await mgr.init()
    const added = await mgr.addCustomPlugin({
      name: 'Mock Studio',
      command: process.execPath,
      args: [mockMcpPath],
      agents: ['claude-code'],
      projects: ['prj_only'],
    })

    // Scoping check
    assert.equal(mgr.resolveRuntimeMcpServers({ agentId: 'codex', projectId: 'prj_only' }).some((s) => s.id === added.id), false)
    assert.equal(mgr.resolveRuntimeMcpServers({ agentId: 'claude-code', projectId: 'prj_other' }).some((s) => s.id === added.id), false)
    assert.equal(mgr.resolveRuntimeMcpServers({ agentId: 'claude-code', projectId: 'prj_only' }).some((s) => s.id === added.id), true)

    // Real stdio MCP check discovers tools
    const checkRes = await mgr.checkMcpServer(added.id)
    assert.equal(checkRes.status, 'connected')
    assert.equal(checkRes.tools.length, 2)
    assert.equal(checkRes.tools[0].name, 'ping')

    // Update disabledTools & agents
    const updated = await mgr.updateMcpServer(added.id, { disabledTools: ['danger_op'], agents: null })
    assert.deepEqual(updated.disabledTools, ['danger_op'])
    assert.equal(updated.agents, null)

    // 3. Agent-native permission mapping & security ceiling clamp
    assert.equal(resolveAgentPermissionMode('claude-code', 'acceptEdits', 'confirm_writes').id, 'acceptEdits')
    assert.equal(resolveAgentPermissionMode('claude-code', 'bypassPermissions', 'readonly').id, 'plan')
    assert.equal(resolveAgentPermissionMode('codex', 'full-auto', 'confirm_writes').id, 'full-auto')
    assert.equal(resolveAgentPermissionMode('codex', 'danger-full-access', 'readonly').id, 'read-only')
    assert.equal(resolveAgentPermissionMode('gemini', 'auto_edit', 'confirm_writes').id, 'auto_edit')
    assert.equal(nativeModeToCanonicalTier('claude-code', 'plan'), 'readonly')
    assert.equal(nativeModeToCanonicalTier('claude-code', 'bypassPermissions'), 'full')
    assert.equal(nativeModeToCanonicalTier('codex', 'workspace-write'), 'confirm_writes')

    mgr.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('HTTP MCP native ACP transport, header secret redaction & missing local stdio target filtering', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-http-mcp-'))
  const mgr = new WorkbenchManager({ homeDir: home, skillRoots: [] })
  t.after(() => {
    mgr.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await mgr.init()

  const validScript = join(home, 'valid-server.mjs')
  const missingScript = join(home, 'deleted-server.mjs')
  writeFileSync(validScript, 'console.log("ok")\n', 'utf8')

  // Unit checks for findMissingLocalMcpTarget
  assert.equal(findMissingLocalMcpTarget({ transport: 'http', url: 'https://example.com/mcp', command: 'npx', args: ['-y', 'mcp-remote'] }), null)
  assert.equal(findMissingLocalMcpTarget({ transport: 'stdio', command: process.execPath, args: [validScript] }), null)
  assert.equal(findMissingLocalMcpTarget({ transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(0)'] }), null)
  assert.equal(findMissingLocalMcpTarget({ transport: 'stdio', command: process.execPath, args: [missingScript] }), missingScript)
  assert.equal(findMissingLocalMcpTarget({ transport: 'stdio', command: join(home, 'no-such-bin'), args: [] }), join(home, 'no-such-bin'))

  // Add an HTTP MCP with Authorization header and a broken local stdio MCP + a valid stdio MCP
  const httpPlugin = await mgr.addMcpServer({
    name: 'Remote Docs',
    config: JSON.stringify({
      mcpServers: {
        remote_docs: {
          url: 'https://docs.example.test/mcp',
          headers: { Authorization: 'Bearer super_secret_header_value_12345' },
        },
      },
    }),
  })
  assert.equal(httpPlugin.transport, 'http')
  assert.equal(httpPlugin.url, 'https://docs.example.test/mcp')
  assert.deepEqual(httpPlugin.headerKeys, ['Authorization'])
  assert.equal(JSON.stringify(httpPlugin).includes('super_secret_header_value_12345'), false, 'public plugin DTO must redact header secrets in args')
  assert.ok(httpPlugin.args.includes('Authorization: ***'))

  const brokenPlugin = await mgr.addCustomPlugin({
    name: 'Broken Local',
    command: 'node',
    args: [missingScript, '--stdio'],
  })
  assert.equal(brokenPlugin.missingTarget, missingScript)

  const okPlugin = await mgr.addCustomPlugin({
    name: 'Healthy Local',
    command: process.execPath,
    args: [validScript],
  })
  assert.equal(okPlugin.missingTarget, null)

  // resolveRuntimeMcpServers exposes transport/url/headers/missingTarget and honors skipMissingTargets
  const allRuntime = mgr.resolveRuntimeMcpServers({ agentId: 'antigravity' })
  const httpRuntime = allRuntime.find((s) => s.id === httpPlugin.id)
  assert.equal(httpRuntime.transport, 'http')
  assert.equal(httpRuntime.url, 'https://docs.example.test/mcp')
  assert.equal(httpRuntime.headers.Authorization, 'Bearer super_secret_header_value_12345')
  assert.equal(allRuntime.find((s) => s.id === brokenPlugin.id)?.missingTarget, missingScript)

  const filteredRuntime = mgr.resolveRuntimeMcpServers({ agentId: 'antigravity', skipMissingTargets: true })
  assert.equal(filteredRuntime.some((s) => s.id === brokenPlugin.id), false)
  assert.equal(filteredRuntime.some((s) => s.id === okPlugin.id), true)

  // AcpHost._resolveSessionMcpServers switches between native HTTP and stdio fallback & skips missingTarget
  const hub = new McpHub({ local: {}, elicit: async () => ({ action: 'decline' }), mode: () => 'readonly', env: () => ({}) })
  t.after(() => hub.dispose())
  const fakeHost = {
    workbenchManager: mgr,
    _resolveQqMcpServerSpec: () => null,
    _ensureCollabServer: async () => ({ url: 'http://127.0.0.1:1/v1/call', token: 'tok' }),
    workspaceTools: null,
    _sharedMcps: AcpHost.prototype._sharedMcps,
    _hubRuns: new Map(),
    mcpHub: hub,
  }
  const sess = { id: 'sess_test', agentId: 'antigravity', _ephemeral: true }

  const acpHttpList = await AcpHost.prototype._resolveSessionMcpServers.call(
    fakeHost,
    sess,
    'readonly',
    'antigravity',
    { supportsHttpMcp: true },
  )
  assert.equal(acpHttpList.some((s) => s.name.includes('broken_local')), false, 'broken local stdio MCP must be skipped')
  const nativeHttpEntry = acpHttpList.find((s) => s.type === 'http' && s.url.endsWith(httpPlugin.id))
  assert.ok(nativeHttpEntry, 'ACP host must emit native type:http entry when agent supports HTTP MCP')
  assert.match(nativeHttpEntry.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//, 'agents use the shared server on this machine')
  assert.equal(JSON.stringify(acpHttpList).includes('super_secret_header_value_12345'), false, 'the real key stays in the hub')
  assert.equal('command' in nativeHttpEntry, false)

  const acpStdioFallback = await AcpHost.prototype._resolveSessionMcpServers.call(
    fakeHost,
    sess,
    'readonly',
    'antigravity',
    { supportsHttpMcp: false },
  )
  const fallbackEntry = acpStdioFallback.find((s) => s.name === nativeHttpEntry.name)
  assert.ok(fallbackEntry)
  assert.equal(fallbackEntry.type, undefined)
  assert.equal(fallbackEntry.env.find((e) => e.name === 'HSOCIAL_MCP_URL')?.value, nativeHttpEntry.url)
})

test('one of each MCP: found in the agents, shared with all, never mounted twice', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-merge-'))
  const agents = join(home, 'agents')
  const plugin = join(home, 'canvas-plugin')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const dir of ['.claude/plugins', '.gemini/config', '.cursor']) mkdirSync(join(agents, dir), { recursive: true })
  mkdirSync(plugin)
  const put = (file, value) => writeFileSync(join(agents, file), JSON.stringify(value))
  put('.claude/settings.json', { enabledPlugins: { 'canvas@x': true, 'off@x': false } })
  put('.claude/plugins/installed_plugins.json', { plugins: { 'canvas@x': [{ installPath: plugin }], 'off@x': [{ installPath: join(home, 'off') }] } })
  writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { canvas: { command: 'npx', args: ['-y', '@x/canvas@1.2.0'] } } }))
  put('.gemini/config/mcp_config.json', { mcpServers: { 'my-canvas': { command: 'npx', args: ['@x/canvas'] } } })
  put('.cursor/mcp.json', { mcpServers: { notes: { url: 'https://notes.example.test/mcp/' } } })

  const mgr = new WorkbenchManager({ homeDir: join(home, 'wb'), skillRoots: [] })
  const scan = mgr.scanAgentMcps.bind(mgr)
  mgr.scanAgentMcps = () => scan(agents)
  t.after(() => mgr.dispose())
  await mgr.init()
  await mgr.mergeAgentMcps()
  assert.equal(mgr.customPlugins.length, 2, 'the same package under two names is one server')
  const canvas = mgr.customPlugins.find((p) => p.args.some((a) => a.startsWith('@x/canvas')))
  assert.deepEqual([...canvas.sourceAgents].sort(), ['antigravity', 'claude-code'])
  const mounted = (agentId) => mgr.resolveRuntimeMcpServers({ agentId }).filter((s) => !s.official).map((s) => s.id)
  assert.equal(mounted('codex').length, 2)
  assert.equal(mounted('claude-code').includes(canvas.id), false, 'Claude Code already has it from its plugin')
  assert.equal(mounted('cursor').length, 1)

  const again = await mgr.addMcpServer({ name: 'Notes', config: JSON.stringify({ url: 'https://NOTES.example.test/mcp' }) })
  assert.equal(mgr.customPlugins.length, 2, 'adding it again returns the existing one')
  // Another key is another account.
  for (const key of ['one', 'two']) await mgr.addCustomPlugin({ name: `Shop ${key}`, command: 'npx', args: '-y @x/shop', env: { SHOP_KEY: key } })
  assert.equal(mounted('codex').length, 4)

  await mgr.togglePlugin(canvas.id, false)
  await mgr.removeCustomPlugin(again.id)
  await mgr.mergeAgentMcps()
  assert.equal(mgr.customPlugins.find((p) => p.id === canvas.id).enabled, false, 'switched off stays off')
  assert.equal(mgr.customPlugins.some((p) => p.url), false, 'removed stays removed')
})

test('waitForAntigravityNativeMcpsReady handles immediate ready, delayed refresh, timeout and abort', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'hsocial-agy-wait-'))
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

  const cfgDir = join(fakeHome, '.gemini', 'config')
  const mcpRoot = join(fakeHome, '.gemini', 'antigravity-cli', 'mcp')
  mkdirSync(cfgDir, { recursive: true })
  mkdirSync(join(mcpRoot, 'fast_mcp'), { recursive: true })
  mkdirSync(join(mcpRoot, 'slow_mcp'), { recursive: true })
  mkdirSync(join(mcpRoot, 'disabled_mcp'), { recursive: true })
  writeFileSync(
    join(cfgDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        fast_mcp: { command: 'node', args: ['fast.js'] },
        slow_mcp: { command: 'python3', args: ['slow.py'] },
        disabled_mcp: { command: 'node', args: ['off.js'], disabled: true },
        never_synced_mcp: { command: 'node', args: ['missing-cache.js'] },
      },
    }),
  )

  const oldSec = new Date(Date.now() - 60_000)
  const freshSec = new Date(Date.now() + 1_000)
  utimesSync(join(mcpRoot, 'fast_mcp'), freshSec, freshSec)
  utimesSync(join(mcpRoot, 'slow_mcp'), freshSec, freshSec)
  utimesSync(join(mcpRoot, 'disabled_mcp'), oldSec, oldSec)

  const spawnAt = Date.now()

  // 1. All enabled cached native MCPs already fresh -> 0ms immediate return
  const r1 = await waitForAntigravityNativeMcpsReady({
    spawnStartedAt: spawnAt,
    homeDir: fakeHome,
    timeoutMs: 1000,
    pollIntervalMs: 10,
  })
  assert.equal(r1.timedOut, false)
  assert.deepEqual(r1.pending, [])
  assert.deepEqual(r1.ready.sort(), ['fast_mcp', 'slow_mcp'])

  // 2. Delayed refresh -> waits until slow_mcp updates then resolves early
  utimesSync(join(mcpRoot, 'slow_mcp'), oldSec, oldSec)
  let ticks = 0
  const r2 = await waitForAntigravityNativeMcpsReady({
    spawnStartedAt: spawnAt,
    homeDir: fakeHome,
    timeoutMs: 1000,
    pollIntervalMs: 10,
    sleep: async () => {
      ticks++
      if (ticks === 2) {
        const nowDate = new Date(Date.now() + 2000)
        utimesSync(join(mcpRoot, 'slow_mcp'), nowDate, nowDate)
      }
    },
  })
  assert.equal(ticks, 2)
  assert.equal(r2.timedOut, false)
  assert.deepEqual(r2.pending, [])

  // 3. Hung MCP -> exits gracefully after bounded timeout
  utimesSync(join(mcpRoot, 'slow_mcp'), oldSec, oldSec)
  let fakeClock = spawnAt
  const r3 = await waitForAntigravityNativeMcpsReady({
    spawnStartedAt: spawnAt,
    homeDir: fakeHome,
    timeoutMs: 100,
    pollIntervalMs: 40,
    now: () => fakeClock,
    sleep: async (ms) => {
      fakeClock += ms
    },
  })
  assert.equal(r3.timedOut, true)
  assert.deepEqual(r3.pending, ['slow_mcp'])

  // One slow MCP does not hold up the session: the rest is ready, and nothing more happens for a while
  utimesSync(join(mcpRoot, 'fast_mcp'), new Date(spawnAt + 900), new Date(spawnAt + 900))
  fakeClock = spawnAt
  const quiet = await waitForAntigravityNativeMcpsReady({
    spawnStartedAt: spawnAt,
    homeDir: fakeHome,
    pollIntervalMs: 100,
    now: () => fakeClock,
    sleep: async (ms) => {
      fakeClock += ms
    },
  })
  assert.deepEqual([quiet.ready, quiet.pending, quiet.timedOut], [['fast_mcp'], ['slow_mcp'], false])
  assert.ok(quiet.waitedMs >= 2400 && quiet.waitedMs <= 2600, `${quiet.waitedMs} ms`)

  // 4. Aborted immediately -> stops polling right away
  let abortPolls = 0
  const r4 = await waitForAntigravityNativeMcpsReady({
    spawnStartedAt: spawnAt,
    homeDir: fakeHome,
    timeoutMs: 1000,
    pollIntervalMs: 10,
    isAborted: () => true,
    sleep: async () => {
      abortPolls++
    },
  })
  assert.equal(abortPolls, 0)
  assert.equal(r4.aborted, true)
})

test('WorkbenchManager: computer control silent preferences default and persist', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-wb-computer-prefs-'))
  try {
    const mgr = new WorkbenchManager({ homeDir: home })
    await mgr.init()
    assert.equal(mgr.computerAccess, false)
    assert.deepEqual(mgr.getComputerPrefs(), {
      silent: true,
      fallback: 'strict',
      notifyMode: 'once_silent',
    })

    const updated = await mgr.setComputerPrefs({
      allowed: true,
      silent: false,
      fallback: 'idle_borrow',
      notifyMode: 'island_pill',
    })
    assert.deepEqual(updated, {
      allowed: true,
      silent: false,
      fallback: 'idle_borrow',
      notifyMode: 'island_pill',
    })
    // Invalid values are ignored safely without corrupting state
    await mgr.setComputerPrefs({ fallback: 'invalid', notifyMode: 'noisy' })
    assert.deepEqual(mgr.getComputerPrefs(), {
      silent: false,
      fallback: 'idle_borrow',
      notifyMode: 'island_pill',
    })
    mgr.dispose()

    const reloaded = new WorkbenchManager({ homeDir: home })
    await reloaded.init()
    assert.equal(reloaded.computerAccess, true)
    assert.deepEqual(reloaded.getComputerPrefs(), {
      silent: false,
      fallback: 'idle_borrow',
      notifyMode: 'island_pill',
    })
    reloaded.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an MCP published in the marketplace can be added and asks for its keys', async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'hsocial-market-mcp-'))
  t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  const manager = new WorkbenchManager({ homeDir })
  await manager.init()
  t.after(() => manager.dispose())
  const marketItem = { id: 'github-mcp', kind: 'mcp', name: 'GitHub MCP', mcpSpec: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' } } }
  await assert.rejects(manager.addMcpServer({ catalogId: 'github-mcp' }), { code: 'NOT_FOUND' })
  const added = await manager.addMcpServer({ catalogId: 'github-mcp', marketItem })
  assert.equal(added.catalogId, 'github-mcp')
  assert.deepEqual(added.missingEnvKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN'])
  assert.equal((await manager.addMcpServer({ catalogId: 'github-mcp', marketItem })).id, added.id)
})
