import { execFile } from 'node:child_process'
import http from 'node:http'
import { isIP } from 'node:net'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rmdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import readline from 'node:readline'
import { promisify } from 'node:util'
import { writeFileAtomic } from '../../dist/core/fsutil.js'
import { capturePlatformSession, getPlatformCaptureSpec } from '../../dist/browser/capture.js'
import {
  BrowserManager,
  isLocalCdpPortOpen,
  isLocalChromeHttpEndpointReady,
  parseDevToolsActivePortText,
  resolveAutoConnectCdpUrl,
  resolveVaultCdpUrl,
  sanitizeProfileName,
  saveAuthorizedDesktopChromeCdp,
} from '../../dist/browser/manager.js'
import { collectOptionKinds, parseArgv } from '../../dist/cli/argv.js'
import { config as runConfigCommand } from '../../dist/cli/commands/config.js'
import { doctor as runDoctorChecks } from '../../dist/cli/commands/doctor.js'
import { collectPages, invoke, prepare } from '../../dist/cli/exec.js'
import {
  healthCredentials,
  newCredential,
  normalizeAccountLabel,
  readCredential,
  reconcileCapturedAccountSlot,
  resolveAutoAccountSlot,
  writeAutoCredential,
  writeCredential,
} from '../../dist/core/auth-store.js'
import { parseKey } from '../../dist/core/config.js'
import { HsocialError, toHsocialError } from '../../dist/core/errors.js'
import { inspectAuthHealth } from '../../dist/core/health.js'
import { withHttpSignal } from '../../dist/core/http.js'
import { createLogger, redact } from '../../dist/core/log.js'
import { guardProcessCrashes } from './crash-guard.mjs'
import { DiagnosticsManager } from './diagnostics.mjs'
import { describeOption, flagName } from '../../dist/core/options.js'
import { hsocialHome, packageJson } from '../../dist/core/paths.js'
import { sortCommands } from '../../dist/core/registry.js'
import { RAW } from '../../dist/core/schemas.js'
import { READ_ACTIONS } from '../../dist/core/vocab.js'
import { installMcpConfig } from '../../dist/mcp/install.js'
import { AcpHost, sanitizeSessionForClient, scrubInternalToolDetails } from './acp-host.mjs'
import { AgentManager, getAgentLifecycleSpec } from './agent-manager.mjs'
import { BotManager } from './bot-manager.mjs'
import { SCHEDULER_METHODS, SchedulerService, schedulerRpc } from './scheduler-service.mjs'
import { connectGoogle } from './google-connect.mjs'
import { AccountAndRelayStore } from './account-store.mjs'
import { PROVIDER_METHODS, ProviderSwitch, pickModel, providerRpc } from './provider-switch.mjs'
import { LOGIN_METHODS, loginRpc } from './agent-login.mjs'
import { createAgentLogin } from './agent-signin.mjs'
import { MEMORY_METHODS, MemoryStore, memoryRpc } from './memory-store.mjs'
import { VOICE_METHODS, VoiceInputController } from './voice-input.mjs'
import { accountRpc } from './account-rpc.mjs'
import { OAuthQuotaReader } from './oauth-quota-reader.mjs'
import { UsageReader } from './usage-reader.mjs'
import { describeWorkspace } from './execution-context.mjs'
import { RemoteControl } from './remote-control.mjs'
import { copyText, DesktopViewer, readText } from './remote-desktop.mjs'
import { WorkspaceTools } from './workspace-tools.mjs'
import { WorkbenchManager } from './workbench-manager.mjs'
import { MarketplaceManager } from './marketplace-manager.mjs'
import {
  DEFAULT_INSTRUCTIONS,
  runHsocialCliSubprocess,
} from './cli-runner.mjs'
import { DashboardStore, summarizeDashboardForPeer } from './dashboard-store.mjs'
import { publicText, projectPublicItem, sanitizePublicBusinessError } from './structured-data.mjs'
import {
  listPreviewableFiles,
  openPreviewFileInOs,
  parsePptxBuffer,
  parseXlsxBuffer,
  readItemChunk,
  readPreviewFilePayload,
} from './file-preview.mjs'
import { DEFAULT_ARTIFACT_GUIDE } from './artifacts.mjs'
import { isAgentFileTarget, openAgentFile, readAgentFile } from './agent-files.mjs'
import { galleryThumb, listGallery, probeTargets, resolveAnyTarget } from './artifact-gallery.mjs'
import { ACTIVE_PLATFORMS, EXCLUDED_PLATFORM_IDS, findActivePlatform } from './pack-filter.mjs'
import { attachmentTargetId, TRANSFER_METHODS } from './file-transfers.mjs'
import { collectSystemTelemetry, collectSystemTelemetryDetailed, MobileLink } from './mobile-link.mjs'
import { relayOrigin } from './mobile-noise.mjs'
import { PeerMesh } from './peer-mesh.mjs'
import { Introductions } from './introductions.mjs'
import { PHONE, PhoneScreens } from './phone-screens.mjs'
import { MeshDiscovery } from './mesh-discovery.mjs'
import { VpsDeployer } from './vps-deployer.mjs'
import { createUpdateManager } from './updater-client.mjs'

const execFileAsync = promisify(execFile)
const SAFE_DEPLOY_HOST_NAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,38}[a-zA-Z0-9])?$/
const SAFE_DNS_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
let oneClickSetupController = null

function isValidDeployHost(raw) {
  const s = String(raw || '').trim()
  if (!s || s.length > 253) return false
  if (s.startsWith('[') || s.endsWith(']')) {
    if (!s.startsWith('[') || !s.endsWith(']')) return false
    return isIP(s.slice(1, -1)) === 6
  }
  const ipKind = isIP(s)
  if (ipKind === 4 || ipKind === 6) return true
  const labels = s.split('.')
  // 拒绝类似 999.999.999.999 的纯数字无效 IP 片段（RFC 1123 TLD 不允许全数字）
  if (labels.every((l) => /^\d+$/.test(l))) return false
  if (labels.length > 1 && /^\d+$/.test(labels[labels.length - 1])) return false
  return labels.every((l) => SAFE_DNS_LABEL_RE.test(l))
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

async function checkWindowsFirewallLanPort(port) {
  if (process.platform !== 'win32') return { status: 'not_applicable', detail: '' }
  try {
    const { stdout } = await execFileAsync(
      'netsh',
      ['advfirewall', 'firewall', 'show', 'rule', 'name=all', 'dir=in'],
      { timeout: 3500, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    )
    const blocks = String(stdout || '').split(/\r?\n\r?\n+/)
    const portStr = String(port)
    for (const block of blocks) {
      if (!/(?:Enabled|已启用)\s*:\s*(?:Yes|是)/i.test(block)) continue
      if (!/(?:Action|操作)\s*:\s*(?:Allow|允许)/i.test(block)) continue
      if (!/(?:Protocol|协议)\s*:\s*(?:TCP|Any|任何)/i.test(block)) continue
      const portMatch = block.match(/(?:LocalPort|本地端口)\s*:\s*(.+)/i)
      if (!portMatch) continue
      const val = portMatch[1].trim()
      if (val.split(',').some((tok) => tok.trim() === portStr)) {
        return { status: 'ok', detail: `Windows 防火墙已放行 TCP ${portStr}` }
      }
    }
    return { status: 'warn', detail: `未检测到 TCP ${portStr} 显式入站放行规则（公用 Wi-Fi 可能拦截局域网直连）` }
  } catch {
    return { status: 'unknown', detail: '无法读取 Windows 防火墙规则状态' }
  }
}

async function checkWindowsNetworkProfile() {
  if (process.platform !== 'win32') return null
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-NetConnectionProfile | Where-Object { $_.IPv4Connectivity -ne "Disconnected" } | Select-Object -First 3 Name,InterfaceAlias,NetworkCategory | ConvertTo-Json -Compress'],
      { timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true },
    )
    const raw = String(stdout || '').trim()
    if (!raw) return null
    const parsed = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : [parsed]
    return list.find((p) => p && typeof p.NetworkCategory !== 'undefined') || null
  } catch {
    return null
  }
}

async function diagnoseMobileMesh() {
  const st = mobileLink.status()
  const meshSnap = peerMesh.status()
  const lanPort = st.lanPort || 18642
  const addrs = Array.isArray(st.lanAddresses) ? st.lanAddresses : []
  const primaryLanAddress = addrs[0] || null
  const hasTailscale = addrs.some((a) => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a))
  const checks = []

  checks.push({
    id: 'lan',
    label: '局域网直连监听',
    status: !st.enabled ? 'warn' : st.lanListening && primaryLanAddress ? 'ok' : 'error',
    detail: !st.enabled
      ? '尚未开启设备互联服务'
      : st.lanListening && primaryLanAddress
        ? `已在 ${primaryLanAddress} 就绪${hasTailscale ? '（已识别 Tailscale 备选地址）' : ''}`
        : st.error || '局域网监听异常或未检测到可用局域网网卡',
  })

  const fw = await checkWindowsFirewallLanPort(lanPort)
  if (fw.status !== 'not_applicable') {
    const netProf = await checkWindowsNetworkProfile()
    const isPublic = netProf && (String(netProf.NetworkCategory).toLowerCase() === 'public' || Number(netProf.NetworkCategory) === 0)
    checks.push({
      id: 'firewall',
      label: 'Windows 防火墙放行',
      status: fw.status === 'ok' ? 'ok' : 'warn',
      detail: `${fw.detail}${isPublic ? `（当前 Wi-Fi「${netProf.Name || netProf.InterfaceAlias || 'WLAN'}」为公用网络，若仍无法从手机连入，建议改为专用网络或确认路由器未开启 AP 隔离）` : ''}`,
    })
  }

  let relayStatus = 'unconfigured'
  let relayLatencyMs = null
  if (st.relayUrl) {
    try {
      const origin = relayOrigin(st.relayUrl)
      const t0 = Date.now()
      const res = await fetch(`${origin}/v1/ping`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      })
      relayLatencyMs = Math.max(1, Date.now() - t0)
      if (res.status === 204 || res.ok) {
        relayStatus = st.relayConnection === 'online' ? 'ok' : 'warn'
        checks.push({
          id: 'relay',
          label: '私有零知识中继',
          status: relayStatus,
          detail:
            st.relayConnection === 'online'
              ? `中继在线（${relayLatencyMs} ms · 仅转发 Noise 密文）`
              : st.error
                ? `中继网络可达（${relayLatencyMs} ms），${st.error}`
                : `中继网络可达（${relayLatencyMs} ms），主机通道状态：${st.relayConnection || 'connecting'}`,
        })
      } else {
        relayStatus = 'error'
        checks.push({
          id: 'relay',
          label: '私有零知识中继',
          status: 'error',
          detail: `中继返回 HTTP ${res.status}`,
        })
      }
    } catch {
      relayStatus = 'error'
      checks.push({
        id: 'relay',
        label: '私有零知识中继',
        status: 'error',
        detail: '无法连接到已配置的私有中继，请检查域名、TLS 或网络代理',
      })
    }
  } else {
    checks.push({
      id: 'relay',
      label: '私有零知识中继',
      status: 'ok',
      detail: '未配置（纯局域网 / Tailscale 零配置直连模式）',
    })
  }

  const onlineInbound = (st.devices || []).filter((d) => d.online).length
  const onlinePeers = (meshSnap.peers || []).filter((p) => p.online).length
  checks.push({
    id: 'nodes',
    label: '已配对设备与节点',
    status: 'ok',
    detail: `入站设备 ${onlineInbound}/${(st.devices || []).length} 在线 · 远端节点 ${onlinePeers}/${(meshSnap.peers || []).length} 在线`,
  })

  return {
    checkedAt: new Date().toISOString(),
    lanPort,
    primaryLanAddress,
    hasTailscale,
    firewallStatus: fw.status,
    firewallCommand:
      process.platform === 'win32'
        ? `netsh advfirewall firewall add rule name="hsocial Mobile LAN" dir=in action=allow protocol=TCP localport=${lanPort} profile=any`
        : null,
    relayStatus,
    relayLatencyMs,
    checks,
    recentInboundEvents: Array.isArray(st.recentInboundEvents) ? st.recentInboundEvents : [],
  }
}

