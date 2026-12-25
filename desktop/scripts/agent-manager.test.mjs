import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpHost, resolveBinary } from '../bridge/acp-host.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import {
  AGENT_LIFECYCLE_CATALOG,
  AgentManager,
  compareSemver,
  managedAgentDir,
  mapInstallErrorToPublicMessage,
  parseSemver,
  probeBinaryVersion,
  readManagedAgentPackageVersion,
  readManagedBinaryVersion,
  resolveAntigravityPlatform,
  resolveManagedAgentBinary,
} from '../bridge/agent-manager.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(HERE, '..')

function createFakeManagedInstall(agentId, npmPackage, binaryName, version) {
  const dir = managedAgentDir(agentId)
  const binDir = join(dir, 'node_modules', '.bin')
  const pkgDir = join(dir, 'node_modules', ...npmPackage.split('/'))
  mkdirSync(binDir, { recursive: true })
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: npmPackage, version }), 'utf8')
  const binPath = join(binDir, process.platform === 'win32' ? `${binaryName}.cmd` : binaryName)
  writeFileSync(binPath, process.platform === 'win32' ? '@echo off\r\necho ' + version + '\r\n' : `#!/bin/sh\necho ${version}\n`, {
    encoding: 'utf8',
    mode: 0o755,
  })
  return binPath
}

test('SemVer parsing, comparison, and public error sanitization', () => {
  assert.equal(parseSemver('v0.104.2')?.raw, '0.104.2')
  assert.equal(parseSemver('codex-cli 1.2.3-beta.2')?.raw, '1.2.3-beta.2')
  assert.equal(parseSemver('invalid'), null)
  assert.equal(parseSemver('01.2.3'), null, '带前导零的非法 SemVer 必须拒绝')
  assert.equal(parseSemver('1.02.3'), null)
  assert.equal(parseSemver('1.2.03'), null)
  assert.equal(parseSemver('1.2.3.4'), null)
  assert.equal(parseSemver('1.2.3+'), null, '残缺构建元数据 1.2.3+ 必须拒绝')
  assert.equal(parseSemver('1.2.3+foo..bar'), null, '非法空段构建元数据 1.2.3+foo..bar 必须拒绝')
  assert.equal(parseSemver('1.2.3+build.1')?.raw, '1.2.3')
  assert.ok(compareSemver('1.2.3-rc-2', '1.2.3-rc-1') > 0, '含多连字符的预发布标识必须完整比较')

  assert.ok(compareSemver('1.2.0', '1.1.9') > 0)
  assert.ok(compareSemver('1.2.0', '1.2.0-rc.1') > 0)
  assert.ok(compareSemver('1.2.0-beta.2', '1.2.0-beta.1') > 0)
  assert.equal(compareSemver('1.2.0', '1.2.0'), 0)

  const errMsg = mapInstallErrorToPublicMessage(
    { message: 'npm ERR! ETIMEDOUT at C:\\secret\\node_modules\\@openai\\codex --prefix foo', stderr: 'stack: /Users/me/secret' },
    { agentName: 'Codex', action: 'install' },
  )
  assert.ok(errMsg.includes('网络') && !errMsg.includes('secret') && !errMsg.includes('--prefix') && !errMsg.includes('node_modules'))
})

