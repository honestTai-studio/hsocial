#!/usr/bin/env node
// hsocial 无头服务器守护进程（开源跨平台：Linux VPS / NAS / 家庭小主机，亦兼容 macOS / Windows）。
// 提供 7x24 常驻：局域网直连 + 可选内置私有零知识中继（--with-relay）+ 双向节点网格（PeerMesh）
// + AI Agent 会话托管（AcpHost）+ 市场插件热加载（MarketplaceManager）+ 单实例锁 + 回环受控 CLI。
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile, stat, unlink } from 'node:fs/promises'
import http from 'node:http'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import QRCode from 'qrcode'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { config as runConfigCommand } from '../../dist/cli/commands/config.js'
import { doctor as runDoctorChecks } from '../../dist/cli/commands/doctor.js'
import { parseKey } from '../../dist/core/config.js'
import { inspectAuthHealth } from '../../dist/core/health.js'
import { HsocialError } from '../../dist/core/errors.js'
import { createLogger, redact } from '../../dist/core/log.js'
import { guardUnhandledRejections } from './crash-guard.mjs'
import { hsocialHome, packageJson } from '../../dist/core/paths.js'
import { AcpHost, sanitizeSessionForClient } from './acp-host.mjs'
import { AgentManager, getAgentLifecycleSpec } from './agent-manager.mjs'
import { createAgentLogin, readSignIns } from './agent-signin.mjs'
import { PROVIDER_METHODS, ProviderSwitch, providerRpc } from './provider-switch.mjs'
import { LOGIN_METHODS, loginRpc } from './agent-login.mjs'
import { MEMORY_METHODS, MemoryStore, memoryRpc } from './memory-store.mjs'
import { BotManager } from './bot-manager.mjs'
import { SCHEDULER_METHODS, SchedulerService, schedulerRpc } from './scheduler-service.mjs'
import { connectGoogle } from './google-connect.mjs'
import { UsageReader } from './usage-reader.mjs'
import { describeWorkspace } from './execution-context.mjs'
import { WorkbenchManager } from './workbench-manager.mjs'
import { MarketplaceManager } from './marketplace-manager.mjs'
import { accountRpc } from './account-rpc.mjs'
import { OAuthQuotaReader } from './oauth-quota-reader.mjs'
import { DashboardStore, summarizeDashboardForPeer } from './dashboard-store.mjs'
import { listPreviewableFiles, readPreviewFilePayload } from './file-preview.mjs'
import { readAgentFile } from './agent-files.mjs'
import { MeshDiscovery } from './mesh-discovery.mjs'
import {
  collectSystemTelemetry,
  collectSystemTelemetryDetailed,
  DEFAULT_LAN_PORT,
  MobileLink,
  parseRelaySetting,
  ensureSecurePrivateDir,
  readPrivateJsonStrict,
  resolveFriendlyHostName,
} from './mobile-link.mjs'
import { EXCLUDED_PLATFORM_IDS, findActivePlatform } from './pack-filter.mjs'
import { relayOrigin } from './mobile-noise.mjs'
import { PeerMesh } from './peer-mesh.mjs'
import { RemoteControl } from './remote-control.mjs'
import { WorkspaceTools } from './workspace-tools.mjs'
import { createRelayServer, generateRelayAccessKey } from './relay-server.mjs'

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

const ACTIVE_DAEMON_LOCK_DIRS = new Set()

async function acquireDaemonInstanceLock(daemonDir) {
  // P1-N04: 首次 await 之前同步预占规范化目录，彻底消除同进程并发启动双获锁竞态
  const dirKey = resolve(daemonDir)
  if (ACTIVE_DAEMON_LOCK_DIRS.has(dirKey)) {
    throw new Error(`同一数据目录已有运行中的守护进程 (PID ${process.pid})`)
  }
  ACTIVE_DAEMON_LOCK_DIRS.add(dirKey)
  const lockFile = join(daemonDir, 'daemon.instance.lock')
  const txLock = join(daemonDir, '.daemon-instance.tx.lock')
  const instanceId = randomBytes(12).toString('hex')
  const payload = `${JSON.stringify({ pid: process.pid, instanceId, startedAt: new Date().toISOString() })}\n`
  try {
    return await withFileTransaction(txLock, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const handle = await open(lockFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
          try {
            await handle.writeFile(payload, 'utf8')
          } finally {
            await handle.close()
          }
          return {
            instanceId,
            release: async () => {
              ACTIVE_DAEMON_LOCK_DIRS.delete(dirKey)
              await withFileTransaction(txLock, async () => {
                try {
                  const cur = await readPrivateJsonStrict(lockFile)
                  if (cur?.instanceId === instanceId) await unlink(lockFile)
                } catch {}
              }).catch(() => {})
            },
          }
        } catch (err) {
          if (err?.code !== 'EEXIST') throw err
          const existing = await readPrivateJsonStrict(lockFile).catch(() => null)
          if (existing === null) {
            // 锁文件尚未写完或不可读：若创建时间在 2s 内视为并发写入中的活锁，绝不误删
            const st = await stat(lockFile).catch(() => null)
            if (st && Date.now() - st.mtimeMs < 2000) {
              throw new Error('同一数据目录已有正在启动的守护进程')
            }
          } else if (existing.pid !== process.pid && isProcessAlive(existing.pid)) {
            throw new Error(`同一数据目录已有运行中的守护进程 (PID ${existing.pid})`)
          }
          // Docker 容器异常退出后重启时新进程常再次获得 PID 1；因已同步校验 dirKey 不在本进程活跃集合中，可安全回收陈旧锁
          await unlink(lockFile).catch(() => {})
        }
      }
      throw new Error('无法获取守护进程单实例锁')
    })
  } catch (err) {
    ACTIVE_DAEMON_LOCK_DIRS.delete(dirKey)
    throw err
  }
}

async function ensureRelayKey(daemonDir, explicitKey) {
  if (explicitKey) return explicitKey
  const file = join(daemonDir, 'relay.json')
  const lock = join(daemonDir, '.relay.lock')
  return withFileTransaction(lock, async () => {
    const existing = await readPrivateJsonStrict(file)
    if (existing && typeof existing.accessKey === 'string' && /^hrk_[A-Za-z0-9_-]{43}$/.test(existing.accessKey)) {
      return existing.accessKey
    }
    const key = generateRelayAccessKey()
    await writeFileAtomic(file, `${JSON.stringify({ v: 1, createdAt: new Date().toISOString(), accessKey: key }, null, 2)}\n`)
    return key
  })
}

async function rotateRelayKey(daemonDir) {
  await ensureSecurePrivateDir(daemonDir)
  const file = join(daemonDir, 'relay.json')
  const lock = join(daemonDir, '.relay.lock')
  return withFileTransaction(lock, async () => {
    const key = generateRelayAccessKey()
    await writeFileAtomic(file, `${JSON.stringify({ v: 1, rotatedAt: new Date().toISOString(), accessKey: key }, null, 2)}\n`)
    return key
  })
}

async function saveRelayMeta(daemonDir, meta) {
  await ensureSecurePrivateDir(daemonDir)
  const file = join(daemonDir, 'relay-meta.json')
  const lock = join(daemonDir, '.relay-meta.lock')
  await withFileTransaction(lock, () =>
    writeFileAtomic(file, `${JSON.stringify({ v: 1, ...meta, updatedAt: new Date().toISOString() }, null, 2)}\n`),
  )
}

async function readRelayMeta(daemonDir) {
  return readPrivateJsonStrict(join(daemonDir, 'relay-meta.json')).catch(() => null)
}

// P1-10 / P2-11: Serialize offline administration against daemon startup via the instance transaction lock
// and confirm that no live daemon holds the instance lock (even if control.json is missing).
async function withStoppedDaemonLock(daemonDir, fn) {
  await ensureSecurePrivateDir(daemonDir)
  const dirKey = resolve(daemonDir)
  if (ACTIVE_DAEMON_LOCK_DIRS.has(dirKey)) {
    throw Object.assign(new Error('本机 hsocial 守护进程仍在运行，拒绝离线修改状态'), { code: 'DAEMON_UNREACHABLE' })
  }
  const lockFile = join(daemonDir, 'daemon.instance.lock')
  const txLock = join(daemonDir, '.daemon-instance.tx.lock')
  return withFileTransaction(txLock, async () => {
    if (ACTIVE_DAEMON_LOCK_DIRS.has(dirKey)) {
      throw Object.assign(new Error('本机 hsocial 守护进程仍在运行，拒绝离线修改状态'), { code: 'DAEMON_UNREACHABLE' })
    }
    let st = null
    try {
      st = await stat(lockFile)
    } catch (statErr) {
      // P2-14: Only ENOENT means the lock is absent; EACCES/EPERM/I/O errors MUST refuse offline mutation!
      if (statErr?.code !== 'ENOENT') {
        throw Object.assign(new Error('无法读取守护进程实例锁状态，拒绝离线修改状态'), { code: 'DAEMON_UNREACHABLE' })
      }
    }
    if (st) {
      const existing = await readPrivateJsonStrict(lockFile).catch(() => null)
      if (!existing || !Number.isInteger(existing.pid) || existing.pid <= 0) {
        throw Object.assign(new Error('检测到守护进程实例锁存在但格式无效或不可读，拒绝离线修改状态'), { code: 'DAEMON_UNREACHABLE' })
      }
      if (isProcessAlive(existing.pid)) {
        throw Object.assign(new Error(`检测到本机 hsocial 守护进程仍在运行 (PID ${existing.pid}) 但控制通道不可达，拒绝离线修改状态`), {
          code: 'DAEMON_UNREACHABLE',
        })
      }
    }
    return fn()
  })
}

function resolveRelayAllowedHostsOption(explicitOption, envValue) {
  if (explicitOption !== undefined) return explicitOption
  if (envValue === undefined || envValue === null || envValue === '') return undefined
  return envValue
}

