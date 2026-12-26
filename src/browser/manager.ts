import { execFile, spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { accessSync, constants, statSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { BlockList, createConnection, isIP } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { chromeProxyArg, findChrome } from '../core/chromium.js'
import { HsocialError } from '../core/errors.js'
import { isoNow, readTextIfExists, writeFileAtomic } from '../core/fsutil.js'
import { hsocialHome } from '../core/paths.js'
import * as rand from '../core/rand.js'
import { CdpClient, safeEndpointLabel } from './cdp.js'
import { launchQuietly, type ManagedProcess } from './quiet-launch.js'

/**
 * 托管与外接 Google Chrome 浏览器管理器（基于原生 CDP）：
 * - 托管模式仅由宿主配置（HSOCIAL_CHROME_PATH 或系统内置路径）查找浏览器，不接受模型传入可执行路径
 * - 使用 --remote-debugging-port=0 直接从子进程 stderr / DevToolsActivePort 获取专属 CDP WebSocket，杜绝端口抢占
 * - 默认严格限制回环地址（127.0.0.1 / localhost / ::1），外接远端 CDP 需宿主显式设置 HSOCIAL_ALLOW_REMOTE_CDP=1
 * - 快照不读取表单输入框原值，返回 URL 统一脱敏，截图仅允许以排他方式写入 ~/.hsocial/cache/screenshots/
 */

export const FINGERPRINT_SCRIPT = `(() => {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl");
  const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
  return {
    ua: navigator.userAgent,
    platform: navigator.platform,
    languages: Array.from(navigator.languages || []),
    language: navigator.language,
    cpu: typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null,
    memory: typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null,
    maxTouchPoints: typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : null,
    vendor: typeof navigator.vendor === "string" ? navigator.vendor : "",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    locale: Intl.DateTimeFormat().resolvedOptions().locale || "",
    screen: {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
      availLeft: typeof screen.availLeft === "number" ? screen.availLeft : 0,
      availTop: typeof screen.availTop === "number" ? screen.availTop : 0,
      colorDepth: screen.colorDepth,
      pixelDepth: screen.pixelDepth
    },
    window: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      dpr: window.devicePixelRatio || 1
    },
    webgl: {
      vendor: ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || "") : "",
      renderer: ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "") : ""
    },
    uaData: navigator.userAgentData ? {
      platform: navigator.userAgentData.platform || "",
      mobile: Boolean(navigator.userAgentData.mobile),
      brands: Array.isArray(navigator.userAgentData.brands) ? navigator.userAgentData.brands : []
    } : null
  };
})()`

export interface BrowserFingerprint {
  ua: string
  platform: string
  languages: string[]
  language: string
  cpu: number | null
  memory: number | null
  maxTouchPoints?: number | null
  vendor?: string
  timezone: string
  locale?: string
  screen: {
    width: number
    height: number
    availWidth: number
    availHeight: number
    availLeft?: number
    availTop?: number
    colorDepth: number
    pixelDepth: number
  }
  window: { innerWidth: number; innerHeight: number; outerWidth: number; outerHeight: number; dpr: number }
  webgl: { vendor: string; renderer: string }
  uaData: { platform: string; mobile: boolean; brands: { brand: string; version: string }[] } | null
}

export interface NetworkLogEntry {
  request_id: string
  url: string
  method: string
  resource_type: string
  status: number | null
  mime_type: string | null
  timestamp: string
}

export interface BrowserSession {
  id: string
  mode: 'managed' | 'connected'
  auto_connected?: boolean
  profile: string | null
  profile_dir: string | null
  cdp_url: string
  cdp: CdpClient
  process: ManagedProcess | null
  target_id: string
  owned_target_id?: string | null
  cdp_session_id: string
  network_logs: NetworkLogEntry[]
  unsub_network: (() => void)[]
  created_at: string
}

export interface LaunchBrowserOptions {
  sessionId?: string
  profile?: string
  url?: string
  proxy?: string | null
  headless?: boolean
  userAgent?: string
  windowSize?: { width: number; height: number }
  /** Pixels per CSS pixel. Screencasts are only sharp when the whole browser starts with it. */
  scaleFactor?: number
}

export type ChromeChannel = 'stable' | 'canary' | 'beta' | 'dev' | 'chromium' | 'edge'

export interface ConnectBrowserOptions {
  sessionId?: string
  cdpUrl?: string
  autoConnect?: boolean
  channel?: ChromeChannel
  newTab?: boolean
}

const MAX_NETWORK_LOGS = 200
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/
const SCREENSHOT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\.png$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const PRIVATE_NETWORKS = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) PRIVATE_NETWORKS.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [
  ['::', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) PRIVATE_NETWORKS.addSubnet(address, prefix, 'ipv6')

/**
 * Clash / Mihomo / Surge / Sing-box TUN Fake-IP benchmark ranges (RFC 2544 `198.18.0.0/15`,
 * RFC 5180 `2001:2::/48`). Allowed ONLY when the URL hostname itself is a public multi-label
 * domain name (never for raw IP literals, localhost, .local, or .internal).
 */
const TUN_FAKE_IP_NETWORKS = new BlockList()
TUN_FAKE_IP_NETWORKS.addSubnet('198.18.0.0', 15, 'ipv4')
TUN_FAKE_IP_NETWORKS.addSubnet('2001:2::', 48, 'ipv6')

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

/** 校验浏览器导航目标 URL：只允许 http(s) 与 about:blank，阻止 --flag、file:、javascript:、chrome: 等危险输入。 */
export function validateNavUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('-')) {
    throw new HsocialError('USAGE', '非法的网页 URL：必须是 http://、https:// 或 about:blank')
  }
  if (trimmed === 'about:blank') return 'about:blank'
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    throw new HsocialError('USAGE', '非法的网页 URL 格式，请传入完整的 http:// 或 https:// 地址')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HsocialError('USAGE', `不支持的 URL 协议：${u.protocol}（仅允许 http / https / about:blank）`)
  }
  if (u.username || u.password) throw new HsocialError('USAGE', '网页 URL 不允许携带用户名或密码')
  return u.toString()
}

export async function authorizedBrowserUrl(raw: string, devOrigin?: string): Promise<string> {
  const url = validateNavUrl(raw)
  if (url === 'about:blank' || (devOrigin === undefined && process.env.HSOCIAL_BROWSER_ALLOW_PRIVATE === '1')) return url
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (devOrigin && isLoopbackHost(host) && new URL(url).origin === devOrigin) return url
  const family = isIP(host)
  if (isLoopbackHost(host) || (!host.includes('.') && !family) || /\.(local|internal)$/i.test(host)) {
    throw new HsocialError('USAGE', '网页目标位于本机或私有网络，已拒绝访问')
  }
  const addresses = family ? [{ address: host, family }] : await lookup(host, { all: true }).catch(() => [])
  const isBlockedAddr = (item: { address: string; family: number }) => {
    const kind = item.family === 6 ? 'ipv6' : 'ipv4'
    if (!PRIVATE_NETWORKS.check(item.address, kind)) return false
    // Allow TUN proxy Fake-IP DNS responses exclusively for real public domain hostnames (!family)
    if (!family && TUN_FAKE_IP_NETWORKS.check(item.address, kind)) return false
    return true
  }
  if (!addresses.length || addresses.some(isBlockedAddr)) {
    throw new HsocialError('USAGE', '网页目标未解析到公共地址，已拒绝访问')
  }
  return url
}

/** 校验 CDP 连接地址：默认严格限制回环地址，禁止内嵌账密，外接远端需宿主设置 HSOCIAL_ALLOW_REMOTE_CDP=1。 */
export function validateCdpUrl(raw: string, env: NodeJS.ProcessEnv = process.env): URL {
  const trimmed = raw.trim()
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    throw new HsocialError('USAGE', '非法的 CDP 地址，请提供 http://127.0.0.1:<port> 或 ws://127.0.0.1:<port>/...')
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) {
    throw new HsocialError('USAGE', `不支持的 CDP 协议：${u.protocol}`)
  }
  if (u.username || u.password) {
    throw new HsocialError('USAGE', 'CDP 地址不允许携带用户名或密码')
  }
  const allowRemote = env.HSOCIAL_ALLOW_REMOTE_CDP === '1'
  if (!allowRemote && !isLoopbackHost(u.hostname)) {
    throw new HsocialError('USAGE', `出于安全边界，默认仅允许连接本机回环 CDP（127.0.0.1 / localhost / ::1），拒绝访问：${u.hostname}`, {
      hint: '如确需连接远端指纹浏览器，请由宿主环境显式设置 HSOCIAL_ALLOW_REMOTE_CDP=1',
    })
  }
  return u
}

/** 对返回给模型的页面/网络 URL 做隐私脱敏：去除内嵌账密，并将敏感查询参数值与 fragment 打码。 */
export function sanitizeDisplayUrl(raw: string): string {
  if (!raw || raw === 'about:blank') return raw
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : 'about:blank'
  } catch {
    return ''
  }
}

function isRunnable(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function systemChromeCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
  }
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((x): x is string => Boolean(x))
    return roots.flatMap((r) => [
      join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(r, 'Chromium', 'Application', 'chrome.exe'),
      join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ])
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
}

