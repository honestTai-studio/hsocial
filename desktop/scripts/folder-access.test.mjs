import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AgentProcesses } from '../bridge/agent-processes.mjs'
import { AgentManager } from '../bridge/agent-manager.mjs'
import { AcpHost } from '../bridge/acp-host.mjs'
import { macProjectAccess, WorkbenchManager } from '../bridge/workbench-manager.mjs'
import { describeWorkspace } from '../bridge/execution-context.mjs'

test('Folder checks join repeated reads and serialize project opens within Documents', async () => {
  const home = tmpdir()
  const requests = []
  const release = []
  const check = macProjectAccess(home, (path) => new Promise((resolve) => {
    requests.push(path)
    release.push(resolve)
  }))
  const a = join(home, 'Documents', 'a')
  const b = join(home, 'Documents', 'b')
  const desktop = join(home, 'Desktop', 'a')
  const opened = [check(a), check(b), check(a), check(desktop), check(join(home, 'Documents-alt'))]
  assert.deepEqual(requests, [a, desktop])
  release[0]()
  await opened[0]
  await sleep(0)
  assert.deepEqual(requests, [a, desktop, b])
  release[1]()
  release[2]()
  await Promise.all(opened)
})

test('Denied folder has a distinct error and can be reopened after consent changes', async () => {
  const dir = join(tmpdir(), 'Documents', 'app')
  let allowed = false
  const check = macProjectAccess(tmpdir(), async () => {
    if (!allowed) throw Object.assign(new Error('private path'), { code: 'EPERM' })
  })
  await assert.rejects(check(dir), (e) => e.code === 'PROJECT_ACCESS' && !e.message.includes('private path'))
  allowed = true
  await check(dir)
  allowed = false
  await assert.rejects(check(dir), { code: 'PROJECT_ACCESS' })
})

test('Two repositories recover files, branches and the bound session after one folder grant', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-folder-'))
  const manager = new WorkbenchManager({ homeDir: join(home, 'state'), skillRoots: [] })
  t.after(() => {
    manager.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const dirs = ['first', 'second'].map((name) => join(home, 'Documents', name))
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', dir])
    writeFileSync(join(dir, 'README.md'), 'repo')
  }
  manager.projects = dirs.map((path, i) => ({ path, id: `p${i}`, name: `Project ${i}` }))
  let granted = false
  let checks = 0
  manager.checkProjectAccess = macProjectAccess(home, async () => {
    checks++
    if (!granted) throw Object.assign(new Error('private path'), { code: 'EPERM' })
  })
  const session = { projectId: 'p0', projectPath: dirs[0] }
  const cwd = () => AcpHost.prototype._resolveSessionCwd.call({ workbenchManager: manager }, session, home)
  const [left, right] = await Promise.all([manager.getEnrichedProjects(), manager.getEnrichedProjects()])
  assert.equal(checks, 2)
  assert.deepEqual(left, right)
  assert.ok(left.every((p) => p.deniedFolder === 'Documents' && p.exists !== false && !p.isGit && !p.branch))
  assert.doesNotMatch(JSON.stringify(manager.projects), /deniedFolder/)
  assert.doesNotMatch(JSON.stringify(await describeWorkspace(manager)), /deniedFolder|Documents|private path/)
  await assert.rejects(cwd(), (e) => e.code === 'PROJECT_ACCESS' && !e.message.includes(home))
  await assert.rejects(manager.listProjectFiles('p0'), { code: 'PROJECT_ACCESS' })
  granted = true
  const available = await manager.getEnrichedProjects()
  assert.ok(available.every((p) => p.exists && !p.deniedFolder && p.branch === 'main'))
  for (const p of available) {
    assert.deepEqual((await manager.listProjectFiles(p.id)).entries.map((entry) => entry.name), ['README.md'])
  }
  assert.equal(await cwd(), dirs[0])
  granted = false
  await assert.rejects(cwd(), { code: 'PROJECT_ACCESS' })
  assert.ok((await manager.getEnrichedProjects()).every((p) => p.deniedFolder === 'Documents'))
})

test('Stopping a probe reaps even a TERM-resistant MCP and leaves other processes alone', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async (t) => {
  const children = new AgentProcesses()
  t.after(() => children.dispose())
  const fixture = `process.on('SIGTERM',()=>{}); console.log(process.pid); setInterval(()=>{},2000)`
  const child = children.start(spawn, process.execPath, ['-e', `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(fixture)}], {stdio:'inherit'})
    setInterval(()=>{},2000)
  `], { stdio: ['ignore', 'pipe', 'ignore'] })
  const [data] = await once(child.stdout, 'data')
  const helper = Number(data.toString().trim())
  assert.ok(helper > 1 && helper !== child.pid)
  const peer = children.start(spawn, process.execPath, ['-e', 'setInterval(()=>{},2000)'], { stdio: 'ignore' })
  await once(peer, 'spawn')
  child.kill('SIGTERM')
  await once(child, 'exit')
  await children.stop(child)
  for (let i = 0; i < 50; i++) {
    try { process.kill(helper, 0) } catch { break }
    await sleep(20)
  }
  assert.throws(() => process.kill(helper, 0), { code: 'ESRCH' })
  assert.equal(process.kill(peer.pid, 0), true)
  await children.dispose()
  assert.throws(() => process.kill(peer.pid, 0), { code: 'ESRCH' })
})

test('Opening the workbench never launches agy MCPs. Explicit model discovery runs once and survives restart', {
  skip: process.platform === 'win32', timeout: 20_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-privacy-'))
  const saved = { HOME: process.env.HOME, HSOCIAL_HOME: process.env.HSOCIAL_HOME, PATH: process.env.PATH }
  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  const marker = join(home, 'called')
  writeFileSync(join(bin, 'agy'), `#!${process.execPath}
    require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.argv[2] + '\\n')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id } = JSON.parse(line)
      const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
        : { sessionId: 'test', models: { currentModelId: 'fixture', availableModels: [{modelId:'fixture',name:'Fixture'}] } }
      console.log(JSON.stringify({ jsonrpc:'2.0', id, result }))
    })`, { mode: 0o700 })
  Object.assign(process.env, { HOME: home, HSOCIAL_HOME: home, PATH: dirname(process.execPath) })
  const manager = new AgentManager({ skipAutoSchedule: true, emitEvent() {} })
  const hosts = []
  const makeHost = () => {
    const host = new AcpHost({ store: { saveNow() {} }, emitEvent() {} })
    host.attachAgentManager(manager)
    hosts.push(host)
    return host
  }
  t.after(async () => {
    await Promise.all(hosts.map((host) => host.dispose()))
    manager.dispose()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(home, { recursive: true, force: true })
  })
  const agy = (result) => result.agents.find((agent) => agent.id === 'antigravity')
  const host = makeHost()
  assert.equal(agy(await host.listPublicAgents({ refresh: true })).modelsDeferred, true)
  assert.equal(existsSync(marker), false)
  const lists = await Promise.all([host.listPublicAgents({ discoverModels: true }), host.listPublicAgents({ discoverModels: true })])
  assert.ok(lists.every((result) => agy(result).defaultModel === 'fixture'))
  assert.equal(agy(await makeHost().listPublicAgents()).defaultModel, 'fixture')
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n'), ['acp'])
})
