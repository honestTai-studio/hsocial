import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpHost, sanitizeSessionForClient } from '../bridge/acp-host.mjs'
import { AgentManager } from '../bridge/agent-manager.mjs'
import { createHeadlessDaemon } from '../bridge/daemon.mjs'
import { DashboardStore, summarizeDashboardForPeer } from '../bridge/dashboard-store.mjs'
import { MobileLink, resolveFriendlyHostName } from '../bridge/mobile-link.mjs'
import { Handshake, MAX_CHANNEL_FRAGMENTS, SecureChannel, decodePairingLink, encodePairingLink, generateX25519, meshSasCode, openMeshPayload, relayHostId, sealMeshPayload } from '../bridge/mobile-noise.mjs'
import { parseMdnsResponse } from '../bridge/mobile-mdns.mjs'
import { MeshDiscovery } from '../bridge/mesh-discovery.mjs'
import { PeerMesh } from '../bridge/peer-mesh.mjs'
import { createRelayServer, generateRelayAccessKey } from '../bridge/relay-server.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')

async function waitFor(fn, timeoutMs = 8_000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs
  let lastVal
  while (Date.now() < deadline) {
    lastVal = await fn()
    if (lastVal) return lastVal
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms (last=${JSON.stringify(lastVal)})`)
}

function createMcpClient(proc) {
  let buf = ''
  let nextId = 1
  const pending = new Map()
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      const p = pending.get(msg.id)
      if (p) {
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message || 'MCP error'))
        else p.resolve(msg.result)
      }
    }
  })
  return {
    request(method, params = {}) {
      const id = nextId++
      return new Promise((resolveReq, rejectReq) => {
        pending.set(id, { resolve: resolveReq, reject: rejectReq })
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    async callTool(name, args = {}) {
      const res = await this.request('tools/call', { name, arguments: args })
      const text = res?.content?.[0]?.text || '{}'
      if (res?.isError) throw new Error(text)
      return JSON.parse(text)
    },
  }
}

/** 构造带随机 mask 的客户端 RFC 6455 WebSocket 帧（用于协议一致性测试）。 */
function makeClientWsFrame({ fin = true, opcode = 1, payload = Buffer.alloc(0), forceExtLen = null }) {
  const maskKey = randomBytes(4)
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  let header
  if (forceExtLen === 126) {
    header = Buffer.alloc(4)
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(data.length, 2)
  } else if (data.length < 126) {
    header = Buffer.alloc(2)
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
    header[1] = 0x80 | data.length
  } else if (data.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(data.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(data.length), 2)
  }
  const masked = Buffer.alloc(data.length)
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ maskKey[i & 3]
  return Buffer.concat([header, maskKey, masked])
}

/** 解析服务端发回的未掩码 WebSocket 帧。 */
function parseServerWsFrames(buf) {
  const frames = []
  let off = 0
  while (off + 2 <= buf.length) {
    const b0 = buf[off]
    const b1 = buf[off + 1]
    const opcode = b0 & 0x0f
    let len = b1 & 0x7f
    let hdr = 2
    if (len === 126) {
      if (off + 4 > buf.length) break
      len = buf.readUInt16BE(off + 2)
      hdr = 4
    } else if (len === 127) {
      if (off + 10 > buf.length) break
      len = Number(buf.readBigUInt64BE(off + 2))
      hdr = 10
    }
    if (off + hdr + len > buf.length) break
    frames.push({ opcode, payload: buf.subarray(off + hdr, off + hdr + len) })
    off += hdr + len
  }
  return frames
}

async function rawWsExchange(port, path, framesToSend, { coalesceWithUpgrade = false, customHeaders = null } = {}) {
  return new Promise((resolveExchange, rejectExchange) => {
    const sock = net.createConnection({ host: '127.0.0.1', port })
    const chunks = []
    let upgraded = false
    let respHeader = ''
    let bodyBuf = Buffer.alloc(0)
    const timer = setTimeout(() => {
      sock.destroy()
      resolveExchange({ respHeader, frames: parseServerWsFrames(bodyBuf) })
    }, 1500)

    sock.on('error', (err) => {
      clearTimeout(timer)
      rejectExchange(err)
    })
    sock.on('connect', () => {
      const key = randomBytes(16).toString('base64')
      const reqText =
        customHeaders ||
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      if (coalesceWithUpgrade && framesToSend.length > 0) {
        sock.write(Buffer.concat([Buffer.from(reqText), ...framesToSend]))
      } else {
        sock.write(reqText)
      }
    })
    sock.on('data', (chunk) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (!upgraded) {
        const idx = all.indexOf('\r\n\r\n')
        if (idx < 0) return
        upgraded = true
        respHeader = all.subarray(0, idx).toString('utf8')
        bodyBuf = all.subarray(idx + 4)
        if (!respHeader.startsWith('HTTP/1.1 101')) {
          clearTimeout(timer)
          sock.destroy()
          resolveExchange({ respHeader, frames: [] })
          return
        }
        if (!coalesceWithUpgrade) {
          for (const f of framesToSend) sock.write(f)
        }
      } else {
        bodyBuf = Buffer.concat([bodyBuf, chunk])
      }
      const frames = parseServerWsFrames(bodyBuf)
      if (frames.some((f) => f.opcode === 8 || f.opcode === 1)) {
        if (frames.some((f) => f.opcode === 8)) {
          clearTimeout(timer)
          sock.destroy()
          resolveExchange({ respHeader, frames })
        }
      }
    })
    sock.on('close', () => {
      clearTimeout(timer)
      resolveExchange({ respHeader, frames: parseServerWsFrames(bodyBuf) })
    })
  })
}

test('零知识中继协议 1 + 8 位短码配对 + 6 位确认码审批 + 权限升级与手机端上限保护', async (t) => {
  const accessKey = generateRelayAccessKey()
  const relay = createRelayServer({ accessKey })
  const bound = await relay.listen(0, '127.0.0.1')
  const relayOrigin = `http://127.0.0.1:${bound.port}`

  const hostDir = mkdtempSync(join(tmpdir(), 'hsocial-mesh-host-'))
  const peerDir = mkdtempSync(join(tmpdir(), 'hsocial-mesh-peer-'))

  const host = new MobileLink({
    dispatch: async (method) => {
      if (method === 'license.status') return { active: true }
      return { ok: true }
    },
    subscribeEvents: () => () => {},
    getPeerInfo: async () => ({ agents: [{ id: 'codex', name: 'Codex', defaultModel: 'gpt-5' }], activeSessionCount: 0, routineCount: 2 }),
    homeDir: hostDir,
    hostName: 'linux-box',
    headless: true,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const peerHost = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: peerDir,
    hostName: 'win-desktop',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const mesh = new PeerMesh({
    homeDir: peerDir,
    ensureIdentity: () => peerHost.ensureIdentity(),
    localName: 'win-desktop',
  })

  t.after(async () => {
    await mesh.dispose()
    peerHost.dispose()
    host.dispose()
    await relay.close()
    rmSync(hostDir, { recursive: true, force: true })
    rmSync(peerDir, { recursive: true, force: true })
  })

  // 1. Relay HTTP endpoints
  const v1 = await (await fetch(`${relayOrigin}/v1`)).json()
  assert.equal(v1.relay, 'hsocial')
  assert.equal(v1.protocol, 1)
  const pingRes = await fetch(`${relayOrigin}/v1/ping`)
  assert.equal(pingRes.status, 204)

  // 2. Host signs into relay with access key
  await host.init()
  await host.setEnabled({ enabled: true, relayUrl: `${relayOrigin}#key=${accessKey}` })
  await waitFor(() => host.status().relayConnection === 'online')
  const health = await (await fetch(`${relayOrigin}/healthz`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.hosts, 1)

  // 3. Create pairing with 8-char short code and verify status() NEVER leaks PSK link or shortCode (P0-08)
  const pair = host.createPairing()
  assert.ok(pair.shortCode && pair.shortCode.includes('-'))
  assert.ok(pair.pairingId)
  const statusSnap = host.status()
  assert.equal(statusSnap.pairing?.active, true)
  assert.equal(statusSnap.pairing?.hasShortCode, true)
  assert.equal(statusSnap.pairing?.link, undefined)
  assert.equal(statusSnap.pairing?.shortCode, undefined)
  assert.equal(JSON.stringify(statusSnap).includes('hsocial://pair#'), false)
  assert.equal(JSON.stringify(statusSnap).includes(pair.shortCode), false)

  await mesh.init()
  await mesh.pairWithShortCode(pair.shortCode, relayOrigin)

  // Both sides must derive the exact same 6-digit code
  const hostReq = await waitFor(() => host.status().requests[0])
  const peerConfirm = await waitFor(() => (mesh.status().pairing?.code ? mesh.status().pairing : null))
  assert.equal(peerConfirm.code, hostReq.code)
  assert.equal(hostReq.role, 'peer')

  // 4. Approve using the 6-digit code directly with initial grant confirm_writes
  const approved = await host.approvePairing({ requestId: hostReq.code, approve: true, grant: 'confirm_writes' })
  assert.equal(approved.added, true)
  assert.equal(approved.grant, 'confirm_writes')

  const onlinePeer = await waitFor(() => mesh.status().peers.find((p) => p.hostId === host.identity.hostId && p.online))
  assert.equal(onlinePeer.name, 'linux-box')
  assert.equal(onlinePeer.headless, true)
  assert.equal(onlinePeer.grant, 'confirm_writes')

  // Verify persisted peers.json exists and is a regular file (not symlink)
  const peersPath = join(peerDir, 'peers.json')
  await waitFor(() => {
    try {
      return lstatSync(peersPath).isFile()
    } catch {
      return false
    }
  })

  // 5. Upgrade peer grant to full -> live pushed to peer
  const hostDevice = host.status().devices[0]
  assert.equal(hostDevice.role, 'peer')
  await host.setDeviceGrant(hostDevice.deviceId, 'full')
  await waitFor(() => mesh.status().peers[0]?.grant === 'full')

  // 6. Verify mobile device cannot be elevated to full
  await host.mutateDevices((list) => {
    list.push({
      deviceId: '0123456789abcdef0123456789abcdef',
      staticKey: Buffer.alloc(32, 9).toString('base64url'),
      name: 'iPhone',
      model: 'iPhone16,2',
      role: 'mobile',
      platform: 'ios',
      grant: 'confirm_writes',
      pairedAt: new Date().toISOString(),
    })
    return { changed: true, devices: list }
  })
  await assert.rejects(() => host.setDeviceGrant('0123456789abcdef0123456789abcdef', 'full'), /手机端最高只能使用/)
})

test('Linux 无头守护进程（内置私有中继）+ 跨机 Agent 协作 MCP（list_targets / host 派发 / 权限上限）', async (t) => {
  const prevHome = process.env.HSOCIAL_HOME
  const linuxHome = mkdtempSync(join(tmpdir(), 'hsocial-linux-daemon-'))
  const desktopHome = mkdtempSync(join(tmpdir(), 'hsocial-desktop-mesh-'))

  process.env.HSOCIAL_HOME = linuxHome
  const linuxStore = new DashboardStore(() => {})
  const linuxAcp = new AcpHost({ store: linuxStore, emitEvent: () => {} })
  linuxAcp.listAgents = async () => ({
    defaultAgent: 'codex',
    agents: [
      {
        id: 'codex',
        name: 'Codex Linux',
        vendor: 'OpenAI',
        installed: true,
        binary: '/usr/bin/codex',
        defaultModel: 'gpt-5',
        models: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['medium'] }],
      },
    ],
  })
  linuxAcp.sendPrompt = async ({ sessionId, text, permissionMode }) => {
    const sess = linuxStore.getSession(sessionId)
    const effective = permissionMode || sess.permissionMode
    sess.entries.push({ id: `u_${Date.now()}`, kind: 'user', text, at: new Date().toISOString() })
    sess.entries.push({
      id: `a_${Date.now()}`,
      kind: 'assistant',
      text: `LINUX_EXEC_OK:${effective}:${text}`,
      at: new Date().toISOString(),
    })
    return { turnId: 'turn-linux-1', queued: false, steered: false }
  }

  const daemon = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: linuxHome,
    hostName: 'linux-prod',
    lanHost: '127.0.0.1',
    lanPort: 0,
    withRelay: true,
    relayPort: 0,
    relayBind: '127.0.0.1',
    advertiseLan: false,
    startRoutines: false,
    store: linuxStore,
    acpHost: linuxAcp,
    quiet: true,
  })

  process.env.HSOCIAL_HOME = desktopHome
  const localStore = new DashboardStore(() => {})
  const localAcp = new AcpHost({ store: localStore, emitEvent: () => {} })
  localAcp.listAgents = async () => ({
    defaultAgent: 'claude',
    agents: [
      {
        id: 'claude',
        name: 'Claude Local',
        vendor: 'Anthropic',
        installed: true,
        binary: '/usr/bin/claude',
        defaultModel: 'sonnet',
        models: [{ id: 'sonnet', name: 'Sonnet', efforts: [] }],
      },
    ],
  })
  const localMobile = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: join(desktopHome, 'mobile'),
    hostName: 'win-workstation',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  await localMobile.init()
  const projectNotices = []
  const localMesh = new PeerMesh({
    homeDir: join(desktopHome, 'mobile'),
    onPeerEvent: (event, hostId) => {
      if (event.channel === 'projects:changed' || event.channel === 'workbench:updated') projectNotices.push({ event, hostId })
    },
    ensureIdentity: () => localMobile.ensureIdentity(),
    localName: 'win-workstation',
    getLocalInfo: async () => ({
      hostId: localMobile.identity?.hostId || 'local',
      hostName: 'win-workstation',
      headless: false,
      agents: [{ id: 'claude', name: 'Claude Local', defaultModel: 'sonnet' }],
    }),
  })
  await localMesh.init()
  localAcp.attachPeerMesh(localMesh)

  let mcpProc = null
  t.after(async () => {
    try {
      mcpProc?.kill()
    } catch {}
    await localMesh.dispose()
    localMobile.dispose()
    await localAcp.dispose()
    await daemon.dispose()
    if (prevHome == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    rmSync(linuxHome, { recursive: true, force: true })
    rmSync(desktopHome, { recursive: true, force: true })
  })

  await waitFor(async () => (await daemon.handleControl('status')).mobile.relayConnection === 'online')

  // Verify control.json has bearer token & daemon status does not leak relay accessKey or pairing link
  const ctrlRaw = readFileSync(join(linuxHome, 'daemon', 'control.json'), 'utf8')
  const ctrl = JSON.parse(ctrlRaw)
  assert.ok(ctrl.port > 0 && ctrl.token.length === 64)
  const daemonStatus = await daemon.handleControl('status')
  assert.equal(JSON.stringify(daemonStatus).includes('hrk_'), false)

  // Pair desktop PeerMesh to headless Linux daemon via pairing link
  const pair = await daemon.handleControl('pair')
  assert.ok(pair.link.startsWith('hsocial://pair#'))
  await localMesh.pairWithLink(pair.link)

  const pendingReq = await waitFor(async () => (await daemon.handleControl('requests')).requests[0])
  assert.equal(pendingReq.role, 'peer')

  // Initially approve with `readonly` grant on the Linux daemon
  await daemon.handleControl('approve', { id: pendingReq.code, grant: 'readonly' })
  await waitFor(() => localMesh.status().peers.find((p) => p.name === 'linux-prod' && p.online && p.agents.length === 1))

  const callerSession = localAcp.createSession({
    title: 'Windows Coordinator',
    agentId: 'claude',
    modelId: 'sonnet',
    permissionMode: 'full',
  })
  const collab = await localAcp._ensureCollabServer()
  mcpProc = spawn(process.execPath, [join(DESKTOP_ROOT, 'bridge', 'agent-collab-mcp.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HSOCIAL_COLLAB_URL: collab.url,
      HSOCIAL_COLLAB_TOKEN: collab.token,
      HSOCIAL_CALLER_SESSION_ID: callerSession.id,
    },
  })
  const mcp = createMcpClient(mcpProc)
  await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } })
  const listed = await mcp.request('tools/list')
  assert.ok(listed.tools.some((tool) => tool.name === 'list_targets'))

  // 1. list_targets returns local Windows + online headless Linux server
  const targetsRes = await mcp.callTool('list_targets')
  assert.equal(targetsRes.targets.length, 2)
  const linuxTarget = targetsRes.targets.find((x) => !x.is_local)
  assert.equal(linuxTarget.name, 'linux-prod')
  assert.equal(linuxTarget.headless, true)
  assert.equal(linuxTarget.online, true)
  assert.equal(linuxTarget.grant, 'readonly')

  // 2. list_agents on Linux host
  const remoteAgents = await mcp.callTool('list_agents', { host: 'linux-prod' })
  assert.equal(remoteAgents.host_name, 'linux-prod')
  assert.equal(remoteAgents.agents[0].id, 'codex')

  // Discover one registered project through the same paired connection used
  // for execution. The client only receives labels, not launch configuration.
  const codeDir = join(linuxHome, 'demo-project')
  mkdirSync(codeDir)
  execFileSync('git', ['-C', codeDir, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', codeDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'demo', '--allow-empty'])
  execFileSync('git', ['-C', codeDir, 'branch', 'feature'])
  const project = await daemon.handleControl('project-add', { path: codeDir, name: 'Demo' })
  await waitFor(() => projectNotices.length)
  const notice = { hostId: linuxTarget.host_id, event: { channel: 'projects:changed', projectId: project.id } }
  assert.deepEqual(projectNotices, [notice])
  const scope = { expectedHostId: linuxTarget.host_id, projectId: project.id }
  const git = await localMesh.callPeer(linuxTarget.host_id, 'projects.gitBranches', scope)
  assert.equal(git.branch, 'main')
  assert.deepEqual(git.local, ['main', 'feature'])
  const switchParams = { ...scope, name: 'feature', kind: 'local', confirmed: true, expectedBranch: git.branch, expectedHead: git.head }
  await assert.rejects(localMesh.callPeer(linuxTarget.host_id, 'projects.gitSwitch', switchParams), /只读|restricted/)
  const config = JSON.stringify({ mcpServers: { media: {
    command: process.execPath, args: ['--version'], env: { MOCK_ACCOUNT: 'fixture-private' },
  } } })
  await assert.rejects(daemon.handleControl('mcp-add', { config, projectId: 'missing' }))
  const plugin = await daemon.handleControl('mcp-add', {
    config, name: 'Media Reports', agentId: 'codex', projectId: project.id,
  })
  assert.doesNotMatch(JSON.stringify(await daemon.handleControl('mcp-list')), /fixture-private|MOCK_ACCOUNT|command|args/)
  await assert.rejects(localMesh.callPeer(linuxTarget.host_id, 'mcp-add', { config }))
  const context = await mcp.callTool('list_workspace', {
    host: linuxTarget.host_id, agent: 'codex', project_id: project.id,
  })
  assert.equal(context.projects[0].name, 'Demo')
  assert.ok(context.mcpServers.some((s) => s.id === plugin.id))
  assert.ok(!JSON.stringify(context).includes(codeDir))
  assert.equal((await localMesh.callPeer(linuxTarget.host_id, 'acp.workspace', { agentId: 'codex' }))
    .mcpServers.some((s) => s.id === plugin.id), false)
  await assert.rejects(localMesh.callPeer(linuxTarget.host_id, 'acp.createSession', {
    expectedHostId: 'different', projectId: project.id,
  }))

  // 3. start_session on Linux host requesting 'full' MUST be clamped to Linux host grant ('readonly')!
  const started = await mcp.callTool('start_session', {
    host: 'linux-prod',
    agent: 'codex',
    project_id: project.id,
    mcp_server_ids: [plugin.id],
    prompt: 'collect hot trends',
    permission_mode: 'full',
    wait: true,
  })
  assert.equal(started.host_name, 'linux-prod')
  assert.equal(started.reply, 'LINUX_EXEC_OK:readonly:collect hot trends')
  const child = linuxStore.getSession(started.session_id)
  assert.equal(await linuxAcp._resolveSessionCwd(child), codeDir)
  assert.deepEqual(child.mcpServerIds, [plugin.id])
  const childList = await localMesh.callPeer(linuxTarget.host_id, 'mobile.sessions')
  assert.equal(childList.sessions.find((s) => s.id === child.id).projectName, 'Demo')

  // 4. send_message + get_session + list_sessions on remote Linux host
  const followUp = await mcp.callTool('send_message', {
    host: 'linux-prod',
    session_id: started.session_id,
    text: 'summarize top 3',
    wait: true,
  })
  assert.equal(followUp.reply, 'LINUX_EXEC_OK:readonly:summarize top 3')

  const remoteSessList = await mcp.callTool('list_sessions', { host: 'linux-prod' })
  assert.ok(remoteSessList.sessions.some((s) => s.session_id === started.session_id))

  const fetched = await mcp.callTool('get_session', { host: 'linux-prod', session_id: started.session_id })
  assert.equal(fetched.turn_count, 2)
  assert.equal((await daemon.handleControl('mcp-remove', { id: plugin.id })).ok, true)
  assert.equal((await daemon.handleControl('mcp-list')).servers.length, 0)

  // 5. P0-03: Under readonly grant, archive_session & stop_session MUST be blocked!
  await assert.rejects(
    () => mcp.callTool('archive_session', { host: 'linux-prod', session_id: started.session_id }),
    /只读|restricted/,
  )
  await assert.rejects(
    () => mcp.callTool('stop_session', { host: 'linux-prod', session_id: started.session_id }),
    /只读|restricted/,
  )

  // 6. Upgrade Linux daemon grant to 'full' and verify next remote session receives 'full' + archive succeeds
  const daemonDeviceId = (await daemon.handleControl('devices')).devices[0].deviceId
  await daemon.handleControl('set-grant', { deviceId: daemonDeviceId, grant: 'full' })
  await waitFor(() => localMesh.status().peers[0]?.grant === 'full')
  // Cross the encrypted transport's frame boundary with a real multi-chunk file.
  const transfer = (op, args) => localMesh.callPeer(linuxTarget.host_id, `transfers.${op}`, { ...args, expectedHostId: linuxTarget.host_id })
  const content = randomBytes(131077)
  const sha256 = createHash('sha256').update(content).digest('hex')
  const begin = await transfer('begin', { name: '跨设备.pptx', requestId: randomUUID(), size: content.length, sha256 })
  for (let offset = 0; offset < content.length; offset += begin.chunkBytes) {
    const data = content.subarray(offset, offset + begin.chunkBytes).toString('base64')
    await transfer('write', { id: begin.id, offset, data })
  }
  const upload = await transfer('finish', { id: begin.id })
  assert.equal(upload.sha256, sha256)
  assert.equal((await transfer('list')).files[0].id, upload.id)
  const downloaded = []
  for (let offset = 0; offset < content.length; offset += begin.chunkBytes) {
    downloaded.push(Buffer.from((await transfer('read', { id: upload.id, offset })).data, 'base64'))
  }
  assert.deepEqual(Buffer.concat(downloaded), content)
  const switched = await localMesh.callPeer(linuxTarget.host_id, 'projects.gitSwitch', switchParams)
  assert.equal(switched.branch, 'feature')
  await waitFor(() => projectNotices.length >= 2)
  assert.deepEqual(projectNotices, [notice, notice])
  assert.equal((await localMesh.callPeer(linuxTarget.host_id, 'acp.workspace')).projects[0].branch, 'feature')

  const fullStarted = await mcp.callTool('start_session', {
    host: 'linux-prod',
    prompt: 'deploy task',
    permission_mode: 'full',
    wait: true,
  })
  assert.equal(fullStarted.reply, 'LINUX_EXEC_OK:full:deploy task')

  const archived = await mcp.callTool('archive_session', { host: 'linux-prod', session_id: started.session_id })
  assert.equal(archived.archived, true)
})