export function chromeUserDataCandidates(
  channel?: ChromeChannel,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const byChannel: Record<ChromeChannel, string[]> =
    platform === 'darwin'
      ? {
          stable: [join(home, 'Library', 'Application Support', 'Google', 'Chrome')],
          canary: [join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary')],
          beta: [join(home, 'Library', 'Application Support', 'Google', 'Chrome Beta')],
          dev: [join(home, 'Library', 'Application Support', 'Google', 'Chrome Dev')],
          chromium: [join(home, 'Library', 'Application Support', 'Chromium')],
          edge: [join(home, 'Library', 'Application Support', 'Microsoft Edge')],
        }
      : platform === 'win32'
        ? (() => {
            const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
            return {
              stable: [join(localAppData, 'Google', 'Chrome', 'User Data')],
              canary: [join(localAppData, 'Google', 'Chrome SxS', 'User Data')],
              beta: [join(localAppData, 'Google', 'Chrome Beta', 'User Data')],
              dev: [join(localAppData, 'Google', 'Chrome Dev', 'User Data')],
              chromium: [join(localAppData, 'Chromium', 'User Data')],
              edge: [join(localAppData, 'Microsoft', 'Edge', 'User Data')],
            }
          })()
        : (() => {
            const xdgConfig = env.XDG_CONFIG_HOME || join(home, '.config')
            return {
              stable: [join(xdgConfig, 'google-chrome')],
              canary: [join(xdgConfig, 'google-chrome-canary')],
              beta: [join(xdgConfig, 'google-chrome-beta')],
              dev: [join(xdgConfig, 'google-chrome-unstable')],
              chromium: [join(xdgConfig, 'chromium')],
              edge: [join(xdgConfig, 'microsoft-edge')],
            }
          })()
  if (channel) return byChannel[channel]
  return [...byChannel.stable, ...byChannel.canary, ...byChannel.beta, ...byChannel.dev, ...byChannel.chromium, ...byChannel.edge]
}

export function isLocalCdpPortOpen(port: number, timeoutMs = 450): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false)
  return new Promise((resolvePort) => {
    let settled = false
    const sock = createConnection({ host: '127.0.0.1', port })
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolvePort(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

export async function isLocalChromeHttpEndpointReady(baseUrl = 'http://127.0.0.1:9222', timeoutMs = 500): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const data = (await res.json()) as { webSocketDebuggerUrl?: unknown }
    return typeof data?.webSocketDebuggerUrl === 'string' && data.webSocketDebuggerUrl.startsWith('ws://')
  } catch {
    return false
  }
}

export async function resolveVaultCdpUrl(opts: {
  profile?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
} = {}): Promise<{ wsUrl: string; userDataDir: string; profile: string } | null> {
  const env = opts.env ?? process.env
  const profile = sanitizeProfileName(opts.profile ?? 'hsocial-vault')
  const profileDir = join(hsocialHome(), 'browser-profiles', profile)
  const activePortFile = join(profileDir, 'DevToolsActivePort')
  try {
    const info = await lstat(activePortFile)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 4096) return null
    if (process.getuid && info.uid !== process.getuid()) return null
    const text = await readFile(activePortFile, { encoding: 'utf8', signal: opts.signal })
    const lines = text.trim().split(/\r?\n/).map((line) => line.trim())
    const portRaw = lines[0] ?? ''
    const wsPath = lines[1] ?? ''
    if (!/^\d{1,5}$/.test(portRaw)) return null
    const port = Number(portRaw)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    if (!/^\/devtools\/browser\/[a-zA-Z0-9._-]+$/.test(wsPath)) return null
    const reachable = await isLocalCdpPortOpen(port)
    if (!reachable) return null
    const candidate = `ws://127.0.0.1:${port}${wsPath}`
    const validated = validateCdpUrl(candidate, { ...env, HSOCIAL_ALLOW_REMOTE_CDP: '0' })
    return { wsUrl: validated.toString(), userDataDir: profileDir, profile }
  } catch {
    return null
  }
}

export function parseDevToolsActivePortText(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): { port: number; wsPath: string; wsUrl: string } | null {
  const lines = String(text || '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
  const portRaw = lines[0] ?? ''
  const wsPath = lines[1] ?? ''
  if (!/^\d{1,5}$/.test(portRaw)) return null
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (!/^\/devtools\/browser\/[a-zA-Z0-9._-]+$/.test(wsPath)) return null
  const candidate = `ws://127.0.0.1:${port}${wsPath}`
  const validated = validateCdpUrl(candidate, { ...env, HSOCIAL_ALLOW_REMOTE_CDP: '0' })
  return { port, wsPath, wsUrl: validated.toString() }
}

function authorizedDesktopChromeCdpFile(): string {
  return join(hsocialHome(), 'dashboard', 'desktop-chrome-cdp.json')
}

function inferChannelFromUserDataDir(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): ChromeChannel | null {
  const channels: ChromeChannel[] = ['stable', 'canary', 'beta', 'dev', 'chromium', 'edge']
  const norm = userDataDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  for (const ch of channels) {
    const dirs = chromeUserDataCandidates(ch, platform, env, home)
    if (dirs.some((d) => d.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === norm)) {
      return ch
    }
  }
  if (norm.includes('/google/chrome canary') || norm.includes('/google-chrome-unstable')) return 'canary'
  if (norm.includes('/google/chrome beta') || norm.includes('/google-chrome-beta')) return 'beta'
  if (norm.includes('/google/chrome dev')) return 'dev'
  if (norm.includes('/microsoft edge') || norm.includes('/microsoft/edge') || norm.includes('/microsoft-edge')) {
    return 'edge'
  }
  if (norm.endsWith('/chromium') || norm.includes('/chromium/')) return 'chromium'
  if (norm.includes('/google/chrome') || norm.includes('/google-chrome')) return 'stable'
  return null
}

interface AuthorizedChromeCdpRecord {
  wsUrl: string
  port: number
  userDataDir: string
  channel: ChromeChannel | null
  updatedAt: string
}

interface AuthorizedChromeCdpStoreFile {
  wsUrl?: string
  port?: number
  userDataDir?: string
  channel?: ChromeChannel | null
  updatedAt?: string
  byChannel?: Partial<Record<ChromeChannel, AuthorizedChromeCdpRecord>>
  unknownEntry?: AuthorizedChromeCdpRecord | null
}

function validateStoredCdpRecord(
  entry: unknown,
  env: NodeJS.ProcessEnv,
): AuthorizedChromeCdpRecord | null {
  if (!entry || typeof entry !== 'object') return null
  const rec = entry as { wsUrl?: unknown; userDataDir?: unknown; channel?: unknown; updatedAt?: unknown }
  if (typeof rec.wsUrl !== 'string' || !rec.wsUrl) return null
  try {
    const validated = validateCdpUrl(rec.wsUrl, { ...env, HSOCIAL_ALLOW_REMOTE_CDP: '0' })
    if (validated.protocol !== 'ws:' || !isLoopbackHost(validated.hostname)) return null
    const port = Number(validated.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    if (!/^\/devtools\/browser\/[a-zA-Z0-9._-]+$/.test(validated.pathname)) return null
    const userDataDir =
      typeof rec.userDataDir === 'string' && rec.userDataDir ? rec.userDataDir : 'authorized-desktop-chrome'
    const savedChannel =
      typeof rec.channel === 'string'
        ? (rec.channel as ChromeChannel)
        : rec.channel === null
          ? null
          : inferChannelFromUserDataDir(userDataDir, process.platform, env)
    return {
      wsUrl: validated.toString(),
      port,
      userDataDir,
      channel: savedChannel,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : isoNow(),
    }
  } catch {
    return null
  }
}

/**
 * 持久化保存用户通过原生授权读取到的真实桌面 Google Chrome 本机回环 CDP WebSocket 端点（0600，按浏览器通道独立存储），
 * 使后续 `hsocial` CLI 子进程与 `hsocial-chrome` MCP 无需再次触发 `DevToolsActivePort` 权限拦截即可直连真实 Chrome。
 */
export async function saveAuthorizedDesktopChromeCdp(
  wsUrl: string,
  userDataDir = 'authorized-desktop-chrome',
  env: NodeJS.ProcessEnv = process.env,
  channel?: ChromeChannel | null,
): Promise<{ wsUrl: string; userDataDir: string; port: number; channel: ChromeChannel | null }> {
  const validated = validateCdpUrl(wsUrl, { ...env, HSOCIAL_ALLOW_REMOTE_CDP: '0' })
  if (validated.protocol !== 'ws:' || !isLoopbackHost(validated.hostname)) {
    throw new HsocialError('USAGE', '仅允许缓存本机回环 ws://127.0.0.1 桌面 Chrome CDP 端点')
  }
  const port = Number(validated.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/devtools\/browser\/[a-zA-Z0-9._-]+$/.test(validated.pathname)) {
    throw new HsocialError('USAGE', '非法的 Chrome DevTools Browser WebSocket 路径')
  }
  const resolvedChannel =
    channel !== undefined ? channel : inferChannelFromUserDataDir(userDataDir, process.platform, env)
  const record: AuthorizedChromeCdpRecord = {
    wsUrl: validated.toString(),
    port,
    userDataDir,
    channel: resolvedChannel,
    updatedAt: isoNow(),
  }

  let existingStore: AuthorizedChromeCdpStoreFile = {}
  try {
    const raw = await readTextIfExists(authorizedDesktopChromeCdpFile())
    if (raw) {
      const parsed = JSON.parse(raw) as AuthorizedChromeCdpStoreFile
      if (parsed && typeof parsed === 'object') existingStore = parsed
    }
  } catch {}

  const byChannel: Partial<Record<ChromeChannel, AuthorizedChromeCdpRecord>> = {
    ...(existingStore.byChannel && typeof existingStore.byChannel === 'object' ? existingStore.byChannel : {}),
  }
  const legacyTop = validateStoredCdpRecord(existingStore, env)
  if (legacyTop?.channel && !byChannel[legacyTop.channel]) {
    byChannel[legacyTop.channel] = legacyTop
  }

  let unknownEntry = validateStoredCdpRecord(existingStore.unknownEntry, env) ?? (legacyTop?.channel === null ? legacyTop : null)
  if (resolvedChannel) {
    byChannel[resolvedChannel] = record
  } else {
    unknownEntry = record
  }

  const dir = join(hsocialHome(), 'dashboard')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFileAtomic(
    authorizedDesktopChromeCdpFile(),
    JSON.stringify(
      {
        ...record,
        byChannel,
        unknownEntry,
      },
      null,
      2,
    ),
  )
  return { wsUrl: record.wsUrl, userDataDir, port, channel: resolvedChannel }
}

export async function clearAuthorizedDesktopChromeCdp(): Promise<void> {
  await rm(authorizedDesktopChromeCdpFile(), { force: true }).catch(() => {})
}

export async function readAuthorizedDesktopChromeCdp(opts: {
  env?: NodeJS.ProcessEnv
  channel?: ChromeChannel
  skipPortCheck?: boolean
} = {}): Promise<{ wsUrl: string; userDataDir: string; port: number; channel: ChromeChannel | null } | null> {
  try {
    const raw = await readTextIfExists(authorizedDesktopChromeCdpFile())
    if (!raw) return null
    const env = opts.env ?? process.env
    const parsed = JSON.parse(raw) as AuthorizedChromeCdpStoreFile
    if (!parsed || typeof parsed !== 'object') return null

    const byChannel = parsed.byChannel && typeof parsed.byChannel === 'object' ? parsed.byChannel : {}
    let candidate: AuthorizedChromeCdpRecord | null = null

    if (opts.channel !== undefined) {
      // 显式指定通道时，严格要求通道来源明确匹配，绝不将未知来源缓存当作显式通道返回 (R2-L3)
      candidate = validateStoredCdpRecord(byChannel[opts.channel], env)
      if (!candidate) {
        const legacy = validateStoredCdpRecord(parsed, env)
        if (legacy && legacy.channel === opts.channel) {
          candidate = legacy
        }
      }
    } else {
      // 未显式指定通道时，优先使用 stable 通道，其次最近一次保存的合法记录或自定义目录记录
      candidate =
        validateStoredCdpRecord(byChannel.stable, env) ??
        validateStoredCdpRecord(parsed, env) ??
        validateStoredCdpRecord(parsed.unknownEntry, env)
    }

    if (!candidate) return null
    if (!opts.skipPortCheck) {
      const reachable = await isLocalCdpPortOpen(candidate.port)
      if (!reachable) return null
    }
    return {
      wsUrl: candidate.wsUrl,
      userDataDir: candidate.userDataDir,
      port: candidate.port,
      channel: candidate.channel,
    }
  } catch {
    return null
  }
}

export async function resolveAutoConnectCdpUrl(opts: {
  channel?: ChromeChannel
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  signal?: AbortSignal
  skipPortCheck?: boolean
} = {}): Promise<{ wsUrl: string; userDataDir: string }> {
  const env = opts.env ?? process.env
  const targetPlatform = opts.platform ?? process.platform
  const candidates = chromeUserDataCandidates(opts.channel, targetPlatform, env, opts.home ?? homedir())
  let sawPermissionDenied = false
  for (const dir of candidates) {
    const activePortFile = join(dir, 'DevToolsActivePort')
    try {
      const info = await lstat(activePortFile)
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 4096) continue
      if (process.getuid && info.uid !== process.getuid()) continue
      const text = await readFile(activePortFile, { encoding: 'utf8', signal: opts.signal })
      const parsedPort = parseDevToolsActivePortText(text, env)
      if (!parsedPort) continue
      if (!opts.skipPortCheck && !opts.home) {
        const reachable = await isLocalCdpPortOpen(parsedPort.port)
        if (!reachable) continue
      }
      if (!opts.home) {
        await saveAuthorizedDesktopChromeCdp(parsedPort.wsUrl, dir, env, opts.channel).catch(() => {})
      }
      return { wsUrl: parsedPort.wsUrl, userDataDir: dir }
    } catch (err) {
      if (opts.signal?.aborted) throw err
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EPERM' || code === 'EACCES') {
        sawPermissionDenied = true
      }
    }
  }
  if (!opts.home) {
    const authorized = await readAuthorizedDesktopChromeCdp({
      env,
      channel: opts.channel,
      skipPortCheck: opts.skipPortCheck,
    })
    if (authorized) {
      return { wsUrl: authorized.wsUrl, userDataDir: authorized.userDataDir }
    }
  }
  if (sawPermissionDenied) {
    if (targetPlatform === 'darwin') {
      throw new HsocialError(
        'NETWORK',
        'macOS 隐私保护拦截了读取当前真实 Google Chrome 调试端口（DevToolsActivePort）',
        {
          detail: { tccBlocked: true },
          hint: '请在「账号与采集」页面点击「一键授权直连当前 Chrome」（在弹出的文件夹窗口直接点“打开”即刻生效），或在系统设置中为 hsocial 开启完全磁盘访问权限',
        },
      )
    }
    throw new HsocialError('NETWORK', '操作系统权限限制了读取本地 Chrome 调试端口文件（DevToolsActivePort）', {
      detail: { permissionDenied: true },
      hint: '请检查当前用户对浏览器 User Data 目录的读取权限，或确认 Chrome 已由同一操作系统用户启动',
    })
  }
  throw new HsocialError('NETWORK', '未找到已开启远程调试的本机真实 Google Chrome（DevToolsActivePort）', {
    detail: { remoteDebuggingOff: true },
    hint: '请在你当前正在使用的 Google Chrome 地址栏打开 chrome://inspect/#remote-debugging 并勾选启用远程调试（仅需勾选一次）',
  })
}