test('AgentManager: isolated install, single-flight lock, busy guard, cancellation, and managed binary resolution', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-agm-1-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempHome
  const events = []
  let busyAgent = null
  let updatedHookCalls = 0
  let releaseSlowInstall = null

  try {
    const manager = new AgentManager({
      emitEvent: (ev) => events.push(ev),
      skipAutoSchedule: true,
      isAgentBusy: (id) => busyAgent === id,
      onAgentUpdated: async () => {
        updatedHookCalls += 1
      },
      fetchLatestVersionFn: async (pkg) => (pkg === '@openai/codex' ? '0.120.0' : '1.0.0'),
      runNpmInstallFn: async ({ spec, signal, onPhase }) => {
        onPhase('downloading', 35, `正在下载 ${spec.name}`)
        if (spec.id === 'gemini') {
          await new Promise((resolvePromise, rejectPromise) => {
            releaseSlowInstall = resolvePromise
            signal.addEventListener('abort', () => rejectPromise(Object.assign(new Error('ABORTED'), { code: 'ABORTED' })), { once: true })
          })
          return
        }
        onPhase('installing', 70, `正在安装 ${spec.name}`)
        createFakeManagedInstall(spec.id, spec.npmPackage, spec.binaryNames[0], '0.120.0')
      },
    })

    // 1. Strict allowlist rejects unknown agents
    await assert.rejects(() => manager.installOrUpdateAgent('evil-pkg;rm -rf /'), (err) => err?.code === 'USAGE')

    // 2. Managed install creates binary inside isolated ~/.hsocial/agents/managed/codex & reads version
    const installRes = await manager.installOrUpdateAgent('codex', { action: 'install', trigger: 'manual' })
    assert.equal(installRes.ok, true)
    assert.equal(installRes.installedVersion, '0.120.0')
    assert.equal(updatedHookCalls, 1)
    const managedBin = resolveManagedAgentBinary('codex')
    assert.ok(managedBin && managedBin.includes(join('agents', 'managed', 'codex')))
    assert.equal(readManagedAgentPackageVersion('codex'), '0.120.0')
    assert.ok(events.some((e) => e.channel === 'agent:lifecycle' && e.reason === 'job_completed' && e.agentId === 'codex'))

    // 3. Busy agent rejects manual update & silently defers auto update
    busyAgent = 'codex'
    await assert.rejects(() => manager.installOrUpdateAgent('codex', { action: 'update', trigger: 'manual' }), (err) => err?.code === 'AGENT_BUSY')
    const autoDeferred = await manager.installOrUpdateAgent('codex', { action: 'update', trigger: 'auto' })
    assert.equal(autoDeferred.ok, false)
    assert.equal(autoDeferred.deferred, true)
    assert.equal(autoDeferred.reason, 'busy')
    busyAgent = null

    // 4. Single-flight lock rejects duplicate concurrent install & cancelJob aborts cleanly
    const slowProm = manager.installOrUpdateAgent('gemini', { action: 'install', trigger: 'manual' })
    await new Promise((r) => setTimeout(r, 15))
    await assert.rejects(() => manager.installOrUpdateAgent('gemini', { action: 'install', trigger: 'manual' }), (err) => err?.code === 'AGENT_JOB_IN_PROGRESS')
    const cancelRes = manager.cancelJob('gemini')
    assert.equal(cancelRes.cancelled, true)
    await assert.rejects(() => slowProm, (err) => err?.code === 'AGENT_JOB_CANCELLED')
    assert.ok(events.some((e) => e.channel === 'agent:lifecycle' && e.reason === 'job_cancelled' && e.agentId === 'gemini'))

    manager.dispose()
  } finally {
    releaseSlowInstall?.()
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})