test('P0-01/02/03 权限边界：禁止低权限 steer 高权限运行中回合、send_message 权限收紧与 readonly 方法阻断矩阵', async (t) => {
  const prevHome = process.env.HSOCIAL_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-perm-guard-'))
  process.env.HSOCIAL_HOME = tempHome
  const store = new DashboardStore(() => {})
  const acp = new AcpHost({ store, emitEvent: () => {} })

  const hostDir = mkdtempSync(join(tmpdir(), 'hsocial-perm-host-'))
  const peerDir = mkdtempSync(join(tmpdir(), 'hsocial-perm-peer-'))

  const host = new MobileLink({
    dispatch: async (method) => {
      if (method === 'license.status') return { active: true }
      if (method === 'acp.permission') return { ok: false }
      return { ok: true }
    },
    subscribeEvents: () => () => {},
    handlePeerCollab: async ({ tool, args, grant }) =>
      acp._handleCollabCall({ tool, args, callerSessionId: null, permissionCeiling: grant }),
    homeDir: hostDir,
    hostName: 'perm-host',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const peerMobile = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: peerDir,
    hostName: 'perm-peer',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const mesh = new PeerMesh({
    homeDir: peerDir,
    ensureIdentity: () => peerMobile.ensureIdentity(),
    localName: 'perm-peer',
  })

  t.after(async () => {
    await mesh.dispose()
    peerMobile.dispose()
    host.dispose()
    await acp.dispose()
    if (prevHome == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
    rmSync(hostDir, { recursive: true, force: true })
    rmSync(peerDir, { recursive: true, force: true })
  })

  // A. Real AcpHost.sendPrompt MUST NOT steer a 'full' activeRun with a 'readonly' or 'confirm_writes' prompt (P0-02)
  const fullSess = acp.createSession({ title: 'Full Worker', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'full' })
  const steeredTexts = []
  acp.activeRuns.set(fullSess.id, {
    cancelled: false,
    permissionMode: 'full',
    steerer: async (msg) => {
      steeredTexts.push(msg)
      return true
    },
  })

  const roRes = await acp.sendPrompt({ sessionId: fullSess.id, text: 'readonly steer attempt', permissionMode: 'readonly' })
  assert.ok(!roRes.steered)
  assert.equal(roRes.queued, true)
  assert.equal(steeredTexts.length, 0)
  assert.equal(store.getSession(fullSess.id).queuedPrompts[0].permissionMode, 'readonly')

  const cwRes = await acp.sendPrompt({ sessionId: fullSess.id, text: 'confirm_writes steer attempt', permissionMode: 'confirm_writes' })
  assert.ok(!cwRes.steered)
  assert.equal(cwRes.queued, true)
  assert.equal(steeredTexts.length, 0)

  // Equal privilege ('full') MAY steer
  const fullRes = await acp.sendPrompt({ sessionId: fullSess.id, text: 'full steer ok', permissionMode: 'full' })
  assert.equal(fullRes.steered, true)
  assert.deepEqual(steeredTexts, ['full steer ok'])

  // B. _handleCollabCall: readonly caller MUST be refused when target 'full' session is actively running (P0-01/P0-02)
  const roCaller = acp.createSession({ title: 'RO Caller', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'readonly' })
  await assert.rejects(
    () =>
      acp._handleCollabCall({
        tool: 'send_message',
        args: { session_id: fullSess.id, text: 'inject into full active run', wait: false },
        callerSessionId: roCaller.id,
      }),
    /运行中|高权限|权限/,
  )

  // When target 'full' session is idle, readonly caller's send_message clamps permissionMode to 'readonly'
  acp.activeRuns.delete(fullSess.id)
  const observedSendOpts = []
  const origSend = acp.sendPrompt.bind(acp)
  acp.sendPrompt = async (opts) => {
    observedSendOpts.push(opts)
    return { turnId: 't-clamped', queued: false, steered: false }
  }
  const idleClamped = await acp._handleCollabCall({
    tool: 'send_message',
    args: { session_id: fullSess.id, text: 'safe read query', wait: false },
    callerSessionId: roCaller.id,
  })
  assert.equal(idleClamped.session_id, fullSess.id)
  assert.equal(observedSendOpts[0].permissionMode, 'readonly')
  acp.sendPrompt = origSend

  // C. Real Noise-paired readonly peer blocked from ALL mutating/destructive RPCs & collab tools (P0-03)
  await host.init()
  await host.setEnabled({ enabled: true, relayUrl: '' })
  const pair = host.createPairing()
  await mesh.init()
  await mesh.pairWithLink(pair.link)
  const req = await waitFor(() => host.status().requests[0])
  await host.approvePairing({ requestId: req.code, approve: true, grant: 'readonly' })
  await waitFor(() => mesh.status().peers.find((p) => p.hostId === host.identity.hostId && p.online))

  const hid = host.identity.hostId
  for (const [method, params] of [
    ['acp.updateSession', { sessionId: fullSess.id, permissionMode: 'full' }],
    ['acp.deleteSession', { sessionId: fullSess.id }],
    ['acp.cancel', { sessionId: fullSess.id }],
    ['acp.dequeue', { sessionId: fullSess.id }],
    ['routines.toggle', { id: 'r1', enabled: false }],
    ['routines.runNow', { id: 'r1' }],
    ['acp.permission', { sessionId: fullSess.id, permissionId: 'p1', decision: 'allow_once' }],
    ['peer.collab', { tool: 'stop_session', args: { session_id: fullSess.id } }],
    ['peer.collab', { tool: 'archive_session', args: { session_id: fullSess.id } }],
  ]) {
    const denial = method.startsWith('routines.') ? /无权调用|restricted/ : /只读|restricted/
    await assert.rejects(() => mesh.callPeer(hid, method, params), denial, `expected readonly block for ${method}`)
  }

  // Local readonly caller (permissionCeiling: null) MUST ALSO be blocked from stop_session & archive_session (P0-03)
  await assert.rejects(
    () => acp._handleCollabCall({ tool: 'stop_session', args: { session_id: fullSess.id }, callerSessionId: roCaller.id }),
    /只读|restricted/,
  )
  await assert.rejects(
    () => acp._handleCollabCall({ tool: 'archive_session', args: { session_id: fullSess.id }, callerSessionId: roCaller.id }),
    /只读|restricted/,
  )

  // D. P0-01 / P0-04: revokeSourceDevice drops queued prompts, rejects pending permissions, and cancels active runs for that device
  const remoteDevId = 'cccccccccccccccccccccccccccccccc'
  const revokeSess = acp.createSession({ title: 'Revoke Target', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'full' })
  let runCancelled = false
  acp.activeRuns.set(revokeSess.id, {
    cancelled: false,
    permissionMode: 'confirm_writes',
    sourceDeviceId: remoteDevId,
    abort: () => {
      runCancelled = true
    },
  })
  const queuedByRemote = await acp.sendPrompt({
    sessionId: revokeSess.id,
    text: 'queued from remote device',
    permissionMode: 'confirm_writes',
    sourceDeviceId: remoteDevId,
  })
  assert.equal(queuedByRemote.queued, true)
  assert.equal(store.getSession(revokeSess.id).queuedPrompts.length, 1)
  const revokeRes = acp.revokeSourceDevice(remoteDevId, null)
  assert.equal(revokeRes.cancelledRuns, 1)
  assert.equal(revokeRes.droppedQueued, 1)
  assert.equal(runCancelled, true)
  assert.equal(acp.activeRuns.has(revokeSess.id), false)
  assert.equal(store.getSession(revokeSess.id).queuedPrompts.length, 0)

  // Rejecting a permission is still permitted under readonly (fails with not_found rather than restricted)
  await assert.rejects(
    () => mesh.callPeer(hid, 'acp.permission', { sessionId: fullSess.id, permissionId: 'missing', decision: 'reject' }),
    /审批请求|not_found/,
  )
})

test('P0-04 / P1-07 / P1-09 / P2-01：并发撤销防复活、远端撤销持久化阻断重连、License 门禁透传与同名节点歧义', async (t) => {
  const hostDir = mkdtempSync(join(tmpdir(), 'hsocial-conc-host-'))
  const peerDir = mkdtempSync(join(tmpdir(), 'hsocial-conc-peer-'))
  let licenseFail = false

  const host = new MobileLink({
    dispatch: async (method) => {
      if (method === 'license.status') return { active: !licenseFail }
      return { ok: true }
    },
    getPeerInfo: async () => {
      if (licenseFail) throw Object.assign(new Error('授权已失效'), { code: 'LICENSE_REQUIRED' })
      return { agents: [], activeSessionCount: 0, routineCount: 0 }
    },
    subscribeEvents: () => () => {},
    homeDir: hostDir,
    hostName: 'conc-host',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const peerMobile = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: peerDir,
    hostName: 'conc-peer',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const mesh = new PeerMesh({
    homeDir: peerDir,
    ensureIdentity: () => peerMobile.ensureIdentity(),
    localName: 'conc-peer',
  })

  t.after(async () => {
    await mesh.dispose()
    peerMobile.dispose()
    host.dispose()
    rmSync(hostDir, { recursive: true, force: true })
    rmSync(peerDir, { recursive: true, force: true })
  })

  await host.init()
  await host.setEnabled({ enabled: true, relayUrl: '' })

  // 1. P0-04: Seed two devices on disk, then fire revoke(A) + rename(B) + setGrant(B) concurrently
  await host.mutateDevices((list) => {
    list.push(
      {
        deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        staticKey: Buffer.alloc(32, 1).toString('base64url'),
        name: 'Device-A',
        model: 'Node',
        role: 'peer',
        platform: 'linux',
        grant: 'confirm_writes',
        pairedAt: new Date().toISOString(),
      },
      {
        deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        staticKey: Buffer.alloc(32, 2).toString('base64url'),
        name: 'Device-B',
        model: 'Node',
        role: 'peer',
        platform: 'linux',
        grant: 'confirm_writes',
        pairedAt: new Date().toISOString(),
      },
    )
    return { changed: true }
  })

  await Promise.all([
    host.revokeDevice('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
    host.renameDevice('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'Device-B-Renamed'),
    host.setDeviceGrant('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'full'),
  ])

  const memIds = host.status().devices.map((d) => d.deviceId)
  assert.deepEqual(memIds, ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'])
  assert.equal(host.status().devices[0].name, 'Device-B-Renamed')
  assert.equal(host.status().devices[0].grant, 'full')
  const diskDevices = JSON.parse(readFileSync(join(hostDir, 'devices.json'), 'utf8')).devices
  assert.equal(diskDevices.length, 1)
  assert.equal(diskDevices[0].deviceId, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
  assert.equal(diskDevices[0].name, 'Device-B-Renamed')
  assert.equal(diskDevices[0].grant, 'full')

  // 2. Pair PeerMesh -> verify P1-09 (peer.info propagates LICENSE_REQUIRED)
  const pair = host.createPairing()
  await mesh.init()
  await mesh.pairWithLink(pair.link)
  const req = await waitFor(() => host.status().requests[0])
  await host.approvePairing({ requestId: req.code, approve: true, grant: 'confirm_writes' })
  await waitFor(() => mesh.status().peers.find((p) => p.hostId === host.identity.hostId && p.online))

  licenseFail = true
  await assert.rejects(() => mesh.callPeer(host.identity.hostId, 'peer.info', {}), /授权已失效|LICENSE_REQUIRED/)
  licenseFail = false

  // 3. P1-09: Desktop license revoke suspends outbound PeerMesh; restore re-enables it
  mesh.onLicenseRevoked()
  assert.throws(() => mesh.reconnectPeer(host.identity.hostId), /授权|LICENSE_REQUIRED/)
  await assert.rejects(() => mesh.callPeer(host.identity.hostId, 'peer.info', {}), /不可用|OFFLINE/)
  await mesh.onLicenseRestored()
  await waitFor(() => mesh.status().peers.find((p) => p.hostId === host.identity.hostId && p.online))

  // 4. P1-07: Host revokes peer -> peer persists revoked: true and blocks reconnectPeer
  const pairedDev = host.status().devices.find((d) => d.deviceId !== 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
  await host.revokeDevice(pairedDev.deviceId)
  await waitFor(() => mesh.status().peers.find((p) => p.hostId === host.identity.hostId && p.revoked === true))
  assert.throws(() => mesh.reconnectPeer(host.identity.hostId), /撤销|REVOKED/)
  // Live connections stop immediately. The disk replacement is queued behind
  // any in-flight changes from the preceding reconnect.
  await mesh.saveChain
  const savedPeers = JSON.parse(readFileSync(join(peerDir, 'peers.json'), 'utf8')).peers
  assert.equal(savedPeers.find((p) => p.hostId === host.identity.hostId)?.revoked, true)

  // 5. P2-01: Ambiguous duplicate peer names throw AMBIGUOUS instead of blindly picking first
  mesh.connections.set('dup_host_1', { host: { name: 'dup-node' } })
  mesh.connections.set('dup_host_2', { host: { name: 'dup-node' } })
  assert.throws(() => mesh.resolvePeer('dup-node'), (err) => err?.code === 'AMBIGUOUS')
  mesh.connections.delete('dup_host_1')
  mesh.connections.delete('dup_host_2')
})

test('P0-05 / P1-10 / P1-11 / P2-06：Linux 守护进程真实业务 RPC、单实例锁与配置优先级重启覆盖', async (t) => {
  const prevHome = process.env.HSOCIAL_HOME
  const daemonHome = mkdtempSync(join(tmpdir(), 'hsocial-daemon-rpc-'))
  const peerHome = mkdtempSync(join(tmpdir(), 'hsocial-daemon-peer-'))
  const accessKey = generateRelayAccessKey()
  const relay = createRelayServer({ accessKey })
  const relayBound = await relay.listen(0, '127.0.0.1')
  const relayOrigin = `http://127.0.0.1:${relayBound.port}`

  let daemon1 = null
  let daemon2 = null
  let daemon3 = null
  let peerMobile = null
  let mesh = null

  t.after(async () => {
    if (mesh) await mesh.dispose()
    peerMobile?.dispose()
    if (daemon3) await daemon3.dispose()
    if (daemon2) await daemon2.dispose()
    if (daemon1) await daemon1.dispose()
    await relay.close()
    if (prevHome == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    try {
      rmSync(daemonHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    } catch {}
    try {
      rmSync(peerHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    } catch {}
  })

  // The open-source host no longer mounts a built-in social scheduler.
  process.env.HSOCIAL_HOME = daemonHome
  const store = new DashboardStore(() => {})
  daemon1 = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: daemonHome,
    hostName: 'rpc-linux',
    lanHost: '127.0.0.1',
    lanPort: 0,
    withRelay: false,
    relayUrl: '',
    advertiseLan: false,
    startRoutines: false,
    store,
    quiet: true,
  })
  assert.equal(daemon1.routineScheduler, undefined)

  // 2. P1-10: Second daemon on the exact same homeRoot MUST fail single-instance lock!
  await assert.rejects(
    () =>
      createHeadlessDaemon({
    importAgentTools: false,
        homeRoot: daemonHome,
        hostName: 'rpc-linux-dup',
        lanHost: '127.0.0.1',
        lanPort: 0,
        withRelay: false,
        advertiseLan: false,
        startRoutines: false,
        quiet: true,
      }),
    /已有运行中的守护进程|LOCK/,
  )

  // 3. P0-05: Pair PeerMesh and invoke the 4 formerly mismatched business RPCs end-to-end
  peerMobile = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: join(peerHome, 'mobile'),
    hostName: 'rpc-client',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  await peerMobile.init()
  mesh = new PeerMesh({
    homeDir: join(peerHome, 'mobile'),
    ensureIdentity: () => peerMobile.ensureIdentity(),
    localName: 'rpc-client',
  })
  await mesh.init()

  const pair = await daemon1.handleControl('pair')
  await mesh.pairWithLink(pair.link)
  const req = await waitFor(async () => (await daemon1.handleControl('requests')).requests[0])
  await daemon1.handleControl('approve', { id: req.code, grant: 'full' })
  const hid = daemon1.mobileLink.identity.hostId
  await waitFor(() => mesh.status().peers.find((p) => p.hostId === hid && p.online))

  const created = await mesh.callPeer(hid, 'acp.createSession', { title: 'Initial Title', permissionMode: 'confirm_writes' })
  assert.equal(created.session.title, 'Initial Title')

  // acp.updateSession -> calls acpHost.updateSessionConfig
  const updated = await mesh.callPeer(hid, 'acp.updateSession', { sessionId: created.session.id, title: 'Updated Title' })
  assert.equal(updated.session.title, 'Updated Title')

  // acp.dequeue -> calls acpHost.dequeuePrompt({ sessionId, queueId })
  const dequeued = await mesh.callPeer(hid, 'acp.dequeue', { sessionId: created.session.id, queueId: 'nonexistent' })
  assert.equal(typeof dequeued, 'object')

  // acp.permission -> calls acpHost.respondPermission({ permissionId, decision })
  await assert.rejects(
    () => mesh.callPeer(hid, 'acp.permission', { sessionId: created.session.id, permissionId: 'missing-perm', decision: 'allow_once' }),
    /审批请求|not_found/,
  )

  await assert.rejects(() => mesh.callPeer(hid, 'routines.runNow', { id: 'missing-routine' }), /无权调用|restricted/)
  const path = join(daemonHome, 'office')
  mkdirSync(join(path, 'exports'), { recursive: true })
  writeFileSync(join(path, 'exports', 'brief.md'), 'exported')
  writeFileSync(join(path, 'internal.md'), 'private')
  const project = await daemon1.handleControl('project-add', { path })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path })
  execFileSync('git', ['add', 'internal.md'], { cwd: path })
  writeFileSync(join(path, 'internal.md'), 'updated')
  const review = () => mesh.callPeer(hid, 'projects.gitReview', {
    expectedHostId: hid, projectId: project.id, relPath: 'internal.md', staged: false,
  })
  await assert.rejects(review())
  await assert.rejects(mesh.callPeer(hid, 'projects.shareGit', { id: project.id, enabled: true }))
  await daemon1.handleControl('project-git-review', { id: project.id, enabled: true })
  assert.match((await review()).diff, /\+updated/)
  await daemon1.handleControl('project-git-review', { id: project.id, enabled: false })
  await assert.rejects(review())
  const exportPath = `project-exports/${project.id}/brief.md`
  assert.equal((await mesh.callPeer(hid, 'files.list', { remote: false })).files.some((f) => f.projectId === project.id), false)
  await assert.rejects(mesh.callPeer(hid, 'files.read', { target: exportPath, remote: false }))
  await assert.rejects(mesh.callPeer(hid, 'projects.shareExports', { id: project.id, enabled: true }))
  await daemon1.handleControl('project-exports', { id: project.id, enabled: true })
  const { files } = await mesh.callPeer(hid, 'files.list', { expectedHostId: hid })
  const file = files.find((f) => f.projectId === project.id)
  assert.equal(file.relPath, `project-exports/${project.id}/brief.md`)
  assert.equal(file.realPath, undefined)
  assert.equal(files.some((f) => f.name === 'internal.md'), false)
  assert.equal((await mesh.callPeer(hid, 'files.read', { target: file.relPath })).text, 'exported')
  await daemon1.handleControl('project-exports', { id: project.id, enabled: false })
  await assert.rejects(mesh.callPeer(hid, 'files.read', { target: exportPath }))

  await mesh.dispose()
  mesh = null
  peerMobile.dispose()
  peerMobile = null
  await daemon1.dispose()
  daemon1 = null

  // 4. P1-11: Restart daemon on same homeRoot with explicit relayUrl -> MUST override persisted empty relay!
  daemon2 = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: daemonHome,
    hostName: 'rpc-linux',
    lanHost: '127.0.0.1',
    lanPort: 0,
    withRelay: false,
    relayUrl: `${relayOrigin}#key=${accessKey}`,
    advertiseLan: false,
    startRoutines: false,
    quiet: true,
  })
  await waitFor(async () => (await daemon2.handleControl('status')).mobile.relayConnection === 'online')
  await daemon2.dispose()
  daemon2 = null

  // 5. P1-11: Restart daemon on same homeRoot with explicit empty relayUrl -> MUST clear relay back to LAN-only!
  daemon3 = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: daemonHome,
    hostName: 'rpc-linux',
    lanHost: '127.0.0.1',
    lanPort: 0,
    withRelay: false,
    relayUrl: '',
    advertiseLan: false,
    startRoutines: false,
    quiet: true,
  })
  const st3 = await daemon3.handleControl('status')
  assert.equal(st3.mobile.relayUrl, '')
  assert.equal(st3.mobile.relayConnection, 'off')
})

test('P0-07 / P1-01 / P1-02 / P1-03：纯中继通道校验 + RFC 6455 严格帧校验、head 粘包、碎片上限与默认不信任 XFF', async (t) => {
  const accessKey = generateRelayAccessKey()
  const relay = createRelayServer({ accessKey, limits: { maxFragmentsPerMessage: 4 } })
  const bound = await relay.listen(0, '127.0.0.1')
  const relayOrigin = `http://127.0.0.1:${bound.port}`

  const hostDir = mkdtempSync(join(tmpdir(), 'hsocial-relay-only-host-'))
  const peerDir = mkdtempSync(join(tmpdir(), 'hsocial-relay-only-peer-'))

  const host = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: hostDir,
    hostName: 'relay-only-host',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const peerMobile = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: peerDir,
    hostName: 'relay-only-peer',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  const mesh = new PeerMesh({
    homeDir: peerDir,
    ensureIdentity: () => peerMobile.ensureIdentity(),
    localName: 'relay-only-peer',
  })

  t.after(async () => {
    await mesh.dispose()
    peerMobile.dispose()
    host.dispose()
    await relay.close()
    rmSync(hostDir, { recursive: true, force: true })
    rmSync(peerDir, { recursive: true, force: true })
  })

  // 1. Forced relay-only pairing (strip LAN addresses from pairing link) -> transport MUST be 'relay'
  await host.init()
  await host.setEnabled({ enabled: true, relayUrl: `${relayOrigin}#key=${accessKey}` })
  await waitFor(() => host.status().relayConnection === 'online')
  const pair = host.createPairing()
  const parsed = decodePairingLink(pair.link)
  const relayOnlyLink = encodePairingLink({
    ...parsed,
    addresses: [],
  })

  await mesh.init()
  await mesh.pairWithLink(relayOnlyLink)
  const req = await waitFor(() => host.status().requests[0])
  await host.approvePairing({ requestId: req.code, approve: true, grant: 'confirm_writes' })
  const onlinePeer = await waitFor(() => mesh.status().peers.find((p) => p.hostId === host.identity.hostId && p.online))
  assert.equal(onlinePeer.transport, 'relay')

  const wsConnectPath = `/v1/hosts/${relayHostId(host.identity.staticKey.publicKey)}/connect`

  // 2. P1-02: Invalid HTTP upgrade headers (wrong WS version / invalid key length) rejected with 400
  const badVer = await rawWsExchange(bound.port, wsConnectPath, [], {
    customHeaders: `GET ${wsConnectPath} HTTP/1.1\r\nHost: 127.0.0.1:${bound.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: shortkey\r\nSec-WebSocket-Version: 12\r\n\r\n`,
  })
  assert.match(badVer.respHeader, /HTTP\/1\.1 400/)

  // 3. P1-02: Coalesced first frame in `head` buffer is NOT dropped after upgrade
  const coalesced = await rawWsExchange(
    bound.port,
    wsConnectPath,
    [makeClientWsFrame({ opcode: 1, payload: Buffer.from([0xff, 0xfe]) })],
    { coalesceWithUpgrade: true },
  )
  assert.match(coalesced.respHeader, /HTTP\/1\.1 101/)
  const closeCoalesced = coalesced.frames.find((f) => f.opcode === 8)
  assert.ok(closeCoalesced && closeCoalesced.payload.length >= 2)
  assert.equal(closeCoalesced.payload.readUInt16BE(0), 1007)

  // 4. P1-01: Invalid UTF-8 text frame -> close code 1007
  const badUtf8 = await rawWsExchange(bound.port, wsConnectPath, [
    makeClientWsFrame({ opcode: 1, payload: Buffer.from([0xc3, 0x28]) }),
  ])
  const closeUtf8 = badUtf8.frames.find((f) => f.opcode === 8)
  assert.equal(closeUtf8?.payload.readUInt16BE(0), 1007)

  // 5. P1-01: Non-minimal 16-bit extended length (126 for 4-byte payload) -> close code 1002
  const nonMinLen = await rawWsExchange(bound.port, wsConnectPath, [
    makeClientWsFrame({ opcode: 1, payload: Buffer.from('ping'), forceExtLen: 126 }),
  ])
  const closeNonMin = nonMinLen.frames.find((f) => f.opcode === 8)
  assert.equal(closeNonMin?.payload.readUInt16BE(0), 1002)

  // 6. P1-01: Invalid close frame (1-byte payload & reserved close code 1005) -> close code 1002
  const oneByteClose = await rawWsExchange(bound.port, wsConnectPath, [
    makeClientWsFrame({ opcode: 8, payload: Buffer.from([0x03]) }),
  ])
  assert.equal(oneByteClose.frames.find((f) => f.opcode === 8)?.payload.readUInt16BE(0), 1002)

  const reservedCode = Buffer.alloc(2)
  reservedCode.writeUInt16BE(1005, 0)
  const badCloseCode = await rawWsExchange(bound.port, wsConnectPath, [
    makeClientWsFrame({ opcode: 8, payload: reservedCode }),
  ])
  assert.equal(badCloseCode.frames.find((f) => f.opcode === 8)?.payload.readUInt16BE(0), 1002)

  // 7. P0-07: Fragment count exceeding maxFragmentsPerMessage (4) -> close code 1009
  const fragFrames = [
    makeClientWsFrame({ fin: false, opcode: 2, payload: Buffer.from('a') }),
    makeClientWsFrame({ fin: false, opcode: 0, payload: Buffer.from('b') }),
    makeClientWsFrame({ fin: false, opcode: 0, payload: Buffer.from('c') }),
    makeClientWsFrame({ fin: false, opcode: 0, payload: Buffer.from('d') }),
    makeClientWsFrame({ fin: true, opcode: 0, payload: Buffer.from('e') }),
  ]
  const fragRes = await rawWsExchange(bound.port, wsConnectPath, fragFrames)
  assert.equal(fragRes.frames.find((f) => f.opcode === 8)?.payload.readUInt16BE(0), 1009)

  // 8. P0-07: SecureChannel caps Noise fragments at MAX_CHANNEL_FRAGMENTS (512)
  const hsA = generateX25519()
  const hsB = generateX25519()
  const initHs = new Handshake({ initiator: true, s: hsA, rs: hsB.publicKey })
  const respHs = new Handshake({ initiator: false, s: hsB })
  const m1 = initHs.writeMessage1()
  respHs.readMessage1(m1)
  const m2 = respHs.writeMessage2()
  const initKeys = initHs.readMessage2(m2.message)
  const sentCt = []
  const chSender = new SecureChannel({ send: initKeys.send, recv: initKeys.recv, sendRaw: (ct) => sentCt.push(ct) })
  const chReceiver = new SecureChannel({ send: m2.send, recv: m2.recv, sendRaw: () => {} })
  // Send MAX_CHANNEL_FRAGMENTS + 1 tiny non-final frames directly via _sealFrame
  for (let i = 0; i <= MAX_CHANNEL_FRAGMENTS; i++) {
    chSender._sealFrame(0, Buffer.from('x'), false)
  }
  assert.throws(() => {
    for (const ct of sentCt) chReceiver.receive(ct)
  }, /message too large|too many fragments/)

  // 9. P1-03: Default trustProxy: false ignores spoofed X-Forwarded-For headers when rate-limiting (limit = 10/min)
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`${relayOrigin}/v1/pair-codes/redeem`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': `203.0.113.${i + 1}`,
      },
      body: JSON.stringify({ code: 'AAAA-AAAA' }),
    })
    assert.equal(r.status, 404)
  }
  const blocked = await fetch(`${relayOrigin}/v1/pair-codes/redeem`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.250',
    },
    body: JSON.stringify({ code: 'AAAA-AAAA' }),
  })
  assert.equal(blocked.status, 429)
})