/** 仅允许宿主通过 HSOCIAL_CHROME_PATH 或系统标准安装路径选择 Chrome，不接受模型传入可执行路径。 */
export function findSystemChrome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.HSOCIAL_CHROME_PATH?.trim()
  if (configured) {
    if (!isAbsolute(configured) || !isRunnable(configured)) {
      throw new HsocialError('USAGE', '环境变量 HSOCIAL_CHROME_PATH 指定的浏览器不存在或不可执行', {
        hint: '请将 HSOCIAL_CHROME_PATH 设为本机 Google Chrome / Chromium 可执行文件的绝对路径',
      })
    }
    return configured
  }
  for (const candidate of systemChromeCandidates(platform, env)) {
    if (isRunnable(candidate)) return candidate
  }
  try {
    return findChrome({ platform, env })
  } catch {
    throw new HsocialError('ERROR', '未在本机找到可用的 Google Chrome / Chromium 浏览器', {
      hint: '请安装 Google Chrome，或在宿主环境设置 HSOCIAL_CHROME_PATH=/path/to/chrome（Docker 默认镜像不包含 Chrome）',
    })
  }
}

async function resolveCdpWsUrl(cdpUrl: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<string> {
  const parsed = validateCdpUrl(cdpUrl)
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') return parsed.toString()

  const base = parsed.toString().replace(/\/+$/, '')
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new HsocialError('NETWORK', '等待 Chrome CDP 就绪已取消')
    const remaining = Math.max(200, deadline - Date.now())
    try {
      const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(3_000, remaining))]) : AbortSignal.timeout(Math.min(3_000, remaining))
      const res = await fetch(`${base}/json/version`, { redirect: 'error', signal: fetchSignal })
      if (res.ok) {
        const data = (await res.json()) as { webSocketDebuggerUrl?: unknown }
        if (typeof data?.webSocketDebuggerUrl === 'string' && data.webSocketDebuggerUrl) {
          const wsParsed = validateCdpUrl(data.webSocketDebuggerUrl)
          if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'wss:') {
            throw new HsocialError('NETWORK', 'CDP 发现端点返回了非 WebSocket 地址')
          }
          const sameHost =
            wsParsed.hostname.toLowerCase() === parsed.hostname.toLowerCase() ||
            (isLoopbackHost(wsParsed.hostname) && isLoopbackHost(parsed.hostname))
          const port = (url: URL) => url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80')
          if (!sameHost || port(parsed) !== port(wsParsed) || (parsed.protocol === 'https:') !== (wsParsed.protocol === 'wss:')) {
            throw new HsocialError('NETWORK', 'CDP 发现端点返回的 WebSocket 主机或端口与目标不一致，已拒绝连接')
          }
          return wsParsed.toString()
        }
      }
      lastError = `HTTP ${res.status}`
    } catch (err) {
      if (err instanceof HsocialError) throw err
      lastError = (err as Error).message
    }
    const sleepMs = Math.min(200, Math.max(0, deadline - Date.now()))
    if (sleepMs > 0) await rand.sleep(sleepMs)
  }
  throw new HsocialError('NETWORK', `等待 Chrome CDP 调试接口就绪超时（${safeEndpointLabel(base)}）：${lastError}`, {
    hint: '确认 Chrome 已启动并开启 --remote-debugging-port',
  })
}

async function readActivePortFile(profileDir: string): Promise<string | null> {
  const file = join(profileDir, 'DevToolsActivePort')
  try {
    const info = await lstat(file)
    return info.isFile() && info.size <= 4096 ? await readFile(file, 'utf8') : null
  } catch {
    return null
  }
}