const DAEMON_SCRUB_ENV_KEYS = [
  'HSOCIAL_RELAY_ACCESS_KEY',
  'RELAY_ACCESS_KEY',
  'HSOCIAL_MOBILE_RELAY_URL',
  'ADMIN_API_KEY',
  'ED25519_PRIVATE_KEY_JWK',
  'ED25519_PRIVATE_KEY_PKCS8_B64',
]

const OPEN_SOURCE_ENTITLEMENTS = Object.freeze({
  tier: 'open-source',
  maxSeats: 999,
  usedSeats: 1,
  maxPeers: 999,
  maxMobileDevices: 999,
  allowPeerMesh: true,
  allowMobile: true,
  allowLinuxNode: true,
})

/**
 * 启动无头 hsocial 节点（可被 CLI 或自动化测试直接调用）。
 */
export async function createHeadlessDaemon(options = {}) {
  const homeRoot = options.homeRoot || hsocialHome()
  const mobileDir = join(homeRoot, 'mobile')
  const daemonDir = join(homeRoot, 'daemon')
  await ensureSecurePrivateDir(homeRoot)
  await ensureSecurePrivateDir(mobileDir)
  await ensureSecurePrivateDir(daemonDir)

  const instanceLock = options.singleInstance === false ? null : await acquireDaemonInstanceLock(daemonDir)

  let embeddedRelay = null
  let embeddedRelayInfo = null
  let embeddedRelaySetting = ''
  let acpHost = null
  let agentManager = null
  let mobileLink = null
  let peerMesh = null
  let schedulerService = null
  let botManager = null
  let workbenchManager = null
  let google = null
  let marketplaceManager = null
  let usageReader = null
  let meshDiscovery = null
  let workspaceTools = null
  let quotaReader = null
  const removeProject = async (id) => {
    const ok = await workbenchManager.removeProject(id)
    if (ok) workspaceTools?.clear((rec) => rec.project === id)
    return ok
  }
  let controlServer = null
  let disposed = false
  const controlToken = randomBytes(32).toString('hex')
  const controlFile = join(daemonDir, 'control.json')
  const controlLock = join(daemonDir, '.control.lock')

  try {
    const log = options.log || createLogger({ quiet: Boolean(options.quiet) })
    const logDebug = (...args) => {
      if (typeof log === 'function') log(...args)
      else log?.debug?.(...args.map((a) => redact(a)))
    }

    const hostName =
      String(options.hostName || process.env.HSOCIAL_DAEMON_HOST_NAME || '').trim() ||
      resolveFriendlyHostName(`${hostname().replace(/\.local$/, '') || 'hsocial'}-server`)
    const lanHost = options.lanHost ?? '0.0.0.0'
    const lanPort = Number.isInteger(options.lanPort) ? options.lanPort : Number(process.env.HSOCIAL_LAN_PORT || DEFAULT_LAN_PORT)
    const lanAdvertiseHost = options.lanAdvertiseHost ?? process.env.HSOCIAL_LAN_ADVERTISE_HOST ?? ''
    const lanAdvertisePort =
      options.lanAdvertisePort !== undefined
        ? options.lanAdvertisePort
        : process.env.HSOCIAL_LAN_ADVERTISE_PORT
          ? Number(process.env.HSOCIAL_LAN_ADVERTISE_PORT)
          : null
    const withRelay = options.withRelay === true || process.env.HSOCIAL_DAEMON_WITH_RELAY === '1'
    const relayPort = Number.isInteger(options.relayPort) ? options.relayPort : Number(process.env.HSOCIAL_RELAY_PORT || 18640)
    const relayBind = options.relayBind || process.env.HSOCIAL_RELAY_BIND || '127.0.0.1'
    const rawPublicOrigin = String(options.relayPublicOrigin || process.env.HSOCIAL_RELAY_PUBLIC_ORIGIN || '').trim()
    const normalizedPublicOrigin = rawPublicOrigin ? relayOrigin(rawPublicOrigin) : ''
    const hasExplicitRelayOption = options.relayUrl !== undefined
    const rawEnvRelay = process.env.HSOCIAL_MOBILE_RELAY_URL
    const explicitRelayUrl = hasExplicitRelayOption
      ? String(options.relayUrl || '').trim()
      : String(rawEnvRelay || '').trim()
    const explicitRelayKey = String(options.relayAccessKey || process.env.HSOCIAL_RELAY_ACCESS_KEY || '').trim()
    const relayKeyManagedByEnv = Boolean(explicitRelayKey)
    const relayAllowedHosts = resolveRelayAllowedHostsOption(options.relayAllowedHosts, process.env.HSOCIAL_RELAY_ALLOWED_HOSTS)

    // P1-11: 启动参数读入内存后立即从进程环境变量清除中继密钥与管理密钥，防止泄漏到子进程或 Agent 诊断输出
    if (options.scrubProcessEnv !== false) {
      for (const envKey of DAEMON_SCRUB_ENV_KEYS) {
        if (envKey in process.env) delete process.env[envKey]
      }
    }

    let embeddedRelayConnectBase = ''
    let usingEmbeddedRelayForMobile = false

    const eventSinks = new Set()
    const emitEvent = (event) => {
      if (disposed) return
      for (const sink of eventSinks) {
        try {
          sink(event)
        } catch {}
      }
    }

    const store = options.store || new DashboardStore(emitEvent)
    acpHost = options.acpHost || new AcpHost({ store, emitEvent, nodeType: 'linux' })
    acpHost.attachAuthorizationGuard?.(() => !disposed)
    agentManager =
      options.agentManager ||
      new AgentManager({
        emitEvent,
        skipAutoSchedule: true,
        isAgentBusy: (agentId) => acpHost.isAgentRunning(agentId),
        onBeforeInstall: async (agentId) => {
          acpHost.closeIdleConnectionsForAgent(agentId)
        },
        onAgentUpdated: async (agentId) => {
          acpHost.closeIdleConnectionsForAgent(agentId)
          acpHost.cachedCatalog = null
          try { quotaReader?.invalidate?.() } catch {}
          await acpHost.listAgents({ refresh: true }).catch(() => {})
        },
      })
    acpHost.attachAgentManager(agentManager)
    const providerSwitch = new ProviderSwitch({
      onSwitched: async (agentId) => {
        acpHost.onAgentConfigChanged(agentId)
        quotaReader?.invalidate()
        await botManager?.refreshSignIns()
      },
    })
    const agentLogin = createAgentLogin({ acpHost, providerSwitch, getQuotaReader: () => quotaReader, onSignedIn: () => botManager?.refreshSignIns() })
    const memoryStore = await new MemoryStore({ onChange: (memory) => emitEvent({ channel: 'memory:updated', memory }) }).init()
    acpHost.attachProviders(providerSwitch)
    acpHost.attachMemory(memoryStore)

    // 1. 可选：内置零知识中继（让一台 Linux 服务器同时担任执行节点 + 私人中继）
    await saveRelayMeta(daemonDir, { withRelay, keyManagedByEnv: relayKeyManagedByEnv })
    if (withRelay) {
      const key = await ensureRelayKey(daemonDir, explicitRelayKey)
      embeddedRelay = createRelayServer({
        origin: normalizedPublicOrigin || undefined,
        accessKey: key,
        allowedHosts: relayAllowedHosts,
        trustProxy: Boolean(normalizedPublicOrigin),
        log: (msg, meta) => logDebug('[embedded-relay]', msg, meta || ''),
      })
      const bound = await embeddedRelay.listen(relayPort, relayBind)
      const localHost = bound.host === '0.0.0.0' ? '127.0.0.1' : bound.host === '::' ? '::1' : bound.host
      embeddedRelayConnectBase = `http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${bound.port}`
      embeddedRelayInfo = {
        listen: `${bound.host}:${bound.port}`,
        port: bound.port,
        origin: normalizedPublicOrigin || relayOrigin(embeddedRelayConnectBase),
        hasAccessKey: Boolean(key),
        keyManagedByEnv: relayKeyManagedByEnv,
        allowedHostsCount: embeddedRelay.stats().allowedHostsCount || 0,
      }
      embeddedRelaySetting = `${embeddedRelayConnectBase}#key=${key}`
    }

    // 2. 内部 RPC 分发器（与桌面 Bridge 严格对齐方法签名）
    const dispatchBusiness = async (method, params = {}) => {
      if (PROVIDER_METHODS.includes(method)) return providerRpc(providerSwitch, method, params)
      if (LOGIN_METHODS.includes(method)) return loginRpc(agentLogin, method, params)
      if (MEMORY_METHODS.includes(method)) return memoryRpc(memoryStore, method, params)
      if (SCHEDULER_METHODS.includes(method)) return schedulerRpc(schedulerService, method, params)
      switch (method) {
        case 'acp.workspace':
          return describeWorkspace(workbenchManager, params)
        case 'acp.agents':
          return acpHost.listPublicAgents({ refresh: Boolean(params.refresh), discoverModels: params.discoverModels === true })
        case 'acp.checkAgentUpdates': {
          const checkRes = await agentManager.checkUpdates({ force: params.force !== false })
          const catalog = await acpHost.listPublicAgents({ refresh: false })
          return { ...catalog, checked: checkRes.checked, updatesAvailableCount: catalog.agents.filter((a) => a.updateAvailable).length }
        }
        case 'acp.installAgent': {
          const res = await agentManager.installOrUpdateAgent(String(params.agentId || '').trim(), { action: 'install', trigger: 'manual' })
          const catalog = await acpHost.listPublicAgents({ refresh: true })
          return { ...res, catalog }
        }
        case 'acp.updateAgent': {
          const agentId = String(params.agentId || '').trim()
          if (agentId === 'all') {
            const before = await acpHost.listPublicAgents({ refresh: false })
            const targets = before.agents.filter((a) => a.installed && a.supportsAutoUpdate && a.updateAvailable)
            const results = []
            for (const t of targets) {
              try {
                const r = await agentManager.installOrUpdateAgent(t.id, { action: 'update', trigger: 'manual' })
                results.push({ agentId: t.id, ok: true, installedVersion: r.installedVersion || null })
              } catch (err) {
                results.push({ agentId: t.id, ok: false, error: err instanceof Error ? err.message : String(err) })
              }
            }
            const catalog = await acpHost.listPublicAgents({ refresh: true })
            return { ok: results.every((r) => r.ok), results, catalog }
          }
          const res = await agentManager.installOrUpdateAgent(agentId, { action: 'update', trigger: 'manual' })
          const catalog = await acpHost.listPublicAgents({ refresh: true })
          return { ...res, catalog }
        }
        case 'acp.cancelAgentJob':
          return agentManager.cancelJob(String(params.agentId || '').trim())
        case 'acp.updateAgentSettings':
          return { settings: agentManager.updateSettings(params) }
        case 'acp.oneClickSetup': {
          const requested = Array.isArray(params.agentIds) && params.agentIds.length > 0
            ? params.agentIds.map((x) => String(x || '').trim()).filter(Boolean)
            : ['codex', 'claude-code']
          const validIds = [...new Set(requested)].filter((id) => Boolean(getAgentLifecycleSpec(id)?.supportsAutoInstall))
          if (validIds.length === 0) throw new HsocialError('USAGE', '未选择支持一键安装的 AI 智能体')
          if (params.enableAutoUpdate !== false) agentManager.updateSettings({ autoUpdateEnabled: true })
          const before = await acpHost.listPublicAgents({ refresh: false })
          const alreadyReadyIds = validIds.filter((id) => before.agents.some((a) => a.id === id && a.installed))
          const pendingIds = validIds.filter((id) => !alreadyReadyIds.includes(id))
          if (pendingIds.length > 0) {
            void (async () => {
              for (const id of pendingIds) {
                if (disposed) break
                await agentManager.installOrUpdateAgent(id, { action: 'install', trigger: 'manual' }).catch(() => {})
              }
              if (!disposed) await acpHost.listPublicAgents({ refresh: true }).catch(() => {})
            })()
          }
          return { ok: true, started: pendingIds.length > 0, pendingIds, alreadyReadyIds, catalog: before }
        }
        case 'acp.sessions':
          return {
            sessions: (store.state.acpSessions || []).map((s) => sanitizeSessionForClient(s)),
            activeSessionIds: [...acpHost.activeRuns.keys()],
            botSessionIds: (botManager?.bots || []).map((b) => b.mainSessionId).filter((sid) => typeof sid === 'string' && sid.length > 0),
          }
        case 'acp.getSession': {
          const sid = String(params.sessionId || '')
          return { session: acpHost.getSanitizedSession(sid), running: acpHost.activeRuns.has(sid) }
        }
        case 'acp.createSession': {
          const session = acpHost.createSession({
            title: params.title,
            projectId: params.projectId,
            mcpServerIds: params.mcpServerIds,
            agentId: params.agentId,
            modelId: params.modelId,
            effort: params.effort,
            fastMode: typeof params.fastMode === 'boolean' ? params.fastMode : undefined,
            permissionMode: params.permissionMode || 'confirm_writes',
          })
          return { session: acpHost.enrichSessionForClient(session), running: false }
        }
        case 'acp.updateSession': {
          const session = acpHost.updateSessionConfig(params)
          return {
            session: session ? acpHost.enrichSessionForClient(session) : null,
            running: session ? acpHost.activeRuns.has(session.id) : false,
          }
        }
        case 'acp.compactSession': {
          const res = acpHost.compactSession(String(params.sessionId || ''))
          return {
            session: res.session ? acpHost.enrichSessionForClient(res.session) : null,
            compacted: res.compacted,
            removedCount: res.removedCount,
            running: false,
          }
        }
        case 'acp.deleteSession':
          return { ok: acpHost.deleteSession(String(params.sessionId || '')) }
        case 'acp.archiveSessions': {
          const botSessionIds = (botManager?.bots || [])
            .map((b) => b.mainSessionId)
            .filter((sid) => typeof sid === 'string' && sid.length > 0)
          const res = acpHost.archiveSessions({
            sessionIds: Array.isArray(params.sessionIds) ? params.sessionIds : null,
            olderThanDays: params.olderThanDays !== undefined ? Number(params.olderThanDays) : null,
            projectId: params.projectId,
            keepRecent: params.keepRecent !== undefined ? Number(params.keepRecent) : 0,
            keepRecentPerProject: params.keepRecentPerProject !== undefined ? Number(params.keepRecentPerProject) : 0,
            excludeIds: botSessionIds,
          })
          return {
            ...res,
            sessions: store.listSessions(),
          }
        }
        case 'acp.prompt':
          return acpHost.sendPrompt(params)
        case 'acp.cancel':
          acpHost.cancelPrompt(String(params.sessionId || ''))
          return { ok: true }
        case 'acp.dequeue':
          return acpHost.dequeuePrompt({
            sessionId: String(params.sessionId || ''),
            queueId: params.queueId ? String(params.queueId) : params.promptId ? String(params.promptId) : undefined,
          })
        case 'acp.answerQuestion':
          return acpHost.respondQuestion({
            sessionId: String(params.sessionId || ''),
            questionId: String(params.questionId || ''),
            action: String(params.action || 'cancel'),
            answers: params.answers && typeof params.answers === 'object' ? params.answers : {},
          })
        case 'acp.permission':
          return acpHost.respondPermission({
            remote: true,
            sessionId: String(params.sessionId || ''),
            permissionId: String(params.permissionId || ''),
            decision: String(params.decision || 'reject'),
          })
        case 'system.stats':
          if (params?.detailed === true) {
            return {
              hostId: mobileLink?.identity?.hostId ?? null,
              hostName,
              ...(await collectSystemTelemetryDetailed(mobileLink?.startedAt, {
                runtimeMetrics: mobileLink?.getRuntimeMetrics,
                includeTopProcesses: false,
              })),
            }
          }
          return { hostId: mobileLink?.identity?.hostId ?? null, hostName, ...collectSystemTelemetry(mobileLink?.startedAt) }
        case 'dashboard.snapshot':
          return store.getSnapshot()
        case 'dashboard.dataset':
          return { dataset: store.getDataset(String(params.id || '')) }
        case 'config.list':
          return runConfigCommand('list', [], (n) => findActivePlatform(n)?.id)
        case 'config.set': {
          if (!params.confirm) throw new HsocialError('CONFIRM_REQUIRED', '修改代理或全局配置需要确认')
          parseKey(String(params.key || ''), (n) => findActivePlatform(n)?.id)
          return runConfigCommand('set', [String(params.key), String(params.value ?? '')], (n) => findActivePlatform(n)?.id)
        }
        case 'config.unset': {
          if (!params.confirm) throw new HsocialError('CONFIRM_REQUIRED', '删除配置项需要确认')
          parseKey(String(params.key || ''), (n) => findActivePlatform(n)?.id)
          return runConfigCommand('unset', [String(params.key)], (n) => findActivePlatform(n)?.id)
        }
        case 'doctor.run':
          return { checks: await runDoctorChecks({ readOnly: true }) }
        case 'marketplace.list':
        case 'marketplace.status':
          return marketplaceManager.getSnapshot()
        case 'marketplace.refresh':
          return marketplaceManager.refreshRegistry()
        case 'marketplace.setRegistry':
          return marketplaceManager.setRegistryUrl(String(params.registryUrl ?? params.url ?? ''))
        case 'marketplace.setAutoUpdate':
          return marketplaceManager.setAutoUpdatePlugins(Boolean(params.enabled))
        case 'marketplace.install':
        case 'marketplace.update':
          return marketplaceManager.installPlugin({
            id: params.id ? String(params.id) : undefined,
            packagePath: params.packagePath ? String(params.packagePath) : undefined,
            packageUrl: params.packageUrl ? String(params.packageUrl) : undefined,
            expectedSha256: params.expectedSha256 ? String(params.expectedSha256) : undefined,
            forceRefresh: Boolean(params.forceRefresh),
          })
        case 'marketplace.uninstall':
          return marketplaceManager.uninstallPlugin(String(params.id || ''))
        case 'marketplace.togglePlatform':
          return marketplaceManager.togglePlatform(String(params.id || ''), Boolean(params.enabled))
        case 'files.list': {
          const list = await listPreviewableFiles({ projects: workbenchManager.previewProjects(params.remote), scope: params.projectId, forceRefresh: Boolean(params.forceRefresh) })
          return { files: list.map(({ realPath, mtimeMs, ...pub }) => pub) }
        }
        case 'files.readAgent':
          return readAgentFile(params, { manager: workbenchManager, store, remote: Boolean(params.remote) })
        case 'files.read':
          return readPreviewFilePayload(String(params.target || ''), {
            projects: workbenchManager.previewProjects(params.remote), original: params.original === true, forceRefresh: Boolean(params.forceRefresh),
          })
        case 'projects.list':
          return { projects: await workbenchManager.getEnrichedProjects() }
        case 'projects.add':
          return { project: await workbenchManager.addProject(params || {}) }
        case 'projects.remove':
          return { ok: await removeProject(String(params.id || '')) }
        case 'projects.files':
          return workbenchManager.listProjectFiles(String(params.projectId || params.id || ''), String(params.relDir || ''))
        case 'projects.readFile':
          return workbenchManager.readProjectFile(String(params.projectId || params.id || ''), String(params.relPath || ''))
        case 'projects.gitReview':
          return workbenchManager.reviewProjectChanges(params)
        case 'projects.gitStatus':
          return workbenchManager.getProjectGitStatus(String(params.projectId || params.id || ''))
        case 'projects.gitBranches':
          return workbenchManager.getProjectBranches(params)
        case 'projects.gitSwitch':
          return acpHost.switchProjectBranch(params)
        case 'projects.gitDiff':
          return workbenchManager.getProjectGitDiff(
            String(params.projectId || params.id || ''),
            String(params.relPath || ''),
            Boolean(params.staged),
          )
        case 'plugins.list':
          return workbenchManager.getSnapshotAsync()
        case 'plugins.refresh':
          await Promise.all([workbenchManager.refreshProbes(), workbenchManager.scanSkills(), workbenchManager.scanAgentMcps()])
          await workbenchManager.mergeAgentMcps()
          return workbenchManager.getSnapshotAsync()
        case 'plugins.importDiscovered':
          return workbenchManager.importDiscoveredMcps(params || {})
        case 'mcp.add':
          return { plugin: await workbenchManager.addMcpServer(params || {}) }
        case 'mcp.update':
          return { plugin: await workbenchManager.updateMcpServer(String(params.id || ''), params || {}) }
        case 'mcp.check':
          return workbenchManager.checkMcpServer(String(params.id || ''))
        case 'mcp.remove':
          return { ok: await workbenchManager.removeCustomPlugin(String(params.id || '')) }
        case 'plugins.toggle':
          return workbenchManager.togglePlugin(String(params.id || ''), Boolean(params.enabled))
        case 'plugins.addCustom':
          return { plugin: await workbenchManager.addCustomPlugin(params || {}) }
        case 'plugins.removeCustom':
          return { ok: await workbenchManager.removeCustomPlugin(String(params.id || '')) }
        case 'skills.list':
          return { skills: await workbenchManager.scanSkills() }
        case 'skills.toggle':
          return workbenchManager.toggleSkill(String(params.id || ''), Boolean(params.enabled))
        case 'skills.read':
          return workbenchManager.readSkillContent(String(params.id || ''), { allowDisabled: true })
        case 'projects.shareGit':
          return workbenchManager.setProjectSharing(params.id, 'shareGit', params.enabled)
        case 'projects.shareExports':
          return workbenchManager.setProjectExportSharing(params.id, params.enabled)
        case 'auth.overview':
        case 'auth.status':
        case 'auth.use':
        case 'auth.updateMeta':
        case 'auth.logout':
          return accountRpc(method, params, { log })
        case 'workspace.instructions':
          return params.action === 'save' ? workbenchManager.setInstructions(params.instructions) : { instructions: workbenchManager.instructions }
        case 'usage.quotas':
          return (quotaReader ??= new OAuthQuotaReader({ acpHost })).getAll({ forceRefresh: Boolean(params.forceRefresh) })
        case 'usage.summary':
          return usageReader.getSummary({ forceRefresh: Boolean(params.forceRefresh) })
        case 'usage.sessions':
          return usageReader.getSessions(params || {})
        case 'bots.list':
          await botManager.refreshSignIns()
          return botManager.getSnapshot()
        case 'bots.templates':
          return { templates: botManager.listTemplates() }
        case 'bots.save':
          return { bot: await botManager.upsertBot(params || {}) }
        case 'bots.delete':
          return { ok: await botManager.deleteBot(String(params.id || '')) }
        case 'bots.toggle':
          return { bot: await botManager.toggleBot(String(params.id || ''), Boolean(params.enabled)) }
        case 'bots.resetBreaker':
          return { bot: await botManager.resetCircuitBreaker(String(params.id || '')) }
        case 'bots.clearNotice':
          return { ok: await botManager.clearNotice(String(params.id || params.botId || '')) }
        case 'bots.ensureMainSession':
          return botManager.ensureMainSession(String(params.botId || params.id || ''), {
            agentId: params.agentId ? String(params.agentId) : null,
            modelId: params.modelId !== undefined ? String(params.modelId) : null,
            effort: params.effort !== undefined ? (params.effort ? String(params.effort) : null) : null,
            permissionMode: params.permissionMode ? String(params.permissionMode) : null,
          })
        case 'bots.newChat':
          return botManager.resetMainChat(String(params.botId || params.id || ''), {
            agentId: params.agentId ? String(params.agentId) : null,
            modelId: params.modelId !== undefined ? String(params.modelId) : null,
            effort: params.effort !== undefined ? (params.effort ? String(params.effort) : null) : null,
            permissionMode: params.permissionMode ? String(params.permissionMode) : null,
          })
        case 'bots.chat':
          return botManager.sendChatMessage({
            botId: String(params.botId || params.id || ''),
            text: String(params.text || params.prompt || ''),
            attachmentIds: params.attachmentIds, viaDeviceId: params.viaDeviceId,
            sourceDeviceId: params.sourceDeviceId, sourceGrantEpoch: params.sourceGrantEpoch,
            attachments: Array.isArray(params.attachments) ? params.attachments : [],
            targetHostId: params.targetHostId ? String(params.targetHostId) : null,
            background: Boolean(params.background),
            agentId: params.agentId ? String(params.agentId) : null,
            modelId: params.modelId !== undefined ? String(params.modelId) : null,
            effort: params.effort !== undefined ? (params.effort ? String(params.effort) : null) : null,
            permissionMode: params.permissionMode ? String(params.permissionMode) : null,
            permissionCeiling: params.permissionCeiling ? String(params.permissionCeiling) : 'confirm_writes',
          })
        case 'bots.run':
          return botManager.dispatchToBot({
            botId: String(params.botId || params.id || ''),
            prompt: String(params.prompt || params.text || ''),
            targetHostId: params.targetHostId ? String(params.targetHostId) : null,
            permissionCeiling: params.permissionCeiling ? String(params.permissionCeiling) : 'confirm_writes',
            agentId: params.agentId ? String(params.agentId) : null,
            modelId: params.modelId !== undefined ? String(params.modelId) : null,
            effort: params.effort !== undefined ? (params.effort ? String(params.effort) : null) : null,
          })
        case 'bots.handoff':
          return botManager.handoffToBot({
            fromBotId: String(params.fromBotId || ''),
            toBotHandle: String(params.toBotHandle || params.toBotId || ''),
            prompt: String(params.prompt || ''),
            targetHostId: params.targetHostId ? String(params.targetHostId) : null,
            chain: Array.isArray(params.chain) ? params.chain : [],
            permissionCeiling: params.permissionCeiling ? String(params.permissionCeiling) : 'confirm_writes',
          })
        case 'bots.memory.add':
          return { memory: await botManager.addMemory(String(params.botId || ''), { text: params.text, category: params.category }) }
        case 'bots.memory.delete':
          return { ok: await botManager.deleteMemory(String(params.botId || ''), String(params.memoryId || '')) }
        case 'google.status':
        case 'google.signIn':
        case 'google.begin':
        case 'google.finish':
        case 'google.cancel':
        case 'google.signOut':
          return google.rpc(method, params || {}, (hostId, m, p) => peerMesh.callPeer(hostId, m, { ...p, expectedHostId: hostId }, 40_000))
        case 'bots.routine.toggle':
          return { routine: await botManager.toggleRoutine(String(params.botId || ''), String(params.id || ''), Boolean(params.enabled)) }
        case 'bots.routine.delete':
          return { ok: await botManager.deleteRoutine(String(params.botId || ''), String(params.id || '')) }
        case 'bots.draft.create':
          return { draft: await botManager.createDraft(params || {}) }
        case 'bots.draft.resolve':
          return {
            draft: await botManager.resolveDraft({
              draftId: String(params.draftId || params.id || ''),
              decision: String(params.decision || 'reject'),
              editedContent: params.editedContent,
              note: params.note,
            }),
          }
        default:
          throw Object.assign(new Error(`未知方法：${method}`), { code: 'USAGE' })
      }
    }

    const dispatch = async (method, params = {}) => {
      return dispatchBusiness(method, params)
    }

    const readInstalledAgentsSummary = async () => {
      try {
        const cat = await acpHost.listAgents()
        return (cat?.agents || [])
          .filter((a) => a.installed && a.binary)
          .map((a) => ({
            id: a.id,
            name: a.name,
            defaultModel: a.defaultModel,
            modelCount: Array.isArray(a.models) ? a.models.length : undefined,
          }))
      } catch {
        return []
      }
    }
    const readDaemonAccountsSummary = async () => {
      try {
        const rawHealth = await inspectAuthHealth({ verifyOnline: false, log: logDebug })
        const filtered = (rawHealth.accounts || []).filter((a) => !EXCLUDED_PLATFORM_IDS.has(a.platform))
        const byPlatform = new Map()
        let healthy = 0
        for (const acc of filtered) {
          const ok = acc.status === 'healthy'
          if (ok) healthy++
          const cur = byPlatform.get(acc.platform) || { id: acc.platform, count: 0, healthy: 0 }
          cur.count++
          if (ok) cur.healthy++
          byPlatform.set(acc.platform, cur)
        }
        return {
          total: filtered.length,
          healthy,
          attention: Math.max(0, filtered.length - healthy),
          platforms: [...byPlatform.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
        }
      } catch {
        return { total: 0, healthy: 0, attention: 0, platforms: [] }
      }
    }
    const readDaemonDashboardSummary = () => {
      try {
        return summarizeDashboardForPeer(store.getSnapshot())
      } catch {
        return { datasetCount: 0, totalCollectedItems: 0, hotPlatformCount: 0, recentDatasets: [] }
      }
    }

    const getActiveEntitlements = () => (!disposed ? OPEN_SOURCE_ENTITLEMENTS : null)

    // 3. MobileLink（分离设置加载与最终启动，严格遵循 CLI > 环境变量 > 内嵌中继 > 持久化设置优先级，P1-11）
    mobileLink = new MobileLink({
      dispatch,
      readSessionsSnapshot: async () => ({
        sessions: (store.state.acpSessions || []).map((s) => sanitizeSessionForClient(s)),
        activeSessionIds: [...acpHost.activeRuns.keys()],
      }),
      subscribeEvents: (sink) => {
        eventSinks.add(sink)
        return () => eventSinks.delete(sink)
      },
      previewProjects: (remote) => workbenchManager.previewProjects(remote),
      getPeerInfo: async () => ({
        agents: await readInstalledAgentsSummary(),
        activeSessionCount: acpHost.activeRuns.size,
        sessionCount: (store.state.acpSessions || []).length,
        routineCount: schedulerService?.getCounts?.().total ?? 0,
        enabledRoutineCount: schedulerService?.getCounts?.().enabled ?? 0,
        accounts: await readDaemonAccountsSummary(),
        dashboard: readDaemonDashboardSummary(),
        embeddedRelay: embeddedRelayInfo ? { origin: embeddedRelayInfo.origin, listening: true } : null,
      }),
      handlePeerCollab: async ({ tool, args, grant, peerDeviceId, peerGrantEpoch }) =>
        acpHost._handleCollabCall({ tool, args, callerSessionId: null, permissionCeiling: grant, peerDeviceId, peerGrantEpoch }),
      getEntitlements: getActiveEntitlements,
      listMeshPeers: () => peerMesh?.status?.()?.peers || [],
      callMeshPeer: (hostId, method, params, timeoutMs) => peerMesh.callPeer(hostId, method, params, timeoutMs),
      openMeshStream: (hostId, params, handlers) => peerMesh.openDesktop(hostId, params, handlers),
      subscribeMeshPeer: (hostId, sessionId) => peerMesh.subscribeSession(hostId, sessionId),
      onDeviceGrantChanged: (deviceId, nextGrant) => acpHost.revokeSourceDevice(deviceId, nextGrant),
      onInboundDeviceRevoked: (deviceId) => peerMesh?.clearReverseSubscriptionForDevice?.(deviceId),
      onDisabled: () => meshDiscovery?.onMobileLinkDisabled?.(),
      onReciprocalPeerReady: (hostSpec) => {
        void peerMesh?.addAuthorizedPeer?.(hostSpec).catch(() => {})
      },
      onInboundPeerChange: (hostId, online, deviceId) => {
        peerMesh?.notifyInboundPeerChange?.(hostId, online, deviceId)
      },
      onReversePeerEvent: (event, hostId, deviceId) => {
        if (peerMesh?.matchesSavedPeerIdentity?.(hostId, deviceId)) {
          emitEvent({ channel: 'peer:event', hostId, event })
        }
      },
      onStatus: (status) => emitEvent({ channel: 'mobile:status', status }),
      homeDir: mobileDir,
      hostName,
      appVersion: packageJson().version,
      headless: true,
      lanHost,
      lanPort,
      lanAdvertiseHost,
      lanAdvertisePort,
      relayPublicOrigin: withRelay ? normalizedPublicOrigin : '',
      advertiseLan: options.advertiseLan !== false,
      log: logDebug,
    })
    acpHost.transfers = mobileLink.transfers
    acpHost.attachDeviceGrantValidator((deviceId) => mobileLink.getDeviceGrantState(deviceId))

    await mobileLink.init({ autoStart: false })
    let targets = mobileLink.settings.relays
    if (hasExplicitRelayOption || rawEnvRelay !== undefined) {
      targets = /^(none|off)$/i.test(explicitRelayUrl) ? [] : explicitRelayUrl.split(',').map(parseRelaySetting).filter(Boolean)
      for (const target of targets) {
        target.accessKey ||= mobileLink.settings.relays.find((entry) => entry.origin === target.origin)?.accessKey || null
      }
    }
    if (embeddedRelaySetting) {
      usingEmbeddedRelayForMobile = true
      targets = [embeddedRelaySetting, ...targets.filter((entry) => entry.origin !== embeddedRelayInfo.origin)]
    }
    await mobileLink.setRelays(targets)
    await mobileLink.setEnabled({ enabled: true })

    // 4. PeerMesh（出站 Client：主动连向其他 Linux / Mac / Windows 节点）
    peerMesh = new PeerMesh({
      homeDir: mobileDir,
      ensureIdentity: () => mobileLink.ensureIdentity(),
      localName: mobileLink.hostName,
      getLocalInfo: async () => ({
        hostId: mobileLink.identity?.hostId ?? null,
        hostName: mobileLink.hostName,
        headless: true,
        agents: await readInstalledAgentsSummary(),
      }),
      getLocalRoutes: () => ({
        name: mobileLink.hostName,
        version: packageJson().version,
        headless: true,
        addresses: mobileLink.currentLanAddresses(),
        relays: mobileLink.advertisedRelays(),
      }),
      onReverseRequest: (args) => mobileLink.handleExternalPeerRpc(args),
      authorizeInboundPeer: (args) => mobileLink.authorizePeerDevice(args),
      isInboundPeerAuthorized: (remoteStaticKey) => mobileLink.isInboundPeerAuthorized(remoteStaticKey),
      inboundLink: (hostId, expectedDeviceId) => mobileLink.inboundLink(hostId, expectedDeviceId),
      getInboundPeer: (hostId, expectedDeviceId) => mobileLink.getOpenInboundPeer(hostId, expectedDeviceId),
      callInboundPeer: (hostId, method, params, timeoutMs, expectedDeviceId) =>
        mobileLink.callInboundPeer(hostId, method, params, timeoutMs, expectedDeviceId),
      nextEventSeq: () => mobileLink.nextEventSeq(),
      getStreamEpoch: () => mobileLink.getStreamEpoch(),
      getEntitlements: getActiveEntitlements,
      onStatus: (status) => {
        emitEvent({ channel: 'peers:status', status })
        if (Array.isArray(status?.peers)) {
          for (const p of status.peers) {
            if (p.online && !p.revoked) {
              void botManager?.flushOfflineQueue?.(p.hostId).catch(() => {})
            }
          }
        }
      },
      onPeerEvent: (event, hostId) => {
        botManager?.observeSessionEvent?.(event, hostId)
        emitEvent({ channel: 'peer:event', hostId, event })
      },
      log: logDebug,
    })
    workbenchManager = new WorkbenchManager({
      homeDir: join(hsocialHome(), 'workbench'),
      // Share the MCP servers already set up in this machine's agents.
      autoImport: options.importAgentTools !== false,
      onToolsChanged: () => acpHost.onToolsChanged?.(),
      emitEvent,
      log: logDebug,
    })
    await workbenchManager.init()
    marketplaceManager = new MarketplaceManager({
      homeDir: join(hsocialHome(), 'workbench'),
      autoSync: options.autoSyncMarketplace === true,
      onChange: (snap) => emitEvent({ channel: 'marketplace:updated', marketplace: snap }),
      onAutoUpdate: ({ updated, failed }) => {
        if (updated.length > 0) emitEvent({ channel: 'marketplace:autoUpdated', updated, failed })
      },
    })
    await marketplaceManager.init()
    if (acpHost.attachGoogle) {
      google = connectGoogle({ home: hsocialHome(), acpHost, workbenchManager, getBots: () => botManager, emitEvent, borrowsClient: true })
      await google.init()
    }
    schedulerService = new SchedulerService({
      homeDir: join(homeRoot, 'schedules'),
      acpHost,
      workbenchManager,
      localHostName: () => mobileLink.hostName,
      localHeadless: true,
      readSignIns: (ids) => readSignIns(ids, { providers: (id) => providerSwitch.active(id) }),
      readQuotas: () => (quotaReader ??= new OAuthQuotaReader({ acpHost })).getAll(),
      emitEvent,
      log: logDebug,
    })
    await schedulerService.init()
    botManager = new BotManager({
      homeDir: join(hsocialHome(), 'bots'),
      acpHost,
      peerMesh,
      workbenchManager,
      scheduler: schedulerService,
      localHostName: () => mobileLink.hostName,
      localPlatform: process.platform,
      localHeadless: true,
      autoSeedDefault: true,
      sendMail: google?.sendMail,
      googleConnected: () => Boolean(google?.connected()),
      readSignIns: (ids) => readSignIns(ids, { providers: (id) => providerSwitch.active(id) }),
      readQuotas: () => (quotaReader ??= new OAuthQuotaReader({ acpHost })).getAll(),
      emitEvent,
      log: logDebug,
    })
    schedulerService.attachBotManager(botManager)
    acpHost.attachScheduler?.(schedulerService)
    await botManager.init()
    acpHost.resumeSuspended?.()
    usageReader = new UsageReader({
      ledgerFile: join(hsocialHome(), 'usage-ledger.jsonl'),
    })
    acpHost.attachWorkbench(workbenchManager)
    // For paired phones only. Agents on a headless host keep their own shell tools.
    workspaceTools = new WorkspaceTools(acpHost, [], { headlessOnly: true })
    mobileLink.remote = new RemoteControl(workspaceTools)
    mobileLink.getRuntimeMetrics = () => {
      const terminalSessions = workspaceTools?.terminals?.sessions ? [...workspaceTools.terminals.sessions.values()] : []
      const liveTerminals = terminalSessions.filter((s) => s.exitCode === null)
      const terminalPids = liveTerminals.map((s) => s.child?.pid).filter((p) => Number.isInteger(p) && p > 1)
      const browserPages = workspaceTools?.browser?.pages ? [...workspaceTools.browser.pages.values()] : []
      const browserPids = browserPages
        .map((p) => p.chrome?.getSession?.(p.id)?.process?.pid)
        .filter((p) => Number.isInteger(p) && p > 1)
      const mcpStats = acpHost?.mcpHub?.runtimeStats?.() || { upstreams: 0, connected: 0, pids: [] }
      const agentPids = acpHost?.agentProcesses?.pids?.() || []
      const onlinePeers = (peerMesh?.status?.()?.peers || []).filter((p) => p.online && !p.revoked).length
      const onlineMobiles = (mobileLink?.devices || []).filter((d) => d.role !== 'peer' && d.online).length
      return {
        sessions: (store?.state?.acpSessions || []).length,
        activeRuns: acpHost?.activeRuns?.size || 0,
        terminals: liveTerminals.length,
        browserPages: browserPages.length,
        mcpUpstreams: mcpStats.connected || mcpStats.upstreams || 0,
        connectedPeers: onlinePeers,
        connectedMobiles: onlineMobiles,
        agentPids,
        terminalPids,
        browserPids,
        mcpPids: mcpStats.pids || [],
      }
    }
    acpHost.attachUsageReader(usageReader)
    eventSinks.add((event) => {
      peerMesh?.forwardReverseEvent?.(event)
      botManager.observeSessionEvent(event, null)
      schedulerService?.observeSessionEvent(event)
    })
    peerMesh.suspendedByLicense = false
    await peerMesh.init()
    acpHost.attachPeerMesh(peerMesh)

    meshDiscovery = new MeshDiscovery({
      mobileLink,
      peerMesh,
      appVersion: packageJson().version,
      headless: true,
      enableLanBrowser: options.enableMeshDiscovery !== false && options.advertiseLan !== false,
      onChange: (discovery) => emitEvent({ channel: 'peers:discovery', discovery }),
      log: logDebug,
    })
    if (options.enableMeshDiscovery !== false) {
      meshDiscovery.start()
    }

    // 5. 本地回环控制通道（仅 127.0.0.1 + 256-bit Bearer Token + 实例所有权归属校验，P1-10）
    const expectedAuth = Buffer.from(`Bearer ${controlToken}`, 'utf8')

    const handleControl = async (action, params = {}) => {
      switch (action) {
        case 'status':
          return {
            pid: process.pid,
            hostName,
            platform: process.platform,
            arch: process.arch,
            headless: true,
            openSource: true,
            mobile: mobileLink.status(),
            peers: peerMesh.status(),
            embeddedRelay: embeddedRelay
              ? {
                  listen: embeddedRelayInfo.listen,
                  origin: embeddedRelayInfo.origin,
                  hasAccessKey: embeddedRelayInfo.hasAccessKey,
                  allowedHostsCount: embeddedRelayInfo.allowedHostsCount,
                  stats: embeddedRelay.stats(),
                }
              : null,
            activeSessions: acpHost.activeRuns.size,
          }
        case 'relay-rotate-key': {
          if (!embeddedRelay || typeof embeddedRelay.setAccessKey !== 'function') {
            throw new HsocialError('USAGE', '当前守护进程未启用内置私有中继（请使用 --with-relay 启动）')
          }
          if (relayKeyManagedByEnv) {
            throw new HsocialError(
              'USAGE',
              '内置中继密钥当前由启动参数或环境变量 HSOCIAL_RELAY_ACCESS_KEY 托管，请更新该配置并重启服务，避免重启后回退旧密钥',
            )
          }
          const nextKey = await rotateRelayKey(daemonDir)
          embeddedRelay.setAccessKey(nextKey)
          if (embeddedRelayConnectBase) {
            embeddedRelaySetting = `${embeddedRelayConnectBase}#key=${nextKey}`
            if (usingEmbeddedRelayForMobile) {
              await mobileLink.setRelays([embeddedRelaySetting, ...mobileLink.settings.relays.slice(1)])
            }
          }
          return {
            ok: true,
            rotated: true,
            appliedLive: true,
            updatedMobileLink: usingEmbeddedRelayForMobile,
            origin: embeddedRelayInfo?.origin || null,
            keyMask: `hrk_…${nextKey.slice(-4)}`,
            ...(params.returnKey === true ? { accessKey: nextKey } : {}),
          }
        }
        case 'pair':
          return mobileLink.createPairing()
        case 'cancel-pair':
          return mobileLink.cancelPairing()
        case 'requests': {
          const disc = meshDiscovery.status()
          return {
            requests: mobileLink.status().requests,
            incomingInvites: disc.incomingInvites,
            outgoingInvites: disc.outgoingInvites,
          }
        }
        case 'approve':
          return mobileLink.approvePairing({
            requestId: String(params.id || ''),
            approve: true,
            grant: params.grant,
            bidirectional: params.bidirectional !== false,
          })
        case 'reject':
          return mobileLink.approvePairing({
            requestId: String(params.id || ''),
            approve: false,
          })
        case 'devices':
          return { devices: mobileLink.status().devices }
        case 'revoke':
          return mobileLink.revokeDevice(String(params.deviceId || ''))
        case 'set-remote':
          return mobileLink.setDeviceRemote(String(params.deviceId || ''), params.enabled === true)
        case 'set-grant':
          return mobileLink.setDeviceGrant(String(params.deviceId || ''), String(params.grant || ''))
        case 'connect': {
          const target = String(params.target || '').trim()
          const pairOpts = {
            bidirectional: params.bidirectional === true,
            reciprocalGrant: params.reciprocalGrant !== undefined ? String(params.reciprocalGrant) : 'confirm_writes',
          }
          if (target.startsWith('hsocial://pair#') || target.includes('#')) {
            return peerMesh.pairWithLink(target, pairOpts)
          }
          const relay = String(params.relay || mobileLink.status().relayUrl || '').trim()
          if (!relay) throw new Error('使用 8 位短码配对时必须提供 --relay <中继地址>')
          return peerMesh.pairWithShortCode(target, relay, pairOpts)
        }
        case 'peers':
          return peerMesh.status()
        case 'mesh-discovery':
          return meshDiscovery.status()
        case 'mesh-scan':
          return meshDiscovery.syncNow({ scanLan: true })
        case 'mesh-invite':
          return meshDiscovery.sendInvite({ toHostId: String(params.toHostId || ''), grant: params.grant })
        case 'mesh-respond':
          return meshDiscovery.respondInvite({ inviteId: String(params.inviteId || ''), approve: params.approve === true, grant: params.grant })
        case 'mesh-cancel':
          return meshDiscovery.cancelOutgoingInvite(String(params.inviteId || ''))
        case 'set-host-name': {
          const st = await mobileLink.setHostName(String(params.name || ''))
          peerMesh.localName = mobileLink.hostName
          if (meshDiscovery.active) void meshDiscovery.syncNow().catch(() => {})
          return st
        }
        case 'disconnect':
          return peerMesh.removePeer(String(params.hostId || ''))
        case 'targets':
          return peerMesh.listTargets()
        case 'projects':
          return describeWorkspace(workbenchManager, params)
        case 'project-add':
          return workbenchManager.addProject({ path: params.path, name: params.name })
        case 'project-exports':
          return workbenchManager.setProjectExportSharing(params.id, params.enabled)
        case 'project-git-review':
          return workbenchManager.setProjectSharing(params.id, 'shareGit', params.enabled)
        case 'project-remove':
          return { ok: await removeProject(String(params.id || '')) }
        // Management is restricted to the local authenticated control socket.
        // Remote clients can only select already configured services by ID.
        case 'mcp-add': {
          const { config, agentId, projectId } = params
          if (projectId && !workbenchManager.getProjectSync(projectId)) throw new Error('请先注册目标项目')
          let entry
          try { entry = JSON.parse(config) } catch { throw new Error('MCP 配置需要有效的 JSON 文件') }
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('请提供单个 MCP 服务定义')
          const servers = entry?.mcpServers ?? entry?.servers
          if (servers && Object.keys(servers).length !== 1) throw new Error('请每次导入一个 MCP 服务')
          const plugin = await workbenchManager.addMcpServer({
            config, name: params.name, agents: agentId ? [agentId] : null, projects: projectId ? [projectId] : null,
          })
          return { id: plugin.id, name: plugin.name, agents: plugin.agents, projects: plugin.projects }
        }
        case 'mcp-list':
          return { servers: workbenchManager.customPlugins.map(({ id, name, enabled, agents, projects }) =>
            ({ id, name, enabled, agents, projects })) }
        case 'mcp-remove':
          return { ok: await workbenchManager.removeCustomPlugin(params.id) }
        case 'schedules-list':
          return schedulerService.getSnapshot()
        case 'schedules-toggle':
          return { job: await schedulerService.toggleJob(String(params.id || ''), Boolean(params.enabled)) }
        case 'schedules-trigger':
          return schedulerService.triggerNow(String(params.id || ''))
        case 'schedules-runs':
          return schedulerService.listRuns(String(params.id || ''), { limit: params.limit })
        case 'schedules-delete':
          return { ok: await schedulerService.deleteJob(String(params.id || '')) }
        case 'stop':
          setTimeout(() => void dispose(), 50).unref?.()
          return { ok: true, stopping: true }
        default:
          throw new Error(`未知控制命令：${action}`)
      }
    }

    let controlPort = null
    if (options.enableControlServer !== false) {
      controlServer = http.createServer(async (req, res) => {
        const remote = String(req.socket?.remoteAddress || '')
        if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') {
          res.writeHead(403).end()
          return
        }
        const auth = Buffer.from(String(req.headers.authorization || ''), 'utf8')
        if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
          res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
          return
        }
        if (req.method !== 'POST' || req.url !== '/v1/control') {
          res.writeHead(404).end()
          return
        }
        const chunks = []
        let bytes = 0
        try {
          for await (const chunk of req) {
            bytes += chunk.length
            if (bytes > 1024 * 1024) {
              res.writeHead(413).end()
              return
            }
            chunks.push(chunk)
          }
        } catch {
          res.destroy()
          return
        }
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          const data = await handleControl(body.action, body.params)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, data }))
        } catch (err) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
        }
      })
      await new Promise((resolve, reject) => {
        controlServer.once('error', reject)
        controlServer.listen(0, '127.0.0.1', () => {
          controlServer.off('error', reject)
          resolve()
        })
      })
      const addr = controlServer.address()
      controlPort = typeof addr === 'object' && addr ? addr.port : null
      if (controlPort) {
        await withFileTransaction(controlLock, () =>
          writeFileAtomic(
            controlFile,
            `${JSON.stringify(
              {
                v: 1,
                pid: process.pid,
                instanceId: instanceLock?.instanceId || null,
                port: controlPort,
                token: controlToken,
              },
              null,
              2,
            )}\n`,
          ),
        )
      }
    }

    const dispose = async () => {
      if (disposed) return
      disposed = true
      agentManager.dispose?.()
      schedulerService?.dispose?.()
      botManager?.dispose?.()
      google?.dispose()
      workbenchManager?.dispose?.()
      marketplaceManager?.dispose?.()
      meshDiscovery?.dispose?.()
      await Promise.resolve(peerMesh.dispose()).catch(() => {})
      await Promise.resolve(mobileLink.dispose()).catch(() => {})
      await workspaceTools?.dispose().catch(() => {})
      await acpHost.dispose?.().catch(() => {})
      store.saveNow?.()
      if (embeddedRelay) await embeddedRelay.close().catch(() => {})
      if (controlServer) {
        await new Promise((r) => controlServer.close(() => r()))
        await withFileTransaction(controlLock, async () => {
          const cur = await readPrivateJsonStrict(controlFile).catch(() => null)
          if (cur && cur.pid === process.pid && cur.token === controlToken) {
            await unlink(controlFile).catch(() => {})
          }
        }).catch(() => {})
      }
      await instanceLock?.release().catch(() => {})
    }

    return {
      hostName,
      mobileLink,
      peerMesh,
      schedulerService,
      botManager,
      marketplaceManager,
      meshDiscovery,
      acpHost,
      store,
      embeddedRelay,
      embeddedRelayInfo,
      controlPort,
      dispatch,
      handleControl,
      dispose,
    }
  } catch (err) {
    disposed = true
    const safeCleanup = async (fn) => {
      try {
        await fn()
      } catch {}
    }
    await safeCleanup(() => agentManager?.dispose?.())
    await safeCleanup(() => schedulerService?.dispose?.())
    await safeCleanup(() => botManager?.dispose?.())
    await safeCleanup(() => meshDiscovery?.dispose?.())
    await safeCleanup(() => peerMesh?.dispose?.())
    await safeCleanup(() => mobileLink?.dispose?.())
    await safeCleanup(() => workspaceTools?.dispose())
    await safeCleanup(() => acpHost?.dispose?.())
    await safeCleanup(() => embeddedRelay?.close?.())
    if (controlServer) {
      await safeCleanup(() => new Promise((r) => controlServer.close(() => r())))
      await safeCleanup(() =>
        withFileTransaction(controlLock, async () => {
          const cur = await readPrivateJsonStrict(controlFile).catch(() => null)
          if (cur && cur.pid === process.pid && cur.token === controlToken) {
            await unlink(controlFile).catch(() => {})
          }
        }),
      )
    }
    await safeCleanup(() => instanceLock?.release?.())
    throw err
  }
}