function buildLinuxDeploySpec(params = {}) {
  const rawNameInput = params.hostName === undefined || params.hostName === null || params.hostName === '' ? 'linux-node' : String(params.hostName)
  if (rawNameInput !== rawNameInput.trim() || !SAFE_DEPLOY_HOST_NAME_RE.test(rawNameInput)) {
    throw new HsocialError('USAGE', '节点名称仅支持 1-40 位字母、数字、点、下划线和连字符，不能含首尾空白且首尾须为字母或数字')
  }
  const safeName = rawNameInput
  const withRelay = params.withRelay !== false
  const mode = params.mode === 'systemd' ? 'systemd' : 'docker'
  const rawOriginInput = params.publicOrigin === undefined || params.publicOrigin === null ? '' : String(params.publicOrigin)
  const rawLanHostInput = params.lanAdvertiseHost === undefined || params.lanAdvertiseHost === null ? '' : String(params.lanAdvertiseHost)
  let safeOrigin = ''
  if (rawOriginInput.length > 0) {
    if (rawOriginInput !== rawOriginInput.trim() || /[\s#?\\]/.test(rawOriginInput) || !/^https?:\/\/[^/?#\\]+\/?$/i.test(rawOriginInput)) {
      throw new HsocialError('USAGE', '请仅填写规范的公开中继根域名（如 https://relay.example.com），不要包含空白、反斜杠、子路径、# 密钥或查询参数')
    }
    let parsedUrl
    try {
      parsedUrl = new URL(rawOriginInput)
    } catch {
      throw new HsocialError('USAGE', '公开中继域名格式无效，请填写如 https://relay.example.com')
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new HsocialError('USAGE', '公开中继仅支持 https:// 或 http:// 协议')
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new HsocialError('USAGE', '公开中继地址不能包含用户名或密码')
    }
    if (parsedUrl.pathname && parsedUrl.pathname !== '/') {
      throw new HsocialError('USAGE', '公开中继地址请仅填写根域名（不要包含子路径）')
    }
    if (parsedUrl.search || parsedUrl.hash || !isValidDeployHost(parsedUrl.hostname)) {
      throw new HsocialError('USAGE', '公开中继主机名无效，仅支持标准域名或 IP 地址')
    }
    safeOrigin = relayOrigin(parsedUrl.origin)
  }
  let safeLanHost = ''
  if (rawLanHostInput.length > 0) {
    if (rawLanHostInput !== rawLanHostInput.trim() || !isValidDeployHost(rawLanHostInput)) {
      throw new HsocialError('USAGE', '宿主机局域网广播地址无效，请填写无首尾空白的合法 IPv4/IPv6 或标准主机名')
    }
    safeLanHost = rawLanHostInput
  }
  if (mode === 'docker' && !(withRelay && safeOrigin) && !safeLanHost) {
    throw new HsocialError('USAGE', 'Docker 模式请至少填写「宿主机局域网 / Tailscale IP」或「公开中继域名」，确保其它设备可直达该容器')
  }
  // P1-N01 / P1-N08: Docker 使用单目录 .env + docker compose；systemd 直接通过命令行参数管理服务环境，不生成无效 .env
  const envConfig =
    mode === 'docker'
      ? [
          `NODE_HOST_NAME=${safeName}`,
          `NODE_WITH_RELAY=${withRelay ? '1' : '0'}`,
          ...(withRelay && safeOrigin ? [`NODE_RELAY_PUBLIC_ORIGIN=${safeOrigin}`] : []),
          ...(safeLanHost ? [`NODE_LAN_ADVERTISE_HOST=${safeLanHost}`] : []),
          'NODE_HOST_LAN_PORT=18642',
          ...(withRelay ? ['NODE_HOST_RELAY_PORT=18640'] : []),
        ].join('\n')
      : null
  const dockerLaunch = 'docker compose up -d --build'
  const systemdArgs = [
    'sudo bash install-systemd.sh',
    `--name ${shellSingleQuote(safeName)}`,
    withRelay ? '--with-relay' : '--no-relay',
    ...(withRelay && safeOrigin ? [`--origin ${shellSingleQuote(safeOrigin)}`] : []),
    ...(safeLanHost ? [`--lan-host ${shellSingleQuote(safeLanHost)}`] : []),
  ].join(' ')
  return {
    mode,
    hostName: safeName,
    withRelay,
    publicOrigin: safeOrigin,
    lanAdvertiseHost: safeLanHost,
    envConfig,
    launchCmd: mode === 'docker' ? dockerLaunch : systemdArgs,
    pairGuide:
      mode === 'docker'
        ? '在部署目录执行 docker compose exec 生成一次性配对链接，再核对 6 位确认码放行。'
        : '通过服务器部署文档中的配对子命令生成一次性配对链接，再核对 6 位确认码放行。',
  }
}

const SENSITIVE_OPTION_RE = /cookie|token|password|secret|key|ticket|auth|cert|sign/i
const ALLOWED_IMAGE_DOMAINS = [
  'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com',
  'twimg.com', 'ytimg.com', 'ggpht.com', 'googleusercontent.com',
  'githubusercontent.com',
]
const PLATFORM_REFERERS = {
  tiktok: 'https://www.tiktok.com/',
  x: 'https://x.com/',
  youtube: 'https://www.youtube.com/',
}

function isAllowedImageUrl(rawUrl) {
  let u
  try {
    u = new URL(rawUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'https:') return null
  const host = u.hostname.toLowerCase()
  if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return null
  if (!ALLOWED_IMAGE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return null
  return u
}

class ImageProxyError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
    this.code = status === 400 ? 'USAGE' : 'IMAGE_FETCH_FAILED'
  }
}

/** 防盗链图片代理：本地 HTTP 预览与手机端共用，只允许白名单域名的 https 图片。 */
async function fetchProxiedImage({ url, platform }) {
  const target = isAllowedImageUrl(url || '')
  if (!target) throw new ImageProxyError(400, 'invalid image url')
  const referer = PLATFORM_REFERERS[platform || ''] || `${target.origin}/`
  let upstream
  try {
    upstream = await fetch(target.toString(), {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
        referer,
        accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
  } catch {
    throw new ImageProxyError(502, 'image upstream failed')
  }
  if (!upstream.ok) throw new ImageProxyError(upstream.status, 'image upstream status')
  const contentType = upstream.headers.get('content-type') || ''
  if (!/^image\/(jpeg|png|gif|webp|avif)(?:;|$)/i.test(contentType)) throw new ImageProxyError(415, 'unsupported image type')
  const buffer = Buffer.from(await upstream.arrayBuffer())
  if (buffer.length > 5 * 1024 * 1024) throw new ImageProxyError(413, 'image too large')
  return { contentType: contentType || 'image/jpeg', buffer }
}

const browser = new BrowserManager()
const pendingSubAccounts = new Map()
const log = createLogger({ quiet: true })
guardProcessCrashes(join(hsocialHome(), 'state', 'crash-reports', 'bridge-crashes.jsonl'), redact)
const diagnosticsManager = new DiagnosticsManager()

/** 活跃的长连接流任务：streamId -> { controller, platform, command, sseClients } */
const activeStreams = new Map()
/** 最近执行历史（脱敏，仅保存在内存） */
const recentHistory = []
const MAX_HISTORY = 60

const eventSinks = new Set()
const localEventSinks = new Set()
const sseClients = new Set()
let disposal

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

function grantCurrent() {
  return !disposal
}

function emitEvent(event) {
  // `onBeforeExit` sets `disposal` right before `updater-client` emits the final
  // `restarting` status that tells the Tauri host to exit so the swap script can run.
  if (disposal && !(event?.channel === 'updater:status' && event?.status?.phase === 'restarting')) return
  for (const sink of eventSinks) {
    try {
      sink(event)
    } catch {}
  }
}

function emitLocalEvent(event) {
  if (disposal) return
  for (const sink of localEventSinks) {
    try {
      sink(event)
    } catch {}
  }
}

const dashboardStore = new DashboardStore(emitEvent)
const acpHost = new AcpHost({ store: dashboardStore, emitEvent })
acpHost.attachAuthorizationGuard(() => grantCurrent())
const appVersion = packageJson().version
const updateManager = createUpdateManager({ currentVersion: appVersion, emitEvent, onBeforeExit: () => disposeAll({ resume: true }) })
// The separately identified Workbench app must never replace itself with a
// stable package that would open a different profile after relaunch.
const workbenchProfile = process.env.HSOCIAL_APP_PROFILE === 'workbench'
let skipUpdater = false
HSOCIAL_DEVELOPMENT: if (!(typeof __HSOCIAL_PACKAGED_RELEASE__ !== 'undefined' && __HSOCIAL_PACKAGED_RELEASE__ === true)) {
  skipUpdater = process.env.HSOCIAL_TEST_SKIP_UPDATER === '1'
}
const agentManager = new AgentManager({
  emitEvent,
  skipAutoSchedule: skipUpdater,
  isAgentBusy: (agentId) => acpHost.isAgentRunning(agentId),
  onBeforeInstall: async (agentId) => {
    acpHost.closeIdleConnectionsForAgent(agentId)
  },
  onAgentUpdated: async (agentId) => {
    acpHost.closeIdleConnectionsForAgent(agentId)
    acpHost.cachedCatalog = null
    try { oauthQuotaReader?.invalidate?.() } catch {}
    await acpHost.listAgents({ refresh: true }).catch(() => {})
  },
})
acpHost.attachAgentManager(agentManager)
// Checked against the clock so a computer waking from sleep catches up at once.
const UPDATE_CHECK_MS = 2 * 60 * 60_000
let nextUpdateCheck = Date.now() + 4500
const updateTimer = setInterval(() => {
  if (workbenchProfile || skipUpdater || Date.now() < nextUpdateCheck) return
  if (['checking', 'downloading', 'verifying', 'installing', 'restarting', 'manual'].includes(updateManager.getStatus().phase)) return
  nextUpdateCheck = Date.now() + UPDATE_CHECK_MS
  updateManager.checkForUpdates({ quiet: true }).catch(() => { nextUpdateCheck = Date.now() + 10 * 60_000 })
}, 5000)
updateTimer.unref()
agentManager.startAutoUpdateLoop((opts) => acpHost.listAgents(opts))
const readLocalAgentsSummary = async () => {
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
const readLocalAccountsSummary = async () => {
  try {
    const rawHealth = await inspectAuthHealth({ verifyOnline: false, log })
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
const readLocalDashboardSummary = () => {
  try {
    return summarizeDashboardForPeer(dashboardStore.getSnapshot())
  } catch {
    return { datasetCount: 0, totalCollectedItems: 0, hotPlatformCount: 0, recentDatasets: [] }
  }
}
const getDesktopEntitlements = () => (!disposal ? OPEN_SOURCE_ENTITLEMENTS : null)
// Set once both sides exist; status events can come earlier.
let introductions = null
const mobileLink = new MobileLink({
  dispatch: async (method, params) => {
    try {
      if (method.startsWith('workspace.') || method.startsWith('voice.') || method.startsWith('vps.')) throw new Error('工作台工具仅本机可操作')
      return await dispatch(method, method === 'acp.permission' ? { ...params, remote: true } : params)
    } catch (err) {
      const pub = serializeError(err)
      const wrapped = new Error(pub.message)
      wrapped.code = typeof err?.code === 'string' && err.code ? err.code : pub.code
      throw wrapped
    }
  },
  readSessionsSnapshot: async () => ({
    sessions: (dashboardStore.state.acpSessions || []).map((s) => sanitizeSessionForClient(s)),
    activeSessionIds: [...acpHost.activeRuns.keys()],
  }),
  subscribeEvents: (sink) => {
    eventSinks.add(sink)
    return () => eventSinks.delete(sink)
  },
  fetchImage: async (args) => fetchProxiedImage(args),
  previewProjects: (remote) => workbenchManager.previewProjects(remote),
  onInboxChange: emitEvent,
  getPeerInfo: async () => ({
    agents: await readLocalAgentsSummary(),
    activeSessionCount: acpHost.activeRuns.size,
    sessionCount: (dashboardStore.state.acpSessions || []).length,
    routineCount: schedulerService?.getCounts?.().total ?? 0,
    enabledRoutineCount: schedulerService?.getCounts?.().enabled ?? 0,
    accounts: await readLocalAccountsSummary(),
    dashboard: readLocalDashboardSummary(),
  }),
  handlePeerCollab: async ({ tool, args, grant, peerDeviceId, peerGrantEpoch }) =>
    acpHost._handleCollabCall({ tool, args, callerSessionId: null, permissionCeiling: grant, peerDeviceId, peerGrantEpoch }),
  getEntitlements: getDesktopEntitlements,
  listMeshPeers: () => peerMesh?.status?.()?.peers || [],
  callMeshPeer: (hostId, method, params, timeoutMs) => peerMesh.callPeer(hostId, method, params, timeoutMs),
  openMeshStream: (hostId, params, handlers) => peerMesh.openDesktop(hostId, params, handlers),
  subscribeMeshPeer: (hostId, sessionId) => peerMesh.subscribeSession(hostId, sessionId),
  onDeviceGrantChanged: (deviceId, nextGrant) => acpHost.revokeSourceDevice(deviceId, nextGrant),
  onInboundDeviceRevoked: (deviceId) => peerMesh?.clearReverseSubscriptionForDevice?.(deviceId),
  onDisabled: () => meshDiscovery?.onMobileLinkDisabled?.(),
  onReciprocalPeerReady: (hostSpec) => {
    void peerMesh.addAuthorizedPeer(hostSpec).catch(() => {})
  },
  onInboundPeerChange: (hostId, online, deviceId) => {
    peerMesh.notifyInboundPeerChange(hostId, online, deviceId)
  },
  onReversePeerEvent: (event, hostId, deviceId) => {
    if (peerMesh.matchesSavedPeerIdentity(hostId, deviceId)) {
      emitEvent({ channel: 'peer:event', hostId, event })
    }
  },
  onStatus: (status) => {
    emitEvent({ channel: 'mobile:status', status })
    introductions?.sync()
    if (meshDiscovery?.active) {
      meshDiscovery._emitIfChanged()
    }
  },
  homeDir: join(hsocialHome(), 'mobile'),
  appVersion: packageJson().version,
  log: (...args) => log.debug?.(...args.map((a) => redact(a))),
})
acpHost.transfers = mobileLink.transfers
acpHost.attachDeviceGrantValidator((deviceId) => mobileLink.getDeviceGrantState(deviceId))
const peerMesh = new PeerMesh({
  homeDir: join(hsocialHome(), 'mobile'),
  ensureIdentity: () => mobileLink.ensureIdentity(),
  localName: mobileLink.hostName,
  getLocalInfo: async () => ({
    hostId: mobileLink.identity?.hostId ?? null,
    hostName: mobileLink.hostName,
    headless: false,
    agents: await readLocalAgentsSummary(),
  }),
  getLocalRoutes: () => ({
    name: mobileLink.hostName,
    version: packageJson().version,
    headless: false,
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
  getEntitlements: getDesktopEntitlements,
  onStatus: (status) => {
    emitEvent({ channel: 'peers:status', status })
    introductions?.sync()
    if (meshDiscovery?.active) {
      meshDiscovery._emitIfChanged()
    }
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
  log: (...args) => log.debug?.(...args.map((a) => redact(a))),
})
const workbenchManager = new WorkbenchManager({
  homeDir: join(hsocialHome(), 'workbench'),
  autoImport: true,
  onToolsChanged: () => acpHost.onToolsChanged(),
  emitEvent,
  log: (...args) => log.debug?.(...args.map((a) => redact(a))),
})
const marketplaceManager = new MarketplaceManager({
  homeDir: join(hsocialHome(), 'workbench'),
  onChange: (snap) => {
    emitEvent({ channel: 'marketplace:updated', marketplace: snap })
    try {
      emitEvent({ channel: 'catalog:updated', catalog: serializeCatalog() })
    } catch {}
  },
  onAutoUpdate: ({ updated, failed }) => {
    if (updated.length > 0) {
      emitEvent({ channel: 'marketplace:autoUpdated', updated, failed })
    }
  },
})
// An assistant on a paired server is used from here as if it were local.
const BOT_METHODS = [
  'bots.save', 'bots.delete', 'bots.toggle', 'bots.resetBreaker', 'bots.clearNotice', 'bots.newChat', 'bots.chat', 'bots.handoff',
  'bots.memory.add', 'bots.memory.delete', 'bots.draft.resolve', 'bots.routine.toggle', 'bots.routine.delete',
]
const google = connectGoogle({ home: hsocialHome(), acpHost, workbenchManager, getBots: () => botManager, emitEvent: emitLocalEvent })
const schedulerService = new SchedulerService({
  homeDir: join(hsocialHome(), 'schedules'),
  acpHost,
  workbenchManager,
  localHostName: () => mobileLink.hostName,
  localHeadless: false,
  readQuotas: () => oauthQuotaReader.getAll(),
  emitEvent,
  log: (...args) => log.debug?.(...args.map((a) => redact(a))),
})
const botManager = new BotManager({
  homeDir: join(hsocialHome(), 'bots'),
  acpHost,
  peerMesh,
  workbenchManager,
  scheduler: schedulerService,
  localHostName: () => mobileLink.hostName,
  localPlatform: process.platform,
  localHeadless: false,
  // Assistants run on cloud servers only. Ones made here before are kept in the file, but do nothing.
  autoSeedDefault: false,
  autonomous: false,
  sendMail: google.sendMail,
  googleConnected: google.connected,
  readQuotas: () => oauthQuotaReader.getAll(),
  emitEvent,
  log: (...args) => log.debug?.(...args.map((a) => redact(a))),
})
schedulerService.attachBotManager(botManager)
acpHost.attachScheduler(schedulerService)
const usageReader = new UsageReader({
  ledgerFile: join(hsocialHome(), 'usage-ledger.jsonl'),
})
const oauthQuotaReader = new OAuthQuotaReader({ acpHost })
const accountStore = new AccountAndRelayStore({ homeDir: hsocialHome() })
const providerSwitch = new ProviderSwitch({
  onSwitched: async (agentId) => {
    acpHost.onAgentConfigChanged(agentId)
    oauthQuotaReader.invalidate()
    emitEvent({ channel: 'providers:changed', agentId, hostId: 'local' })
  },
})
const agentLogin = createAgentLogin({ acpHost, providerSwitch, getQuotaReader: () => oauthQuotaReader })
const memoryStore = await new MemoryStore({ onChange: (memory) => emitEvent({ channel: 'memory:updated', memory }) }).init()
acpHost.attachProviders(providerSwitch)
acpHost.attachMemory(memoryStore)
const voiceInput = new VoiceInputController({ emitLocalEvent })
acpHost.attachWorkbench(workbenchManager)
const workspaceTools = new WorkspaceTools(acpHost, [Number(process.argv[process.argv.indexOf('--port') + 1])])
acpHost.workspaceTools = workspaceTools
workspaceTools.computer.allowed = () => workbenchManager.computerAccess
workspaceTools.computer.prefs = () => workbenchManager.getComputerPrefs()
mobileLink.remote = new RemoteControl(workspaceTools, { onChange: (viewers) => emitEvent({ channel: 'desktop:viewers', viewers }) })
const getLocalRuntimeMetrics = () => {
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
    sessions: (dashboardStore.state.acpSessions || []).length,
    activeRuns: acpHost.activeRuns.size,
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
mobileLink.getRuntimeMetrics = getLocalRuntimeMetrics
const phoneScreens = new PhoneScreens({ onChange: (share) => emitLocalEvent({ channel: 'phone:screen', ...share }) })
if (!mobileLink.headless) mobileLink.onScreenShare = (share) => phoneScreens.accept(share)
const desktopViewer = new DesktopViewer(async (hostId, params, handlers) =>
  (hostId.startsWith(PHONE) ? phoneScreens.connect(hostId, params, handlers) : peerMesh.openDesktop(hostId, params, handlers)))
acpHost.attachUsageReader(usageReader)
eventSinks.add((event) => {
  peerMesh.forwardReverseEvent(event)
  botManager.observeSessionEvent(event, null)
  schedulerService.observeSessionEvent(event)
})
const meshDiscovery = new MeshDiscovery({
  mobileLink,
  peerMesh,
  getEntitlements: getDesktopEntitlements,
  appVersion: packageJson().version,
  headless: false,
  onChange: (discovery) => emitEvent({ channel: 'peers:discovery', discovery }),
  log: (...args) => log.debug?.(...args.map((a) => redact(a))),
})
const vpsDeployer = new VpsDeployer({
  emitEvent: emitLocalEvent,
  accountStore,
  mobileLink,
  peerMesh,
  meshDiscovery,
})
acpHost.attachPeerMesh(peerMesh)
peerMesh.suspendedByLicense = false
introductions = new Introductions({ mobileLink, peerMesh, log: (...args) => log.debug?.(...args.map((a) => redact(a))) })
mobileLink.introductions = introductions
mobileLink.onHostIntroduced = (host) => { if (peerMesh.saved.get(host?.hostId)?.revoked !== false) void peerMesh.addAuthorizedPeer(host).catch(() => {}) }
const mobileReady = mobileLink.init({ autoStart: false }).then(async ({ enabled }) => {
  if (!enabled) return
  await accountStore.syncMobileRelays(mobileLink).catch(() => log.debug?.('无法同步中继配置'))
  await mobileLink.startServices()
})
void mobileReady
  .then(() => {
    peerMesh.localName = mobileLink.hostName
    return Promise.all([
      peerMesh.init(),
      google.init(),
      schedulerService.init().then(() => botManager.init()),
      workbenchManager.init(),
      marketplaceManager.init(),
    ])
  })
  .then(() => {
    void peerMesh.onLicenseRestored().catch(() => {})
    // Servers paired by earlier versions were also let in here. They no longer are.
    for (const { deviceId } of peerMesh.serversWithAccess(mobileLink.devices)) void mobileLink.revokeDevice(deviceId).catch(() => {})
    meshDiscovery.reconcileEntitlements()
    if (process.platform === 'darwin' && workbenchManager.computerAccess) {
      workspaceTools.computer.warmDaemon()
    }
  })
  .catch(() => {})
  // Devices, projects and bots are known now: continue what the update interrupted.
  .then(() => { if (!disposal) acpHost.resumeSuspended() })
  .catch(() => {})

function recordHistory(entry) {
  recentHistory.unshift({
    id: randomUUID(),
    at: new Date().toISOString(),
    ...entry,
  })
  if (recentHistory.length > MAX_HISTORY) recentHistory.length = MAX_HISTORY
}

function sanitizeOptions(options = {}) {
  const out = {}
  for (const [k, v] of Object.entries(options)) {
    if (SENSITIVE_OPTION_RE.test(k)) {
      out[k] = v != null && v !== '' ? '<provided>' : null
    } else {
      out[k] = redact(v)
    }
  }
  return out
}

function unwrapRaw(value, raw) {
  if (!raw || value == null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => unwrapRaw(v, raw))
  return RAW in value ? value[RAW] : value
}

function isCommandWrite(command) {
  const isReadOnlyAuth = command.resource === 'auth' && (command.action === 'status' || command.action === 'list')
  return !isReadOnlyAuth && !READ_ACTIONS.has(command.action) && !command.stream
}

function cleanCapabilitySummary(rawSummary, isWrite) {
  const cleaned = String(rawSummary || '')
    .replace(/[（(][^）)]*--[a-z0-9_-]+[^）)]*[）)]/gi, '')
    .replace(/--[a-z0-9_-]+(?:\s+<[^>]+>)?/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || (isWrite ? '平台写入与互动操作' : '平台公开数据采集')
}

function serializeCatalog() {
  const pkg = packageJson()
  const platforms = ACTIVE_PLATFORMS.map((p) => {
    const ep = p.endpoints[p.defaultEndpoint]
    const rawCommands = ep === 'planned' ? [] : sortCommands(ep.commands.values())
    const hasImpl = (k) => rawCommands.some((c) => c.key === k && c.status === 'implemented')
    const capabilities = {
      hot: hasImpl('keyword hot'),
      search: hasImpl('item search'),
      detail: hasImpl('item get'),
      comments: hasImpl('comment list'),
    }
    const commands = rawCommands.map((c, idx) => {
      const write = isCommandWrite(c)
      return {
        id: `${p.id}_cap_${idx + 1}`,
        summary: cleanCapabilitySummary(c.summary, write),
        status: c.status,
        auth: c.auth,
        isWrite: write,
        requiresConfirm: write || c.confirm === true || typeof c.confirm === 'function',
      }
    })
    const captureSpec = getPlatformCaptureSpec(p)
    return {
      id: p.id,
      name: p.name,
      aliases: p.aliases,
      item: p.item,
      guest: ep === 'planned' ? false : Boolean(ep.guest),
      login: ep === 'planned' ? null : ep.login,
      implementedCount: commands.filter((c) => c.status === 'implemented').length,
      totalCount: commands.length,
      capabilities,
      capture: captureSpec
        ? {
            loginUrl: captureSpec.loginUrl,
            scopes: Object.keys(captureSpec.scopes || { main: true }),
          }
        : null,
      commands,
    }
  })

  return {
    version: pkg.version,
    platform: process.platform,
    platforms,
  }
}

function projectPublicCommandPayload(payload, ctx, index = 0) {
  if (Array.isArray(payload)) {
    return payload.map((item, idx) => projectPublicItem(item, ctx, idx))
  }
  if (payload && typeof payload === 'object') {
    return projectPublicItem(payload, ctx, index)
  }
  return typeof payload === 'string' ? publicText(payload) : payload
}

async function runCommand(params = {}) {
  const startedAt = Date.now()
  const platform = findActivePlatform(String(params.platform || ''))
  if (!platform) throw new HsocialError('USAGE', `未知平台：${params.platform}`)
  const endpoint = params.endpoint || platform.defaultEndpoint
  const ep = platform.endpoints[endpoint]
  if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 的 ${endpoint} 端尚未实现`)
  const key = `${params.resource} ${params.action}`
  const command = ep.commands.get(key)
  if (!command) throw new HsocialError('UNSUPPORTED', `${platform.id} (${endpoint}) 不支持 ${key}`)
  if (command.status === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} (${endpoint}) 的 ${key} 尚未实现`)
  if (key === 'auth login') {
    throw new HsocialError('USAGE', '请前往「账号与健康中心」通过浏览器一键同步登录态完成授权')
  }

  const given = { ...(params.options || {}) }
  if (params.cursor !== undefined && params.cursor !== '') given.cursor = String(params.cursor)
  if (params.limit !== undefined && params.limit !== '') given.limit = Number(params.limit)
  if (command.paged && typeof given.limit === 'number' && given.limit > 200) {
    throw new HsocialError('USAGE', '单次分页拉取最多 200 条，请使用下一页继续翻页')
  }
  if (command.paged && given.all === true && given.limit === undefined) {
    given.limit = 100
    delete given.all
  }

  const isWrite = isCommandWrite(command)
  const needsConfirm = isWrite || command.confirm === true || (typeof command.confirm === 'function' && command.confirm(given))
  const words = Array.isArray(params.args) ? params.args.map(String) : []
  const account = params.account ? String(params.account) : undefined

  if (params.dryRun) {
    const run = await prepare({
      platform,
      endpoint,
      command,
      words,
      given,
      account,
      dryRun: true,
      allowFileOptions: false,
      log,
      signal: new AbortController().signal,
    })
    return {
      ok: true,
      dryRun: true,
      platform: platform.id,
      endpoint,
      actionLabel: formatBusinessDatasetTitle(platform.id, params.resource, params.action),
      account: run.account,
      needsConfirm,
      durationMs: Date.now() - startedAt,
    }
  }

  if (needsConfirm && !params.confirm) {
    throw new HsocialError('CONFIRM_REQUIRED', '当前操作会修改线上或本地状态，请二次确认后再执行', {
      detail: { platform: platform.id },
    })
  }

  if (command.stream) {
    return startStreamCommand({ platform, endpoint, command, key, words, given, account, raw: false })
  }

  const projectCommandPayload = (payload) =>
    projectPublicCommandPayload(payload, { platformId: platform.id, resource: params.resource, action: params.action }, 0)

  const controller = new AbortController()
  try {
    if (command.paged) {
      const run = await prepare({
        platform,
        endpoint,
        command,
        words,
        given,
        account,
        allowFileOptions: false,
        log,
        signal: controller.signal,
      })
      try {
        const { items, page } = await collectPages(platform, run.ctx, run.handler, undefined, { maxPages: 30, maxItems: 200 })
        const durationMs = Date.now() - startedAt
        recordHistory({
          platform: platform.id,
          actionLabel: formatBusinessDatasetTitle(platform.id, params.resource, params.action),
          account: run.account,
          ok: true,
          count: Array.isArray(items) ? items.length : 1,
          durationMs,
        })
        return {
          ok: true,
          platform: platform.id,
          endpoint,
          actionLabel: formatBusinessDatasetTitle(platform.id, params.resource, params.action),
          account: run.account,
          data: projectCommandPayload(unwrapRaw(items, false)),
          page,
          durationMs,
        }
      } finally {
        await run.finish()
      }
    }

    const res = await invoke({
      platform,
      endpoint,
      command,
      words,
      given,
      account,
      allowFileOptions: false,
      log,
      signal: controller.signal,
    })
    const durationMs = Date.now() - startedAt
    recordHistory({
      platform: platform.id,
      actionLabel: formatBusinessDatasetTitle(platform.id, params.resource, params.action),
      account: res.account,
      ok: true,
      count: Array.isArray(res.data) ? res.data.length : 1,
      durationMs,
    })
    return {
      ok: true,
      platform: platform.id,
      endpoint,
      actionLabel: formatBusinessDatasetTitle(platform.id, params.resource, params.action),
      account: res.account,
      data: projectCommandPayload(unwrapRaw(res.data, false)),
      page: null,
      durationMs,
    }
  } catch (err) {
    const e = toHsocialError(err)
    recordHistory({
      platform: platform.id,
      actionLabel: formatBusinessDatasetTitle(platform.id, params.resource, params.action),
      account: account ?? null,
      ok: false,
      errorCode: e.code,
      durationMs: Date.now() - startedAt,
    })
    throw e
  }
}

async function startStreamCommand({ platform, endpoint, command, key, words, given, account }) {
  const streamId = randomUUID()
  const controller = new AbortController()
  const actionLabel = formatBusinessDatasetTitle(platform.id, command.resource, command.action)
  const run = await prepare({
    platform,
    endpoint,
    command,
    words,
    given,
    account,
    allowFileOptions: false,
    log,
    signal: controller.signal,
  })
  const entry = { streamId, controller, platform: platform.id, actionLabel, account: run.account, startedAt: Date.now(), count: 0 }
  activeStreams.set(streamId, entry)

  ;(async () => {
    try {
      await withHttpSignal(controller.signal, async () => {
        const iterable = run.handler(run.ctx)
        for await (const ev of iterable) {
          entry.count++
          const unwrapped = unwrapRaw(ev, false)
          const safeData = projectPublicCommandPayload(
            unwrapped,
            { platformId: platform.id, resource: command.resource, action: command.action },
            entry.count - 1,
          )
          emitEvent({
            type: 'event',
            channel: 'stream:data',
            streamId,
            data: safeData,
            count: entry.count,
          })
          if (controller.signal.aborted) break
        }
      })
      emitEvent({ type: 'event', channel: 'stream:end', streamId, count: entry.count, reason: controller.signal.aborted ? 'stopped' : 'completed' })
    } catch (err) {
      if (controller.signal.aborted) {
        emitEvent({ type: 'event', channel: 'stream:end', streamId, count: entry.count, reason: 'stopped' })
      } else {
        emitEvent({ type: 'event', channel: 'stream:error', streamId, error: serializeError(err) })
      }
    } finally {
      activeStreams.delete(streamId)
      await run.finish().catch(() => {})
    }
  })()

  return {
    ok: true,
    streaming: true,
    streamId,
    platform: platform.id,
    endpoint,
    actionLabel,
    account: run.account,
  }
}

function usesAutoSlot(params) {
  if (params.accountMode != null && !['auto', 'explicit'].includes(params.accountMode)) {
    throw new HsocialError('USAGE', 'accountMode 仅支持 auto 或 explicit')
  }
  const account = String(params.account ?? '').trim()
  return params.accountMode === 'auto' || !account || account === 'auto'
}

async function launchSubAccount(params) {
  const foundPlatform = findActivePlatform(params.platform)
  const platform = foundPlatform?.id
  const spec = getPlatformCaptureSpec(foundPlatform)
  if (!spec) throw new HsocialError('USAGE', '该平台不支持独立浏览器登录')
  const label = normalizeAccountLabel(params.label)
  const requested = params.profile ? sanitizeProfileName(String(params.profile)) : null
  const root = join(hsocialHome(), 'browser-profiles')
  const activeIds = new Set(browser.listSessions().map((s) => s.session_id))
  for (const id of pendingSubAccounts.keys()) {
    if (!activeIds.has(id)) pendingSubAccounts.delete(id)
  }
  for (const dir of [hsocialHome(), root]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) throw new HsocialError('USAGE', '浏览器目录不能使用链接')
  }
  // 直接创建目录预留名称，避免并发启动或同名符号链接导致误用旧 Profile。
  for (let i = 1; ; i++) {
    const profile = requested ?? `acct-${platform}-${i}`
    const path = join(root, profile)
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (requested) throw new HsocialError('USAGE', '该 Profile 名已被占用')
      continue
    }
    const sessionId = `sub-${randomUUID()}`
    try {
      await browser.launch({ sessionId, profile, url: spec.loginUrl, headless: false })
    } catch (error) {
      await rmdir(path).catch(() => {})
      throw error
    }
    pendingSubAccounts.set(sessionId, { platform, profile, label })
    return { sessionId, profile, loginUrl: spec.loginUrl, platform }
  }
}

function publicCaptureFailure(result) {
  const detail = result.detail ?? result.auth_status ?? {}
  const guardState = result.guard_state ?? detail.guard_state
  const warning = result.guard_warning ?? detail.guard_warning
  const until = result.cooldown_until ?? detail.cooldown_until
  return {
    message: sanitizePublicBusinessError(result.message, '在线校验未通过，请检查账号登录状态'),
    ...(warning ? { guard_warning: sanitizePublicBusinessError(warning, '风控状态保存失败') } : {}),
    ...(['healthy', 'cooldown'].includes(guardState) ? { guard_state: guardState } : {}),
    ...(until !== undefined ? { cooldown_until: until && Number.isFinite(Date.parse(until)) ? new Date(until).toISOString() : null } : {}),
  }
}

async function captureAccount(params, sessionId, platform, batch = false) {
  const auto = usesAutoSlot(params)
  const endpoint = findActivePlatform(platform).defaultEndpoint
  const scope = batch ? 'main' : String(params.scope || 'main').trim() || 'main'
  const pending = pendingSubAccounts.get(sessionId)
  const label = auto ? normalizeAccountLabel(params.label === undefined ? pending?.label : params.label) : null
  const account = auto ? (await resolveAutoAccountSlot(platform, endpoint)).account : String(params.account)
  const result = await capturePlatformSession(browser, {
    sessionId, platform, account, scope,
    openLoginIfNeeded: !batch && params.openLoginIfNeeded !== false,
    verify: true, confirm: params.confirm === true,
    overwrite: !auto && params.overwrite === true,
    setCurrent: auto ? false : params.setDefault === true ? true : undefined,
  })
  if (result.status === 'verification_failed') return { ...result, ...publicCaptureFailure(result) }
  if (result.status !== 'saved') return result
  if (!auto) {
    pendingSubAccounts.delete(sessionId)
    return result
  }
  const slot = await reconcileCapturedAccountSlot(platform, endpoint, account, {
    userId: result.auth_status.user?.id ?? null, scope, label, setDefault: params.setDefault === true,
  })
  pendingSubAccounts.delete(sessionId)
  return { ...result, ...slot }
}

async function dispatch(method, params = {}) {
  if (workbenchProfile && method.startsWith('updater.')) {
    if (method === 'updater.install' || method === 'updater.download') throw new Error('独立工作台请从本地源码重新构建')
    return { ...updateManager.getStatus(), workbench: true, phase: 'manual', supported: false }
  }
  switch (method) {
    case 'updater.status': return updateManager.getStatus()
    case 'updater.check': return updateManager.checkForUpdates()
    case 'updater.download': return updateManager.downloadUpdate()
    case 'updater.install': return updateManager.installAndRelaunch({ reveal: params?.reveal === true })
    default: return dispatchBusiness(method, params)
  }
}
async function dispatchBusiness(method, params) {
  if (TRANSFER_METHODS.includes(method)) {
    return mobileLink.transfers.dispatch(method, { ...params, sourceDeviceId: null, sourceGrantEpoch: undefined, viaDeviceId: null })
  }
  if (PROVIDER_METHODS.includes(method)) return providerRpc(providerSwitch, method, params)
  if (LOGIN_METHODS.includes(method)) return loginRpc(agentLogin, method, params)
  if (MEMORY_METHODS.includes(method)) return memoryRpc(memoryStore, method, params)
  if (SCHEDULER_METHODS.includes(method)) return schedulerRpc(schedulerService, method, params)
  if (VOICE_METHODS.includes(method)) return voiceInput.call(params)
  switch (method) {
    case 'workspace.artifactGuide':
      if (params.action === 'save') return workbenchManager.setArtifactGuide(params.instructions)
      return { defaults: DEFAULT_ARTIFACT_GUIDE, instructions: workbenchManager.artifactGuide }
    case 'workspace.instructions':
      if (params.action === 'save') return workbenchManager.setInstructions(params.instructions)
      return { defaults: DEFAULT_INSTRUCTIONS, instructions: workbenchManager.instructions }
    case 'workspace.computerAccess': {
      if (params.action === 'set') {
        await workbenchManager.setComputerPrefs({
          allowed: typeof params.allowed === 'boolean' ? params.allowed : undefined,
          silent: typeof params.silent === 'boolean' ? params.silent : undefined,
          fallback: params.fallback,
          notifyMode: params.notifyMode,
        })
        if (params.allowed === false) workspaceTools.computer.stop()
      }
      // Unknown is not "denied": the settings page must not send the user to grant it again.
      let access = { supported: process.platform === 'darwin', trusted: false, screenRecording: false, accessUnknown: true }
      try {
        access = await workspaceTools.computer.access()
      } catch {}
      return {
        allowed: workbenchManager.computerAccess,
        ...workbenchManager.getComputerPrefs(),
        ...access,
      }
    }
    case 'workspace.desktop':
      if (params.action === 'open') return desktopViewer.open(params)
      if (params.action === 'end') mobileLink.remote.screen.end(params.id ? String(params.id) : null)
      if (params.action === 'copy') return copyText(params.text)
      if (params.action === 'paste') return { text: await readText() }
      return { viewers: mobileLink.remote.screen.viewers() }
    case 'workspace.activity':
      return workspaceTools.activity(params)
    case 'workspace.computer':
    case 'workspace.terminal':
    case 'workspace.browser':
    case 'workspace.simulator':
      return workspaceTools.call(method.slice('workspace.'.length), params)
    case 'meta.catalog':
      return serializeCatalog()
    case 'meta.history':
      return {
        history: recentHistory.map(({ id, at, platform, actionLabel, account, ok, count, errorCode, durationMs }) => ({
          id,
          at,
          platform,
          actionLabel: actionLabel || '数据操作',
          account: account ?? null,
          ok: Boolean(ok),
          count: count ?? null,
          errorCode: errorCode ?? null,
          durationMs: Number(durationMs || 0),
        })),
        activeStreams: [...activeStreams.values()].map(({ streamId, platform, account, startedAt, count }) => ({
          streamId,
          platform,
          actionLabel: '实时订阅流',
          account,
          startedAt,
          count,
        })),
      }
    case 'command.run':
      return runCommand(params)
    case 'command.stream.stop': {
      const entry = activeStreams.get(String(params.streamId || ''))
      if (!entry) return { stopped: false }
      entry.controller.abort()
      return { stopped: true, streamId: entry.streamId }
    }
    case 'auth.list':
    case 'auth.overview':
    case 'auth.updateMeta':
    case 'auth.health':
    case 'auth.status':
    case 'auth.login':
    case 'auth.use':
    case 'auth.logout':
      return accountRpc(method, params, { log })
    case 'browser.sessions':
      return { sessions: await browser.listSessions(params.sessionId ? String(params.sessionId) : undefined) }
    case 'browser.status': {
      const vault = await resolveVaultCdpUrl({ profile: 'hsocial-vault' })
      const port9222 = await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222')
      try {
        await resolveAutoConnectCdpUrl()
        return {
          desktopChromeReady: true,
          vaultChromeReady: Boolean(vault),
          activeSource: 'desktop_chrome',
          tccBlocked: false,
          remoteDebuggingOff: false,
          collectionMode: 'headless_http_background',
          chromeMcpDefaultMounted: workbenchManager.isPluginEnabled('chrome-devtools'),
        }
      } catch (err) {
        const e = toHsocialError(err)
        const detail = e.detail && typeof e.detail === 'object' ? e.detail : {}
        return {
          desktopChromeReady: Boolean(port9222),
          vaultChromeReady: Boolean(vault),
          activeSource: port9222 ? 'port_9222' : 'desktop_chrome_unconnected',
          tccBlocked: !port9222 && Boolean(detail.tccBlocked),
          remoteDebuggingOff: !port9222 && Boolean(detail.remoteDebuggingOff),
          errorCode: e.code,
          message: sanitizePublicBusinessError(e.message, '暂时无法连接浏览器'),
          hint:
            sanitizePublicBusinessError(e.hint, '') ||
            '请在你当前使用的真实 Google Chrome 中开启 chrome://inspect/#remote-debugging，提取凭证后后续采集全程纯后台无头运行',
          collectionMode: 'headless_http_background',
          chromeMcpDefaultMounted: workbenchManager.isPluginEnabled('chrome-devtools'),
        }
      }
    }
    case 'browser.registerAuthorizedPort': {
      const content = String(params.content || '')
      const userDataDir = String(params.userDataDir || 'authorized-desktop-chrome')
      const parsed = parseDevToolsActivePortText(content)
      if (!parsed) {
        throw new HsocialError(
          'USAGE',
          '所选 Chrome 目录中未读取到有效的 DevToolsActivePort，请确认已在当前 Chrome 地址栏打开 chrome://inspect/#remote-debugging 并勾选启用远程调试',
        )
      }
      const reachable = await isLocalCdpPortOpen(parsed.port)
      if (!reachable) {
        throw new HsocialError(
          'NETWORK',
          `读取到 Chrome 调试端口 ${parsed.port}，但端口当前未监听。请在真实 Chrome 中确认已开启 chrome://inspect/#remote-debugging`,
        )
      }
      const saved = await saveAuthorizedDesktopChromeCdp(parsed.wsUrl, userDataDir)
      return {
        desktopChromeReady: true,
        port: saved.port,
        userDataDir: saved.userDataDir,
      }
    }
    case 'browser.launchSubAccount':
      return launchSubAccount(params)
    case 'browser.launch':
      return browser.launch({
        sessionId: params.sessionId ? String(params.sessionId) : 'default',
        profile: params.profile ? String(params.profile) : 'hsocial-vault',
        url: params.url ? String(params.url) : undefined,
        headless: false,
      })
    case 'browser.connect': {
      const sid = params.sessionId ? String(params.sessionId) : 'default'
      const active = browser.listSessions().find((s) => s.session_id === sid)
      if (active) return { ...active, reused: true }
      try {
        return await browser.connect({
          sessionId: sid,
          autoConnect: params.autoConnect !== false && !params.cdpUrl,
          cdpUrl: params.cdpUrl ? String(params.cdpUrl) : undefined,
          newTab: false,
        })
      } catch (err) {
        if (!params.cdpUrl && (await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222'))) {
          return browser.connect({ sessionId: sid, autoConnect: false, cdpUrl: 'http://127.0.0.1:9222', newTab: false })
        }
        throw err
      }
    }
    case 'browser.capture':
      return capturePlatformSession(browser, {
        sessionId: params.sessionId ? String(params.sessionId) : 'default',
        platform: String(params.platform || ''),
        account: params.account ? String(params.account) : 'default',
        scope: params.scope ? String(params.scope) : 'main',
        openLoginIfNeeded: params.openLoginIfNeeded !== false,
        verify: true,
        overwrite: params.overwrite === true,
        setCurrent: params.setCurrent,
        confirm: params.confirm === true,
      })
    case 'browser.captureOneClick': {
      if (usesAutoSlot(params) && params.confirm !== true) {
        throw new HsocialError('CONFIRM_REQUIRED', '自动绑定或刷新账号需要确认')
      }
      const pending = pendingSubAccounts.get(params.sessionId)
      const mode = pending || params.mode === 'isolated' ? 'isolated' : 'desktop'
      const sid = params.sessionId ? String(params.sessionId) : mode === 'desktop' ? 'desktop-bind' : 'isolated-bind'
      const pid = String(params.platform || '')
      const activePlatform = findActivePlatform(pid)
      const spec = getPlatformCaptureSpec(activePlatform)
      if (!spec || !activePlatform) {
        throw new HsocialError('USAGE', `未知或不支持浏览器采集的平台：${pid}`)
      }
      let closeAfter = false
      if (pending) {
        if (pending.platform !== pid || (params.profile && params.profile !== pending.profile) ||
          !browser.listSessions().some((s) => s.session_id === sid && s.profile === pending.profile)) {
          throw new HsocialError('USAGE', '独立登录窗口已关闭或与目标账号不匹配')
        }
      } else if (mode === 'isolated') {
        const liveVault = await resolveVaultCdpUrl({ profile: params.profile ? String(params.profile) : 'hsocial-vault' })
        if (liveVault && !browser.listSessions().some((s) => s.session_id === sid)) {
          await browser.connect({
            sessionId: sid,
            autoConnect: false,
            cdpUrl: liveVault.wsUrl,
            newTab: params.openLoginIfNeeded !== false,
          })
        } else {
          await browser.launch({
            sessionId: sid,
            profile: params.profile ? String(params.profile) : 'hsocial-vault',
            url: spec.loginUrl,
            headless: false,
          })
        }
      } else {
        // 直连用户当前已打开的真实 Google Chrome，绝不私自拉起独立或无头浏览器
        const existing = browser.listSessions().find((s) => s.session_id === sid)
        if (!existing) {
          closeAfter = true
          try {
            await browser.connect({
              sessionId: sid,
              autoConnect: !params.cdpUrl,
              cdpUrl: params.cdpUrl ? String(params.cdpUrl) : undefined,
              newTab: false,
            })
          } catch (err) {
            if (!params.cdpUrl && (await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222'))) {
              await browser.connect({
                sessionId: sid,
                autoConnect: false,
                cdpUrl: 'http://127.0.0.1:9222',
                newTab: false,
              })
            } else {
              throw err
            }
          }
        }
      }
      try {
        return await captureAccount(params, sid, pid)
      } finally {
        if (closeAfter) {
          await browser.close(sid).catch(() => {})
        }
      }
    }
    case 'browser.autoBindAll': {
      if (params.confirm !== true) {
        throw new HsocialError('CONFIRM_REQUIRED', '批量从当前真实 Chrome 扫描并写入登录凭证需要确认')
      }
      const sid = 'desktop-autobind'
      if (browser.listSessions().some((s) => s.session_id === sid)) {
        throw new HsocialError('USAGE', '已有批量绑定正在进行，请稍后重试')
      }
      try {
        await browser.connect({
          sessionId: sid,
          autoConnect: !params.cdpUrl,
          cdpUrl: params.cdpUrl ? String(params.cdpUrl) : undefined,
          newTab: false,
        })
      } catch (err) {
        if (!params.cdpUrl && (await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222'))) {
          await browser.connect({ sessionId: sid, autoConnect: false, cdpUrl: 'http://127.0.0.1:9222', newTab: false })
        } else {
          throw err
        }
      }
      const targetPlatforms = ACTIVE_PLATFORMS
        .filter((p) => Boolean(getPlatformCaptureSpec(p)))
        .map((p) => p.id)
      const bound = []
      const skipped = []
      try {
        for (const pid of targetPlatforms) {
          try {
            const res = await captureAccount(params, sid, pid, true)
            if (res.status === 'saved') {
              bound.push(redact(res))
            } else {
              const reason =
                res.status === 'verification_failed'
                  ? '在线校验未通过'
                  : res.status === 'waiting_for_user_login'
                    ? '未登录'
                    : String(res.status || '跳过')
              skipped.push({
                platform: pid, status: res.status, reason,
                ...(res.status === 'verification_failed' ? publicCaptureFailure(res) : {}),
              })
            }
          } catch (err) {
            const failure = publicCaptureFailure(serializeError(err))
            skipped.push({ platform: pid, status: 'error', reason: failure.message, ...failure })
          }
        }
        return {
          scannedCount: targetPlatforms.length,
          boundCount: bound.length,
          bound,
          skipped,
          source: 'desktop_chrome_live',
        }
      } finally {
        await browser.close(sid).catch(() => {})
      }
    }
    case 'browser.installChromeMcp': {
      if (!params.confirm) {
        throw new HsocialError('CONFIRM_REQUIRED', '同步安装 Google Chrome MCP 到本机 AI 代理需要确认')
      }
      return installMcpConfig({
        agent: params.agent || 'all',
        withChromeDevtools: true,
        replace: true,
      })
    }
    case 'browser.close':
      pendingSubAccounts.delete(params.sessionId)
      return browser.close(params.sessionId ? String(params.sessionId) : 'default')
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
    case 'mcp.preview':
      return installMcpConfig({ agent: 'json', withChromeDevtools: Boolean(params.withChromeDevtools) })
    case 'mcp.install': {
      if (!params.confirm) throw new HsocialError('CONFIRM_REQUIRED', '写入外部 Agent MCP 配置文件需要确认')
      return installMcpConfig({
        agent: params.agent || 'json',
        withChromeDevtools: Boolean(params.withChromeDevtools),
        replace: Boolean(params.replace),
      })
    }
    case 'system.stats':
      if (params?.detailed === true) {
        return {
          hostId: mobileLink.identity?.hostId ?? null,
          hostName: mobileLink.hostName,
          ...(await collectSystemTelemetryDetailed(mobileLink.startedAt, {
            runtimeMetrics: getLocalRuntimeMetrics,
            includeTopProcesses: params?.includeTopProcesses !== false,
          })),
        }
      }
      return { hostId: mobileLink.identity?.hostId ?? null, hostName: mobileLink.hostName, ...collectSystemTelemetry(mobileLink.startedAt) }
    case 'dashboard.snapshot':
      return {
        ...dashboardStore.getSnapshot(),
        hotCapablePlatforms: [],
      }
    case 'dashboard.dataset':
      return { dataset: dashboardStore.getDataset(String(params.id || '')) }
    case 'dashboard.deleteDataset':
      return { ok: dashboardStore.deleteDataset(String(params.id || '')) }
    case 'dashboard.clearOperations':
      dashboardStore.clearOperations()
      return { ok: true }
    case 'cli.exec': {
      const args = Array.isArray(params.args) ? params.args.map(String) : []
      if (args.length === 0) throw new HsocialError('USAGE', '缺少采集或操作参数')
      const parsed = parseArgv(args.filter(arg => arg !== '--pretty'), collectOptionKinds(ACTIVE_PLATFORMS))
      const [platform, resource, action] = parsed.positionals
      const isReadOnlyAuth = resource === 'auth' && (action === 'status' || action === 'list')
      const globalWrite = (platform === 'config' && !['get','list','path'].includes(resource)) ||
        (platform === 'browser' && !['status','sessions','list'].includes(resource)) || platform === 'mcp'
      const isWrite = !parsed.global.help && (globalWrite || (!isReadOnlyAuth && Boolean(action) && !READ_ACTIONS.has(action)))
      if (isWrite && params.confirm !== true) {
        throw new HsocialError('CONFIRM_REQUIRED', '当前操作包含写入动作，请确认后再继续')
      }
      const res = await runHsocialCliSubprocess(args, {
        timeoutMs: Number(params.timeoutMs || 45_000),
        source: 'cli',
        store: dashboardStore,
      })
      return {
        ok: Boolean(res.ok),
        platformId: res.platformId || platform || '',
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        durationMs: res.durationMs ?? 0,
        datasetIds: Array.isArray(res.datasetIds) ? res.datasetIds : [],
        count: typeof res.count === 'number' ? res.count : 0,
        errorCode: res.errorCode ?? null,
        error: res.error ? sanitizePublicBusinessError(res.error) : null,
      }
    }
    // ==================== ACP Agent & Model Selection Host ====================
    case 'acp.workspace':
      return describeWorkspace(workbenchManager, params)
    case 'acp.agents':
      return acpHost.listPublicAgents({ refresh: Boolean(params.refresh), discoverModels: params.discoverModels === true })
    case 'acp.checkAgentUpdates': {
      const checkRes = await agentManager.checkUpdates({ force: params.force !== false })
      const catalog = await acpHost.listPublicAgents({ refresh: false })
      const updatesAvailableCount = catalog.agents.filter((a) => a.updateAvailable).length
      return {
        ...catalog,
        checked: checkRes.checked,
        updatesAvailableCount,
      }
    }
    case 'acp.installAgent': {
      const agentId = String(params.agentId || '').trim()
      const res = await agentManager.installOrUpdateAgent(agentId, { action: 'install', trigger: 'manual' })
      const catalog = await acpHost.listPublicAgents({ refresh: true })
      return { ...res, catalog }
    }
    case 'acp.oneClickSetup': {
      const requested = Array.isArray(params.agentIds) && params.agentIds.length > 0
        ? params.agentIds.map((x) => String(x || '').trim()).filter(Boolean)
        : ['codex', 'claude-code']
      const validIds = [...new Set(requested)].filter((id) => {
        const spec = getAgentLifecycleSpec(id)
        return Boolean(spec && spec.supportsAutoInstall)
      })
      if (validIds.length === 0) {
        throw new HsocialError('USAGE', '未选择支持一键安装的 AI 智能体')
      }
      if (params.enableAutoUpdate !== false) {
        agentManager.updateSettings({ autoUpdateEnabled: true })
      }
      const before = await acpHost.listPublicAgents({ refresh: false })
      const alreadyReadyIds = validIds.filter((id) => before.agents.some((a) => a.id === id && a.installed))
      const pendingIds = validIds.filter((id) => !alreadyReadyIds.includes(id))
      const preferredNow =
        validIds.map((id) => before.agents.find((a) => a.id === id && a.installed)).find(Boolean) ||
        before.agents.find((a) => a.installed) ||
        null
      const recommendedSelection = preferredNow
        ? {
            agentId: preferredNow.id,
            modelId: preferredNow.defaultModel || preferredNow.models[0]?.id || '',
            effort: preferredNow.defaultEffort ?? null,
          }
        : null

      if (pendingIds.length > 0) {
        oneClickSetupController?.abort()
        const controller = new AbortController()
        oneClickSetupController = controller
        void (async () => {
          const installedIds = []
          const failedIds = []
          try {
            for (const id of pendingIds) {
              if (controller.signal.aborted || disposal) break
              try {
                await agentManager.installOrUpdateAgent(id, { action: 'install', trigger: 'manual' })
                installedIds.push(id)
              } catch {
                failedIds.push(id)
              }
            }
            if (!controller.signal.aborted && !disposal) {
              await acpHost.listPublicAgents({ refresh: true }).catch(() => {})
              emitEvent({
                channel: 'agent:lifecycle',
                reason: 'one_click_setup_completed',
                installedIds,
                failedIds,
              })
            }
          } finally {
            if (oneClickSetupController === controller) oneClickSetupController = null
          }
        })()
      }

      return {
        ok: true,
        started: pendingIds.length > 0,
        pendingIds,
        alreadyReadyIds,
        catalog: before,
        recommendedSelection,
      }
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
            results.push({
              agentId: t.id,
              ok: false,
              error: sanitizePublicBusinessError(err instanceof Error ? err.message : String(err), '更新失败'),
            })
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
    case 'onboarding.get':
      return { onboarding: agentManager.getOnboardingState() }
    case 'onboarding.save':
      return { onboarding: agentManager.saveOnboardingState(params) }
    case 'acp.sessions': {
      const botSessionIds = (botManager.bots || [])
        .map((b) => b.mainSessionId)
        .filter((sid) => typeof sid === 'string' && sid.length > 0)
      return {
        sessions: dashboardStore.listSessions(),
        activeSessionIds: [...acpHost.activeRuns.keys()],
        botSessionIds,
      }
    }
    case 'acp.getSession': {
      const sid = String(params.sessionId || '')
      return {
        session: acpHost.getSanitizedSession(sid),
        running: acpHost.activeRuns.has(sid),
        latestEventSeq: acpHost.getSessionLatestEventSeq(sid),
      }
    }
    case 'acp.events': {
      const sid = String(params.sessionId || '')
      const batch = acpHost.getSessionEventBatch({
        sessionId: sid,
        afterSeq: Number(params.afterSeq || 0),
        limit: Number(params.limit || 200),
      })
      return {
        sessionId: sid,
        ...batch,
      }
    }
    case 'acp.createSession':
      return { session: acpHost.enrichSessionForClient(acpHost.createSession(params)) }
    case 'acp.delegateSession': {
      const parentSessionId = String(params.parentSessionId || '').trim()
      const parent = parentSessionId ? dashboardStore.getSession(parentSessionId) : null
      if (!parent) throw new HsocialError('NOT_FOUND', '未找到父会话，无法委派子 Agent')
      const prompt = String(params.prompt || '').trim()
      if (!prompt) throw new HsocialError('INVALID_INPUT', '请输入要委派给子 Agent 的任务指令')
      const parentMode = parent.permissionMode || 'readonly'
      const requestedMode = params.permissionMode ? String(params.permissionMode) : parentMode
      const modeRank = { readonly: 0, confirm_writes: 1, full: 2 }
      const childMode =
        (modeRank[requestedMode] ?? 0) <= (modeRank[parentMode] ?? 0) ? requestedMode : parentMode
      const child = acpHost.createSession({
        title: String(params.title || '').trim() || prompt.slice(0, 42),
        agentId: String(params.agentId || parent.agentId || 'codex'),
        modelId: params.modelId !== undefined ? String(params.modelId) : '',
        effort: params.effort !== undefined ? params.effort : null,
        permissionMode: childMode,
        parentSessionId: parent.id,
        projectId: parent.projectId,
        mcpServerIds: parent.mcpServerIds,
        delegateRole: params.delegateRole ? String(params.delegateRole) : null,
      })
      void acpHost
        .sendPrompt({
          sessionId: child.id,
          text: prompt,
          agentId: child.agentId,
          modelId: child.modelId,
          effort: child.effort,
          permissionMode: child.permissionMode,
        })
        .catch(() => {})
      return {
        session: sanitizeSessionForClient(child),
        sessions: dashboardStore.listSessions(),
      }
    }
    case 'acp.updateSession': {
      const session = acpHost.enrichSessionForClient(acpHost.updateSessionConfig(params))
      return { session, running: acpHost.activeRuns.has(session.id) }
    }
    case 'acp.compactSession': {
      const res = acpHost.compactSession(String(params.sessionId || ''))
      return {
        session: acpHost.enrichSessionForClient(res.session),
        compacted: res.compacted,
        removedCount: res.removedCount,
        running: false,
      }
    }
    case 'acp.deleteSession':
      return { ok: acpHost.deleteSession(String(params.sessionId || '')) }
    case 'acp.archiveSessions': {
      const botSessionIds = (botManager.bots || [])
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
        sessions: dashboardStore.listSessions(),
      }
    }
    case 'acp.prompt':
      return acpHost.sendPrompt(params)
    case 'acp.saveAttachment': {
      const ALLOWED_MIMES = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/bmp': 'bmp',
      }
      const mime = String(params?.mime || 'image/png').toLowerCase().trim()
      const ext = ALLOWED_MIMES[mime]
      if (!ext) {
        throw new HsocialError('USAGE', '仅支持粘贴 PNG / JPG / WebP / GIF / BMP 格式图片')
      }
      const rawB64 = String(params?.base64 || '').replace(/^data:[^;]+;base64,/, '').trim()
      if (!rawB64) throw new HsocialError('USAGE', '图片内容为空')
      if (rawB64.length > 22 * 1024 * 1024) {
        throw new HsocialError('USAGE', '图片体积超出 15 MiB 上限')
      }
      const buf = Buffer.from(rawB64, 'base64')
      if (buf.length === 0 || buf.length > 15 * 1024 * 1024) {
        throw new HsocialError('USAGE', '图片体积无效或超出 15 MiB 上限')
      }
      const attachDir = join(hsocialHome(), 'attachments')
      await mkdir(attachDir, { recursive: true, mode: 0o700 })
      const st = await lstat(attachDir)
      if (st.isSymbolicLink()) {
        throw new HsocialError('FORBIDDEN', '附件目录不能为符号链接')
      }
      const id = `img_${randomUUID().slice(0, 10)}`
      const safeOrigName = String(params?.name || `pasted-${id}.${ext}`)
        .replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_')
        .slice(0, 64)
      const fileName = `${id}.${ext}`
      const fullPath = resolve(attachDir, fileName)
      if (!fullPath.startsWith(resolve(attachDir))) {
        throw new HsocialError('FORBIDDEN', '非法附件路径')
      }
      await writeFileAtomic(fullPath, buf)
      return {
        id,
        name: safeOrigName || fileName,
        mime,
        size: buf.length,
        path: fullPath,
      }
    }
    case 'acp.cancel':
      return acpHost.cancelPrompt(String(params.sessionId || ''))
    case 'acp.cancelWatch':
      return { ok: acpHost.cancelWatch(String(params.sessionId || '')) }
    case 'acp.stopBackgroundTask':
      return acpHost.stopBackgroundTask({ sessionId: String(params.sessionId || ''), taskId: String(params.taskId || '') })
    case 'acp.dequeue':
      return acpHost.dequeuePrompt({
        sessionId: String(params.sessionId || ''),
        queueId: params.queueId ? String(params.queueId) : undefined,
      })
    case 'acp.permission':
      return acpHost.respondPermission({
        sessionId: String(params.sessionId || ''),
        permissionId: String(params.permissionId || ''),
        decision: String(params.decision || 'reject'),
        remote: Boolean(params.remote),
      })
    case 'acp.answerQuestion':
      return acpHost.respondQuestion({
        sessionId: String(params.sessionId || ''),
        questionId: String(params.questionId || ''),
        action: String(params.action || 'cancel'),
        answers: params.answers && typeof params.answers === 'object' ? params.answers : {},
      })
    // ==================== Right-Side Document & Artifact Preview (HTML / Word / PDF / Excel) ====================
    case 'files.list': {
      const list = await listPreviewableFiles({ projects: workbenchManager.previewProjects(params.remote), scope: params.projectId, forceRefresh: Boolean(params.forceRefresh) })
      const files = list.map(({ realPath, mtimeMs, ...pub }) => pub)
      return { files }
    }
    case 'files.read':
      return readPreviewFilePayload(String(params.target || ''), {
        projects: workbenchManager.previewProjects(params.remote),
        original: params.original === true,
        stream: params.stream === true && !params.remote,
        forceRefresh: Boolean(params.forceRefresh),
      })
    // These read every project on this computer, so they are never offered to paired devices.
    case 'files.readChunk':
    case 'files.probe':
    case 'artifacts.list':
    case 'artifacts.thumb': {
      if (params.remote) throw new HsocialError('FORBIDDEN', '仅本机可用')
      const context = { manager: workbenchManager, store: dashboardStore }
      if (method === 'files.probe') return probeTargets(params.targets, context)
      if (method === 'artifacts.list') return listGallery({ ...context, forceRefresh: Boolean(params.forceRefresh) })
      if (method === 'artifacts.thumb') return galleryThumb(params.target, context)
      const { item } = await resolveAnyTarget(String(params.target || ''), context)
      return readItemChunk(item, params.offset, String(params.version || ''))
    }
    case 'files.readAgent':
      return readAgentFile(params, { manager: workbenchManager, store: dashboardStore, remote: Boolean(params.remote) })
    case 'files.parseXlsxBase64': {
      const b64 = String(params.base64 || '')
      if (b64.length > 14 * 1024 * 1024) {
        throw new HsocialError('USAGE', 'Excel 文件体积超出内联解析上限')
      }
      const parsed = await parseXlsxBuffer(Buffer.from(b64, 'base64'))
      return { sheets: parsed.sheets, truncated: parsed.truncated }
    }
    case 'files.parsePptxBase64': {
      const b64 = String(params.base64 || '')
      if (b64.length > 14 * 1024 * 1024) {
        throw new HsocialError('USAGE', 'PPTX 文件体积超出内联解析上限')
      }
      const parsed = await parsePptxBuffer(Buffer.from(b64, 'base64'))
      return { slides: parsed.slides, totalSlides: parsed.totalSlides, truncated: parsed.truncated }
    }
    case 'files.openExternal':
    case 'files.reveal':
      if (attachmentTargetId(params.target)) {
        return mobileLink.transfers.openInOs(attachmentTargetId(params.target), method === 'files.reveal')
      }
      if (isAgentFileTarget(params.target)) {
        return openAgentFile(params.target, method === 'files.reveal', { manager: workbenchManager, store: dashboardStore })
      }
      return openPreviewFileInOs(String(params.target || ''), method === 'files.reveal', workbenchManager.projects)
    // ==================== Mobile & Multi-Device Peer Mesh (手机端 / 电脑 / Linux 服务器互联) ====================
    case 'mobile.status':
      return mobileLink.status()
    case 'mobile.setHostName': {
      const st = await mobileLink.setHostName(String(params.name || ''))
      peerMesh.localName = mobileLink.hostName
      if (meshDiscovery.active) void meshDiscovery.syncNow().catch(() => {})
      return st
    }
    case 'mobile.setEnabled': {
      await mobileReady
      const st = params.enabled === true && params.relayUrl === undefined
        ? await accountStore.syncMobileRelays(mobileLink, { enable: true })
        : await mobileLink.setEnabled({ enabled: params.enabled === true, relayUrl: params.relayUrl })
      if (meshDiscovery.active) void meshDiscovery.syncNow().catch(() => {})
      return st
    }
    case 'mobile.quickSetup': {
      // P1-N05 / P1-N06: 默认保留既有私有中继配置；先创建配对再采集最新状态快照，保证返回代际一致
      await mobileReady
      await accountStore.syncMobileRelays(mobileLink, { enable: true, extra: params.relayUrl })
      const pairing = params.createPairing === false ? null : mobileLink.createPairing()
      const status = mobileLink.status()
      return { status, pairing }
    }
    case 'mobile.diagnose':
      return diagnoseMobileMesh()
    case 'mobile.linuxDeploySpec':
      return buildLinuxDeploySpec(params)
    case 'mobile.createPairing':
      return mobileLink.createPairing()
    case 'mobile.cancelPairing':
      return mobileLink.cancelPairing()
    case 'mobile.approvePairing':
      return mobileLink.approvePairing({
        requestId: String(params.requestId || ''),
        approve: params.approve === true,
        grant: params.grant !== undefined ? String(params.grant) : undefined,
        bidirectional: params.bidirectional !== false,
      })
    case 'mobile.revokeDevice':
      return mobileLink.revokeDevice(String(params.deviceId || ''))
    case 'mobile.renameDevice':
      return mobileLink.renameDevice(String(params.deviceId || ''), String(params.name || ''))
    case 'mobile.setRemote':
      return mobileLink.setDeviceRemote(String(params.deviceId || ''), params.enabled === true)
    case 'mobile.setGrant':
      return mobileLink.setDeviceGrant(String(params.deviceId || ''), String(params.grant || ''))
    case 'peers.status':
      return peerMesh.status()
    case 'peers.discovery':
      return meshDiscovery.status()
    case 'peers.scan':
      return meshDiscovery.syncNow({ scanLan: true })
    case 'peers.invite':
      return meshDiscovery.sendInvite({
        toHostId: String(params.toHostId || ''),
        grant: params.grant !== undefined ? String(params.grant) : 'confirm_writes',
      })
    case 'peers.respondInvite':
      return meshDiscovery.respondInvite({
        inviteId: String(params.inviteId || ''),
        approve: params.approve === true,
        grant: params.grant !== undefined ? String(params.grant) : 'confirm_writes',
      })
    case 'peers.respondMobileRequest':
      return meshDiscovery.respondMobileRequest({
        requestId: String(params.requestId || ''),
        approve: params.approve === true,
        grant: params.grant !== undefined ? String(params.grant) : 'confirm_writes',
      })
    case 'peers.cancelInvite':
      return meshDiscovery.cancelOutgoingInvite(String(params.inviteId || ''))
    case 'peers.subscribe':
      return peerMesh.subscribeSession(String(params.hostId || ''), params.sessionId ? String(params.sessionId) : null)
    case 'peers.targets':
      return peerMesh.listTargets()
    case 'peers.pairLink': {
      const bidir = params.bidirectional === true
      if (bidir && !mobileLink.settings?.enabled) {
        await mobileLink.setEnabled({ enabled: true })
      }
      return peerMesh.pairWithLink(String(params.link || ''), {
        bidirectional: bidir,
        reciprocalGrant: params.reciprocalGrant !== undefined ? String(params.reciprocalGrant) : 'confirm_writes',
      })
    }
    case 'peers.pairCode': {
      const bidir = params.bidirectional === true
      if (bidir && !mobileLink.settings?.enabled) {
        await mobileLink.setEnabled({ enabled: true })
      }
      return peerMesh.pairWithShortCode(String(params.code || ''), String(params.relayUrl || ''), {
        bidirectional: bidir,
        reciprocalGrant: params.reciprocalGrant !== undefined ? String(params.reciprocalGrant) : 'confirm_writes',
      })
    }
    case 'peers.cancelPairing':
      return peerMesh.cancelPairing()
    case 'peers.remove':
      await introductions.withdraw(String(params.hostId || ''))
      await mobileLink.declineIntroduced(peerMesh._savedDeviceId(peerMesh.saved.get(String(params.hostId || ''))))
      return peerMesh.removePeer(String(params.hostId || ''))
    case 'peers.reconnect':
      return peerMesh.reconnectPeer(String(params.hostId || ''))
    case 'peers.info':
      return peerMesh.callPeer(String(params.hostId || ''), 'peer.info', {}, 10_000)
    case 'peers.agents':
      return peerMesh.callPeer(String(params.hostId || ''), 'acp.agents', {
        refresh: Boolean(params.refresh), discoverModels: params.discoverModels === true,
      }, 20_000)
    case 'peers.sessions':
      return peerMesh.callPeer(String(params.hostId || ''), 'mobile.sessions', {}, 20_000)
    case 'peers.sessionDetail':
      return peerMesh.callPeer(String(params.hostId || ''), 'acp.getSession', { sessionId: String(params.sessionId || '') }, 20_000)
    case 'peers.createSession':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'acp.createSession',
        {
          expectedHostId: params.hostId,
          projectId: params.projectId,
          mcpServerIds: params.mcpServerIds,
          title: params.title,
          agentId: params.agentId,
          modelId: params.modelId,
          effort: params.effort,
          permissionMode: params.permissionMode,
        },
        20_000,
      )
    case 'peers.prompt':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'acp.prompt',
        {
          expectedHostId: params.hostId,
          clientRequestId: params.clientRequestId,
          attachmentIds: params.attachmentIds,
          projectId: params.projectId,
          mcpServerIds: params.mcpServerIds,
          sessionId: String(params.sessionId || ''),
          text: String(params.text || ''),
          agentId: params.agentId,
          modelId: params.modelId,
          effort: params.effort,
          permissionMode: params.permissionMode,
        },
        45_000,
      )
    case 'peers.cancel':
      return peerMesh.callPeer(String(params.hostId || ''), 'acp.cancel', { sessionId: String(params.sessionId || '') }, 15_000)
    case 'peers.updateSession': {
      const payload = { sessionId: String(params.sessionId || '') }
      if (params.title !== undefined) payload.title = String(params.title)
      if (params.agentId !== undefined) payload.agentId = String(params.agentId)
      if (params.modelId !== undefined) payload.modelId = String(params.modelId)
      if (params.effort !== undefined) payload.effort = params.effort === null ? null : String(params.effort)
      if (typeof params.fastMode === 'boolean') payload.fastMode = params.fastMode
      if (params.permissionMode !== undefined) payload.permissionMode = String(params.permissionMode)
      if (typeof params.pinned === 'boolean') payload.pinned = params.pinned
      if (typeof params.archived === 'boolean') payload.archived = params.archived
      return peerMesh.callPeer(String(params.hostId || ''), 'acp.updateSession', payload, 20_000)
    }
    case 'peers.deleteSession':
      return peerMesh.callPeer(String(params.hostId || ''), 'acp.deleteSession', { sessionId: String(params.sessionId || '') }, 20_000)
    case 'peers.archiveSessions': {
      const payload = {}
      if (Array.isArray(params.sessionIds)) payload.sessionIds = params.sessionIds
      if (params.olderThanDays !== undefined) payload.olderThanDays = Number(params.olderThanDays)
      if (params.projectId !== undefined) payload.projectId = params.projectId
      if (params.keepRecent !== undefined) payload.keepRecent = Number(params.keepRecent)
      if (params.keepRecentPerProject !== undefined) payload.keepRecentPerProject = Number(params.keepRecentPerProject)
      return peerMesh.callPeer(String(params.hostId || ''), 'acp.archiveSessions', payload, 20_000)
    }
    case 'peers.dequeue':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'acp.dequeue',
        {
          sessionId: String(params.sessionId || ''),
          ...(params.queueId !== undefined ? { queueId: String(params.queueId) } : {}),
        },
        15_000,
      )
    case 'peers.permission':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'acp.permission',
        {
          sessionId: String(params.sessionId || ''),
          permissionId: String(params.permissionId || ''),
          decision: String(params.decision || 'reject'),
        remote: Boolean(params.remote),
        },
        20_000,
      )
    case 'peers.answerQuestion':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'acp.answerQuestion',
        {
          sessionId: String(params.sessionId || ''),
          questionId: String(params.questionId || ''),
          action: String(params.action || 'cancel'),
          answers: params.answers && typeof params.answers === 'object' ? params.answers : {},
        },
        20_000,
      )
    case 'peers.dashboard':
      return peerMesh.callPeer(String(params.hostId || ''), 'mobile.dashboard', {}, 20_000)
    case 'peers.dataset':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'dashboard.dataset',
        { id: String(params.id || '') },
        20_000,
      )
    case 'peers.files':
      return peerMesh.callPeer(String(params.hostId || ''), 'mobile.files.list', { expectedHostId: params.hostId, projectId: params.projectId, forceRefresh: Boolean(params.forceRefresh) }, 20_000)
    case 'peers.fileRead':
      return peerMesh.callPeer(
        String(params.hostId || ''),
        'mobile.files.read',
        { expectedHostId: params.hostId, target: String(params.target || ''), original: params.original === true, forceRefresh: Boolean(params.forceRefresh) },
        30_000,
      )
    case 'peers.bots':
      return peerMesh.callPeer(String(params.hostId || ''), 'bots.list', {}, 20_000)
    // The key goes from this computer's config straight to the other device, never through the window.
    case 'providers.copyTo': {
      const hostId = String(params.hostId || ''), agentId = String(params.agentId || '')
      const provider = await providerSwitch.card(agentId, String(params.id || ''))
      return peerMesh.callPeer(hostId, 'providers.connect', { agentId, provider, expectedHostId: hostId }, 45_000)
    }
    // Deep link staging stays local to this desktop bridge so plaintext keys never bounce through the UI.
    case 'providers.stageDeepLink':
      return providerSwitch.stageDeepLink(String(params.url || ''), { allowCompatSchemes: params.allowCompatSchemes === true })
    case 'providers.testDeepLink': {
      const hostId = String(params.hostId || 'local').trim() || 'local'
      if (hostId === 'local') return providerSwitch.testStagedDeepLink(params.ticketId, params)
      const { agentId, provider } = providerSwitch.resolveStagedForPeer(params.ticketId, params)
      return peerMesh.callPeer(
        hostId,
        'providers.test',
        { agentId, provider: { base: provider.base, key: provider.key, protocol: provider.protocol }, expectedHostId: hostId },
        20_000,
      )
    }
    case 'providers.commitDeepLink': {
      const hostId = String(params.hostId || 'local').trim() || 'local'
      const mode = params.mode === 'save' || params.mode === 'apply' ? params.mode : 'connect'
      if (hostId === 'local') {
        const res = await providerSwitch.commitStagedDeepLink(params.ticketId, params)
        if (!res.applied) emitEvent({ channel: 'providers:changed', agentId: res.agentId, hostId: 'local' })
        return res
      }
      const { ticketId, agentId, provider } = providerSwitch.beginStagedPeerCommit(params.ticketId, params)
      let wroteRemote = false
      try {
        let state
        if (mode === 'save') {
          wroteRemote = true
          state = await peerMesh.callPeer(hostId, 'providers.save', { agentId, provider, expectedHostId: hostId }, 45_000)
        } else if (mode === 'apply') {
          wroteRemote = true
          state = await peerMesh.callPeer(hostId, 'providers.apply', { agentId, provider, expectedHostId: hostId }, 45_000)
        } else {
          // Probe strictly on the remote peer first so 404/HTML never auto-activates.
          const found = await peerMesh.callPeer(
            hostId,
            'providers.test',
            { agentId, provider: { base: provider.base, key: provider.key, protocol: provider.protocol }, expectedHostId: hostId },
            20_000,
          )
          const label = provider.name || '中转'
          if (found?.status === 'auth') {
            throw Object.assign(new Error(`${label} 不接受这个 Key，请检查是否复制完整`), { code: 'PROBE_AUTH_FAILED' })
          }
          if (found?.status === 'unreachable' || found?.status === 'error') {
            throw Object.assign(new Error(`连不上 ${label}，请检查目标设备网络或地址`), { code: 'PROBE_UNREACHABLE' })
          }
          if (found?.status !== 'ok') {
            throw Object.assign(
              new Error(`${label} 未返回标准模型列表（HTTP ${found?.code ?? '未知'}）；如确认该服务可用，可点击「跳过检测直接启用」`),
              { code: 'PROBE_NO_MODELS' },
            )
          }
          const mapped = agentId === 'claude-code'
          const given = mapped
            ? Object.values(provider.models ?? {}).some((m) => typeof m === 'string' && m.trim())
            : typeof provider.models === 'string' && provider.models.trim()
          const picked = given ? provider.models : mapped ? {} : pickModel(agentId, Array.isArray(found.models) ? found.models : [])
          if (!mapped && !picked) {
            throw Object.assign(new Error(`${label} 返回的模型列表为空，请手动填写模型名`), { code: 'PROBE_NO_MODELS' })
          }
          wroteRemote = true
          state = await peerMesh.callPeer(
            hostId,
            'providers.apply',
            { agentId, provider: { ...provider, base: found.base || provider.base, models: picked }, expectedHostId: hostId },
            45_000,
          )
        }
        providerSwitch.finishStagedPeerCommit(ticketId, 'consumed')
        emitEvent({ channel: 'providers:changed', agentId, hostId })
        return { state, agentId, applied: mode !== 'save' }
      } catch (err) {
        const definiteNoWrite = !wroteRemote || ['grant_required', 'restricted', 'PROVIDER_CONFIG', 'PROBE_AUTH_FAILED', 'PROBE_UNREACHABLE', 'PROBE_NO_MODELS'].includes(err?.code)
        providerSwitch.finishStagedPeerCommit(ticketId, definiteNoWrite ? 'retryable' : 'uncertain')
        throw err
      }
    }
    case 'providers.discardDeepLink':
      return providerSwitch.discardStagedDeepLink(params.ticketId)
    case 'peers.rpc': {
      const REMOTE_SETTINGS_METHODS = new Set([
        ...TRANSFER_METHODS,
        'files.list',
        'files.readAgent',
        'peer.info',
        'system.stats',
        'acp.workspace',
        'projects.files',
        'projects.readFile',
        'projects.gitStatus',
        'projects.gitBranches',
        'projects.gitSwitch',
        'projects.gitDiff',
        'config.list',
        'config.set',
        'config.unset',
        'doctor.run',
        'marketplace.list',
        'marketplace.status',
        'marketplace.setRegistry',
        'acp.agents',
        'acp.installAgent',
        'acp.updateAgent',
        'acp.checkAgentUpdates',
        'acp.updateAgentSettings',
        'acp.oneClickSetup',
        'acp.cancelAgentJob',
        ...PROVIDER_METHODS,
        ...LOGIN_METHODS,
        ...MEMORY_METHODS,
        ...SCHEDULER_METHODS,
        ...BOT_METHODS,
        'usage.summary',
        'usage.sessions',
        'usage.quotas',
        'remote.terminal',
      ])
      const hostId = String(params?.hostId || '').trim()
      const targetMethod = String(params?.method || '').trim()
      if (!hostId || !REMOTE_SETTINGS_METHODS.has(targetMethod)) {
        throw new HsocialError('FORBIDDEN', `不支持远端调用方法：${targetMethod || '(empty)'}`)
      }
      if (TRANSFER_METHODS.includes(targetMethod)) {
        return peerMesh.callPeer(hostId, targetMethod, { ...params.params, expectedHostId: hostId, viaDeviceId: undefined }, 30_000)
      }
      const timeoutMs = targetMethod.includes('install') || targetMethod.includes('update') || targetMethod.includes('Setup')
        ? 120_000
        : 25_000
      return peerMesh.callPeer(hostId, targetMethod, (params?.params && typeof params.params === 'object') ? params.params : {}, timeoutMs)
    }
    // ==================== Personal Agent Workbench (Projects & Plugins) ====================
    case 'projects.list':
      return { projects: await workbenchManager.getEnrichedProjects() }
    case 'projects.add':
      return { project: await workbenchManager.addProject(params || {}) }
    case 'projects.shareGit':
      return workbenchManager.setProjectSharing(params.id, 'shareGit', params.enabled)
    case 'projects.shareExports':
      return workbenchManager.setProjectExportSharing(params.id, params.enabled)
    case 'projects.remove': {
      const ok = await workbenchManager.removeProject(String(params.id || ''))
      if (ok) workspaceTools.clear((rec) => rec.project === params.id)
      return { ok }
    }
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
    case 'plugins.toggle':
      return workbenchManager.togglePlugin(String(params.id || ''), Boolean(params.enabled))
    case 'plugins.addCustom':
      return { plugin: await workbenchManager.addCustomPlugin(params || {}) }
    case 'plugins.removeCustom':
      return { ok: await workbenchManager.removeCustomPlugin(String(params.id || '')) }
    case 'mcp.catalog':
      return { catalog: workbenchManager.listMcpCatalog() }
    case 'mcp.add':
      return {
        plugin: await workbenchManager.addMcpServer({
          ...params,
          // Always the published entry, never one sent by the caller.
          marketItem: marketplaceManager.getSnapshot().catalog.find((item) => item.id === (params?.catalog ?? params?.catalogId)) ?? null,
        }),
      }
    case 'mcp.update':
      return { plugin: await workbenchManager.updateMcpServer(String(params.id || ''), params || {}) }
    case 'mcp.check':
      return workbenchManager.checkMcpServer(String(params.id || ''))
    case 'mcp.remove':
      return { ok: await workbenchManager.removeCustomPlugin(String(params.id || '')) }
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
    case 'skills.list':
      return { skills: await workbenchManager.scanSkills() }
    case 'skills.toggle':
      return workbenchManager.toggleSkill(
        String(params.id || ''),
        params.enabled,
        params.agents,
      )
    case 'skills.read':
      return workbenchManager.readSkillContent(String(params.id || params.slug || ''), { allowDisabled: true })
    case 'usage.summary':
      return usageReader.getSummary({ forceRefresh: Boolean(params.forceRefresh) })
    case 'usage.sessions':
      return usageReader.getSessions(params || {})
    case 'usage.quotas':
      return oauthQuotaReader.getAll({ forceRefresh: Boolean(params.forceRefresh) })
    // ==================== Bug Feedback & Local Crash Diagnostics (Local-Only) ====================
    case 'diagnostics.list':
      return diagnosticsManager.listCrashLogs(params || {})
    case 'diagnostics.recordUiError':
      return diagnosticsManager.recordUiError(params || {})
    case 'diagnostics.ackCrashNotice':
      return diagnosticsManager.acknowledgeCrashNotice()
    case 'diagnostics.clearLogs':
      return diagnosticsManager.clearCrashLogs()
    case 'diagnostics.ghStatus':
      return diagnosticsManager.getGhStatus()
    case 'diagnostics.previewIssue': {
      const agents = params?.includeEnv === false ? [] : acpHost.listInstalledAgentsFast()
      return diagnosticsManager.buildIssuePreview({
        ...(params || {}),
        appVersion,
        agents,
      })
    }
    case 'diagnostics.submitIssue':
      return diagnosticsManager.submitViaGh(params || {})
    // ==================== SSH One-Click VPS / Relay / AI Deployer ====================
    case 'vps.localKeys':
      return vpsDeployer.localKeys()
    case 'vps.probe':
      return vpsDeployer.probe(params || {})
    case 'vps.previewScript':
      return vpsDeployer.previewScript(params || {})
    case 'vps.deploy':
      return vpsDeployer.startDeploy(params || {})
    case 'vps.job':
      return { job: vpsDeployer.getJob(params?.jobId) }
    case 'vps.cancel':
      return vpsDeployer.cancel(params?.jobId)
    // ==================== Custom Relay Profiles & Local Update Prefs ====================
    case 'relay.list':
      await mobileReady
      return accountStore.listRelays(mobileLink.status())
    case 'relay.save':
    case 'relay.delete': {
      await mobileReady
      const result = method === 'relay.save'
        ? await accountStore.saveRelay(params || {}, mobileLink)
        : await accountStore.deleteRelay(String(params.id || ''), mobileLink)
      if (meshDiscovery.active) void meshDiscovery.syncNow().catch(() => {})
      return result
    }
    case 'relay.test':
      return accountStore.testRelay(params || {})
    case 'relay.activate': {
      await mobileReady
      const st = params.mode === 'off' ? await mobileLink.setEnabled({ enabled: false })
        : await accountStore.syncMobileRelays(mobileLink, { enable: true })
      if (meshDiscovery.active) void meshDiscovery.syncNow().catch(() => {})
      return { status: st, relays: await accountStore.listRelays(st) }
    }
    case 'updater.getPrefs':
      return accountStore.getUpdatePrefs()
    case 'updater.setPrefs':
      return accountStore.setUpdatePrefs(params || {})
    // ==================== Digital Employee Bots (hsocial Bots) ====================
    case 'bots.list':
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
        remote: Boolean(params.remote),
          editedContent: params.editedContent,
          note: params.note,
        }),
      }
    default:
      throw new HsocialError('USAGE', `未知 Bridge 方法：${method}`)
  }
}