test('AgentManager: background auto-update upgrades idle outdated agents, skips failed release, respects toggle & persists onboarding', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-agm-2-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempHome
  const events = []
  let failQwen = false
  let qwenAttempts = 0

  try {
    const codexBin = createFakeManagedInstall('codex', '@openai/codex', 'codex', '0.100.0')
    const qwenBin = createFakeManagedInstall('qwen', '@qwen-code/qwen-code', 'qwen', '0.1.0')

    const manager = new AgentManager({
      emitEvent: (ev) => events.push(ev),
      skipAutoSchedule: true,
      fetchLatestVersionFn: async (pkg) => {
        if (pkg === '@openai/codex') return '0.108.0'
        if (pkg === '@qwen-code/qwen-code') return '0.2.0'
        return null
      },
      runNpmInstallFn: async ({ spec }) => {
        if (spec.id === 'qwen') {
          qwenAttempts += 1
          if (failQwen) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })
        }
        createFakeManagedInstall(spec.id, spec.npmPackage, spec.binaryNames[0], spec.id === 'codex' ? '0.108.0' : '0.2.0')
      },
    })

    const fakeCatalog = async () => ({
      agents: [
        { id: 'codex', installed: true, binary: codexBin, installSource: 'managed' },
        { id: 'qwen', installed: true, binary: qwenBin, installSource: 'managed' },
      ],
    })

    // 1. Auto-update disabled -> checks version only, does NOT auto-install
    manager.updateSettings({ autoUpdateEnabled: false, checkIntervalHours: 6 })
    const disabledCycle = await manager.runAutoUpdateCycle(fakeCatalog)
    assert.equal(disabledCycle.checked, true)
    assert.equal(disabledCycle.updated.length, 0)
    const enrichedBefore = await manager.enrichAgentInfo({ id: 'codex', installed: true }, { binary: codexBin, installSource: 'managed' })
    assert.equal(enrichedBefore.installedVersion, '0.100.0')
    assert.equal(enrichedBefore.latestVersion, '0.108.0')
    assert.equal(enrichedBefore.updateAvailable, true)

    // 2. Enable auto-update -> upgrades codex, records failed qwen release so second cycle does NOT retry-storm it
    failQwen = true
    manager.updateSettings({ autoUpdateEnabled: true })
    const enabledCycle = await manager.runAutoUpdateCycle(fakeCatalog)
    assert.equal(enabledCycle.updated.length, 1)
    assert.equal(enabledCycle.updated[0].agentId, 'codex')
    assert.equal(enabledCycle.updated[0].version, '0.108.0')
    assert.equal(readManagedAgentPackageVersion('codex'), '0.108.0')
    assert.equal(qwenAttempts, 1)
    assert.ok(events.some((e) => e.channel === 'agent:lifecycle' && e.reason === 'auto_updated' && e.agentId === 'codex'))

    // Second cycle must skip qwen for already-failed 0.2.0
    await manager.runAutoUpdateCycle(fakeCatalog)
    assert.equal(qwenAttempts, 1, '已失败的自动更新目标版本不得无限重试')

    // 3. Onboarding & settings state persist atomically across fresh AgentManager instances
    const ob1 = manager.saveOnboardingState({ lastStep: 2 })
    assert.equal(ob1.completed, false)
    assert.equal(ob1.lastStep, 2)
    const ob2 = manager.saveOnboardingState({ completed: true })
    assert.equal(ob2.completed, true)
    assert.ok(ob2.completedAt)

    const reloaded = new AgentManager({ skipAutoSchedule: true })
    assert.equal(reloaded.getPublicSettings().autoUpdateEnabled, true)
    assert.equal(reloaded.getPublicSettings().checkIntervalHours, 6)
    assert.equal(reloaded.getOnboardingState().completed, true)
    assert.equal(reloaded.getOnboardingState().lastStep, 2)

    // 4. Anti-RE surface guard across new/updated UI components
    for (const rel of [
      'src/components/OnboardingModal.tsx',
      'src/components/AgentModelPicker.tsx',
      'src/views/SettingsView.tsx',
      'src/views/NewSessionView.tsx',
    ]) {
      const src = readFileSync(join(DESKTOP_ROOT, rel), 'utf8')
      assert.ok(!src.includes('npm install'), `${rel} 不得向终端用户暴露 npm install 命令`)
      assert.ok(!src.includes('curl -fsSL'), `${rel} 不得向终端用户暴露 shell 安装命令`)
      assert.ok(!src.includes('cli.exec'), `${rel} 不得引用底层 cli.exec`)
    }
    assert.ok(Object.keys(AGENT_LIFECYCLE_CATALOG).length >= 7)

    manager.dispose()
    reloaded.dispose()
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})