async function waitManagedChromeWsUrl(proc: ManagedProcess, profileDir: string, stalePort: string | null, signal: AbortSignal, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let stderrBuf = ''
  let spawnErr: Error | null = null
  let exitedCode: number | null = null
  let exitedSignal: NodeJS.Signals | null = null
  let resolvedWs: string | null = null

  const onError = (err: Error) => {
    spawnErr = err
  }
  const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
    exitedCode = code
    exitedSignal = sig
  }
  const onStderr = (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8')
    if (stderrBuf.length > 16_384) stderrBuf = stderrBuf.slice(-8_192)
    const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf)
    if (m?.[1]) resolvedWs = m[1]
  }

  proc.once('error', onError)
  proc.once('exit', onExit)
  proc.stderr?.on('data', onStderr)

  try {
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      if (spawnErr) throw new HsocialError('ERROR', `启动 Chrome 失败：${(spawnErr as Error).message}`)
      if (resolvedWs) {
        const u = validateCdpUrl(resolvedWs, { ...process.env, HSOCIAL_ALLOW_REMOTE_CDP: '0' })
        if (!isLoopbackHost(u.hostname) || u.protocol !== 'ws:') {
          throw new HsocialError('ERROR', '托管 Chrome 返回了非本机回环 CDP 地址，已拒绝连接')
        }
        return u.toString()
      }
      if (exitedCode !== null || exitedSignal !== null) {
        throw new HsocialError('ERROR', `托管 Chrome 启动后提前退出（code=${exitedCode ?? 'null'}, signal=${exitedSignal ?? 'null'}）`)
      }
      // 检查 profileDir/DevToolsActivePort（静默启动没有 stderr，部分 Chrome 版本也不向 stderr 输出）。
      // 每次启动的地址都含新的随机 ID，内容没变就是上次运行留下的旧文件。
      const text = await readActivePortFile(profileDir)
      if (text && text !== stalePort) {
        const [portLine, pathLine] = text.trim().split(/\r?\n/)
        if (portLine && /^\d+$/.test(portLine.trim()) && pathLine?.trim().startsWith('/devtools/browser/')) {
          const candidate = `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`
          return validateCdpUrl(candidate, { ...process.env, HSOCIAL_ALLOW_REMOTE_CDP: '0' }).toString()
        }
      }
      await rand.sleep(100)
    }
    throw new HsocialError('NETWORK', '等待托管 Chrome 报告 DevTools WebSocket 地址超时')
  } finally {
    proc.off('error', onError)
    proc.off('exit', onExit)
    proc.stderr?.off('data', onStderr)
    // 读完后消耗并忽略后续 stderr，避免子进程阻塞在满管道上
    proc.stderr?.resume()
  }
}

export function sanitizeProfileName(name?: string): string {
  const raw = (name?.trim() || 'default').replace(/\s+/g, '-')
  if (!PROFILE_NAME_RE.test(raw)) {
    throw new HsocialError('USAGE', `浏览器 Profile 名不合法：${raw}`, {
      hint: '仅允许字母、数字、.、_、-，以字母或数字开头，最长 48 位',
    })
  }
  return raw
}

function sanitizeSessionId(raw?: string, fallback = 'default'): string {
  const id = (raw?.trim() || fallback).replace(/\s+/g, '-')
  if (!SESSION_ID_RE.test(id)) {
    throw new HsocialError('USAGE', `浏览器会话 ID 不合法：${id}`)
  }
  return id
}

async function ensureSafeProfileDir(profile: string): Promise<string> {
  return managedDirectory('browser-profiles', profile)
}

async function managedDirectory(...parts: string[]): Promise<string> {
  let directory = hsocialHome()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  for (const part of ['', ...parts]) {
    if (part) {
      directory = join(directory, part)
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    }
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) {
      throw new HsocialError('ERROR', '浏览器数据目录必须由当前用户拥有，且不允许符号链接')
    }
    if (process.platform !== 'win32' && (info.mode & 0o077)) await chmod(directory, 0o700)
    directory = await realpath(directory)
  }
  return directory
}

async function resolveSafeScreenshotPath(savePath: string): Promise<string> {
  const raw = savePath.trim()
  // 仅允许相对安全文件名（不含路径分隔符或 ..），严格限定落盘在 ~/.hsocial/cache/screenshots/
  if (isAbsolute(raw) || raw.includes('/') || raw.includes('\\') || raw.includes('..') || !SCREENSHOT_NAME_RE.test(raw)) {
    throw new HsocialError('USAGE', '出于安全限制，save_path 仅接受纯 .png 文件名（如 page.png），文件将排他保存至 ~/.hsocial/cache/screenshots/', {
      hint: '仅允许字母、数字、.、_、-，以字母或数字开头并以 .png 结尾；若无需落盘可省略该参数',
    })
  }
  const realDir = await managedDirectory('cache', 'screenshots')
  const target = resolve(realDir, basename(raw))
  const rel = relative(realDir, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new HsocialError('USAGE', '截图路径超出授权目录，已拒绝写入')
  }
  return target
}

export class BrowserManager {
  // Only the desktop preview owns a manager scoped to a chosen dev origin.
  // CLI, account capture and ordinary browser sessions retain the default rules.
  // `guardPages: false` leaves request filtering to the caller, which must then filter every tab itself.
  constructor(private readonly devOrigin?: string, private readonly guardPages = true) {}

  private readonly sessions = new Map<string, BrowserSession>()
  private readonly inFlightSessions = new Set<string>()
  private readonly activeProfiles = new Map<string, string>()
  private readonly startTasks = new Set<Promise<unknown>>()
  private readonly shutdown = new AbortController()
  private readonly pageTransitions = new Map<string, symbol>()

  getSession(sessionId = 'default'): BrowserSession {
    const s = this.sessions.get(sessionId)
    if (!s || s.cdp.closed) {
      if (s) void this.cleanupDeadSession(sessionId, s)
      throw new HsocialError('USAGE', `浏览器会话不存在或已关闭：${sessionId}`, {
        hint: '先调用 browser_launch 启动 Chrome，或调用 browser_connect 连接已有 Chrome CDP',
      })
    }
    return s
  }

  private async cleanupDeadSession(sessionId: string, s: BrowserSession): Promise<void> {
    if (this.sessions.get(sessionId) === s) {
      this.sessions.delete(sessionId)
      this.pageTransitions.delete(sessionId)
    }
    if (s.profile && this.activeProfiles.get(s.profile) === sessionId) this.activeProfiles.delete(s.profile)
    for (const unsub of s.unsub_network) unsub()
    s.unsub_network = []
    if (s.process) await this.terminateProcess(s.process)
  }

  /** 断开当前进程的 CDP WebSocket，但保留已启动的持久化 Chrome 窗口继续在前台运行供用户扫码或 MCP 复用。 */
  detachKeepAlive(sessionId = 'default'): void {
    const s = this.sessions.get(sessionId)
    if (!s) return
    this.sessions.delete(sessionId)
    this.pageTransitions.delete(sessionId)
    if (s.profile && this.activeProfiles.get(s.profile) === sessionId) {
      this.activeProfiles.delete(s.profile)
    }
    for (const unsub of s.unsub_network) unsub()
    s.unsub_network = []
    const proc = s.process
    s.process = null
    proc?.stderr?.destroy()
    proc?.unref()
    s.cdp.close()
  }

  listSessions() {
    const active: {
      session_id: string
      mode: string
      profile: string | null
      cdp_endpoint: string
      created_at: string
    }[] = []
    for (const [id, s] of [...this.sessions.entries()]) {
      if (s.cdp.closed) {
        void this.cleanupDeadSession(id, s)
        continue
      }
      active.push({
        session_id: id,
        mode: s.mode,
        profile: s.profile,
        cdp_endpoint: safeEndpointLabel(s.cdp_url),
        created_at: s.created_at,
      })
    }
    return active
  }

  launch(opts: LaunchBrowserOptions = {}) {
    return this.trackStart(() => this.launchSession(opts))
  }

  private trackStart<T>(start: () => Promise<T>): Promise<T> {
    if (this.shutdown.signal.aborted) return Promise.reject(new HsocialError('ERROR', '浏览器管理器正在关闭'))
    const task = start().finally(() => this.startTasks.delete(task))
    this.startTasks.add(task)
    return task
  }