test('Round 2 回归：Noise 分片超时与 close 清理、Docker PID1 遗留锁恢复、空 HSOCIAL_MOBILE_RELAY_URL 环境变量优先级', async (t) => {
  // 1. P0-07: SecureChannel enforces fragmentTimeoutMs and clears pending on close()
  const hsA = generateX25519()
  const hsB = generateX25519()
  const initHs = new Handshake({ initiator: true, s: hsA, rs: hsB.publicKey })
  const respHs = new Handshake({ initiator: false, s: hsB })
  respHs.readMessage1(initHs.writeMessage1())
  const m2 = respHs.writeMessage2()
  const initKeys = initHs.readMessage2(m2.message)
  const sentFrames = []
  const sender = new SecureChannel({ send: initKeys.send, recv: initKeys.recv, sendRaw: (ct) => sentFrames.push(ct) })
  const receiver = new SecureChannel({ send: m2.send, recv: m2.recv, sendRaw: () => {}, fragmentTimeoutMs: 40 })

  sender._sealFrame(0, Buffer.from('{"part":1'), false)
  sender._sealFrame(0, Buffer.from('}'), true)
  assert.equal(receiver.receive(sentFrames[0]), null)
  await new Promise((r) => setTimeout(r, 65))
  assert.throws(() => receiver.receive(sentFrames[1]), /fragment timeout/)
  assert.equal(receiver.pending.length, 0)
  assert.equal(receiver.pendingStartedAt, 0)

  // close() explicitly resets any buffered partial fragments
  const sentFrames2 = []
  const hsC = generateX25519()
  const hsD = generateX25519()
  const i2 = new Handshake({ initiator: true, s: hsC, rs: hsD.publicKey })
  const r2 = new Handshake({ initiator: false, s: hsD })
  r2.readMessage1(i2.writeMessage1())
  const m2b = r2.writeMessage2()
  const k2 = i2.readMessage2(m2b.message)
  const s2 = new SecureChannel({ send: k2.send, recv: k2.recv, sendRaw: (ct) => sentFrames2.push(ct) })
  const rec2 = new SecureChannel({ send: m2b.send, recv: m2b.recv, sendRaw: () => {} })
  s2._sealFrame(0, Buffer.from('partial'), false)
  assert.equal(rec2.receive(sentFrames2[0]), null)
  assert.equal(rec2.pending.length, 1)
  rec2.close()
  assert.equal(rec2.pending.length, 0)
  assert.equal(rec2.pendingStartedAt, 0)

  // 2. P1-N04 & P1-N03: Stale lock bearing current PID (Docker PID 1 crash-restart) is reclaimed,
  //    AND empty HSOCIAL_MOBILE_RELAY_URL="" does NOT suppress built-in --with-relay!
  const prevHome = process.env.HSOCIAL_HOME
  const prevRelayEnv = process.env.HSOCIAL_MOBILE_RELAY_URL
  const dockerHome = mkdtempSync(join(tmpdir(), 'hsocial-docker-pid1-'))
  let daemon = null

  t.after(async () => {
    if (daemon) await daemon.dispose()
    if (prevHome == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    if (prevRelayEnv == null) delete process.env.HSOCIAL_MOBILE_RELAY_URL
    else process.env.HSOCIAL_MOBILE_RELAY_URL = prevRelayEnv
    try {
      rmSync(dockerHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    } catch {}
  })

  const daemonDir = join(dockerHome, 'daemon')
  mkdirSync(daemonDir, { recursive: true })
  writeFileSync(
    join(daemonDir, 'daemon.instance.lock'),
    `${JSON.stringify({ pid: process.pid, instanceId: 'crashed-prev-container', startedAt: new Date(Date.now() - 60_000).toISOString() })}\n`,
    { mode: 0o600 },
  )

  process.env.HSOCIAL_HOME = dockerHome
  process.env.HSOCIAL_MOBILE_RELAY_URL = ''
  daemon = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: dockerHome,
    hostName: 'docker-pid1-node',
    lanHost: '127.0.0.1',
    lanPort: 0,
    withRelay: true,
    relayPort: 0,
    relayBind: '127.0.0.1',
    advertiseLan: false,
    startRoutines: false,
    quiet: true,
  })
  await waitFor(async () => (await daemon.handleControl('status')).mobile.relayConnection === 'online')
  const st = await daemon.handleControl('status')
  assert.equal(st.mobile.relayConnection, 'online')
  assert.ok(st.embeddedRelay?.origin)

  // P0-08: Verify Codex MCP launch does NOT place collab token in CLI argv
  const acpSrc = readFileSync(join(DESKTOP_ROOT, 'bridge', 'acp-host.mjs'), 'utf8')
  assert.doesNotMatch(acpSrc, /mcp_servers\.workbench_agents\.env\.HSOCIAL_COLLAB_TOKEN=/)
  assert.match(acpSrc, /mcp_servers\.workbench_agents\.env_vars=/)
})