const ALLOWED_ERROR_DETAIL_KEYS = new Set([
  'reason',
  'deviceCode',
  'expiresAt',
  'kind',
  'status',
  'code',
  'platform',
  'retryAfterMs',
  'retry_after',
  'verify_url',
  'account',
  'existingUin',
  'incomingUin',
  'existingAccount',
  'incomingAccount',
  'existingUserId',
  'incomingUserId',
  'pid',
  'cooldownRemainingSeconds',
  'port',
  'serverUrl',
  'candidates',
  'processes',
  'guard_warning',
  'guard_state',
  'cooldown_until',
  'uin', 'nickname', 'name', 'id', 'userId',
])

function sanitizeErrorDetailValue(v, depth = 0) {
  if (depth > 3) return undefined
  if (typeof v === 'string') {
    const clean = publicText(v)
    if (!clean || /[\r\n]/.test(clean)) return undefined
    return clean.slice(0, 240)
  }
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v
  if (Array.isArray(v)) {
    return v.slice(0, 20).map((item) => sanitizeErrorDetailValue(item, depth + 1)).filter((x) => x !== undefined)
  }
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v).slice(0, 16)) {
      if (!ALLOWED_ERROR_DETAIL_KEYS.has(k)) continue
      const clean = sanitizeErrorDetailValue(val, depth + 1)
      if (clean !== undefined) out[k] = clean
    }
    return out
  }
  return undefined
}