test('Bridge HTTP RPC: acp.agents lifecycle metadata, acp.updateAgentSettings, onboarding persistence, and install allowlist', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-agm-rpc-'))
  const port = 29720 + Math.floor(Math.random() * 500)
  const serverPath = join(DESKTOP_ROOT, 'bridge', 'server.mjs')
  const serverProc = spawn(process.execPath, [serverPath, '--http', '--port', String(port)], {
    cwd: DESKTOP_ROOT,
    env: {
      ...process.env,
      HSOCIAL_HOME: tempHome,
      HSOCIAL_TEST_SKIP_UPDATER: '1',
      HSOCIAL_TEST_SKIP_LICENSE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const baseUrl = `http://127.0.0.1:${port}`
    let healthy = false
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/api/health`)
        if (r.ok) {
          healthy = true
          break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 120))
    }
    assert.ok(healthy, 'Bridge HTTP 服务应在超时前就绪')

    async function rpcRaw(method, params = {}) {
      const res = await fetch(`${baseUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
      })
      return res.json()
    }

    // 1. acp.agents returns enriched lifecycle fields & strips binary/installCmd
    const agentsRes = await rpcRaw('acp.agents', {})
    assert.equal(agentsRes.ok, true)
    assert.ok(Array.isArray(agentsRes.data.agents) && agentsRes.data.agents.length >= 7)
    const codex = agentsRes.data.agents.find((a) => a.id === 'codex')
    assert.ok(codex)
    assert.equal(codex.supportsAutoInstall, true)
    assert.equal(codex.supportsAutoUpdate, true)
    assert.equal('binary' in codex, false, '公开代理列表不得暴露本地 binary 路径')
    assert.equal('installCmd' in codex, false, '公开代理列表不得暴露原始 installCmd')
    assert.equal(agentsRes.data.agentSettings.autoUpdateEnabled, true)

    // 2. acp.updateAgentSettings persists auto-update toggle & interval
    const updSettings = await rpcRaw('acp.updateAgentSettings', { autoUpdateEnabled: false, checkIntervalHours: 24 })
    assert.equal(updSettings.ok, true)
    assert.equal(updSettings.data.settings.autoUpdateEnabled, false)
    assert.equal(updSettings.data.settings.checkIntervalHours, 24)

    // 3. onboarding.get / onboarding.save persists step & completion
    const obInit = await rpcRaw('onboarding.get', {})
    assert.equal(obInit.ok, true)
    assert.equal(obInit.data.onboarding.completed, false)
    const obSaved = await rpcRaw('onboarding.save', { lastStep: 3, completed: true })
    assert.equal(obSaved.ok, true)
    assert.equal(obSaved.data.onboarding.completed, true)
    assert.equal(obSaved.data.onboarding.lastStep, 3)

    const antigravity = agentsRes.data.agents.find((a) => a.id === 'antigravity')
    assert.ok(antigravity)
    assert.equal(antigravity.supportsAutoInstall, true)
    assert.equal(antigravity.supportsAutoUpdate, true)

    // 4. acp.installAgent strictly rejects non-allowlisted agents with public error code
    const badInstall = await rpcRaw('acp.installAgent', { agentId: 'bad-id' })
    assert.equal(badInstall.ok, false)
    assert.equal(badInstall.error.code, 'USAGE')
  } finally {
    try {
      serverProc.kill('SIGTERM')
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})

test('Transactional & Lifecycle Safeguards: queue ceiling, atomic deleteSession rollback, ephemeral spool cleanup, and finished swarm cancel guard', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-safeguards-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempHome
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: () => {} })

  try {
    // 1. P0-01: Upgrading session permission from readonly -> full MUST NOT silently escalate already-queued readonly prompts
    const qSess = host.createSession({ title: '队列权限上限保护', agentId: 'codex', permissionMode: 'readonly' })
    qSess.queuedPrompts = [
      { id: 'q_ro_1', text: '只读排队任务', permissionMode: 'readonly', at: new Date().toISOString() },
    ]
    host.updateSessionConfig({ sessionId: qSess.id, permissionMode: 'full' })
    assert.equal(qSess.permissionMode, 'full')
    assert.equal(qSess.queuedPrompts[0].permissionMode, 'readonly', '升级会话权限不得静默提权已入队的只读任务')

    // 2. P0-02: deleteSession rolls back staged NDJSON event log with exact seq & payload if DashboardStore fails to persist
    const delSess = host.createSession({ title: '事务删除回滚测试', agentId: 'codex' })
    host._recordSessionEvent(delSess, 'turn.start', { turnId: 't_1' })
    host._recordSessionEvent(delSess, 'assistant.delta', { turnId: 't_1', text: '重要历史记录' })
    assert.equal(host.getSessionLatestEventSeq(delSess.id), 2)
    const origSave = store.saveNow.bind(store)
    store.saveNow = () => false
    assert.throws(() => host.deleteSession(delSess.id), /删除会话失败|保存/)
    store.saveNow = origSave
    assert.ok(store.getSession(delSess.id), 'DashboardStore 保存失败后会话必须仍在内存中')
    const afterRollbackBatch = host.getSessionEventBatch({ sessionId: delSess.id, afterSeq: 0, limit: 10 })
    assert.equal(afterRollbackBatch.corrupted, false)
    assert.equal(afterRollbackBatch.events.length, 2, '删除回滚后事件日志必须完整恢复，严禁丢失')
    assert.equal(afterRollbackBatch.latestSeq, 2, '删除回滚后事件序列水位必须完全一致')
    assert.equal(afterRollbackBatch.events[1].payload.text, '重要历史记录')

    // 3. P1-01: runEphemeralPrompt cleans up its temporary spool directory in finally
    const fakeAgent = { id: 'codex', name: 'Codex', protocol: 'codex', installed: true, binary: 'noop', defaultModel: 'gpt-5.4', models: [{ id: 'gpt-5.4', efforts: ['low'], defaultEffort: 'low' }] }
    host.listAgents = async () => ({ defaultAgent: 'codex', agents: [fakeAgent] })
    let capturedDir = null
    host._runCodexTurn = async (sess, _ag, _txt, sessionDir) => {
      capturedDir = sessionDir
      sess.entries.push({ id: 'a1', kind: 'assistant', text: '完成', at: new Date().toISOString() })
    }
    const ephemRes = await host.runEphemeralPrompt({ agentId: 'codex', promptText: 'ping' })
    assert.equal(ephemRes.ok, true)
    assert.ok(capturedDir)
    assert.equal(existsSync(capturedDir), false, 'runEphemeralPrompt 结束后必须清理临时 spool 目录')

    // 4. P1-01: Ephemeral Codex/Claude runs register in isAgentRunning() and release in finally
    let runningDuringEphem = false
    host._runCodexTurn = async (sess) => {
      runningDuringEphem = host.isAgentRunning('codex')
      sess.entries.push({ id: 'a2', kind: 'assistant', text: 'ok', at: new Date().toISOString() })
    }
    await host.runEphemeralPrompt({ agentId: 'codex', promptText: 'check busy' })
    assert.equal(runningDuringEphem, true, '临时任务运行期间 isAgentRunning(agentId) 必须返回 true 阻止热更新')
    assert.equal(host.isAgentRunning('codex'), false, '临时任务结束后必须释放占用计数')

    // 7. P1-02: deleteSessionWithCommit explicitly throws if rollback encounters an occupied original path OR a missing staged file
    const rbSess = host.createSession({ title: '回滚冲突测试', agentId: 'codex' })
    host._recordSessionEvent(rbSess, 'turn.start', { turnId: 't_rb' })
    const logPath = host.eventLog._filePath(rbSess.id)
    assert.throws(
      () =>
        host.eventLog.deleteSessionWithCommit(rbSess.id, () => {
          writeFileSync(logPath, '{"seq":1}\n', 'utf8')
          throw new Error('STORE_FAIL')
        }),
      (err) => err?.code === 'EVENT_LOG_DELETE_FAILED',
      '事件日志回滚冲突时必须显式抛错而非静默吞掉',
    )

    // Staged file missing during rollback must also throw explicit EVENT_LOG_DELETE_FAILED (never silent ok:true)
    const lostSess = host.createSession({ title: '暂存丢失测试', agentId: 'codex' })
    host._recordSessionEvent(lostSess, 'turn.start', { turnId: 't_lost' })
    const sessionsDir = dirname(host.eventLog._filePath(lostSess.id))
    assert.throws(
      () =>
        host.eventLog.deleteSessionWithCommit(lostSess.id, () => {
          for (const f of readdirSync(sessionsDir)) {
            if (f.startsWith(`${lostSess.id}.ndjson.deleting.`)) {
              unlinkSync(join(sessionsDir, f))
            }
          }
          return false
        }),
      (err) => err?.code === 'EVENT_LOG_DELETE_FAILED',
      '暂存日志文件丢失时回滚必须显式抛出 EVENT_LOG_DELETE_FAILED',
    )

    // Real binary version probe: non-zero exit with version in stderr MUST return null (never trigger update!)
    const badBin = join(tempHome, process.platform === 'win32' ? 'bad-ver.cmd' : 'bad-ver.sh')
    if (process.platform === 'win32') {
      writeFileSync(badBin, `@echo off\r\n"${process.execPath}" -e "process.stderr.write('Error: requires 1.2.3\\n'); process.exit(1)"\r\n`, 'utf8')
    } else {
      writeFileSync(badBin, `#!/bin/sh\n"${process.execPath}" -e "process.stderr.write('Error: requires 1.2.3\\n'); process.exit(1)"\n`, { encoding: 'utf8', mode: 0o755 })
    }
    assert.equal(await probeBinaryVersion(badBin), null, '非零退出且 stderr 含版本号时不得解析为有效已装版本')

    // Invalid leading-zero SemVer '01.2.3' from probe must NOT trigger auto-update
    const leadingZeroMgr = new AgentManager({
      skipAutoSchedule: true,
      probeVersionFn: async () => '01.2.3',
      fetchLatestVersionFn: async () => '9.9.9',
      runNpmInstallFn: async () => {
        throw new Error('SHOULD_NOT_RUN')
      },
    })
    await leadingZeroMgr.checkUpdates({ force: true })
    const lzCycle = await leadingZeroMgr.runAutoUpdateCycle(async () => ({
      agents: [{ id: 'gemini', installed: true, binary: '/fake/gemini', installSource: 'system' }],
    }))
    assert.equal(lzCycle.updated.length, 0, '非法前导零版本 01.2.3 不得触发后台自动更新')
    leadingZeroMgr.dispose()

    // 8. P1-03 & P2-02: Auto-update skips unknown current version, honors mid-batch disable, and saveOnboardingState rolls back on save failure
    const codexDir = createFakeManagedInstall('codex', '@openai/codex', 'codex', '0.100.0')
    const qwenDir = createFakeManagedInstall('qwen', '@qwen-code/qwen-code', 'qwen', '0.1.0')
    let autoUpdatedIds = []
    const mgr = new AgentManager({
      skipAutoSchedule: true,
      probeVersionFn: async () => null,
      fetchLatestVersionFn: async () => '9.9.9',
      runNpmInstallFn: async ({ spec }) => {
        autoUpdatedIds.push(spec.id)
        if (spec.id === 'codex') {
          // Simulate user toggling autoUpdateEnabled OFF mid-batch!
          mgr.state.autoUpdateEnabled = false
        }
        createFakeManagedInstall(spec.id, spec.npmPackage, spec.binaryNames[0], '9.9.9')
      },
    })
    // Unknown system version (probe returns null) must NOT auto-update or claim updateAvailable
    await mgr.checkUpdates({ force: true })
    const unknownEnriched = await mgr.enrichAgentInfo({ id: 'gemini', installed: true }, { binary: '/fake/gemini', installSource: 'system' })
    assert.equal(unknownEnriched.updateAvailable, false, '当前版本未知时不得误报可更新')
    const unknownCycle = await mgr.runAutoUpdateCycle(async () => ({
      agents: [{ id: 'gemini', installed: true, binary: '/fake/gemini', installSource: 'system' }],
    }))
    assert.equal(unknownCycle.updated.length, 0, '当前版本探测失败时禁止后台自动更新')

    // Mid-batch toggle OFF stops subsequent agent (qwen) from updating after codex
    const midBatchCycle = await mgr.runAutoUpdateCycle(async () => ({
      agents: [
        { id: 'codex', installed: true, binary: codexDir, installSource: 'managed' },
        { id: 'qwen', installed: true, binary: qwenDir, installSource: 'managed' },
      ],
    }))
    assert.deepEqual(autoUpdatedIds, ['codex'], '批次中途关闭自动更新后不得继续更新后续智能体')
    assert.equal(midBatchCycle.updated.length, 1)

    // P2-02: saveOnboardingState rolls back in-memory state and throws on disk failure
    const beforeOb = mgr.getOnboardingState()
    const origMgrSave = mgr._saveState.bind(mgr)
    mgr._saveState = () => false
    assert.throws(() => mgr.saveOnboardingState({ completed: true, lastStep: 3 }), /引导状态保存失败/)
    assert.deepEqual(mgr.getOnboardingState(), beforeOb, '引导状态保存失败必须回滚内存状态')
    mgr._saveState = origMgrSave
    mgr.dispose()
  } finally {
    await host.dispose().catch(() => {})
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})