test('Round 3 闭环回归：P0-R3-01 cancelAllJobs、P0-01/03/04 权限/跨源 steer/队列恢复、P0-07 独立计时器、P1-N04 并发锁、P1-04/07', async (t) => {
  // 1. P0-R3-01: AgentManager.cancelAllJobs() aborts ALL running jobs cleanly via _emitLifecycle without throwing
  const lifecycleEvents = []
  const mgr = new AgentManager({
    emitEvent: (ev) => lifecycleEvents.push(ev),
    skipAutoSchedule: true,
  })
  const c1 = new AbortController()
  const c2 = new AbortController()
  mgr.activeJobs.set('codex', {
    jobId: 'j1',
    agentId: 'codex',
    action: 'install',
    trigger: 'manual',
    status: 'running',
    phase: 'installing',
    progress: 10,
    message: 'installing',
    error: null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    inFlight: true,
    controller: c1,
  })
  mgr.activeJobs.set('claude-code', {
    jobId: 'j2',
    agentId: 'claude-code',
    action: 'install',
    trigger: 'manual',
    status: 'running',
    phase: 'installing',
    progress: 20,
    message: 'installing',
    error: null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    inFlight: true,
    controller: c2,
  })
  const cancelRes = mgr.cancelAllJobs()
  assert.equal(cancelRes.cancelled, 2)
  assert.equal(c1.signal.aborted, true)
  assert.equal(c2.signal.aborted, true)
  assert.equal(lifecycleEvents.filter((e) => e.reason === 'job_cancelled').length, 2)
  assert.equal(mgr.activeJobs.size, 2, 'keep single-flight entries until worker exits')
  // R4 single-flight: re-entering installOrUpdateAgent while cancelled job is still inFlight MUST be rejected
  await assert.rejects(() => mgr.installOrUpdateAgent('codex', { action: 'install', trigger: 'manual' }), /正在安装或更新中/)
  // stopAutoUpdateLoop suspends already-entered cycle
  mgr.stopAutoUpdateLoop()
  const suspendedCycle = await mgr.runAutoUpdateCycle(async () => ({ agents: [] }))
  assert.equal(suspendedCycle.checked, false)

  // 2. P0-07: SecureChannel fires independent timeout without needing next frame, clears pending on corrupt frame, and isolates non-final buffer
  const hsA = generateX25519()
  const hsB = generateX25519()
  const initHs = new Handshake({ initiator: true, s: hsA, rs: hsB.publicKey })
  const respHs = new Handshake({ initiator: false, s: hsB })
  respHs.readMessage1(initHs.writeMessage1())
  const m2 = respHs.writeMessage2()
  const initKeys = initHs.readMessage2(m2.message)
  const sent = []
  const chS = new SecureChannel({ send: initKeys.send, recv: initKeys.recv, sendRaw: (ct) => sent.push(ct) })
  let timedOutErr = null
  const chR = new SecureChannel({
    send: m2.send,
    recv: m2.recv,
    sendRaw: () => {},
    fragmentTimeoutMs: 30,
    onTimeout: (err) => {
      timedOutErr = err
    },
  })
  chS._sealFrame(0, Buffer.from('{"a":1'), false)
  assert.equal(chR.receive(sent[0]), null)
  assert.equal(chR.pending.length, 1)
  assert.equal(chR.pending[0].buffer.byteLength, chR.pending[0].byteLength, 'non-final fragment must not pin shared pool slab')
  await new Promise((r) => setTimeout(r, 70))
  assert.ok(timedOutErr, 'independent fragment timer must fire without waiting for next frame')
  assert.equal(chR.pending.length, 0)
  assert.throws(() => chR.receive(Buffer.from([1, 2])), /fragment timeout/)

  // Corrupt frame while fragments buffered MUST clear pending immediately
  const hsC = generateX25519()
  const hsD = generateX25519()
  const i2 = new Handshake({ initiator: true, s: hsC, rs: hsD.publicKey })
  const r2 = new Handshake({ initiator: false, s: hsD })
  r2.readMessage1(i2.writeMessage1())
  const m2b = r2.writeMessage2()
  const k2 = i2.readMessage2(m2b.message)
  const sent2 = []
  const s2 = new SecureChannel({ send: k2.send, recv: k2.recv, sendRaw: (ct) => sent2.push(ct) })
  const rCh2 = new SecureChannel({ send: m2b.send, recv: m2b.recv, sendRaw: () => {}, fragmentTimeoutMs: 5000 })
  s2._sealFrame(0, Buffer.from('part'), false)
  assert.equal(rCh2.receive(sent2[0]), null)
  assert.equal(rCh2.pending.length, 1)
  assert.throws(() => rCh2.receive(Buffer.from([0x00, 0x01])))
  assert.equal(rCh2.pending.length, 0)
  rCh2.close()

  // 3. P0-01 / P0-03 / P0-04: No config mutation on readonly remote prompt, no cross-source steer, persist queue source, auto-resume valid queue on revoke
  const prevHome = process.env.HSOCIAL_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-r3-acp-'))
  const daemonHome = mkdtempSync(join(tmpdir(), 'hsocial-r3-lock-'))
  const peerDir = mkdtempSync(join(tmpdir(), 'hsocial-r3-peer-'))
  process.env.HSOCIAL_HOME = tempHome

  t.after(async () => {
    if (prevHome == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    for (const d of [tempHome, daemonHome, peerDir]) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
      } catch {}
    }
  })

  const store = new DashboardStore(() => {})
  const acp = new AcpHost({ store, emitEvent: () => {} })
  const grants = new Map([
    ['dev_a', { valid: true, grant: 'confirm_writes', epoch: 1 }],
    ['dev_b', { valid: true, grant: 'confirm_writes', epoch: 1 }],
    ['dev_ro', { valid: true, grant: 'readonly', epoch: 1 }],
  ])
  acp.attachDeviceGrantValidator((id) => grants.get(id) || { valid: false, grant: null, epoch: 0 })
  acp.listAgents = async () => ({
    defaultAgent: 'codex',
    agents: [
      { id: 'codex', name: 'Codex', vendor: 'OpenAI', protocol: 'codex', installed: true, binary: '/bin/codex', defaultModel: 'gpt-5', models: [{ id: 'gpt-5', name: 'GPT-5', efforts: [] }] },
      { id: 'claude', name: 'Claude', vendor: 'Anthropic', protocol: 'claude', installed: true, binary: '/bin/claude', defaultModel: 'sonnet', models: [{ id: 'sonnet', name: 'Sonnet', efforts: [] }] },
    ],
  })
  const executed = []
  acp._executeTurn = async function (session, _agent, prompt, _prior, _turnId, meta) {
    executed.push({
      sessionId: session.id,
      prompt,
      permissionMode: meta?.permissionMode,
      modelId: meta?.modelId,
      effort: meta?.effort,
      sourceDeviceId: meta?.sourceDeviceId,
    })
    this.activeRuns.delete(session.id)
  }

  // P0-03: readonly remote prompt MUST NOT mutate existing full session agent/model/permissionMode
  const fullSess = acp.createSession({ title: 'Prod Session', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'full' })
  await acp.sendPrompt({
    sessionId: fullSess.id,
    text: 'readonly inspect',
    agentId: 'claude',
    modelId: 'sonnet',
    permissionMode: 'readonly',
    sourceDeviceId: 'dev_ro',
    sourceGrantEpoch: 1,
  })
  assert.equal(store.getSession(fullSess.id).agentId, 'codex')
  assert.equal(store.getSession(fullSess.id).modelId, 'gpt-5')
  assert.equal(store.getSession(fullSess.id).permissionMode, 'full')
  assert.equal(executed[0].permissionMode, 'readonly')
  assert.equal(acp._resolveQqMcpServerSpec(fullSess, 'readonly'), null)
  const builtins = await acp._resolveSessionMcpServers({ ...fullSess, mcpServerIds: [] }, 'readonly')
  assert.deepEqual(builtins.map((s) => s.name), ['workbench_agents'])

  // P0-04: Cross-source steer blocked + queue source persisted + revoke A resumes B's valid queued task
  let steeredA = 0
  let abortedA = false
  acp.activeRuns.set(fullSess.id, {
    turnId: 'turn-dev-a',
    permissionMode: 'confirm_writes',
    sourceDeviceId: 'dev_a',
    sourceGrantEpoch: 1,
    cancelled: false,
    steerer: async () => {
      steeredA++
      return { status: 'accepted' }
    },
    abort: () => {
      abortedA = true
    },
  })
  const bQueued = await acp.sendPrompt({
    sessionId: fullSess.id,
    text: 'from device B',
    permissionMode: 'confirm_writes',
    sourceDeviceId: 'dev_b',
    sourceGrantEpoch: 1,
  })
  assert.equal(steeredA, 0, 'Device B must NOT steer Device A active run')
  assert.equal(bQueued.queued, true)
  // Verify persistence keeps sourceDeviceId/sourceGrantEpoch internally while client projection strips them
  store.saveNow()
  const reloadedStore = new DashboardStore(() => {})
  const reloadedSess = reloadedStore.getSession(fullSess.id)
  assert.equal(reloadedSess.queuedPrompts[0].sourceDeviceId, 'dev_b')
  assert.equal(reloadedSess.queuedPrompts[0].sourceGrantEpoch, 1)
  assert.equal(sanitizeSessionForClient(reloadedSess).queuedPrompts[0].sourceDeviceId, undefined)

  // Revoke Device A -> cancels A AND automatically dispatches B's valid queued prompt!
  grants.set('dev_a', { valid: false, grant: null, epoch: 2 })
  const revOut = acp.revokeSourceDevice('dev_a', null)
  assert.equal(revOut.cancelledRuns, 1)
  assert.equal(abortedA, true)
  await waitFor(() => executed.some((x) => x.sourceDeviceId === 'dev_b' && x.prompt === 'from device B'))

  // R4-01: Remote confirm_writes prompt omitting permissionMode on existing readonly session MUST NOT escalate persisted session
  const roSess = acp.createSession({ title: 'Strict RO', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'readonly' })
  await acp.sendPrompt({
    sessionId: roSess.id,
    text: 'first remote turn',
    permissionCeiling: 'confirm_writes',
    sourceDeviceId: 'dev_b',
    sourceGrantEpoch: 1,
  })
  assert.equal(store.getSession(roSess.id).permissionMode, 'readonly')
  assert.equal(executed[executed.length - 1].permissionMode, 'readonly')
  await acp.sendPrompt({
    sessionId: roSess.id,
    text: 'second remote turn',
    permissionCeiling: 'confirm_writes',
    sourceDeviceId: 'dev_b',
    sourceGrantEpoch: 1,
  })
  assert.equal(store.getSession(roSess.id).permissionMode, 'readonly')
  assert.equal(executed[executed.length - 1].permissionMode, 'readonly')

  // R4-03: Local explicit permission upgrade (readonly -> full) takes effect on the VERY FIRST turn
  await acp.sendPrompt({
    sessionId: roSess.id,
    text: 'local escalate to full',
    permissionMode: 'full',
  })
  assert.equal(store.getSession(roSess.id).permissionMode, 'full')
  assert.equal(executed[executed.length - 1].permissionMode, 'full')

  // P0-01/P0-04: Stale sourceGrantEpoch MUST be rejected instead of silently updated
  grants.set('dev_b', { valid: true, grant: 'confirm_writes', epoch: 2 })
  await assert.rejects(
    () =>
      acp.sendPrompt({
        sessionId: roSess.id,
        text: 'stale epoch prompt',
        permissionCeiling: 'confirm_writes',
        sourceDeviceId: 'dev_b',
        sourceGrantEpoch: 1,
      }),
    /授权已变更|GRANT_CHANGED/,
  )
  // R5-01: Queued remote readonly prompt (with wider device permissionCeiling='confirm_writes') MUST dequeue as 'readonly'
  // AND CLI spool context.json MUST ALSO record 'readonly' across readonly/confirm_writes/full persisted sessions!
  for (const persistedPerm of ['readonly', 'confirm_writes', 'full']) {
    const ctxSess = acp.createSession({ title: `Ctx ${persistedPerm}`, agentId: 'codex', modelId: 'deprecated-model', permissionMode: persistedPerm })
    acp.activeRuns.set(ctxSess.id, { turnId: `t_${persistedPerm}`, permissionMode: 'readonly', modelId: 'gpt-5', cancelled: false })
    const spoolDir = acp._ensureSessionSpoolDir(ctxSess, `t_${persistedPerm}`, 'readonly', 'gpt-5')
    assert.ok(spoolDir)
    const ctxJson = JSON.parse(readFileSync(join(spoolDir, 'context.json'), 'utf8'))
    assert.equal(ctxJson.permissionMode, 'readonly')
    assert.equal(ctxJson.modelId, 'gpt-5')
    acp.activeRuns.delete(ctxSess.id)
  }
  const qSess = acp.createSession({ title: 'Queue Clamp', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'full' })
  grants.set('dev_b', { valid: true, grant: 'confirm_writes', epoch: 2 })
  acp._dispatchQueuedPrompt(qSess.id, {
    id: 'q_ro_1',
    text: 'readonly queued task',
    agentId: 'codex',
    modelId: 'gpt-5',
    effort: null,
    permissionMode: 'readonly',
    permissionCeiling: 'confirm_writes',
    sourceDeviceId: 'dev_b',
    sourceGrantEpoch: 2,
    disallowConfigMutation: true,
    at: new Date().toISOString(),
  })
  await waitFor(() => executed.some((x) => x.prompt === 'readonly queued task'))
  assert.equal(executed.find((x) => x.prompt === 'readonly queued task')?.permissionMode, 'readonly')

  // R5-02: Readonly remote prompt on session with missing modelId preserves persisted modelId AND passes fallback modelId to _executeTurn
  const staleModelSess = acp.createSession({ title: 'Stale Model', agentId: 'codex', modelId: 'deprecated-model', permissionMode: 'full' })
  await acp.sendPrompt({
    sessionId: staleModelSess.id,
    text: 'readonly fallback model check',
    permissionCeiling: 'readonly',
    sourceDeviceId: 'dev_ro',
    sourceGrantEpoch: 1,
    disallowConfigMutation: true,
  })
  assert.equal(store.getSession(staleModelSess.id).modelId, 'deprecated-model')
  assert.equal(executed.find((x) => x.prompt === 'readonly fallback model check')?.modelId, 'gpt-5')

  // R5-03: Pre-launch grant epoch change during listAgents() leaves 0 residual userEntry and advances valid FIFO queue
  const r53Sess = acp.createSession({ title: 'R53 PreLaunch', agentId: 'codex', modelId: 'gpt-5', permissionMode: 'confirm_writes' })
  r53Sess.queuedPrompts = [
    {
      id: 'q_valid_after_r53',
      text: 'queued after epoch change',
      agentId: 'codex',
      modelId: 'gpt-5',
      effort: null,
      permissionMode: 'readonly',
      permissionCeiling: 'readonly',
      sourceDeviceId: 'dev_ro',
      sourceGrantEpoch: 1,
      disallowConfigMutation: true,
      at: new Date().toISOString(),
    },
  ]
  const origListAgents = acp.listAgents
  let flippedOnce = false
  acp.listAgents = async () => {
    if (!flippedOnce) {
      flippedOnce = true
      grants.set('dev_b', { valid: true, grant: 'confirm_writes', epoch: 3 })
    }
    return origListAgents()
  }
  await assert.rejects(
    () =>
      acp.sendPrompt({
        sessionId: r53Sess.id,
        text: 'rejected mid-launch',
        permissionCeiling: 'confirm_writes',
        sourceDeviceId: 'dev_b',
        sourceGrantEpoch: 2,
      }),
    /授权已变更|GRANT_CHANGED/,
  )
  acp.listAgents = origListAgents
  assert.equal(store.getSession(r53Sess.id).entries.some((e) => e.text === 'rejected mid-launch'), false)
  await waitFor(() => executed.some((x) => x.prompt === 'queued after epoch change'))

  // P1-N07: Stopping and immediately restarting autoUpdateLoop invalidates already-entered cycle (0 installs)
  let resumeCheck
  const checkGate = new Promise((r) => {
    resumeCheck = r
  })
  let autoInstallCalls = 0
  const mgrCycle = new AgentManager({ emitEvent: () => {}, skipAutoSchedule: false })
  mgrCycle.state.autoUpdateEnabled = true
  mgrCycle.state.agents.codex = { latestVersion: '9.9.9' }
  mgrCycle.checkUpdates = async () => {
    await checkGate
    return { checked: true }
  }
  mgrCycle.detectInstalledVersion = async () => '1.0.0'
  mgrCycle.installOrUpdateAgent = async () => {
    autoInstallCalls++
    return { ok: true }
  }
  const cyclePromise = mgrCycle.runAutoUpdateCycle(async () => ({
    agents: [{ id: 'codex', installed: true, binary: '/bin/codex', installSource: 'managed' }],
  }))
  mgrCycle.stopAutoUpdateLoop()
  mgrCycle.startAutoUpdateLoop(async () => ({ agents: [] }), { startupDelayMs: 60_000, pollIntervalMs: 60_000 })
  resumeCheck()
  await cyclePromise
  assert.equal(autoInstallCalls, 0)
  mgrCycle.dispose()
  await acp.dispose()

  // 4. P1-N04: Concurrent in-process createHeadlessDaemon on same dir -> strictly 1 wins, AND early init failure releases lock
  const [rFirst, rSecond] = await Promise.allSettled([
    createHeadlessDaemon({
    importAgentTools: false,
      homeRoot: daemonHome,
      hostName: 'conc-1',
      lanHost: '127.0.0.1',
      lanPort: 0,
      withRelay: false,
      advertiseLan: false,
      startRoutines: false,
      quiet: true,
    }),
    createHeadlessDaemon({
    importAgentTools: false,
      homeRoot: daemonHome,
      hostName: 'conc-2',
      lanHost: '127.0.0.1',
      lanPort: 0,
      withRelay: false,
      advertiseLan: false,
      startRoutines: false,
      quiet: true,
    }),
  ])
  const winners = [rFirst, rSecond].filter((r) => r.status === 'fulfilled')
  const losers = [rFirst, rSecond].filter((r) => r.status === 'rejected')
  assert.equal(winners.length, 1, 'exactly one concurrent daemon must acquire instance lock')
  assert.equal(losers.length, 1)
  await winners[0].value.dispose()

  // Early init failure (invalid relayPublicOrigin) MUST release lock so next start succeeds
  await assert.rejects(() =>
    createHeadlessDaemon({
    importAgentTools: false,
      homeRoot: daemonHome,
      hostName: 'bad-origin',
      lanHost: '127.0.0.1',
      lanPort: 0,
      withRelay: true,
      relayPublicOrigin: 'not-a-url',
      advertiseLan: false,
      startRoutines: false,
      quiet: true,
    }),
  )
  const recovered = await createHeadlessDaemon({
    importAgentTools: false,
    homeRoot: daemonHome,
    hostName: 'recovered-ok',
    lanHost: '127.0.0.1',
    lanPort: 0,
    withRelay: false,
    advertiseLan: false,
    startRoutines: false,
    quiet: true,
  })
  await recovered.dispose()

  // 5. P1-07: PeerMesh handles disk persistence failure during onRemoved without TypeError and stays fail-closed
  const peerMob = new MobileLink({
    dispatch: async () => ({ active: true }),
    subscribeEvents: () => () => {},
    homeDir: peerDir,
    hostName: 'p107-peer',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  await peerMob.init()
  const pm = new PeerMesh({
    homeDir: peerDir,
    ensureIdentity: () => peerMob.ensureIdentity(),
    localName: 'p107-peer',
  })
  const fakeHostId = 'abcdefghijklmnopqrstuvwxyz'
  pm.saved.set(fakeHostId, {
    hostId: fakeHostId,
    hostStatic: Buffer.alloc(32, 3).toString('base64url'),
    name: 'remote-node',
    platform: 'linux',
    arch: 'x64',
    version: '0.4.0',
    headless: true,
    grant: 'confirm_writes',
    addresses: [],
    relays: [],
    pairedAt: new Date().toISOString(),
    lastConnectedAt: null,
    revoked: false,
  })
  const conn = pm._mountConnection(pm.saved.get(fakeHostId), await peerMob.ensureIdentity())
  pm.mutatePeers = async () => {
    throw new Error('disk full')
  }
  await conn.onRemoved(fakeHostId)
  const snapAfterFail = pm.status().peers.find((p) => p.hostId === fakeHostId)
  assert.equal(snapAfterFail.revoked, true)
  assert.match(snapAfterFail.error || '', /disk full|写入失败/)
  assert.throws(() => pm.reconnectPeer(fakeHostId), /REVOKED|撤销/)
  await pm.dispose()
  peerMob.dispose()
})

test('互联体验升级：SealedBox/SAS、mDNS 解析、友好主机名、实时会话推送、单通道双向反向 RPC、带内双向互认与局域网发现', async (t) => {
  // 1. SealedBox + SAS symmetry & AAD / tamper rejection
  const kA = generateX25519()
  const kB = generateX25519()
  const sas1 = meshSasCode(kA.publicKey, kB.publicKey, 'nonce-xyz-123')
  const sas2 = meshSasCode(kB.publicKey, kA.publicKey, 'nonce-xyz-123')
  assert.match(sas1, /^\d{6}$/)
  assert.equal(sas1, sas2)
  const sealed = sealMeshPayload(kB.publicKey, { v: 1, hello: 'world', addresses: ['192.168.5.60:18642'] }, 'aad-ok')
  const opened = openMeshPayload(kB, sealed, 'aad-ok')
  assert.equal(opened.hello, 'world')
  assert.throws(() => openMeshPayload(kB, sealed, 'aad-wrong'))
  assert.throws(() => openMeshPayload(kA, sealed, 'aad-ok'))

  // 2. resolveFriendlyHostName rejects bare IP addresses
  assert.equal(resolveFriendlyHostName('HonestTai-Mac'), 'HonestTai-Mac')
  assert.notEqual(resolveFriendlyHostName('192.168.5.60'), '192.168.5.60')

  // 3. parseMdnsResponse parses PTR/SRV/TXT/A and ignores 198.18.* Fake-IP
  const encodeDnsName = (name) => {
    const parts = name.split('.').filter(Boolean)
    return Buffer.concat([...parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'utf8')])), Buffer.from([0])])
  }
  const makeRr = (name, type, ttl, rdata) => {
    const h = Buffer.alloc(10)
    h.writeUInt16BE(type, 0)
    h.writeUInt16BE(1, 2)
    h.writeUInt32BE(ttl, 4)
    h.writeUInt16BE(rdata.length, 8)
    return Buffer.concat([encodeDnsName(name), h, rdata])
  }
  const fakeHostId = 'a'.repeat(26)
  const fullSvc = `MacBook._hsocial._tcp.local`
  const targetHost = `macbook.local`
  const txtParts = ['id=' + fakeHostId, 'p=darwin', 'a=arm64'].map((s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s, 'utf8')]))
  const srvRdata = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x48, 0xd2]), encodeDnsName(targetHost)]) // port 18642
  const hdr = Buffer.alloc(12)
  hdr.writeUInt16BE(0x8400, 2)
  hdr.writeUInt16BE(5, 6)
  const mdnsPkt = Buffer.concat([
    hdr,
    makeRr('_hsocial._tcp.local', 12, 120, encodeDnsName(fullSvc)),
    makeRr(fullSvc, 33, 120, srvRdata),
    makeRr(fullSvc, 16, 120, Buffer.concat(txtParts)),
    makeRr(targetHost, 1, 120, Buffer.from([198, 18, 0, 1])), // Fake-IP -> must be filtered!
    makeRr(targetHost, 1, 120, Buffer.from([192, 168, 5, 60])),
  ])
  const parsedMdns = parseMdnsResponse(mdnsPkt)
  assert.equal(parsedMdns.length, 1)
  assert.equal(parsedMdns[0].hostId, fakeHostId)
  assert.equal(parsedMdns[0].port, 18642)
  assert.equal(parsedMdns[0].platform, 'darwin')
  assert.deepEqual(parsedMdns[0].ips, ['192.168.5.60'])

  // 4. AcpHost.createSession immediately emits acp:session & deleteSession emits acp:session:deleted
  const acpHome = mkdtempSync(join(tmpdir(), 'hsocial-acp-emit-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = acpHome
  const emitted = []
  try {
    const ds = new DashboardStore((ev) => emitted.push(ev))
    const host = new AcpHost({ store: ds, emitEvent: (ev) => emitted.push(ev) })
    const s = host.createSession({ title: '来自 Windows 的远程指令', agentId: 'codex' })
    assert.ok(emitted.some((e) => e.channel === 'acp:session' && e.sessionId === s.id && e.session?.title === '来自 Windows 的远程指令'))
    assert.equal(host.deleteSession(s.id), true)
    assert.ok(emitted.some((e) => e.channel === 'acp:session:deleted' && e.sessionId === s.id))
    await host.dispose()
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    rmSync(acpHome, { recursive: true, force: true })
  }

  // 5. In-band bidirectional reciprocation + symmetric reverse-RPC over a SINGLE Noise channel (asymmetric firewall scenario!)
  const winDir = mkdtempSync(join(tmpdir(), 'hsocial-asym-win-'))
  const macDir = mkdtempSync(join(tmpdir(), 'hsocial-asym-mac-'))
  const macEvents = []
  let winLink, winMesh, macLink, macMesh
  t.after(async () => {
    await winMesh?.dispose()
    await macMesh?.dispose()
    winLink?.dispose()
    macLink?.dispose()
    rmSync(winDir, { recursive: true, force: true })
    rmSync(macDir, { recursive: true, force: true })
  })

  const winSessions = [{ id: 'win-s1', title: 'Windows 本地会话', agentId: 'codex', modelId: 'gpt', permissionMode: 'confirm_writes', updatedAt: new Date().toISOString(), entries: [] }]
  const winEventSinks = new Set()
  winLink = new MobileLink({
    dispatch: async (method, params) => {
      if (method === 'acp.createSession') {
        const s = { id: 'win-remote-1', title: params.title, agentId: 'codex', modelId: '', permissionMode: 'confirm_writes', updatedAt: new Date().toISOString(), entries: [] }
        winSessions.unshift(s)
        return { session: s }
      }
      return { ok: true, method }
    },
    readSessionsSnapshot: async () => ({ sessions: winSessions, activeSessionIds: [] }),
    subscribeEvents: (sink) => { winEventSinks.add(sink); return () => winEventSinks.delete(sink) },
    getPeerInfo: async () => ({
      agents: [{ id: 'codex', name: 'Codex', modelCount: 3 }],
      activeSessionCount: 0,
      sessionCount: winSessions.length,
      routineCount: 2,
      enabledRoutineCount: 1,
      accounts: { total: 2, healthy: 2, attention: 0, platforms: [{ id: 'xhs', count: 1, healthy: 1 }] },
      dashboard: { datasetCount: 4, totalCollectedItems: 88, hotPlatformCount: 3, recentDatasets: [] },
      license: { tier: 'team', planLabel: '永久卡', maxSeats: 20, usedSeats: 2 },
    }),
    homeDir: winDir,
    hostName: 'HonestTai-Win',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  winMesh = new PeerMesh({
    homeDir: winDir,
    ensureIdentity: () => winLink.ensureIdentity(),
    localName: 'HonestTai-Win',
    // Simulate Windows inbound port being UNREACHABLE (empty addresses & relays) — Mac MUST use the reverse tunnel!
    getLocalRoutes: () => ({ name: 'HonestTai-Win', version: '0.4.0', headless: false, addresses: [], relays: [] }),
    onReverseRequest: (args) => winLink.handleExternalPeerRpc(args),
    authorizeInboundPeer: (args) => winLink.authorizePeerDevice(args),
    isInboundPeerAuthorized: (pub) => winLink.isInboundPeerAuthorized(pub),
    getInboundPeer: (hid, devId) => winLink.getOpenInboundPeer(hid, devId),
    callInboundPeer: (hid, m, p, tm, devId) => winLink.callInboundPeer(hid, m, p, tm, devId),
    nextEventSeq: () => winLink.nextEventSeq(),
    getStreamEpoch: () => winLink.getStreamEpoch(),
  })
  winEventSinks.add((ev) => winMesh.forwardReverseEvent(ev))

  macLink = new MobileLink({
    dispatch: async (method) => ({ ok: true, host: 'mac', method }),
    readSessionsSnapshot: async () => ({ sessions: [], activeSessionIds: [] }),
    subscribeEvents: () => () => {},
    getPeerInfo: async () => ({
      agents: [{ id: 'claude-code', name: 'Claude Code', modelCount: 2 }],
      activeSessionCount: 1,
      sessionCount: 3,
      routineCount: 0,
      enabledRoutineCount: 0,
      accounts: { total: 1, healthy: 1, attention: 0, platforms: [{ id: 'x', count: 1, healthy: 1 }] },
      dashboard: { datasetCount: 5, totalCollectedItems: 120, hotPlatformCount: 2, recentDatasets: [] },
      license: { tier: 'team', planLabel: '永久卡', maxSeats: 20, usedSeats: 2 },
    }),
    onReciprocalPeerReady: (hostSpec) => { void macMesh.addAuthorizedPeer(hostSpec) },
    onInboundPeerChange: (hid, online, devId) => macMesh.notifyInboundPeerChange(hid, online, devId),
    onReversePeerEvent: (ev, hid, devId) => {
      if (macMesh.matchesSavedPeerIdentity(hid, devId)) macEvents.push({ hostId: hid, ev })
    },
    homeDir: macDir,
    hostName: 'HonestTai-Mac',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  macMesh = new PeerMesh({
    homeDir: macDir,
    ensureIdentity: () => macLink.ensureIdentity(),
    localName: 'HonestTai-Mac',
    getLocalRoutes: () => ({ name: 'HonestTai-Mac', version: '0.4.0', headless: false, addresses: macLink.currentLanAddresses(), relays: [] }),
    onReverseRequest: (args) => macLink.handleExternalPeerRpc(args),
    authorizeInboundPeer: (args) => macLink.authorizePeerDevice(args),
    isInboundPeerAuthorized: (pub) => macLink.isInboundPeerAuthorized(pub),
    getInboundPeer: (hid, devId) => macLink.getOpenInboundPeer(hid, devId),
    callInboundPeer: (hid, m, p, tm, devId) => macLink.callInboundPeer(hid, m, p, tm, devId),
    nextEventSeq: () => macLink.nextEventSeq(),
    getStreamEpoch: () => macLink.getStreamEpoch(),
  })

  await macLink.init({ autoStart: false })
  await macLink.setEnabled({ enabled: true, relayUrl: '' })
  await macMesh.init()
  await winLink.init({ autoStart: false })
  await winLink.setEnabled({ enabled: true, relayUrl: '' })
  await winMesh.init()

  // Windows pairs to Mac with explicit bidirectional: true -> Mac approves with bidirectional: true
  const macPair = macLink.createPairing()
  await winMesh.pairWithLink(macPair.link, { bidirectional: true })
  const macReq = await waitFor(() => macLink.status().requests[0])
  assert.equal(macReq.canReciprocate, true)
  await macLink.approvePairing({ requestId: macReq.requestId, approve: true, grant: 'full', bidirectional: true })

  // Windows sees Mac online with rich telemetry (system, accounts, dashboard, license)!
  const winSeesMac = await waitFor(() => {
    const p = winMesh.status().peers.find((x) => x.hostId === macLink.identity.hostId)
    return p && p.online && p.accounts && p.system ? p : null
  })
  assert.equal(winSeesMac.name, 'HonestTai-Mac')
  assert.equal(winSeesMac.accounts.total, 1)
  assert.equal(winSeesMac.dashboard.datasetCount, 5)
  assert.equal(macLink.status().recentInboundEvents.some((e) => e.stage === 'open'), true)

  // Mac AUTOMATICALLY reciprocated Windows AND shows Windows online viaReverseTunnel EVEN THOUGH Windows has zero inbound addresses!
  const macSeesWin = await waitFor(() => {
    const p = macMesh.status().peers.find((x) => x.hostId === winLink.identity.hostId)
    return p && p.online && p.viaReverseTunnel && p.accounts ? p : null
  })
  assert.equal(macSeesWin.name, 'HonestTai-Win')
  assert.equal(macSeesWin.viaReverseTunnel, true)
  assert.equal(macSeesWin.accounts.total, 2)

  // Mac calls Windows RPCs over the single reverse Noise tunnel (including streamEpoch)!
  const remoteWinSessions = await macMesh.callPeer(winLink.identity.hostId, 'mobile.sessions', {})
  assert.equal(remoteWinSessions.sessions.length, 1)
  assert.equal(remoteWinSessions.sessions[0].title, 'Windows 本地会话')
  assert.equal(remoteWinSessions.epoch, winLink.getStreamEpoch())

  // Windows pushes a live acp:session event -> Mac receives it over the reverse tunnel!
  for (const sink of winEventSinks) {
    sink({ channel: 'acp:session', sessionId: 'win-s1', running: true, session: winSessions[0] })
  }
  await waitFor(() => macEvents.some((x) => x.hostId === winLink.identity.hostId && x.ev?.channel === 'acp:session:digest'))

  // setHostName updates hostName & rejects bare IP
  await assert.rejects(() => macLink.setHostName('192.168.5.60'), /IP/)
  await macLink.setHostName('MyStudioMac')
  assert.equal(macLink.status().hostName, 'MyStudioMac')

  // 6. MeshDiscovery pure LAN-only discovery (cloud CDK invite removed in open-source build)
  const discADir = mkdtempSync(join(tmpdir(), 'hsocial-disc-a-'))
  const linkA = new MobileLink({ dispatch: async () => ({ ok: true }), subscribeEvents: () => () => {}, homeDir: discADir, hostName: 'Node-Alpha', lanHost: '127.0.0.1', lanPort: 0, advertiseLan: false })
  const meshA = new PeerMesh({ homeDir: discADir, ensureIdentity: () => linkA.ensureIdentity(), localName: 'Node-Alpha' })
  const discA = new MeshDiscovery({ mobileLink: linkA, peerMesh: meshA, enableLanBrowser: false })
  t.after(async () => {
    discA.dispose()
    await meshA.dispose()
    linkA.dispose()
    rmSync(discADir, { recursive: true, force: true })
  })

  await linkA.init({ autoStart: false }); await linkA.setEnabled({ enabled: true, relayUrl: '' }); await meshA.init()
  await discA.syncNow({ scanLan: false })
  discA._onLanServicesUpdated([{ hostId: 'b'.repeat(26), name: 'Node-Beta', platform: 'darwin', arch: 'arm64', addresses: ['192.168.1.9:18642'] }])
  assert.deepEqual(discA.status().sameCardPeers, [])
  assert.equal(discA.status().lanOnlyPeers.length, 1)
  assert.equal(discA.status().lanOnlyPeers[0].name, 'Node-Beta')
  await assert.rejects(() => discA.sendInvite({ toHostId: 'b'.repeat(26), grant: 'full' }), { code: 'UNSUPPORTED' })
})

test('Audit Round 1 Closure: P0-01/02/03 + P1-02/03/06/07/09/10/12 + P2-07/08/09 全量安全与并发回归', async (t) => {
  const dirWin = mkdtempSync(join(tmpdir(), 'hsocial-r1-win-'))
  const dirMac = mkdtempSync(join(tmpdir(), 'hsocial-r1-mac-'))
  const dirDiscA = mkdtempSync(join(tmpdir(), 'hsocial-r1-da-'))
  const dirDiscB = mkdtempSync(join(tmpdir(), 'hsocial-r1-db-'))
  const dirRelayEnv = mkdtempSync(join(tmpdir(), 'hsocial-r1-renv-'))
  let winLink, winMesh, macLink, macMesh, linkA, meshA, discA, linkB, meshB, discB, envLink

  t.after(async () => {
    discA?.dispose(); discB?.dispose()
    if (winMesh) await winMesh.dispose()
    if (macMesh) await macMesh.dispose()
    if (meshA) await meshA.dispose()
    if (meshB) await meshB.dispose()
    winLink?.dispose(); macLink?.dispose(); linkA?.dispose(); linkB?.dispose(); envLink?.dispose()
    for (const d of [dirWin, dirMac, dirDiscA, dirDiscB, dirRelayEnv]) {
      try { rmSync(d, { recursive: true, force: true }) } catch {}
    }
  })

  // 1. P1-09: Fresh MobileLink with #key= in defaultRelay MUST NEVER expose #key= in status() or advertisedRelays()
  const secretKey = generateRelayAccessKey()
  envLink = new MobileLink({
    dispatch: async () => ({ ok: true }),
    subscribeEvents: () => () => {},
    homeDir: dirRelayEnv,
    hostName: 'RelayEnvHost',
    defaultRelay: `https://relay.example.com#key=${secretKey}`,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  assert.equal(envLink.status().relayUrl, 'https://relay.example.com')
  assert.ok(!envLink.status().relayUrl.includes(secretKey))
  assert.deepEqual(envLink.advertisedRelays(), ['https://relay.example.com'])
  assert.equal(envLink.status().relayHasKey, true)

  // 2. P2-07: Truncated mDNS response rejected cleanly (returns null, zero partial corruption)
  const truncatedMdns = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0, 7, 95, 104, 115])
  assert.equal(parseMdnsResponse(truncatedMdns), null)

  // 3. P2-09: summarizeDashboardForPeer uses stats.hotPlatformCount & strips personal queryHint from dataset titles
  const peerDash = summarizeDashboardForPeer({
    stats: { datasetCount: 1, totalCollectedItems: 42, hotPlatformCount: 4 },
    hotSnapshots: { xhs: {}, dy: {}, wb: {}, zh: {} },
    datasets: [
      {
        id: 'ds_1',
        title: '小红书内容搜索 · 老板的私人手机号秘密词',
        operationLabel: '小红书内容搜索',
        queryHint: '老板的私人手机号秘密词',
        platformId: 'xhs',
        resource: 'search',
        action: 'notes',
        count: 42,
        createdAt: '2026-12-20T00:00:00Z',
      },
    ],
  })
  assert.equal(peerDash.hotPlatformCount, 4)
  assert.equal(peerDash.recentDatasets[0].title, '小红书内容搜索')
  assert.ok(!peerDash.recentDatasets[0].title.includes('私人'))

  // 4. P0-01 + P0-02 + P1-06 + P1-07 + P1-10 + P1-12 + P2-08: Reverse revocation, explicit consent, digest pending[], delete seq, grant downgrade
  const macEvents = []
  const grantChanges = []
  winLink = new MobileLink({
    dispatch: async () => ({ ok: true }),
    subscribeEvents: () => () => {},
    onDeviceGrantChanged: (devId, nextGrant, epoch) => grantChanges.push({ devId, nextGrant, epoch }),
    onInboundDeviceRevoked: (devId) => winMesh?.clearReverseSubscriptionForDevice?.(devId),
    homeDir: dirWin,
    hostName: 'Win-R1',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  winMesh = new PeerMesh({
    homeDir: dirWin,
    ensureIdentity: () => winLink.ensureIdentity(),
    localName: 'Win-R1',
    getLocalRoutes: () => ({ name: 'Win-R1', version: '0.4.0', headless: false, addresses: [], relays: [] }),
    onReverseRequest: (args) => winLink.handleExternalPeerRpc(args),
    authorizeInboundPeer: (args) => winLink.authorizePeerDevice(args),
    isInboundPeerAuthorized: (pub) => winLink.isInboundPeerAuthorized(pub),
    getInboundPeer: (hid, devId) => winLink.getOpenInboundPeer(hid, devId),
    callInboundPeer: (hid, m, p, tm, devId) => winLink.callInboundPeer(hid, m, p, tm, devId),
    nextEventSeq: () => winLink.nextEventSeq(),
    getStreamEpoch: () => winLink.getStreamEpoch(),
  })
  macLink = new MobileLink({
    dispatch: async () => ({ ok: true }),
    subscribeEvents: () => () => {},
    onReciprocalPeerReady: (spec) => { void macMesh.addAuthorizedPeer(spec) },
    onInboundPeerChange: (hid, online, devId) => macMesh.notifyInboundPeerChange(hid, online, devId),
    onReversePeerEvent: (ev, hid, devId) => {
      if (macMesh.matchesSavedPeerIdentity(hid, devId)) macEvents.push({ hostId: hid, ev })
    },
    homeDir: dirMac,
    hostName: 'Mac-R1',
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
  })
  macMesh = new PeerMesh({
    homeDir: dirMac,
    ensureIdentity: () => macLink.ensureIdentity(),
    localName: 'Mac-R1',
    getLocalRoutes: () => ({ name: 'Mac-R1', version: '0.4.0', headless: false, addresses: macLink.currentLanAddresses(), relays: [] }),
    onReverseRequest: (args) => macLink.handleExternalPeerRpc(args),
    authorizeInboundPeer: (args) => macLink.authorizePeerDevice(args),
    isInboundPeerAuthorized: (pub) => macLink.isInboundPeerAuthorized(pub),
    getInboundPeer: (hid, devId) => macLink.getOpenInboundPeer(hid, devId),
    callInboundPeer: (hid, m, p, tm, devId) => macLink.callInboundPeer(hid, m, p, tm, devId),
    nextEventSeq: () => macLink.nextEventSeq(),
    getStreamEpoch: () => macLink.getStreamEpoch(),
  })
  await macLink.init({ autoStart: false }); await macLink.setEnabled({ enabled: true, relayUrl: '' }); await macMesh.init()
  await winLink.init({ autoStart: false }); await winLink.setEnabled({ enabled: true, relayUrl: '' }); await winMesh.init()

  // P0-02 part A: Default pairWithLink(link) without options MUST be one-way and MUST NOT create inbound authorization on Win!
  const p1 = macLink.createPairing()
  await winMesh.pairWithLink(p1.link)
  const req1 = await waitFor(() => macLink.status().requests[0])
  assert.equal(req1.canReciprocate, false)
  await macLink.approvePairing({ requestId: req1.requestId, approve: true, grant: 'full', bidirectional: true })
  await waitFor(() => winMesh.status().peers.find((p) => p.hostId === macLink.identity.hostId && p.online))
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(winLink.status().devices.length, 0)
  // P2-08: recentInboundEvents exposes { at, transport, remote, stage, detail }
  const evDiag = macLink.status().recentInboundEvents.find((e) => e.stage === 'open')
  assert.ok(evDiag && evDiag.transport === 'lan' && typeof evDiag.detail === 'string' && evDiag.detail.length > 0)

  // P0-02 part B: Bidirectional pairing with explicit local ceiling 'readonly' -> re-pairing preserves 'readonly'!
  const p2 = macLink.createPairing()
  await winMesh.pairWithLink(p2.link, { bidirectional: true, reciprocalGrant: 'readonly' })
  const req2 = await waitFor(() => macLink.status().requests[0])
  assert.equal(req2.canReciprocate, true)
  await macLink.approvePairing({ requestId: req2.requestId, approve: true, grant: 'full', bidirectional: true })
  const macInboundOnWin = await waitFor(() => winLink.status().devices.find((d) => d.hostId === macLink.identity.hostId))
  assert.equal(macInboundOnWin.grant, 'readonly')
  await waitFor(() => macMesh.status().peers.find((p) => p.hostId === winLink.identity.hostId && p.online))

  // P1-06: Wrong deviceId is rejected by matchesSavedPeerIdentity & getOpenInboundPeer
  assert.equal(macMesh.matchesSavedPeerIdentity(winLink.identity.hostId, 'deadbeefdeadbeefdeadbeefdeadbeef'), false)
  assert.equal(macLink.getOpenInboundPeer(winLink.identity.hostId, 'deadbeefdeadbeefdeadbeefdeadbeef'), null)

  // P1-10: Reverse acp:session with pending permission emits digestSession payload (pending[], tone='waiting', seq)
  macEvents.length = 0
  winMesh.forwardReverseEvent({
    channel: 'acp:session',
    sessionId: 's-perm',
    running: true,
    session: {
      id: 's-perm',
      title: '审批测试',
      agentId: 'codex',
      modelId: 'gpt',
      permissionMode: 'confirm_writes',
      updatedAt: new Date().toISOString(),
      entries: [{ kind: 'permission', id: 'perm-1', status: 'pending', command: 'publish post', at: Date.now() }],
    },
  })
  const digestEv = await waitFor(() => macEvents.find((x) => x.ev?.channel === 'acp:session:digest' && x.ev.session?.id === 's-perm'))
  assert.equal(digestEv.ev.session.tone, 'waiting')
  assert.equal(digestEv.ev.session.pending.length, 1)
  assert.equal(digestEv.ev.session.pending[0].id, 'perm-1')
  assert.ok(Number.isInteger(digestEv.ev.seq) && digestEv.ev.seq > 0)

  // P1-12: Reverse acp:session:deleted carries seq and clears timers
  winMesh.forwardReverseEvent({ channel: 'acp:session:deleted', sessionId: 's-perm' })
  const delEv = await waitFor(() => macEvents.find((x) => x.ev?.channel === 'acp:session:deleted' && x.ev.sessionId === 's-perm'))
  assert.ok(Number.isInteger(delEv.ev.seq) && delEv.ev.seq > digestEv.ev.seq)

  // P1-07: authorizePeerDevice grant change advances epoch & invokes onDeviceGrantChanged
  const macPubB64 = Buffer.from(macLink.identity.staticKey.publicKey).toString('base64url')
  grantChanges.length = 0
  await winLink.authorizePeerDevice({ staticKey: macPubB64, name: 'Mac-R1', platform: 'darwin', grant: 'full', hostId: macLink.identity.hostId })
  assert.equal(grantChanges.length, 1)
  assert.equal(grantChanges[0].nextGrant, 'full')
  await winLink.authorizePeerDevice({ staticKey: macPubB64, name: 'Mac-R1', platform: 'darwin', grant: 'readonly', hostId: macLink.identity.hostId })
  assert.equal(grantChanges.length, 2)
  assert.equal(grantChanges[1].nextGrant, 'readonly')

  // P0-01 + Off-state gate: turning MobileLink OFF immediately blocks reverse RPC and reverse events!
  await winLink.setEnabled({ enabled: false })
  assert.equal(winLink.isInboundPeerAuthorized(macPubB64), false)
  await assert.rejects(
    () => winLink.handleExternalPeerRpc({ remoteStaticKey: macPubB64, method: 'mobile.sessions' }),
    /OFFLINE|已关闭/,
  )
  macEvents.length = 0
  winMesh.forwardReverseEvent({
    channel: 'acp:session',
    sessionId: 's-while-off',
    running: true,
    session: { id: 's-while-off', title: 'Hidden', agentId: 'codex', updatedAt: new Date().toISOString(), entries: [] },
  })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(macEvents.length, 0)
  await winLink.setEnabled({ enabled: true, relayUrl: '' })

  // P0-01: Revoking inbound Mac device on Win IMMEDIATELY stops reverse event forwarding on still-open outbound Win->Mac connection!
  await macMesh.subscribeSession(winLink.identity.hostId, 's-after-revoke')
  await winLink.revokeDevice(macInboundOnWin.deviceId)
  macEvents.length = 0
  winMesh.forwardReverseEvent({
    channel: 'acp:session',
    sessionId: 's-after-revoke',
    running: true,
    session: { id: 's-after-revoke', title: 'Secret', agentId: 'codex', updatedAt: new Date().toISOString(), entries: [] },
  })
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(macEvents.length, 0)

  // 5. P0-03 / P1-06 + P1-03: addAuthorizedPeer rejects conflicting hostStatic & LAN MeshDiscovery stop clears state
  linkA = new MobileLink({ dispatch: async () => ({ ok: true }), subscribeEvents: () => () => {}, homeDir: dirDiscA, hostName: 'Disc-A', lanHost: '127.0.0.1', lanPort: 0, advertiseLan: false })
  linkB = new MobileLink({ dispatch: async () => ({ ok: true }), subscribeEvents: () => () => {}, homeDir: dirDiscB, hostName: 'Disc-B', lanHost: '127.0.0.1', lanPort: 0, advertiseLan: false })
  meshA = new PeerMesh({ homeDir: dirDiscA, ensureIdentity: () => linkA.ensureIdentity(), localName: 'Disc-A' })
  meshB = new PeerMesh({ homeDir: dirDiscB, ensureIdentity: () => linkB.ensureIdentity(), localName: 'Disc-B' })
  discA = new MeshDiscovery({ mobileLink: linkA, peerMesh: meshA, enableLanBrowser: false })
  discB = new MeshDiscovery({ mobileLink: linkB, peerMesh: meshB, enableLanBrowser: false })
  await linkA.init({ autoStart: false }); await linkA.setEnabled({ enabled: true, relayUrl: '' }); await meshA.init()
  await linkB.init({ autoStart: false }); await linkB.setEnabled({ enabled: true, relayUrl: '' }); await meshB.init()

  const otherKey = generateX25519()
  await meshB.addAuthorizedPeer({ hostId: linkA.identity.hostId, hostStatic: Buffer.from(linkA.identity.staticKey.publicKey).toString('base64url') })
  await assert.rejects(
    () => meshB.addAuthorizedPeer({ hostId: linkA.identity.hostId, hostStatic: Buffer.from(otherKey.publicKey).toString('base64url') }),
    /HOST_KEY_CONFLICT|已绑定其他静态公钥/,
  )
  await meshB.removePeer(linkA.identity.hostId)

  await discA.syncNow({ scanLan: false })
  discA._onLanServicesUpdated([{ hostId: linkB.identity.hostId, name: 'Disc-B', platform: 'darwin', arch: 'arm64', addresses: ['192.168.1.10:18642'] }])
  assert.equal(discA.status().lanOnlyPeers.length, 1)
  discA.stop()
  assert.equal(discA.status().lanOnlyPeers.length, 0)
  assert.equal(discA.status().sameCardPeers.length, 0)
  assert.equal(discA.active, false)
})