// ================================================================ CLI 入口

async function callDaemonControl(action, params = {}) {
  const controlFile = join(hsocialHome(), 'daemon', 'control.json')
  const info = await readPrivateJsonStrict(controlFile)
  if (!info || !info.port || !info.token) {
    throw Object.assign(new Error('未检测到运行中的 hsocial Linux 守护进程，请先运行 `node desktop/bridge/daemon.mjs start`'), {
      code: 'DAEMON_NOT_RUNNING',
    })
  }
  if (info.pid && !isProcessAlive(info.pid)) {
    throw Object.assign(new Error('守护进程已停止（控制文件为残留记录）'), { code: 'DAEMON_NOT_RUNNING' })
  }
  let res
  try {
    res = await fetch(`http://127.0.0.1:${info.port}/v1/control`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${info.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action, params }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    const alive = info.pid ? isProcessAlive(info.pid) : false
    throw Object.assign(
      new Error(alive ? '本机 hsocial 守护进程仍在运行但控制通道无响应，拒绝离线修改状态' : '无法连接本机 hsocial 守护进程（可能已退出），请重新启动'),
      { code: alive ? 'DAEMON_UNREACHABLE' : 'DAEMON_NOT_RUNNING' },
    )
  }
  const json = await res.json()
  if (!json?.ok) throw Object.assign(new Error(json?.error || '操作失败'), { code: 'CONTROL_REJECTED' })
  return json.data
}

function flagValue(argv, flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : undefined
}

async function runCli(argv) {
  const cmd = argv[0] || 'help'
  if (cmd === 'start') {
    const withRelay = argv.includes('--with-relay') || process.env.HSOCIAL_DAEMON_WITH_RELAY === '1'
    const hasRelayFlag = argv.includes('--relay')
    const hasAllowedHostsFlag = argv.includes('--relay-allowed-hosts')
    const daemon = await createHeadlessDaemon({
      hostName: flagValue(argv, '--name'),
      lanPort: flagValue(argv, '--lan-port') ? Number(flagValue(argv, '--lan-port')) : undefined,
      lanAdvertiseHost: flagValue(argv, '--advertise-host'),
      lanAdvertisePort: flagValue(argv, '--advertise-port') ? Number(flagValue(argv, '--advertise-port')) : undefined,
      relayUrl: hasRelayFlag ? flagValue(argv, '--relay') || '' : undefined,
      withRelay,
      relayPort: flagValue(argv, '--relay-port') ? Number(flagValue(argv, '--relay-port')) : undefined,
      relayBind: flagValue(argv, '--relay-bind'),
      relayPublicOrigin: flagValue(argv, '--relay-public-url') || flagValue(argv, '--origin'),
      relayAccessKey: flagValue(argv, '--relay-key'),
      relayAllowedHosts: hasAllowedHostsFlag ? (flagValue(argv, '--relay-allowed-hosts') ?? '') : undefined,
    })
    const st = await daemon.handleControl('status')
    console.log(
      JSON.stringify(
        {
          ok: true,
          service: 'hsocial-daemon',
          pid: st.pid,
          hostId: st.mobile.hostId,
          hostName: st.hostName,
          platform: st.platform,
          openSource: true,
          lanListening: st.mobile.lanListening,
          lanAddresses: st.mobile.lanAddresses,
          relayUrl: st.mobile.relayUrl || null,
          relayConnection: st.mobile.relayConnection,
          embeddedRelay: st.embeddedRelay ? { listen: st.embeddedRelay.listen, origin: st.embeddedRelay.origin } : null,
        },
        null,
        2,
      ),
    )
    guardUnhandledRejections(join(hsocialHome(), 'state', 'bridge-errors.log'), redact)
    const shutdown = async () => {
      await daemon.dispose()
      process.exit(0)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    return
  }

  if (cmd === 'pair') {
    const res = await callDaemonControl('pair')
    const showSecrets = Boolean(process.stdout.isTTY) || argv.includes('--show-link')
    if (process.stdout.isTTY) {
      const qr = await QRCode.toString(res.link, { type: 'terminal', small: true })
      console.log(qr)
    }
    if (showSecrets) {
      if (res.shortCode) console.log(`8 位配对短码: ${res.shortCode}`)
      console.log(`配对链接:     ${res.link}`)
    } else {
      if (res.shortCode) console.log('8 位配对短码: [非交互终端已脱敏，需显式显示请附加 --show-link]')
      console.log('配对链接:     [非交互终端已脱敏，需显式显示请附加 --show-link]')
    }
    console.log(`有效截止:     ${new Date(res.expiresAt).toLocaleTimeString()}`)
    console.log('手机或另一台电脑连入后，运行 `node desktop/bridge/daemon.mjs requests` 查看 6 位确认码，再用 `approve <6位码>` 放行。')
    return
  }

  if (cmd === 'status' || cmd === 'requests' || cmd === 'devices' || cmd === 'peers' || cmd === 'targets' || cmd === 'stop') {
    const res = await callDaemonControl(cmd)
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'schedules') {
    const [, action = 'list', value, arg3] = argv
    if (action === 'list') {
      console.log(JSON.stringify(await callDaemonControl('schedules-list'), null, 2))
    } else if (action === 'toggle' && value && ['on', 'off'].includes(arg3)) {
      console.log(JSON.stringify(await callDaemonControl('schedules-toggle', { id: value, enabled: arg3 === 'on' }), null, 2))
    } else if (action === 'run' && value) {
      console.log(JSON.stringify(await callDaemonControl('schedules-trigger', { id: value }), null, 2))
    } else if (action === 'runs' && value) {
      console.log(JSON.stringify(await callDaemonControl('schedules-runs', { id: value, limit: Number(flagValue(argv, '--limit')) || 20 }), null, 2))
    } else if (action === 'delete' && value) {
      console.log(JSON.stringify(await callDaemonControl('schedules-delete', { id: value }), null, 2))
    } else {
      throw new Error('用法: schedules list | toggle <id> on|off | run <id> | runs <id> [--limit N] | delete <id>')
    }
    return
  }

  if (cmd === 'mcp') {
    const [, action = 'list', value] = argv
    if (action === 'list') {
      console.log(JSON.stringify(await callDaemonControl('mcp-list'), null, 2))
    } else if (action === 'add' && value) {
      for (const flag of ['--agent', '--project', '--name']) {
        if (argv.includes(flag) && !/^(?!-)\S/.test(flagValue(argv, flag) || '')) throw new Error(`请为 ${flag} 指定值`)
      }
      const config = await readFile(resolve(value), 'utf8')
      console.log(JSON.stringify(await callDaemonControl('mcp-add', {
        config, name: flagValue(argv, '--name'), agentId: flagValue(argv, '--agent'), projectId: flagValue(argv, '--project'),
      }), null, 2))
    } else if (action === 'remove' && value) {
      console.log(JSON.stringify(await callDaemonControl('mcp-remove', { id: value })))
    } else {
      throw new Error('用法: mcp list | add <配置文件.json> [--agent id --project id] | remove <服务 ID>')
    }
    return
  }

  if (cmd === 'projects') {
    const [, action = 'list', value] = argv
    if (action === 'list') {
      console.log(JSON.stringify(await callDaemonControl('projects', {
        agentId: flagValue(argv, '--agent'), projectId: flagValue(argv, '--project'),
      }), null, 2))
    } else if (action === 'add' && value) {
      const project = await callDaemonControl('project-add', { path: resolve(value), name: flagValue(argv, '--name') })
      console.log(JSON.stringify({ id: project.id, name: project.name }, null, 2))
    } else if (['exports', 'review'].includes(action) && value && ['on', 'off'].includes(argv[3])) {
      const method = action === 'exports' ? 'project-exports' : 'project-git-review'
      console.log(JSON.stringify(await callDaemonControl(method, { id: value, enabled: argv[3] === 'on' })))
    } else if (action === 'remove' && value) {
      console.log(JSON.stringify(await callDaemonControl('project-remove', { id: value })))
    } else {
      throw new Error('用法: projects list [--agent id --project id] | add <目录> [--name 名称] | exports <项目 ID> on|off | review <项目 ID> on|off | remove <项目 ID>')
    }
    return
  }

  if (cmd === 'approve') {
    const id = argv[1]
    if (!id) throw new Error('用法: daemon.mjs approve <requestId或6位确认码> [--grant readonly|confirm_writes|full] [--one-way]')
    const res = await callDaemonControl('approve', {
      id,
      grant: flagValue(argv, '--grant'),
      bidirectional: !argv.includes('--one-way'),
    })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'reject') {
    const id = argv[1]
    if (!id) throw new Error('用法: daemon.mjs reject <requestId或6位确认码>')
    const res = await callDaemonControl('reject', { id })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'revoke') {
    const deviceId = argv[1]
    if (!deviceId) throw new Error('用法: daemon.mjs revoke <deviceId>')
    const res = await callDaemonControl('revoke', { deviceId })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'set-remote') {
    const [, deviceId, state] = argv
    if (!deviceId || !['on', 'off'].includes(state)) throw new Error('用法: daemon.mjs set-remote <deviceId> <on|off>')
    const res = await callDaemonControl('set-remote', { deviceId, enabled: state === 'on' })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'set-grant') {
    const [, deviceId, grant] = argv
    if (!deviceId || !grant) throw new Error('用法: daemon.mjs set-grant <deviceId> <readonly|confirm_writes|full>')
    const res = await callDaemonControl('set-grant', { deviceId, grant })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'connect') {
    const target = argv[1]
    if (!target) throw new Error('用法: daemon.mjs connect <配对链接或8位短码> [--relay https://relay.example.com] [--bidirectional] [--grant readonly|confirm_writes|full]')
    const initStatus = await callDaemonControl('connect', {
      target,
      relay: flagValue(argv, '--relay'),
      bidirectional: argv.includes('--bidirectional') && !argv.includes('--one-way'),
      reciprocalGrant: flagValue(argv, '--grant') || 'confirm_writes',
    })
    const expectedPairingId = initStatus?.pairing?.pairingId || null
    const expectedHostId = initStatus?.pairing?.hostId || null
    let lastCode = null
    const deadline = Date.now() + 125_000
    while (Date.now() < deadline) {
      const st = await callDaemonControl('peers')
      const active = st.pairing
      if (!active || (expectedPairingId && active.pairingId !== expectedPairingId)) {
        const matchedPeer = expectedHostId ? (st.peers || []).find((p) => p.hostId === expectedHostId) : null
        if (matchedPeer && !matchedPeer.revoked) {
          console.log('配对已完成！已添加远端节点：')
          console.log(JSON.stringify(matchedPeer, null, 2))
          return
        }
        throw new Error('配对已中止或被替换，请重试')
      }
      if (active.code && active.code !== lastCode) {
        lastCode = active.code
        console.log(`请在目标主机核对 6 位确认码并点允许：${lastCode.slice(0, 3)} ${lastCode.slice(3)}`)
      }
      if (active.state === 'closing') {
        throw new Error(active.error || '配对失败')
      }
      await new Promise((r) => setTimeout(r, 600))
    }
    throw new Error('等待目标主机确认超时')
  }

  if (cmd === 'mesh') {
    const sub = argv[1] || 'list'
    if (sub === 'list' || sub === 'status') {
      const res = await callDaemonControl('mesh-discovery')
      console.log(JSON.stringify(res, null, 2))
      return
    }
    if (sub === 'scan') {
      const res = await callDaemonControl('mesh-scan')
      console.log(JSON.stringify(res, null, 2))
      return
    }
    if (sub === 'invite') {
      const toHostId = argv[2]
      if (!toHostId) throw new Error('用法: daemon.mjs mesh invite <hostId> [--grant readonly|confirm_writes|full]')
      const res = await callDaemonControl('mesh-invite', { toHostId, grant: flagValue(argv, '--grant') || 'confirm_writes' })
      console.log(JSON.stringify(res, null, 2))
      return
    }
    if (sub === 'approve') {
      const inviteId = argv[2]
      if (!inviteId) throw new Error('用法: daemon.mjs mesh approve <inviteId> [--grant readonly|confirm_writes|full]')
      const res = await callDaemonControl('mesh-respond', {
        inviteId,
        approve: true,
        grant: flagValue(argv, '--grant') || 'confirm_writes',
      })
      console.log(JSON.stringify(res, null, 2))
      return
    }
    if (sub === 'reject') {
      const inviteId = argv[2]
      if (!inviteId) throw new Error('用法: daemon.mjs mesh reject <inviteId>')
      const res = await callDaemonControl('mesh-respond', { inviteId, approve: false })
      console.log(JSON.stringify(res, null, 2))
      return
    }
    if (sub === 'cancel') {
      const inviteId = argv[2]
      if (!inviteId) throw new Error('用法: daemon.mjs mesh cancel <inviteId>')
      const res = await callDaemonControl('mesh-cancel', { inviteId })
      console.log(JSON.stringify(res, null, 2))
      return
    }
    throw new Error('用法: daemon.mjs mesh <list|scan|invite <hostId>|approve <inviteId>|reject <inviteId>|cancel <inviteId>> [--grant readonly|confirm_writes|full]')
  }

  if (cmd === 'disconnect') {
    const hostId = argv[1]
    if (!hostId) throw new Error('用法: daemon.mjs disconnect <hostId>')
    const res = await callDaemonControl('disconnect', { hostId })
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'relay') {
    const sub = argv[1]
    if (sub === 'rotate-key') {
      const showKey = Boolean(process.stdout.isTTY) && argv.includes('--show-key')
      if (String(process.env.HSOCIAL_RELAY_ACCESS_KEY || '').trim()) {
        throw new Error('当前环境配置了 HSOCIAL_RELAY_ACCESS_KEY 托管中继密钥，请修改该配置并重启服务，禁止本地轮换避免重启后回退旧密钥')
      }
      let res
      try {
        res = await callDaemonControl('relay-rotate-key', { returnKey: showKey })
      } catch (err) {
        // P1-10: Serialize against daemon startup via instance lock, confirm definitively stopped daemon,
        // and require confirmed file-managed relay ownership metadata before offline rotation!
        if (err?.code !== 'DAEMON_NOT_RUNNING') throw err
        const daemonDir = join(hsocialHome(), 'daemon')
        res = await withStoppedDaemonLock(daemonDir, async () => {
          const meta = await readRelayMeta(daemonDir)
          if (!meta || meta.v !== 1 || typeof meta.withRelay !== 'boolean' || typeof meta.keyManagedByEnv !== 'boolean') {
            throw new Error('未检测到有效的内置中继托管元数据 (relay-meta.json)，请先以 --with-relay 启动一次确认文件托管模式后再轮换密钥')
          }
          if (meta.keyManagedByEnv === true) {
            throw new Error('上次启动时内置中继密钥由环境变量 / 启动参数 HSOCIAL_RELAY_ACCESS_KEY 托管，请直接更新该配置并重启服务')
          }
          if (meta.withRelay !== true) {
            throw new Error('上次启动未启用内置私有中继（--with-relay），无需轮换内置中继密钥')
          }
          const nextKey = await rotateRelayKey(daemonDir)
          return {
            ok: true,
            rotated: true,
            appliedLive: false,
            keyMask: `hrk_…${nextKey.slice(-4)}`,
            ...(showKey ? { accessKey: nextKey } : {}),
          }
        })
      }
      console.log(JSON.stringify(res, null, 2))
      return
    }
    throw new Error('用法: daemon.mjs relay rotate-key [--show-key]')
  }

  console.log(
    [
      'hsocial Linux 无头节点守护进程',
      '用法: node desktop/bridge/daemon.mjs <command> [options]',
      '',
      '命令:',
      '  start [--name 名称] [--lan-port 18642] [--advertise-host IP] [--advertise-port 端口] [--relay URL[,URL...]] [--with-relay] [--relay-port 18640] [--origin https://...] [--relay-allowed-hosts id1,id2]',
      '  --relay 或 HSOCIAL_MOBILE_RELAY_URL 用逗号分隔，中继最多 4 个（含 --with-relay 内置中继），优先局域网直连。',
      '  relay rotate-key [--show-key]           轮换内置私有中继访问密钥（hrk_*）',
      '  status                                  查看节点运行状态、局域网/中继与已配对设备',
      '  pair [--show-link]                      生成配对二维码（TTY 终端显示）、8 位短码与配对链接',
      '  requests                                查看待审批的 6 位确认码配对请求',
      '  approve <id|6位码> [--grant 等级]        批准配对请求（readonly / confirm_writes / full）',
      '  reject <id|6位码>                        拒绝配对请求',
      '  mesh list / mesh scan                   查看或扫描局域网 mDNS 发现的节点',
      '  devices / revoke <deviceId>             管理已配对的入站手机/电脑节点',
      '  set-grant <deviceId> <grant>            修改已配对电脑/Linux 节点权限等级',
      '  set-remote <deviceId> <on|off>          允许该设备遥控本机终端（默认关闭）',
      '  connect <配对链接|8位短码> [--relay URL[,URL...]] [--grant 等级] [--one-way] 主动配对另一台电脑或 Linux 服务器',
      '  peers / disconnect <hostId>             查看或移除主动连接的远端节点',
      '  targets                                 查看所有可用节点（本机 + 远端）',
      '  projects list [--agent id --project id] 查看已注册项目和可用工具',
      '  projects add <目录> [--name 名称]         注册本机项目供已配对的设备选择',
      '  projects exports <项目 ID> on|off        向已配对设备共享项目 exports/ 文件（默认关闭）',
      '  projects review <项目 ID> on|off         向已授权设备共享已跟踪文件的 Git 差异（默认关闭）',
      '  projects remove <项目 ID>                取消注册，文件保留在原目录',
      '  mcp add <配置文件.json> [--name 名称] [--agent id] [--project id]  在本机导入单个 MCP 服务',
      '  mcp list / mcp remove <服务 ID>          查看或移除第三方 MCP 服务',
      '  schedules list | toggle <id> on|off | run <id> | runs <id> | delete <id>  管理本节点定时任务',
      '  stop                                    优雅关闭守护进程',
    ].join('\n'),
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`[hsocial-daemon] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