  private async launchSession(opts: LaunchBrowserOptions) {
    const sessionId = sanitizeSessionId(opts.sessionId || opts.profile, 'default')
    const initialUrl = opts.url ? await authorizedBrowserUrl(opts.url) : null

    const existing = this.sessions.get(sessionId)
    if (existing && !existing.cdp.closed) {
      if (existing.mode !== 'managed' || (opts.profile && sanitizeProfileName(opts.profile) !== existing.profile)) {
        throw new HsocialError('USAGE', '该会话已绑定其他浏览器或 Profile')
      }
      if (initialUrl && initialUrl !== 'about:blank') await this.navigate(sessionId, initialUrl)
      return {
        session_id: existing.id,
        reused: true,
        mode: existing.mode,
        profile: existing.profile,
        cdp_endpoint: safeEndpointLabel(existing.cdp_url),
      }
    }

    if (this.inFlightSessions.has(sessionId)) {
      throw new HsocialError('USAGE', `浏览器会话 ${sessionId} 正在启动中，请勿并发重复启动`)
    }
    const profile = sanitizeProfileName(opts.profile ?? sessionId)
    const profileOwner = this.activeProfiles.get(profile)
    if (profileOwner && profileOwner !== sessionId) {
      throw new HsocialError('USAGE', `浏览器 Profile "${profile}" 正被会话 "${profileOwner}" 占用`, {
        hint: '请复用已有会话，或更换不同的 profile 名称',
      })
    }

    if (process.platform === 'linux' && process.getuid?.() === 0 && process.env.HSOCIAL_CHROME_NO_SANDBOX !== '1') {
      throw new HsocialError('USAGE', 'Linux root 环境下默认禁止自动关闭 Chrome 沙箱', {
        hint: '请以非 root 用户运行，或在明确隔离的容器环境中由宿主设置 HSOCIAL_CHROME_NO_SANDBOX=1',
      })
    }

    const executable = findSystemChrome()
    this.inFlightSessions.add(sessionId)
    this.activeProfiles.set(profile, sessionId)
    let proc: ManagedProcess | null = null
    try {
      const profileDir = await ensureSafeProfileDir(profile)
      const stalePort = await readActivePortFile(profileDir)
      this.shutdown.signal.throwIfAborted()
      const width = opts.windowSize?.width ?? 1360
      const height = opts.windowSize?.height ?? 860
      const proxyArg = chromeProxyArg(opts.proxy ?? null)
      const args = [
        ...(opts.headless ? ['--headless=new'] : []),
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${profileDir}`,
        `--window-size=${width},${height}`,
        ...(opts.scaleFactor ? [`--force-device-scale-factor=${opts.scaleFactor}`] : []),
        '--no-first-run',
        '--no-default-browser-check',
        ...(opts.userAgent ? [`--user-agent=${opts.userAgent}`] : []),
        ...(proxyArg ? [`--proxy-server=${proxyArg}`] : []),
        ...(process.platform === 'linux' && process.getuid?.() === 0 && process.env.HSOCIAL_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
        'about:blank',
      ]

      proc = opts.headless ? await launchQuietly(executable, args) : null
      proc ??= spawn(executable, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: process.platform !== 'win32',
      })
      proc.unref()

      const wsUrl = await waitManagedChromeWsUrl(proc, profileDir, stalePort, this.shutdown.signal)
      const session = await this.attachCdp({
        id: sessionId,
        mode: 'managed',
        profile,
        profileDir,
        cdpUrl: wsUrl,
        wsUrl,
        proc,
      })
      if (initialUrl && initialUrl !== 'about:blank') {
        await this.navigate(session.id, initialUrl)
      }
      return {
        session_id: session.id,
        reused: false,
        mode: session.mode,
        profile: session.profile,
        cdp_endpoint: safeEndpointLabel(session.cdp_url),
      }
    } catch (err) {
      if (this.activeProfiles.get(profile) === sessionId) this.activeProfiles.delete(profile)
      if (proc) {
        if (this.sessions.get(sessionId)?.process === proc) await this.close(sessionId)
        else await this.terminateProcess(proc)
      }
      throw err
    } finally {
      this.inFlightSessions.delete(sessionId)
    }
  }

  connect(opts: ConnectBrowserOptions) {
    return this.trackStart(() => this.connectSession(opts))
  }

  private async connectSession(opts: ConnectBrowserOptions) {
    if (opts.autoConnect && opts.cdpUrl) {
      throw new HsocialError('USAGE', 'auto_connect 与 cdp_url 不能同时传入')
    }
    if (!opts.autoConnect && !opts.cdpUrl) {
      throw new HsocialError('USAGE', '请传入 cdp_url 或设置 auto_connect=true')
    }
    const sessionId = sanitizeSessionId(opts.sessionId, 'connected')
    if (this.inFlightSessions.has(sessionId)) {
      throw new HsocialError('USAGE', `浏览器会话 ${sessionId} 正在连接中，请勿并发重复操作`)
    }
    this.inFlightSessions.add(sessionId)
    try {
      if (this.sessions.has(sessionId)) throw new HsocialError('USAGE', '该会话已存在，请先关闭后重新连接')
      const auto = opts.autoConnect
        ? await resolveAutoConnectCdpUrl({ channel: opts.channel, signal: this.shutdown.signal })
        : null
      const wsUrl = auto ? auto.wsUrl : await resolveCdpWsUrl(opts.cdpUrl!, 15_000, this.shutdown.signal)
      const isDirectBrowserWs = Boolean(auto) || wsUrl.includes('/devtools/browser/')
      const startedAt = Date.now()
      let session: BrowserSession
      try {
        session = await this.attachCdp({
          id: sessionId,
          mode: 'connected',
          profile: null,
          profileDir: null,
          cdpUrl: wsUrl,
          wsUrl,
          proc: null,
          autoConnected: Boolean(auto),
          newTab: opts.newTab ?? Boolean(auto),
          connectTimeoutMs: isDirectBrowserWs ? 45_000 : 15_000,
        })
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const looksLikeEndpointStale = /WebSocket|ECONNREFUSED|404|handshake|closed|connect/i.test(errMsg)
        if (isDirectBrowserWs && looksLikeEndpointStale && Date.now() - startedAt < 3500) {
          const cached = await readAuthorizedDesktopChromeCdp({ channel: opts.channel, skipPortCheck: true })
          if (cached && cached.wsUrl === wsUrl) {
            await clearAuthorizedDesktopChromeCdp()
            throw new HsocialError(
              'NETWORK',
              process.platform === 'darwin'
                ? '检测到真实 Google Chrome 重启后调试会话标识已更新，请重新点击一次「一键授权直连当前真实 Chrome」'
                : '真实 Google Chrome 调试会话标识已失效，请重新检测或确认远程调试已开启',
              { detail: { tccBlocked: process.platform === 'darwin' }, cause: err },
            )
          }
        }
        throw err
      }
      return {
        session_id: session.id,
        mode: session.mode,
        auto_connected: session.auto_connected ?? false,
        cdp_endpoint: safeEndpointLabel(session.cdp_url),
      }
    } finally {
      this.inFlightSessions.delete(sessionId)
    }
  }

  private async attachCdp(params: {
    id: string
    mode: 'managed' | 'connected'
    profile: string | null
    profileDir: string | null
    cdpUrl: string
    wsUrl: string
    proc: ManagedProcess | null
    autoConnected?: boolean
    newTab?: boolean
    connectTimeoutMs?: number
  }): Promise<BrowserSession> {
    const cdp = new CdpClient(params.wsUrl)
    const signal = this.shutdown.signal
    const timeoutMs = params.connectTimeoutMs ?? 15_000
    await cdp.connect(timeoutMs, signal)
    try {
      let target: { targetId: string; type: string; url: string } | undefined
      let ownedTargetId: string | null = null
      if (params.newTab) {
        const created = (await cdp.send('Target.createTarget', { url: 'about:blank' }, { timeoutMs, signal })) as { targetId: string }
        target = { targetId: created.targetId, type: 'page', url: 'about:blank' }
        ownedTargetId = created.targetId
      } else {
        const { targetInfos } = (await cdp.send('Target.getTargets', {}, { timeoutMs, signal })) as { targetInfos: { targetId: string; type: string; url: string }[] }
        target = targetInfos.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
        if (!target) {
          const created = (await cdp.send('Target.createTarget', { url: 'about:blank' }, { timeoutMs, signal })) as { targetId: string }
          target = { targetId: created.targetId, type: 'page', url: 'about:blank' }
          ownedTargetId = created.targetId
        }
      }
      const { sessionId: cdpSessionId } = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, { timeoutMs, signal })) as { sessionId: string }

      const session: BrowserSession = {
        id: params.id,
        mode: params.mode,
        auto_connected: params.autoConnected,
        profile: params.profile,
        profile_dir: params.profileDir,
        cdp_url: params.cdpUrl,
        cdp,
        process: params.proc,
        target_id: target.targetId,
        owned_target_id: ownedTargetId,
        cdp_session_id: cdpSessionId,
        network_logs: [],
        unsub_network: [],
        created_at: new Date().toISOString(),
      }
      await this.enablePageDomains(session)
      signal.throwIfAborted()
      cdp.onClose(() => {
        void this.cleanupDeadSession(session.id, session)
      })
      this.sessions.set(session.id, session)
      return session
    } catch (err) {
      cdp.close()
      throw err
    }
  }

  private async enablePageDomains(session: BrowserSession): Promise<void> {
    // 清理旧标签页遗留的事件监听，避免切页后重复收集或泄漏
    for (const unsub of session.unsub_network) unsub()
    session.unsub_network = []

    const sid = session.cdp_session_id
    const options = { sessionId: sid, signal: this.shutdown.signal }
    await session.cdp.send('Page.enable', {}, options)
    await session.cdp.send('Runtime.enable', {}, options)
    await session.cdp.send('Network.enable', {}, options)
    if (this.guardPages && session.mode === 'managed' && (this.devOrigin !== undefined || process.env.HSOCIAL_BROWSER_ALLOW_PRIVATE !== '1')) {
      const onPaused = session.cdp.on('Fetch.requestPaused', (event, eventSid) => {
        if (eventSid !== sid) return
        void authorizedBrowserUrl(String(event.request?.url ?? ''), this.devOrigin).then(
          () => session.cdp.send('Fetch.continueRequest', { requestId: event.requestId }, options),
          () => session.cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }, options),
        ).catch(() => {})
      })
      session.unsub_network.push(() => {
        onPaused()
        void session.cdp.send('Fetch.disable', {}, { sessionId: sid }).catch(() => {})
      })
      await session.cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] }, options)
    }

    const byId = new Map<string, NetworkLogEntry>()
    const u1 = session.cdp.on('Network.requestWillBeSent', (p, evSid) => {
      if (evSid && evSid !== session.cdp_session_id) return
      const entry: NetworkLogEntry = {
        request_id: String(p.requestId ?? ''),
        url: sanitizeDisplayUrl(String(p.request?.url ?? '')),
        method: String(p.request?.method ?? 'GET'),
        resource_type: String(p.type ?? 'Other'),
        status: null,
        mime_type: null,
        timestamp: new Date().toISOString(),
      }
      byId.set(entry.request_id, entry)
      session.network_logs.push(entry)
      if (session.network_logs.length > MAX_NETWORK_LOGS) {
        const dropped = session.network_logs.shift()
        if (dropped) byId.delete(dropped.request_id)
      }
    })
    const u2 = session.cdp.on('Network.responseReceived', (p, evSid) => {
      if (evSid && evSid !== session.cdp_session_id) return
      const entry = byId.get(String(p.requestId ?? ''))
      if (!entry) return
      entry.status = typeof p.response?.status === 'number' ? p.response.status : null
      entry.mime_type = typeof p.response?.mimeType === 'string' ? p.response.mimeType : null
    })
    session.unsub_network.push(u1, u2)
  }

  async listPages(sessionId = 'default') {
    const s = this.getSession(sessionId)
    const { targetInfos } = (await s.cdp.send('Target.getTargets')) as { targetInfos: { targetId: string; type: string; title: string; url: string }[] }
    return targetInfos
      .filter((t) => t.type === 'page')
      .map((t) => ({
        target_id: t.targetId,
        title: t.title,
        url: sanitizeDisplayUrl(t.url),
        active: t.targetId === s.target_id,
      }))
  }

  private async withPageTransition<T>(sessionId: string, action: (token: symbol) => Promise<T>): Promise<T> {
    if (this.pageTransitions.has(sessionId)) throw new HsocialError('USAGE', '浏览器正在切换标签页')
    const token = Symbol('page-transition')
    this.pageTransitions.set(sessionId, token)
    try {
      return await action(token)
    } finally {
      if (this.pageTransitions.get(sessionId) === token) this.pageTransitions.delete(sessionId)
    }
  }

  async selectPage(sessionId: string, targetId: string) {
    return this.withPageTransition(sessionId, () => this.switchPage(sessionId, targetId))
  }

  private async switchPage(sessionId: string, targetId: string) {
    const s = this.getSession(sessionId)
    if (s.target_id === targetId) {
      await s.cdp.send('Target.activateTarget', { targetId })
      return { session_id: s.id, target_id: targetId }
    }
    const prevTargetId = s.target_id
    const prevCdpSessionId = s.cdp_session_id
    await s.cdp.send('Target.activateTarget', { targetId })
    const { sessionId: nextCdpSessionId } = (await s.cdp.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string }
    s.target_id = targetId
    s.cdp_session_id = nextCdpSessionId
    try {
      await this.enablePageDomains(s)
    } catch (err) {
      // 切页失败回滚到旧 target，并解绑失败的新 session
      s.target_id = prevTargetId
      s.cdp_session_id = prevCdpSessionId
      await s.cdp.send('Target.detachFromTarget', { sessionId: nextCdpSessionId }).catch(() => {})
      await this.enablePageDomains(s).catch(() => {})
      throw err
    }
    await s.cdp.send('Target.detachFromTarget', { sessionId: prevCdpSessionId }).catch(() => {})
    return { session_id: s.id, target_id: targetId }
  }

  /**
   * 静默附着到当前真实 Chrome 中已打开的目标站点标签页（不调用 Target.activateTarget，不抢占用户当前正在浏览的前台标签页）。
   */
  async attachMatchingPageQuietly(sessionId: string, domains: string[], preferredOrigin?: string): Promise<boolean> {
    if (this.pageTransitions.has(sessionId)) return false
    const s = this.getSession(sessionId)
    const token = Symbol('attach-quiet')
    this.pageTransitions.set(sessionId, token)
    try {
      const { targetInfos } = (await s.cdp.send('Target.getTargets')) as {
        targetInfos: { targetId: string; type: string; url: string }[]
      }
      const hostMatches = (rawUrl: string) => {
        try {
          const u = new URL(rawUrl)
          if (preferredOrigin && u.origin === preferredOrigin) return 2
          const h = u.hostname.toLowerCase()
          return domains.some((d) => h === d.toLowerCase() || h.endsWith(`.${d.toLowerCase()}`)) ? 1 : 0
        } catch {
          return 0
        }
      }
      const candidates = targetInfos
        .filter((t) => t.type === 'page' && hostMatches(t.url) > 0)
        .sort((a, b) => hostMatches(b.url) - hostMatches(a.url))
      const chosen = candidates[0]
      if (!chosen) return false
      if (s.target_id === chosen.targetId) return true

      const prevTargetId = s.target_id
      const prevCdpSessionId = s.cdp_session_id
      const { sessionId: nextCdpSessionId } = (await s.cdp.send('Target.attachToTarget', {
        targetId: chosen.targetId,
        flatten: true,
      })) as { sessionId: string }
      s.target_id = chosen.targetId
      s.cdp_session_id = nextCdpSessionId
      try {
        await this.enablePageDomains(s)
      } catch (err) {
        s.target_id = prevTargetId
        s.cdp_session_id = prevCdpSessionId
        await s.cdp.send('Target.detachFromTarget', { sessionId: nextCdpSessionId }).catch(() => {})
        await this.enablePageDomains(s).catch(() => {})
        throw err
      }
      await s.cdp.send('Target.detachFromTarget', { sessionId: prevCdpSessionId }).catch(() => {})
      return true
    } finally {
      if (this.pageTransitions.get(sessionId) === token) {
        this.pageTransitions.delete(sessionId)
      }
    }
  }

  /**
   * 在真实 Chrome 后台静默创建一个临时采集标签页（background: true，不弹窗不抢焦点），
   * 并在整个临时标签页创建 -> 导航 -> 读取 -> 恢复生命周期内持有互斥 token (R2-M5)。
   */
  async openBackgroundCapturePage(
    sessionId: string,
    url: string,
  ): Promise<{ targetId: string; prevTargetId: string; token: symbol } | null> {
    if (this.pageTransitions.has(sessionId)) return null
    const s = this.getSession(sessionId)
    const token = Symbol('bg-capture')
    this.pageTransitions.set(sessionId, token)
    const prevTargetId = s.target_id
    const prevCdpSessionId = s.cdp_session_id
    let createdId: string | null = null
    let attachedBg = false
    try {
      const safeUrl = await authorizedBrowserUrl(url)
      const created = (await s.cdp.send('Target.createTarget', {
        url: 'about:blank',
        background: true,
      })) as { targetId: string }
      createdId = created.targetId
      const { sessionId: nextCdpSessionId } = (await s.cdp.send('Target.attachToTarget', {
        targetId: createdId,
        flatten: true,
      })) as { sessionId: string }
      s.target_id = createdId
      s.cdp_session_id = nextCdpSessionId
      attachedBg = true
      await this.enablePageDomains(s)
      await s.cdp.send('Target.detachFromTarget', { sessionId: prevCdpSessionId }).catch(() => {})
      await this.navigate(sessionId, safeUrl, 1600, token)
      // 保持 token 锁定直到调用方完成采集并执行 restoreAndCloseBackgroundPage
      return { targetId: createdId, prevTargetId, token }
    } catch {
      if (createdId) {
        if (attachedBg) {
          await this.restoreAndCloseBackgroundPage(sessionId, createdId, prevTargetId, token).catch(() => {})
        } else {
          await s.cdp.send('Target.closeTarget', { targetId: createdId }).catch(() => {})
          s.target_id = prevTargetId
          s.cdp_session_id = prevCdpSessionId
          await this.enablePageDomains(s).catch(() => {})
        }
      }
      if (this.pageTransitions.get(sessionId) === token) {
        this.pageTransitions.delete(sessionId)
      }
      return null
    }
  }

  async restoreAndCloseBackgroundPage(
    sessionId: string,
    bgTargetId: string,
    prevTargetId: string,
    ownerToken?: symbol,
  ): Promise<void> {
    const s = this.sessions.get(sessionId)
    const existingToken = this.pageTransitions.get(sessionId)
    if (!s || s.cdp.closed) {
      if (ownerToken && existingToken === ownerToken) {
        this.pageTransitions.delete(sessionId)
      }
      return
    }
    // A stale (or missing) owner must never close a tab on a replacement session.
    if (!ownerToken || existingToken !== ownerToken) return
    const activeToken = ownerToken
    try {
      const bgCdpSessionId = s.cdp_session_id
      let fallbackTargetId: string | null = prevTargetId && prevTargetId !== bgTargetId ? prevTargetId : null
      try {
        const { targetInfos } = (await s.cdp.send('Target.getTargets')) as {
          targetInfos: { targetId: string; type: string; url: string }[]
        }
        const pages = targetInfos.filter(
          (t) => t.type === 'page' && t.targetId !== bgTargetId && !t.url.startsWith('devtools://'),
        )
        if (!fallbackTargetId || !pages.some((p) => p.targetId === fallbackTargetId)) {
          fallbackTargetId = pages[0]?.targetId ?? null
        }
      } catch {}

      let reattached = false
      if (fallbackTargetId && s.target_id === bgTargetId) {
        try {
          const { sessionId: restoredSid } = (await s.cdp.send('Target.attachToTarget', {
            targetId: fallbackTargetId,
            flatten: true,
          })) as { sessionId: string }
          s.target_id = fallbackTargetId
          s.cdp_session_id = restoredSid
          await this.enablePageDomains(s)
          await s.cdp.send('Target.detachFromTarget', { sessionId: bgCdpSessionId }).catch(() => {})
          reattached = true
        } catch {}
      } else if (s.target_id !== bgTargetId) {
        reattached = true
      }

      await s.cdp.send('Target.closeTarget', { targetId: bgTargetId }).catch(() => {})
      if (!reattached && this.sessions.get(sessionId) === s) {
        if (this.pageTransitions.get(sessionId) === activeToken) {
          this.pageTransitions.delete(sessionId)
        }
        await this.close(sessionId).catch(() => {})
      }
    } finally {
      if (this.pageTransitions.get(sessionId) === activeToken) {
        this.pageTransitions.delete(sessionId)
      }
    }
  }

  async newPage(sessionId = 'default', url = 'about:blank') {
    return this.withPageTransition(sessionId, async (token) => {
      const safeUrl = validateNavUrl(url)
      const s = this.getSession(sessionId)
      const { targetId } = (await s.cdp.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string }
      try {
        if (this.getSession(sessionId) !== s) throw new HsocialError('USAGE', '浏览器会话已更换')
        await this.switchPage(sessionId, targetId)
      } catch (err) {
        await s.cdp.send('Target.closeTarget', { targetId }).catch(() => {})
        throw err
      }
      if (safeUrl !== 'about:blank') await this.navigate(sessionId, safeUrl, 500, token)
      return { session_id: s.id, target_id: targetId, url: sanitizeDisplayUrl(safeUrl) }
    })
  }

  async closePage(sessionId: string, targetId: string) {
    return this.withPageTransition(sessionId, async () => {
      const s = this.getSession(sessionId)
      await s.cdp.send('Target.closeTarget', { targetId })
      return { closed: true, target_id: targetId }
    })
  }

  async evaluate<T = unknown>(sessionId: string, expression: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<T> {
    const s = this.getSession(sessionId)
    const r = await s.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      { sessionId: s.cdp_session_id, timeoutMs, signal: signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal },
    )
    if (r.exceptionDetails) {
      throw new HsocialError('ERROR', '页面脚本执行失败')
    }
    return r.result?.value as T
  }

  async pinPage(sessionId: string, ownerToken?: symbol) {
    const session = this.getSession(sessionId)
    const target = session.cdp_session_id
    const assertPinned = () => {
      const activeToken = this.pageTransitions.get(sessionId)
      const conflictingTransition = ownerToken ? activeToken !== ownerToken : activeToken !== undefined
      if (this.getSession(sessionId) !== session || session.cdp_session_id !== target || conflictingTransition) {
        throw new HsocialError('ERROR', '采集期间已切换标签页')
      }
    }
    const readFrame = async () => {
      assertPinned()
      const result = await session.cdp.send('Page.getFrameTree', {}, { sessionId: target })
      assertPinned()
      const frame = result.frameTree?.frame
      if (!frame?.loaderId || typeof frame.url !== 'string') throw new HsocialError('ERROR', '无法确认采集文档')
      return { loader: frame.loaderId as string, url: frame.url as string }
    }
    const original = await readFrame()
    return {
      url: original.url,
      async assertUnchanged() {
        const current = await readFrame()
        if (current.loader !== original.loader || new URL(current.url).origin !== new URL(original.url).origin) {
          throw new HsocialError('ERROR', '采集期间页面已重新加载，请重试')
        }
      },
    }
  }

  private async waitPageReady(s: BrowserSession, timeoutMs = 10_000, expectedFrameId?: string): Promise<void> {
    const deadline = Date.now() + timeoutMs
    let frameStopped = !expectedFrameId
    const unsub = expectedFrameId
      ? s.cdp.on('Page.frameStoppedLoading', (p, evSid) => {
          if (evSid && evSid !== s.cdp_session_id) return
          if (!expectedFrameId || p.frameId === expectedFrameId) frameStopped = true
        })
      : () => {}
    try {
      while (Date.now() < deadline && !this.shutdown.signal.aborted) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        try {
          const state = await this.evaluate<string>(s.id, 'document.readyState', Math.min(3_000, remaining))
          if (frameStopped && (state === 'interactive' || state === 'complete')) return
          if (!expectedFrameId && (state === 'interactive' || state === 'complete')) return
        } catch {}
        const sleepMs = Math.min(200, Math.max(0, deadline - Date.now()))
        if (sleepMs > 0) await rand.sleep(sleepMs)
      }
    } finally {
      unsub()
    }
  }

  async navigate(sessionId: string, url: string, waitMs = 1500, ownerToken?: symbol) {
    if (!ownerToken) {
      return this.withPageTransition(sessionId, (token) => this.navigateOwned(sessionId, url, waitMs, token))
    }
    return this.navigateOwned(sessionId, url, waitMs, ownerToken)
  }

  private async navigateOwned(sessionId: string, url: string, waitMs: number, ownerToken: symbol) {
    if (this.pageTransitions.get(sessionId) !== ownerToken) {
      throw new HsocialError('USAGE', '浏览器会话正在执行标签页切换或后台采集，请稍后重试')
    }
    const s = this.getSession(sessionId)
    const safeUrl = await authorizedBrowserUrl(url, this.devOrigin)
    if (this.getSession(sessionId) !== s) throw new HsocialError('USAGE', '浏览器会话已更换')
    let loaded = false
    const unsubLoad = s.cdp.on('Page.loadEventFired', (_p, evSid) => {
      if (evSid && evSid !== s.cdp_session_id) return
      loaded = true
    })
    let nav: { frameId?: string; loaderId?: string; errorText?: string }
    try {
      nav = (await s.cdp.send('Page.navigate', { url: safeUrl }, { sessionId: s.cdp_session_id, timeoutMs: 15_000, signal: this.shutdown.signal })) as {
        frameId?: string
        loaderId?: string
        errorText?: string
      }
      if (nav?.errorText) {
        throw new HsocialError('NETWORK', '页面导航失败')
      }
      if (!loaded) {
        await this.waitPageReady(s, 12_000, nav?.loaderId ? nav.frameId : undefined)
      }
    } finally {
      unsubLoad()
    }
    if (waitMs > 0) await rand.sleep(Math.min(waitMs, 10_000))
    const info = await this.evaluate<{ url: string; title: string }>(sessionId, '({ url: location.href, title: document.title })', 5_000)
    return { session_id: sessionId, url: sanitizeDisplayUrl(info.url), title: info.title }
  }

  async reload(sessionId: string, waitMs = 2000) {
    return this.withPageTransition(sessionId, () => this.reloadPage(sessionId, waitMs))
  }

  private async reloadPage(sessionId: string, waitMs: number) {
    const s = this.getSession(sessionId)
    await s.cdp.send('Page.reload', { ignoreCache: false }, { sessionId: s.cdp_session_id, timeoutMs: 15_000 })
    await this.waitPageReady(s, 12_000)
    if (waitMs > 0) await rand.sleep(Math.min(waitMs, 10_000))
  }

  async snapshot(sessionId: string, opts: { maxTextChars?: number; maxElements?: number } = {}) {
    const maxText = Math.min(20_000, Math.max(500, opts.maxTextChars ?? 4000))
    const maxEl = Math.min(200, Math.max(10, opts.maxElements ?? 80))
    const raw = await this.evaluate<{
      url: string
      title: string
      ready_state: string
      text: string
      elements: {
        index: number
        tag: string
        role: string
        type: string
        text: string
        placeholder: string
        href: string
        selector: string
      }[]
    }>(
      sessionId,
      `(() => {
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = getComputedStyle(el);
          return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
        };
        const cssPath = (el) => {
          if (el.id && /^[A-Za-z][\\w-]*$/.test(el.id)) return '#' + el.id;
          const parts = [];
          let cur = el;
          for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
            let part = cur.tagName.toLowerCase();
            if (cur.getAttribute('data-testid')) {
              part += '[data-testid="' + cur.getAttribute('data-testid').replace(/"/g, '\\\\"') + '"]';
              parts.unshift(part);
              break;
            }
            const siblings = cur.parentElement ? Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName) : [];
            if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
            parts.unshift(part);
            cur = cur.parentElement;
          }
          return parts.join(' > ');
        };
        const nodes = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="tab"],[role="link"],[contenteditable="true"]'));
        const elements = [];
        window.__hsocialElements = [];
        for (const el of nodes) {
          if (elements.length >= ${maxEl}) break;
          if (!visible(el)) continue;
          const idx = elements.length;
          window.__hsocialElements.push(el);
          const tag = el.tagName.toLowerCase();
          const isFormField = tag === 'input' || tag === 'textarea' || tag === 'select';
          const inputType = (el.getAttribute('type') || '').toLowerCase();
          // 严禁读取表单输入框 value（含密码框、验证码、Token 框）
          const safeText = isFormField
            ? (inputType === 'password' ? '' : (el.getAttribute('aria-label') || ''))
            : (el.innerText || el.getAttribute('aria-label') || '');
          elements.push({
            index: idx,
            tag,
            role: el.getAttribute('role') || '',
            type: inputType,
            text: safeText.trim().replace(/\\s+/g, ' ').slice(0, 100),
            placeholder: (el.getAttribute('placeholder') || '').slice(0, 80),
            href: tag === 'a' ? String(el.href || '').slice(0, 200) : '',
            selector: cssPath(el)
          });
        }
        const text = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${maxText});
        return { url: location.href, title: document.title, ready_state: document.readyState, text, elements };
      })()`,
    )
    return {
      ...raw,
      url: sanitizeDisplayUrl(raw.url),
      elements: raw.elements.map((el) => ({ ...el, href: el.href ? sanitizeDisplayUrl(el.href) : '' })),
    }
  }

  async click(sessionId: string, opts: { selector?: string; index?: number; text?: string }) {
    if (opts.selector == null && opts.index == null && !opts.text) {
      throw new HsocialError('USAGE', 'click 需要提供 selector、index（来自 browser_snapshot）或 text 之一')
    }
    return this.evaluate<{ clicked: boolean; tag: string; text: string }>(
      sessionId,
      `(() => {
        let el = null;
        const idx = ${opts.index ?? 'null'};
        const sel = ${JSON.stringify(opts.selector ?? null)};
        const txt = ${JSON.stringify(opts.text ?? null)};
        if (idx !== null && Array.isArray(window.__hsocialElements)) el = window.__hsocialElements[idx] || null;
        if (!el && sel) el = document.querySelector(sel);
        if (!el && txt) {
          const all = Array.from(document.querySelectorAll('a,button,[role="button"],[role="tab"],span,div'));
          el = all.find((n) => (n.innerText || '').trim() === txt) || all.find((n) => (n.innerText || '').includes(txt)) || null;
        }
        if (!el) throw new Error('未找到目标元素');
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return { clicked: true, tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 100) };
      })()`,
    )
  }

  async type(sessionId: string, opts: { selector?: string; index?: number; text: string; clear?: boolean; submit?: boolean }) {
    const s = this.getSession(sessionId)
    if (opts.selector == null && opts.index == null) {
      throw new HsocialError('USAGE', 'type 需要提供 selector 或 index（来自 browser_snapshot）')
    }
    await this.evaluate(
      sessionId,
      `(() => {
        let el = null;
        const idx = ${opts.index ?? 'null'};
        const sel = ${JSON.stringify(opts.selector ?? null)};
        if (idx !== null && Array.isArray(window.__hsocialElements)) el = window.__hsocialElements[idx] || null;
        if (!el && sel) el = document.querySelector(sel);
        if (!el) throw new Error('未找到输入框元素');
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus();
        if (${Boolean(opts.clear)}) {
          if ('value' in el) {
            el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (el.isContentEditable) {
            el.textContent = '';
          }
        }
      })()`,
    )
    await s.cdp.send('Input.insertText', { text: opts.text }, { sessionId: s.cdp_session_id })
    if (opts.submit) await this.pressKey(sessionId, 'Enter')
    return { typed: true, length: opts.text.length, submitted: Boolean(opts.submit) }
  }

  async pressKey(sessionId: string, key: string) {
    const s = this.getSession(sessionId)
    const keyCodes: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Delete: 46, Space: 32 }
    const windowsVirtualKeyCode = keyCodes[key] ?? 0
    await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode }, { sessionId: s.cdp_session_id })
    await s.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode }, { sessionId: s.cdp_session_id })
    return { pressed: key }
  }

  async waitFor(sessionId: string, opts: { selector?: string; text?: string; timeoutMs?: number }) {
    const timeout = Math.min(60_000, Math.max(500, opts.timeoutMs ?? 10_000))
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const matched = await this.evaluate<boolean>(
        sessionId,
        `(() => {
          const sel = ${JSON.stringify(opts.selector ?? null)};
          const txt = ${JSON.stringify(opts.text ?? null)};
          if (sel && !document.querySelector(sel)) return false;
          if (txt && !(document.body?.innerText || '').includes(txt)) return false;
          return true;
        })()`,
        Math.min(3_000, remaining),
      )
      if (matched) return { matched: true }
      const sleepMs = Math.min(250, Math.max(0, deadline - Date.now()))
      if (sleepMs > 0) await rand.sleep(sleepMs)
    }
    throw new HsocialError('NETWORK', `等待页面条件超时（${Math.round(timeout / 1000)}s）`)
  }

  async screenshot(sessionId: string, opts: { fullPage?: boolean; savePath?: string } = {}) {
    const s = this.getSession(sessionId)
    let savedPath: string | null = null
    if (opts.savePath) {
      savedPath = await resolveSafeScreenshotPath(opts.savePath)
    }
    const { data } = (await s.cdp.send(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: Boolean(opts.fullPage) },
      { sessionId: s.cdp_session_id },
    )) as { data: string }
    if (savedPath) {
      try {
        // 排他创建 + 0600 权限，绝不覆盖已有文件或跟随符号链接
        await writeFile(savedPath, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EEXIST') {
          throw new HsocialError('USAGE', `截图目标文件已存在，已拒绝覆盖：${basename(savedPath)}`)
        }
        throw new HsocialError('ERROR', `保存截图失败：${(err as Error).message}`)
      }
    }
    return { mimeType: 'image/png', data, saved_path: savedPath ? basename(savedPath) : null }
  }

  networkRequests(sessionId: string, opts: { urlFilter?: string; limit?: number } = {}) {
    const s = this.getSession(sessionId)
    const limit = Math.min(MAX_NETWORK_LOGS, Math.max(1, opts.limit ?? 50))
    const filter = opts.urlFilter?.toLowerCase() ?? ''
    const matched = filter ? s.network_logs.filter((r) => r.url.toLowerCase().includes(filter)) : s.network_logs
    return matched.slice(-limit)
  }

  async getFingerprint(sessionId: string): Promise<BrowserFingerprint> {
    return this.evaluate<BrowserFingerprint>(sessionId, FINGERPRINT_SCRIPT)
  }

  async getCookiesForUrls(
    sessionId: string,
    urls: string[],
  ): Promise<{ name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean }[]> {
    const s = this.getSession(sessionId)
    const { cookies } = (await s.cdp.send('Network.getCookies', { urls }, { sessionId: s.cdp_session_id })) as {
      cookies: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean }[]
    }
    return cookies ?? []
  }

  async getAllCookies(sessionId: string): Promise<{ name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean }[]> {
    const s = this.getSession(sessionId)
    const { cookies } = (await s.cdp.send('Network.getAllCookies', {}, { sessionId: s.cdp_session_id })) as {
      cookies: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean }[]
    }
    return cookies ?? []
  }

  async close(sessionId = 'default'): Promise<{ closed: boolean; session_id: string }> {
    const s = this.sessions.get(sessionId)
    if (!s) return { closed: false, session_id: sessionId }
    this.sessions.delete(sessionId)
    this.pageTransitions.delete(sessionId)
    if (s.profile && this.activeProfiles.get(s.profile) === sessionId) this.activeProfiles.delete(s.profile)
    for (const unsub of s.unsub_network) unsub()
    s.unsub_network = []
    const fastShutdown = this.shutdown.signal.aborted
    if (s.mode === 'managed') {
      await s.cdp.send('Browser.close', {}, { timeoutMs: fastShutdown ? 600 : 3_000 }).catch(() => {})
    } else if (s.owned_target_id) {
      await s.cdp.send('Target.closeTarget', { targetId: s.owned_target_id }, { timeoutMs: fastShutdown ? 500 : 2_000 }).catch(() => {})
    }
    s.cdp.close()
    if (s.process) await this.terminateProcess(s.process, fastShutdown)
    return { closed: true, session_id: sessionId }
  }

  async closeAll(): Promise<void> {
    this.shutdown.abort()
    await Promise.allSettled([...this.startTasks])
    await Promise.allSettled([...this.sessions.keys()].map((id) => this.close(id)))
  }

  private async terminateProcess(proc: ManagedProcess, fast = false): Promise<void> {
    const closeStderr = () => {
      try {
        proc.stderr?.destroy()
      } catch {}
    }
    if (proc.pid == null || proc.exitCode !== null || proc.signalCode !== null) {
      closeStderr()
      return
    }
    const waitExit = (ms: number) =>
      new Promise<boolean>((resolveExit) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolveExit(true)
        const timer = setTimeout(() => {
          proc.off('exit', onExit)
          resolveExit(false)
        }, ms)
        timer.unref?.()
        const onExit = () => {
          clearTimeout(timer)
          resolveExit(true)
        }
        proc.once('exit', onExit)
      })
    try {
      if (process.platform === 'win32') {
        // Browser.close over CDP already initiated graceful exit; give Chrome a short window to flush
        // profile locks cleanly before terminating the entire process tree with taskkill /T /F.
        // Never call proc.kill('SIGTERM') before taskkill /T on Windows: libuv maps SIGTERM to
        // TerminateProcess on the parent PID only, orphaning GPU/renderer/crashpad children.
        if (await waitExit(fast ? 600 : 2_000)) return
        await new Promise<void>((resolveKill) => {
          try {
            const child = execFile(
              'taskkill.exe',
              ['/PID', String(proc.pid!), '/T', '/F'],
              { windowsHide: true, timeout: 4000 },
              () => resolveKill(),
            )
            child.unref?.()
          } catch {
            resolveKill()
          }
        })
        if (await waitExit(fast ? 400 : 1_000)) return
        try {
          proc.kill('SIGKILL')
        } catch {}
        await waitExit(300)
        return
      }
      const signalTree = (sig: NodeJS.Signals) => {
        let sentGroup = false
        try {
          process.kill(-proc.pid!, sig)
          sentGroup = true
        } catch {}
        if (!sentGroup) {
          try {
            proc.kill(sig)
          } catch {}
        }
      }
      signalTree('SIGTERM')
      if (await waitExit(fast ? 450 : 3_000)) return
      signalTree('SIGKILL')
      try {
        proc.kill('SIGKILL')
      } catch {}
      await waitExit(fast ? 300 : 1_000)
    } finally {
      closeStderr()
    }
  }
}
