import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpHost } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Answers the handshake, then keeps the turn running.
const AGENT = `import readline from 'node:readline'
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined || m.method === 'session/prompt') return
  const result = { initialize: { protocolVersion: 1, agentCapabilities: {} }, 'session/new': { sessionId: 's-' + process.pid } }[m.method] || {}
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n')
})`

for (const agentId of ['claude-code', 'antigravity']) {
  test(`Stopping one ${agentId} session leaves the others running`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'hsocial-stop-'))
    const previous = process.env.HSOCIAL_HOME
    const skip = process.env.HSOCIAL_TEST_SKIP_UPDATER
    process.env.HSOCIAL_HOME = home
    process.env.HSOCIAL_TEST_SKIP_UPDATER = '1'
    const script = join(home, 'agent.mjs')
    writeFileSync(script, AGENT)
    const host = new AcpHost({ store: new DashboardStore(() => {}), emitEvent() {} })
    host.listAgents = async () => ({ agents: [{ id: agentId, name: agentId, protocol: 'acp', installed: true, binary: process.execPath, acpCommand: process.execPath, acpArgs: [script], models: [] }] })
    const rejections = []
    const onRejection = (err) => rejections.push(err)
    process.on('unhandledRejection', onRejection)
    t.after(async () => {
      await host.dispose()
      process.off('unhandledRejection', onRejection)
      for (const [key, value] of [['HSOCIAL_HOME', previous], ['HSOCIAL_TEST_SKIP_UPDATER', skip]]) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(home, { recursive: true, force: true })
    })
    const start = async () => (await host.sendPrompt({ agentId, text: 'hi', permissionMode: 'confirm_writes' })).sessionId
    const [stopped, other] = [await start(), await start()]
    for (let i = 0; i < 400 && !(host.activeRuns.get(stopped)?.steerer && host.activeRuns.get(other)?.steerer); i++) await sleep(20)
    assert.ok(host.activeRuns.get(stopped)?.steerer && host.activeRuns.get(other)?.steerer, 'both turns are running')

    host.cancelPrompt(stopped)
    await sleep(100)
    assert.deepEqual(rejections, [])
    assert.equal(host.activeRuns.has(stopped), false)
    assert.equal(host.activeRuns.has(other), true)
    assert.equal(host.liveAcpConnections.get(other).child.exitCode, null)
  })
}

test('A stray rejection is recorded without secrets and does not end the bridge; an exception still does', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-guard-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'state', 'bridge-errors.log')
  const run = (body) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { guardUnhandledRejections } from ${JSON.stringify(new URL('../bridge/crash-guard.mjs', import.meta.url).href)}
    guardUnhandledRejections(${JSON.stringify(file)}, (s) => s.replaceAll('hunter2', '***'))
    ${body}`], { encoding: 'utf8' })
  const survived = run(`Promise.reject(new Error('lost hunter2')); setTimeout(() => console.log('alive'), 50)`)
  assert.equal(survived.status, 0)
  assert.match(survived.stdout, /alive/)
  const log = readFileSync(file, 'utf8')
  assert.match(log, /lost \*\*\*/)
  assert.doesNotMatch(log, /hunter2/)
  assert.notEqual(run(`setTimeout(() => { throw new Error('broken') }, 0); setTimeout(() => {}, 200)`).status, 0)
})
