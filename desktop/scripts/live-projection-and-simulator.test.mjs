import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpHost } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { WorkspaceTools } from '../bridge/workspace-tools.mjs'
import { parseIosSimulators, WorkspaceSimulator } from '../bridge/workspace-simulator.mjs'

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])
const FAKE_JPEG_B64 = FAKE_JPEG.toString('base64')

function setupTools(t) {
  const prev = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-proj-sim-'))
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  const project = { id: 'demo', name: 'Demo', path: home }
  host.attachWorkbench({
    getProjectSync: (id) => (id === 'demo' ? project : null),
    resolveProjectDir: async () => ({ dir: home }),
  })
  const tools = new WorkspaceTools(host)
  host.workspaceTools = tools
  const session = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'full' })
  const run = { permissionMode: 'full', abort() {} }
  host.activeRuns.set(session.id, run)
  const agent = (tool, action, props) => host._handleCollabCall({ tool, args: { action, ...props }, callerSessionId: session.id })
  const user = (tool, action, props) => tools.call(tool, { sessionId: session.id, projectId: 'demo', action, ...props })

  t.after(async () => {
    await tools.dispose()
    await host.dispose()
    store.saveNow()
    if (prev === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  return { user, agent, tools, session }
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    ws._inbox = []
    ws.addEventListener('message', (ev) => ws._inbox.push(ev.data))
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
}

function nextMessage(ws, predicate, timeoutMs = 4000) {
  const existingIdx = ws._inbox.findIndex(predicate)
  if (existingIdx >= 0) {
    return Promise.resolve(ws._inbox.splice(existingIdx, 1)[0])
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Timed out waiting for WebSocket message'))
    }, timeoutMs)
    const onMsg = (ev) => {
      if (predicate(ev.data)) {
        const idx = ws._inbox.lastIndexOf(ev.data)
        if (idx >= 0) ws._inbox.splice(idx, 1)
        cleanup()
        resolve(ev.data)
      }
    }
    const cleanup = () => {
      clearTimeout(timer)
      ws.removeEventListener('message', onMsg)
    }
    ws.addEventListener('message', onMsg)
  })
}

test('Computer live stream pushes state transitions and JPEG frames from agent actions', async (t) => {
  const { user, agent, tools } = setupTools(t)
  tools.computer.enableShield = false
  tools.computer.driver = async ({ action }) => {
    if (action === 'status') return { trusted: true, screenRecording: true }
    if (action === 'apps') return { apps: [{ pid: 42, name: 'WeChat', bundle: 'com.tencent.xinWeChat', launch: 1 }] }
    if (action === 'windows') return { windows: [{ index: 0, title: 'Chat' }] }
    if (action === 'screenshot') return { image: FAKE_JPEG_B64, width: 1000, height: 700 }
    if (action === 'click_at') return { ok: true, delivered: true, image: FAKE_JPEG_B64, width: 1000, height: 700 }
    return { ok: true }
  }

  const { url } = await user('computer', 'stream')
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+\//)
  const ws = await openWs(url)
  t.after(() => ws.close())

  // Initial state: no active lease
  const initialRaw = await nextMessage(ws, (d) => typeof d === 'string')
  const initial = JSON.parse(initialRaw)
  assert.equal(initial.type, 'state')
  assert.equal(initial.open, false)

  // Agent opens/targets a window -> stream receives state + live frame
  const stateAfterOpen = nextMessage(ws, (d) => typeof d === 'string' && JSON.parse(d).hasWindow === true)
  const firstFrame = nextMessage(ws, (d) => d instanceof ArrayBuffer)
  await agent('computer', 'request_window', { pid: 42 })
  const opened = JSON.parse(await stateAfterOpen)
  assert.equal(opened.app, 'WeChat')
  assert.equal(opened.title, 'Chat')
  assert.equal(opened.driving, true)
  const frameBuf = Buffer.from(await firstFrame)
  assert.equal(frameBuf[0], 1)
  assert.deepEqual(frameBuf.subarray(5), FAKE_JPEG)
  ws.send(JSON.stringify({ op: 'ack' }))

  // Agent clicks at coordinates -> stream pushes lastAction with (x, y) and fresh frame
  const clickStatePromise = nextMessage(
    ws,
    (d) => typeof d === 'string' && JSON.parse(d).lastAction?.kind === 'click_at',
  )
  await agent('computer', 'click_at', { x: 320, y: 240 })
  const clickState = JSON.parse(await clickStatePromise)
  assert.equal(clickState.lastAction.x, 320)
  assert.equal(clickState.lastAction.y, 240)

  // User takes over -> stream immediately reflects held = true
  const heldPromise = nextMessage(ws, (d) => typeof d === 'string' && JSON.parse(d).held === true)
  await user('computer', 'take')
  assert.equal(JSON.parse(await heldPromise).held, true)
})