const PUBLIC_ERROR_CODES = new Set([
  'ERROR', 'USAGE', 'UNSUPPORTED', 'CONFIRM_REQUIRED', 'AUTH_REQUIRED', 'AUTH_EXPIRED',
  'NOT_IMPLEMENTED', 'NOT_FOUND', 'IMAGE_FETCH_FAILED', 'RISK_CONTROL', 'NETWORK', 'UPSTREAM', 'READONLY_MODE', 'LICENSE_REQUIRED',
  'LICENSE_TIER_REQUIRED', 'SEAT_LIMIT_REACHED', 'DEVICE_LIMIT_REACHED', 'PEER_LIMIT_REACHED', 'UNBIND_LIMIT', 'LINUX_NODE_NOT_ALLOWED', 'INVALID_LEASE_NONCE',
  'MESH_NODE_NOT_SYNCED', 'MESH_PEER_NOT_FOUND', 'MESH_PEER_KEY_CHANGED', 'INVITE_NOT_FOUND', 'RATE_LIMITED',
  'AGENT_ERROR', 'AGENT_UNAVAILABLE', 'AGENT_BUSY', 'AGENT_JOB_IN_PROGRESS', 'AGENT_INSTALL_FAILED',
  'AGENT_JOB_CANCELLED', 'SESSION_DELETED', 'STEER_FAILED', 'INIT_ABORTED',
  'PERMISSION_CHANGED', 'PROJECT_ACCESS', 'EVENT_LOG_DELETE_FAILED', 'SESSION_DELETE_FAILED',
  'PROVIDER_CONFIG', 'PROBE_NO_MODELS', 'PROBE_UNREACHABLE', 'PROBE_AUTH_FAILED',
  'COMMIT_IN_PROGRESS', 'COMMIT_UNCERTAIN', 'ACTIVE_CARD_SAVE_ONLY',
  'CROSS_ORIGIN_CONFIRM_REQUIRED', 'INSECURE_DOWNGRADE', 'ORIGIN_MISMATCH',
])