test('Antigravity CLI resolution on Windows checks %LOCALAPPDATA%\\agy\\bin and %LOCALAPPDATA%\\Programs\\Antigravity\\bin even without PATH', () => {
  const env = {
    APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    PATH: 'C:\\Windows\\System32',
  }
  const home = 'C:\\Users\\demo'

  assert.equal(
    resolveBinary(['agy'], {
      platform: 'win32',
      env,
      home,
      exists: (p) => p === 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
    }),
    'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
  )

  assert.equal(
    resolveBinary(['agy'], {
      platform: 'win32',
      env,
      home,
      exists: (p) => p === 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd',
    }),
    'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd',
  )

  assert.equal(resolveAntigravityPlatform('win32', 'x64'), 'windows_amd64')
  assert.equal(resolveAntigravityPlatform('win32', 'arm64'), 'windows_arm64')
  assert.equal(resolveAntigravityPlatform('darwin', 'arm64'), 'darwin_arm64')
  assert.equal(resolveAntigravityPlatform('darwin', 'x64'), 'darwin_amd64')
  assert.equal(resolveAntigravityPlatform('linux', 'x64'), 'linux_amd64')
  assert.equal(resolveAntigravityPlatform('linux', 'arm64'), 'linux_arm64')

  assert.equal(AGENT_LIFECYCLE_CATALOG.antigravity.supportsAutoInstall, true)
  assert.equal(AGENT_LIFECYCLE_CATALOG.antigravity.supportsAutoUpdate, true)
  assert.match(AGENT_LIFECYCLE_CATALOG.antigravity.homepage, /tab=cli/)
  assert.match(AGENT_LIFECYCLE_CATALOG.antigravity.manualGuide.zh, /Antigravity CLI/)
  assert.match(AGENT_LIFECYCLE_CATALOG.antigravity.manualGuide.en, /Antigravity CLI/)
})