test('parseIosSimulators filters non-iOS runtimes and sorts booted iPhones first', () => {
  const sample = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.watchOS-27-0': [
        { udid: '11111111-1111-1111-1111-111111111111', name: 'Apple Watch', state: 'Booted', isAvailable: true },
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-18-4': [
        { udid: '22222222-2222-2222-2222-222222222222', name: 'iPhone 16', state: 'Shutdown', isAvailable: true },
        { udid: '33333333-3333-3333-3333-333333333333', name: 'iPad Pro', state: 'Booted', isAvailable: true },
        { udid: '44444444-4444-4444-4444-444444444444', name: 'iPhone 16 Pro', state: 'Booted', isAvailable: true },
        { udid: '55555555-5555-5555-5555-555555555555', name: 'Broken', state: 'Shutdown', isAvailable: false },
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
        { udid: '66666666-6666-6666-6666-666666666666', name: 'iPhone 18 Pro', state: 'Shutdown', isAvailable: true },
      ],
    },
  }
  const list = parseIosSimulators(sample)
  assert.equal(list.length, 4)
  assert.equal(list[0].name, 'iPhone 16 Pro')
  assert.equal(list[0].state, 'Booted')
  assert.equal(list[1].name, 'iPad Pro')
  assert.equal(list[1].family, 'ipad')
  assert.equal(list[2].name, 'iPhone 18 Pro')
  assert.equal(list[2].osVersion, 'iOS 27.0')
  assert.equal(list[3].name, 'iPhone 16')
})

test('WorkspaceSimulator validates UDIDs & URLs and streams live frames from booted simulators', async (t) => {
  const udid = '2DD94F0E-E90F-496A-A8EC-F625F346C01B'
  let booted = false
  const calls = []
  const sim = new WorkspaceSimulator(async (args) => {
    calls.push(args)
    if (args[0] === 'list') {
      return {
        stdout: JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
              { udid, name: 'iPhone 18 Pro', state: booted ? 'Booted' : 'Shutdown', isAvailable: true },
            ],
          },
        }),
      }
    }
    if (args[0] === 'boot') {
      booted = true
      return { stdout: '' }
    }
    if (args[0] === 'shutdown') {
      booted = false
      return { stdout: '' }
    }
    if (args[0] === 'io' && args[2] === 'screenshot') {
      return FAKE_JPEG
    }
    return { stdout: '' }
  })
  t.after(() => sim.dispose())

  const scope = { agent: false, session: 's1' }
  await assert.rejects(sim.call(scope, 'boot', { udid: 'not-a-uuid' }), /UDID/)
  await assert.rejects(sim.call(scope, 'openUrl', { udid, url: 'file:///etc/passwd' }), /不支持/)
  await assert.rejects(sim.call(scope, 'openUrl', { udid, url: 'javascript:alert(1)' }), /不支持/)
  await assert.rejects(sim.call({ agent: true, session: 's1' }, 'list'), /本机/)

  const { url } = await sim.call(scope, 'stream')
  const ws = await openWs(url)
  t.after(() => ws.close())

  const initial = JSON.parse(await nextMessage(ws, (d) => typeof d === 'string'))
  assert.equal(initial.supported, true)
  assert.equal(initial.selectedUdid, udid)
  assert.equal(initial.selected.state, 'Shutdown')

  // Boot the simulator -> stream receives updated Booted state and first JPEG frame
  const bootedStatePromise = nextMessage(ws, (d) => typeof d === 'string' && JSON.parse(d).selected?.state === 'Booted')
  const framePromise = nextMessage(ws, (d) => d instanceof ArrayBuffer)
  await sim.call(scope, 'boot', { udid })
  const bootedState = JSON.parse(await bootedStatePromise)
  assert.equal(bootedState.selected.state, 'Booted')
  const frameBuf = Buffer.from(await framePromise)
  assert.equal(frameBuf[0], 1)
  assert.deepEqual(frameBuf.subarray(5), FAKE_JPEG)
  ws.send(JSON.stringify({ op: 'ack' }))

  await sim.call(scope, 'appearance', { udid, mode: 'dark' })
  await sim.call(scope, 'openUrl', { udid, url: 'https://example.com' })
  await sim.call(scope, 'shutdown', { udid })
  assert.ok(calls.some((c) => c[0] === 'ui' && c[3] === 'dark'))
  assert.ok(calls.some((c) => c[0] === 'openurl' && c[2] === 'https://example.com'))
})