function serializeError(err) {
  const e = toHsocialError(err)
  const raw = redact(e.toJSON())
  const out = {
    code: PUBLIC_ERROR_CODES.has(err?.code) ? err.code : 'ERROR',
    message: sanitizePublicBusinessError(raw.message, '操作执行失败，请稍后重试'),
  }
  if (typeof raw.hint === 'string' && raw.hint.trim()) {
    const cleanHint = sanitizePublicBusinessError(raw.hint, '')
    if (cleanHint && !cleanHint.includes('\n')) out.hint = cleanHint.slice(0, 240)
  }
  if (raw.detail && typeof raw.detail === 'object' && !Array.isArray(raw.detail)) {
    const safeDetail = {}
    for (const [k, v] of Object.entries(raw.detail)) {
      if (!ALLOWED_ERROR_DETAIL_KEYS.has(k)) continue
      const clean = sanitizeErrorDetailValue(v, 0)
      if (clean !== undefined) safeDetail[k] = clean
    }
    if (Object.keys(safeDetail).length > 0) out.detail = safeDetail
  }
  return out
}

function disposeAll({ resume = false } = {}) {
  return disposal ??= disposeResources(resume)
}
async function disposeResources(resume) {
  clearInterval(updateTimer)
  for (const [, entry] of activeStreams) {
    try {
      entry.controller.abort()
    } catch {}
  }
  activeStreams.clear()
  oneClickSetupController?.abort()
  oneClickSetupController = null
  agentManager.dispose()
  vpsDeployer.dispose()
  schedulerService.dispose()
  botManager.dispose()
  google.dispose()
  workbenchManager.dispose()
  marketplaceManager.dispose()
  meshDiscovery.dispose()
  peerMesh.dispose()
  if (resume) acpHost.suspendForUpdate()
  mobileLink.dispose()
  await Promise.allSettled([
    mobileLink.remote.screen.dispose(),
    desktopViewer.dispose(),
    phoneScreens.dispose(),
    voiceInput.dispose(),
    workspaceTools.dispose(),
    acpHost.dispose(),
    browser.closeAll(),
  ])
}