test('Antigravity CLI one-click install, manifest validation, and managed auto-update lifecycle', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-agy-mgr-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempHome

  const writeFakeAgyManaged = (version) => {
    const dir = managedAgentDir('antigravity')
    const binDir = join(dir, 'bin')
    mkdirSync(binDir, { recursive: true })
    const binPath = join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy')
    writeFileSync(binPath, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\necho ok\n', { mode: 0o755 })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version }), 'utf8')
    return binPath
  }

  try {
    let manifestResp = {
      version: '1.6.3',
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.3/windows-x64/cli_windows_x64.exe',
      sha512: 'a'.repeat(128),
    }
    const installVersions = []
    const mgr = new AgentManager({
      skipAutoSchedule: true,
      fetchAntigravityManifestFn: async () => manifestResp,
      runAntigravityInstallFn: async ({ onPhase }) => {
        onPhase('downloading', 40, '正在下载 Google Antigravity')
        const ver = manifestResp.version
        installVersions.push(ver)
        writeFakeAgyManaged(ver)
        return ver
      },
      probeVersionFn: async () => {
        throw new Error('must not spawn agy --version')
      },
    })

    // 1. One-click install places managed binary + manifest.json & reads version without spawning
    const res = await mgr.installOrUpdateAgent('antigravity', { action: 'install', trigger: 'manual' })
    assert.equal(res.ok, true)
    assert.equal(res.installedVersion, '1.6.3')
    const binPath = resolveManagedAgentBinary('antigravity')
    assert.ok(binPath && binPath.includes(join('agents', 'managed', 'antigravity', 'bin')))
    assert.equal(readManagedBinaryVersion('antigravity'), '1.6.3')
    assert.equal(await mgr.detectInstalledVersion('antigravity', binPath, 'managed'), '1.6.3')
    assert.equal(await mgr.detectInstalledVersion('antigravity', '/usr/local/bin/agy', 'system'), null)

    // 2. checkUpdates + runAutoUpdateCycle upgrades managed antigravity when newer manifest ships
    manifestResp = {
      version: '1.6.4',
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4/windows-x64/cli_windows_x64.exe',
      sha512: 'b'.repeat(128),
    }
    const chk = await mgr.checkUpdates({ force: true, installedAgentIds: ['antigravity'] })
    assert.equal(chk.checked, true)
    assert.equal(chk.versions.antigravity, '1.6.4')

    const sysCycle = await mgr.runAutoUpdateCycle(async () => ({
      agents: [{ id: 'antigravity', installed: true, binary: '/usr/local/bin/agy', installSource: 'system' }],
    }))
    assert.equal(sysCycle.updated.length, 0, '系统安装版 agy 自行更新，hsocial 不得越权覆盖')

    const managedCycle = await mgr.runAutoUpdateCycle(async () => ({
      agents: [{ id: 'antigravity', installed: true, binary: binPath, installSource: 'managed' }],
    }))
    assert.deepEqual(managedCycle.updated, [{ agentId: 'antigravity', version: '1.6.4' }])
    assert.equal(readManagedBinaryVersion('antigravity'), '1.6.4')
    assert.deepEqual(installVersions, ['1.6.3', '1.6.4'])

    // 3. Untrusted manifest artifact host is rejected before download
    manifestResp = {
      version: '1.6.5',
      url: 'https://evil.example.com/agy.exe',
      sha512: 'c'.repeat(128),
    }
    await assert.rejects(() => mgr._fetchAntigravityManifest(), (err) => err?.code === 'AGENT_INSTALL_FAILED')
    mgr.dispose()
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {}
  }
})