// ================================================================ 传输层：stdio（Electron） / HTTP（本地开发预览）

if (process.argv.includes('--stdio')) {
  const MAX_STDIO_FRAME_BYTES = 14 * 1024 * 1024 // Strictly under Rust bridge.rs 16 MiB MAX_FRAME
  let writeChain = Promise.resolve()
  let stdoutClosed = false
  let shuttingDown = false
  const write = (obj) => {
    if (stdoutClosed || process.stdout.destroyed || !process.stdout.writable) {
      return writeChain
    }
    let payload = `${JSON.stringify(obj)}\n`
    if (Buffer.byteLength(payload, 'utf8') > MAX_STDIO_FRAME_BYTES) {
      payload = `${JSON.stringify({
        id: obj?.id ?? null,
        ok: false,
        error: {
          code: 'ERROR',
          message: '单次响应体积超过桌面桥接帧上限 (14 MiB)，请缩小单次读取范围或使用外部默认应用打开',
        },
      })}\n`
    }
    writeChain = writeChain.then(
      () =>
        new Promise((resolve) => {
          if (stdoutClosed || process.stdout.destroyed || !process.stdout.writable) {
            resolve()
            return
          }
          try {
            process.stdout.write(payload, (err) => {
              if (err) stdoutClosed = true
              resolve()
            })
          } catch {
            stdoutClosed = true
            resolve()
          }
        }),
    )
    return writeChain
  }
  eventSinks.add(write)
  localEventSinks.add(write)
  const inFlight = new Set()
  const rl = readline.createInterface({ input: process.stdin })
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      rl.close()
    } catch {}
    // Start reclaiming managed child processes immediately so a slow in-flight RPC cannot outlive Rust's reap budget (R2-M7)
    const disposePromise = disposeAll()
    if (!stdoutClosed) {
      await Promise.race([
        Promise.allSettled([...inFlight]).then(() => writeChain),
        new Promise((r) => setTimeout(r, 350)),
      ])
    }
    await disposePromise
    process.exit(0)
  }
  // Parent Tauri closing stdio raises an asynchronous EPIPE error event on stdout.
  // Handle it cleanly instead of letting it crash as an uncaughtException before disposeAll() runs.
  process.stdout.on('error', (err) => {
    stdoutClosed = true
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED' || err?.code === 'EOF') {
      void shutdown()
    }
  })
  process.stdin.on('error', () => {
    void shutdown()
  })
  rl.on('line', (line) => {
    if (shuttingDown) return
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      return
    }
    const task = (async () => {
      try {
        const result = await dispatch(req.method, req.params)
        await write({ id: req.id, ok: true, result })
        if (req.method === 'updater.install' && result.phase === 'restarting') void shutdown()
      } catch (err) {
        await write({ id: req.id, ok: false, error: serializeError(err) })
      }
    })().finally(() => inFlight.delete(task))
    inFlight.add(task)
  })
  rl.on('close', shutdown)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
} else if (process.argv.includes('--http')) {
  const portIdx = process.argv.indexOf('--port')
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) || 18621 : 18621

  const writeSse = (event) => {
    const line = `data: ${JSON.stringify(event)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(line)
      } catch {}
    }
  }
  eventSinks.add(writeSse)
  localEventSinks.add(writeSse)

  const server = http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('cross-origin-resource-policy', 'same-origin')
    const host = req.headers.host || ''
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
      res.writeHead(403).end()
      return
    }
    let url
    try { url = new URL(req.url || '/', `http://127.0.0.1:${port}`) }
    catch { res.writeHead(400).end(); return }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, mode: 'http-bridge' }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/updater/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' })
      const send = (event) => {
        if (event.channel === 'updater:status') res.write(`data: ${JSON.stringify(event)}\n\n`)
      }
      eventSinks.add(send)
      send({ channel: 'updater:status', status: await dispatch('updater.status') })
      res.on('close', () => eventSinks.delete(send))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/image') {
      try {
        const { contentType, buffer } = await fetchProxiedImage({
          url: url.searchParams.get('url') || '',
          platform: url.searchParams.get('platform') || '',
        })
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' })
        res.end(buffer)
      } catch (error) {
        res.writeHead(error instanceof ImageProxyError ? error.status : 502)
        res.end(error?.status === 400 ? 'invalid image url' : undefined)
      }
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      res.on('close', () => sseClients.delete(res))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/rpc') {
      const chunks = []
      let bytes = 0
      try {
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 16 * 1024 * 1024) { res.writeHead(413).end(); return }
          chunks.push(chunk)
        }
      } catch { res.destroy(); return }
      let payload
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: { code: 'USAGE', message: '无效 JSON 请求体' } }))
        return
      }
      try {
        const methodName = String(payload.method || '').trim()
        const wrappedMethod = methodName === 'peers.rpc' ? String(payload.params?.method || '').trim() : ''
        const needsStrictOrigin = (m) => m.startsWith('workspace.') || m.startsWith('voice.') || m.startsWith('vps.') || m.startsWith('providers.')
        if ((needsStrictOrigin(methodName) || needsStrictOrigin(wrappedMethod)) &&
            (req.headers.origin !== `http://${host}` || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))) {
          res.writeHead(403).end()
          return
        }
        const data = await dispatch(payload.method, payload.params)
        if (payload.method === 'updater.install' && data.phase === 'restarting') res.once('finish', shutdown)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, data }))
      } catch (err) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: serializeError(err) }))
      }
      return
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not Found' } }))
  })

  server.listen(port, '127.0.0.1')
  const shutdown = async () => {
    server.close()
    await disposeAll()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
