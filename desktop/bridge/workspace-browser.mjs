import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { authorizedBrowserUrl, BrowserManager, isLoopbackHost, resolveAutoConnectCdpUrl, validateNavUrl } from '../../dist/browser/manager.js'
import { redact } from '../../dist/core/log.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { ALT, CTRL, keyEvent, META, parseShortcut, Pointer, SHIFT } from './browser-input.mjs'
import { pageHelpers } from './browser-page.mjs'
import {
  clearWorkspaceProfile, detectExternalBrowserProfiles, importProfile, listWorkspaceProfiles, planImport, profileDir, sanitizeWorkspaceProfile,
} from './browser-profiles.mjs'
import { LoopbackSockets } from './loopback-sockets.mjs'
import { copyText } from './remote-desktop.mjs'

const execFileAsync = promisify(execFile)
const OWNER_MARKER_FILE = 'hsocial-owner.json'
const MANAGED_WORKSPACE_PROFILE_RE = /^(?:dev|ws)-[a-zA-Z0-9._-]+$/

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function listSystemProcesses(targetPlatform = process.platform) {
  if (targetPlatform === 'win32') {
    try {
      const psScript =
        "$ErrorActionPreference='SilentlyContinue'; " +
        "$items = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*browser-profiles*' } | ForEach-Object { [PSCustomObject]@{ pid = [int]$_.ProcessId; args = [string]$_.CommandLine } }); " +
        'if ($items.Count -eq 0) { "[]" } else { ConvertTo-Json -InputObject $items -Compress }'
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      )
      const parsed = JSON.parse(String(stdout || '[]').trim() || '[]')
      const arr = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
      return arr
        .filter((p) => Number.isInteger(p?.pid) && p.pid > 1 && typeof p?.args === 'string')
        .map((p) => ({ pid: p.pid, args: p.args }))
    } catch {
      return []
    }
  }
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-ww', '-eo', 'pid=,args='], {
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    })
    const out = []
    for (const raw of String(stdout || '').split('\n')) {
      const line = raw.trim()
      if (!line) continue
      const sp = line.search(/\s/)
      if (sp <= 0) continue
      const pid = Number(line.slice(0, sp))
      if (!Number.isInteger(pid) || pid <= 1) continue
      out.push({ pid, args: line.slice(sp + 1).trim() })
    }
    return out
  } catch {
    return []
  }
}

function killSystemProcess(pid, sig, targetPlatform = process.platform) {
  if (targetPlatform === 'win32') {
    const args = sig === 'SIGKILL' ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T']
    try {
      const child = execFile('taskkill.exe', args, { windowsHide: true, timeout: 4000 }, () => {})
      child.unref?.()
      return
    } catch {}
    if (sig === 'SIGKILL') {
      try { process.kill(pid, sig) } catch {}
    }
    return
  }
  try { process.kill(-pid, sig) } catch {}
  try { process.kill(pid, sig) } catch {}
}

/** Extracts a managed `dev-*` / `ws-*` profile folder name from Chrome CLI args across POSIX and Windows quoting/slashes. */
export function extractManagedProfileFromArgs(args, prefixes, isWindows = process.platform === 'win32') {
  const text = String(args || '')
  const re = /(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir=(?:"([^"]+)"|([^\s"]+)))/gi
  let match
  while ((match = re.exec(text)) !== null) {
    const rawDir = (match[1] ?? match[2] ?? match[3] ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (!rawDir) continue
    const cmpDir = isWindows ? rawDir.toLowerCase() : rawDir
    for (const prefix of prefixes) {
      const normPrefix = `${String(prefix).replace(/\\/g, '/').replace(/\/+$/, '')}/`
      const cmpPrefix = isWindows ? normPrefix.toLowerCase() : normPrefix
      if (!cmpDir.startsWith(cmpPrefix)) continue
      const seg = rawDir.slice(normPrefix.length)
      if (seg && !seg.includes('/') && !seg.includes('..') && MANAGED_WORKSPACE_PROFILE_RE.test(seg)) {
        return seg
      }
    }
  }
  return null
}

/**
 * Reaps orphaned headless Chrome processes left behind under `<home>/browser-profiles/(dev-*|ws-*)`
 * after a previous Bridge crash or forced termination, and deletes stale ephemeral `dev-*` dirs.
 * Never touches user-owned Chrome instances, non-headless auth profiles, or browsers owned by another live hsocial process.
 */
export async function reapOrphanedWorkspaceBrowsers({
  homeDir = hsocialHome(),
  currentPid = process.pid,
  targetPlatform = process.platform,
  excludeProfiles = () => new Set(),
  listProcesses = () => listSystemProcesses(targetPlatform),
  isAlive = isProcessAlive,
  killProcess = (pid, sig) => killSystemProcess(pid, sig, targetPlatform),
  removeDir = (dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 }),
  waitMs = 350,
} = {}) {
  const isWindows = targetPlatform === 'win32'
  const profilesRoot = join(homeDir, 'browser-profiles')
  let realProfilesRoot = profilesRoot
  try {
    const info = await lstat(profilesRoot)
    if (!info.isDirectory() || info.isSymbolicLink()) return { killed: [], removedDirs: [] }
    realProfilesRoot = await realpath(profilesRoot)
  } catch {
    return { killed: [], removedDirs: [] }
  }

  const prefixes = [...new Set([profilesRoot, realProfilesRoot].map((p) => p.replace(/[\\/]+$/, '')))]
  const procs = await listProcesses()
  const activeProfileNames = new Set()
  const killed = []
  const killedPids = new Set()

  for (const proc of procs) {
    const args = String(proc.args || '')
    // Ignore Chrome subprocess helpers (renderer/gpu/utility) — kill main browser process cleanly
    if (/(?:^|\s)"?--type=/i.test(args)) continue
    const matchedProfile = extractManagedProfileFromArgs(args, prefixes, isWindows)
    if (!matchedProfile) continue
    const excluded = typeof excludeProfiles === 'function' ? excludeProfiles() : excludeProfiles
    // A visible window can outlive its bridge. Preserve its temporary profile, too.
    if (excluded?.has?.(matchedProfile) || !/(?:^|\s)"?--headless(?:=|\s|"|$)/i.test(args)) {
      activeProfileNames.add(matchedProfile)
      continue
    }

    const dirPath = join(realProfilesRoot, matchedProfile)
    let ownerPid = null
    try {
      const raw = await readFile(join(dirPath, OWNER_MARKER_FILE), 'utf8')
      const parsed = JSON.parse(raw)
      if (Number.isInteger(parsed?.ownerPid)) ownerPid = parsed.ownerPid
    } catch {}

    // Respect another live hsocial instance (e.g. concurrent dev/preview bridge sharing a dir)
    if (ownerPid && ownerPid !== currentPid && isAlive(ownerPid)) {
      activeProfileNames.add(matchedProfile)
      continue
    }

    killProcess(proc.pid, 'SIGTERM')
    killed.push({ pid: proc.pid, profile: matchedProfile })
    killedPids.add(proc.pid)
  }

  if (killedPids.size > 0 && waitMs > 0) {
    await sleep(waitMs)
    for (const pid of killedPids) {
      if (isAlive(pid)) killProcess(pid, 'SIGKILL')
    }
  }

  // Remove stale ephemeral `dev-*` directories that no live hsocial instance owns
  const removedDirs = []
  try {
    const entries = await readdir(realProfilesRoot, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith('dev-') || !MANAGED_WORKSPACE_PROFILE_RE.test(ent.name)) continue
      const excluded = typeof excludeProfiles === 'function' ? excludeProfiles() : excludeProfiles
      if (activeProfileNames.has(ent.name) || excluded?.has?.(ent.name)) continue
      const dirPath = join(realProfilesRoot, ent.name)
      let ownerPid = null
      try {
        const raw = await readFile(join(dirPath, OWNER_MARKER_FILE), 'utf8')
        const parsed = JSON.parse(raw)
        if (Number.isInteger(parsed?.ownerPid)) ownerPid = parsed.ownerPid
      } catch {}
      if (ownerPid && ownerPid !== currentPid && isAlive(ownerPid)) continue
      await removeDir(dirPath).catch(() => {})
      removedDirs.push(ent.name)
    }
  } catch {}

  return { killed, removedDirs }
}

const SAFE_CHROME_CHANNELS = new Set(['stable', 'edge', 'canary', 'beta', 'dev', 'chromium'])
const SAFE_BROWSER_MODES = new Set(['auto', 'desktop', 'managed'])
const MAX_BROWSERS = 4

/**
 * Returns true when running in a headless-only environment (e.g. cloud/server Linux without X11/Wayland
 * display, or explicit `HSOCIAL_HEADLESS=1`). In such environments we always use headless Chrome and
 * skip desktop browser probing. macOS, Windows, and GUI Linux (DISPLAY/WAYLAND_DISPLAY) return false.
 */
export function isHeadlessEnvironment(targetPlatform = process.platform, env = process.env) {
  const forced = String(env?.HSOCIAL_HEADLESS || '').trim().toLowerCase()
  if (forced === '1' || forced === 'true') return true
  if (targetPlatform === 'linux') {
    return !env?.DISPLAY?.trim() && !env?.WAYLAND_DISPLAY?.trim()
  }
  return false
}
const MAX_LOGS = 60
const MAX_REQUESTS = 200
const SCALE = 2
const PRESETS = { auto: null, desktop: null, fit: null, tablet: [768, 1024], mobile: [390, 844] }
const HELPERS = `globalThis.__hs ??= (${pageHelpers})()`

// What anyone may do while the agent is working. Everything else needs taking over first.
const USER_ANYTIME = new Set(['frame', 'tabs', 'take', 'release', 'answer', 'close', 'stream', 'resize', 'connectDesktop', 'dismiss'])
const AGENT_ACTIONS = new Set([
  'navigate', 'snapshot', 'extract', 'screenshot', 'console', 'network', 'click', 'click_at', 'hover', 'type', 'select', 'key', 'scroll', 'drag',
  'upload', 'dialog', 'wait', 'back', 'forward', 'reload', 'resize', 'tabs', 'newTab', 'switchTab', 'closeTab', 'ask_user', 'confirm', 'close',
])

const PAGE_ERRORS = {
  STALE_REF: '这个 ref 已失效，页面变过了。请重新 snapshot 再操作',
  NOT_VISIBLE: '这个元素现在看不见，可能需要先展开菜单或关闭弹窗',
  NOT_EDITABLE: '这个元素不是输入框',
  DISABLED: '这个输入框目前不可编辑',
  NOT_SELECT: '这个元素不是下拉选择框，请用 click 展开后再选',
  NO_OPTION: '没有找到这个选项，可用选项见 snapshot',
}
const NET_ERRORS = {
  ERR_NAME_NOT_RESOLVED: '找不到这个网站，请检查地址', ERR_CONNECTION_REFUSED: '对方拒绝连接，服务可能没有启动',
  ERR_INTERNET_DISCONNECTED: '没有网络连接', ERR_CONNECTION_TIMED_OUT: '连接超时', ERR_TIMED_OUT: '连接超时',
  ERR_BLOCKED_BY_CLIENT: '这个地址在本机或私有网络，已拦截',
}

const bounded = (v, min, max) => {
  if (!Number.isInteger(v) || v < min || v > max) throw new Error('浏览器操作参数超出范围')
  return v
}
const clamp = (v, min, max) => Math.min(Math.max(Number(v) || 0, min), max)
const isLocal = (url) => {
  try { return isLoopbackHost(new URL(url).hostname.replace(/^\[|\]$/g, '')) } catch { return false }
}
const originOf = (url) => {
  try {
    const u = new URL(url)
    return /^https?:$/.test(u.protocol) ? u.origin : ''
  } catch { return '' }
}
/** An address the agent may read: long or secret-looking query values stay out of its context. */
function publicUrl(raw) {
  try {
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol)) return raw === 'about:blank' ? raw : ''
    for (const [k, v] of [...u.searchParams]) {
      if (v.length > 60 || /token|key|secret|auth|sess|code|state|ticket|sign|pass/i.test(k)) u.searchParams.set(k, '***')
    }
    u.username = u.password = ''
    if (u.hash.includes('=')) u.hash = ''
    return u.href
  } catch { return '' }
}
/** Hides secrets in page text without breaking the refs that follow a label such as "Password:". */
const redactOutline = (text) => text.split('\n').map((line) => {
  const m = /^(\s*- [a-z][\w ]* )("(?:[^"\\]|\\.)*")(.*)$/i.exec(line)
  return m ? `${m[1]}${JSON.stringify(redact(JSON.parse(m[2])))}${m[3]}` : / \[ref=/.test(line) ? line : redact(line)
}).join('\n')

/** What the user typed in the address bar: an address, a bare host name, or something to search for. */
function normalizeInput(raw, search) {
  if (typeof raw !== 'string' || raw.length > 4096) throw new Error('请输入完整的网页地址')
  const text = raw.trim()
  if (!text || text.startsWith('-')) throw new Error('请输入完整的网页地址')
  if (/^https?:\/\//i.test(text) || text === 'about:blank') return text
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(text)) return `http://${text}`
  if (/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?(?:[/?#]\S*)?$/u.test(text)) return `https://${text}`
  if (search && !/^[a-z][a-z0-9+.-]*:/i.test(text) && (/\s/.test(text) || !/[.:/@]/.test(text))) return `https://www.bing.com/search?q=${encodeURIComponent(text)}`
  return text
}

function target(raw, reserved, search = false) {
  const url = new URL(validateNavUrl(normalizeInput(raw, search)))
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 HTTP 与 HTTPS 网页')
  if (isLocal(url.href)) {
    const port = Number(url.port)
    if (!Number.isInteger(port) || port < 1024 || reserved.includes(port)) throw new Error('请选择独立开发服务端口')
  }
  return url
}

/**
 * The browser beside the conversation. Each session has its own, in one of three modes: a kept profile
 * (sign-ins stay), a throwaway one, or the user's own Chrome over remote debugging.
 *
 * The user sees it live: Chrome pushes pictures and the window sends every pointer and key event back.
 * One side drives at a time. Once the agent uses the browser in a turn it is the agent's until the turn
 * ends; the user takes over to interrupt, and the agent's calls wait meanwhile.
 */
export class WorkspaceBrowser {
  pages = new Map()
  pending = new Set()
  viewers = new Map()
  // 'auto': prefer sharing the user's running desktop browser (Mac/Win/GUI Linux) if remote debugging is
  // reachable. The isolated fallback has a visible window on desktops.
  browserMode = 'auto'
  desktopChannel = 'stable'
  // What an agent's own managed browser uses: a profile that keeps sign-ins, or null for a throwaway one.
  agentProfile = 'default'
  // An agent call returns after this long with the user still in control, so that no client times out.
  waitMs = 45_000
  #hosts = new Map()
  #sockets = new LoopbackSockets((ws, scope) => this.#serve(ws, scope))

  constructor(reserved = [], { autoReap = true, browserMode = 'auto', desktopChannel = 'stable', headlessOnly = null, probeDesktop = null } = {}) {
    this.reserved = [18620, 18621, 9222, Number(process.env.HSOCIAL_VITE_PORT), Number(process.env.HSOCIAL_BRIDGE_PORT), ...reserved]
    this.browserMode = SAFE_BROWSER_MODES.has(browserMode) ? browserMode : 'auto'
    this.desktopChannel = SAFE_CHROME_CHANNELS.has(desktopChannel) ? desktopChannel : 'stable'
    this._headlessOnly = typeof headlessOnly === 'boolean' ? headlessOnly : null
    this._probeDesktop = typeof probeDesktop === 'function' ? probeDesktop : (channel) => resolveAutoConnectCdpUrl({ channel })
    if (autoReap) {
      this._reapPromise = reapOrphanedWorkspaceBrowsers({
        excludeProfiles: () => new Set([...this.pages.values()].map((p) => p.id)),
      }).catch(() => ({ killed: [], removedDirs: [] }))
    }
  }

  #isHeadlessOnly() {
    return this._headlessOnly !== null ? this._headlessOnly : isHeadlessEnvironment()
  }

  /**
   * Attempts to attach to an already-running real desktop Chromium browser (Chrome/Edge/Chromium) with
   * remote debugging enabled. Returns null if an isolated profile is needed.
   */
  async #tryAutoConnectDesktop(scope, preferredChannel = this.desktopChannel) {
    if (this.#isHeadlessOnly()) return null
    const primary = SAFE_CHROME_CHANNELS.has(preferredChannel) ? preferredChannel : 'stable'
    const candidates = [primary, ...['stable', 'edge', 'chromium'].filter((c) => c !== primary)]
    for (const channel of candidates) {
      const reachable = await this._probeDesktop(channel).then(() => true, () => false)
      if (!reachable) continue
      try {
        scope.check()
        return await this.#create(scope, { mode: 'desktop', channel })
      } catch {
        // A cancelled turn must not open another window after a failed handshake.
        scope.check()
      }
    }
    return null
  }

  // ---------------------------------------------------------------- lifetime

  close(page, reason = '') {
    if (page.closed) return page.closed
    if (this.pages.get(page.key) === page) this.pages.delete(page.key)
    page.ask = null
    const task = page.chrome.closeAll()
      .then(async () => {
        if (!page.dir) return
        if (page.ephemeral) {
          await rm(page.dir, { recursive: true, force: true, maxRetries: 3 })
        } else {
          await rm(join(page.dir, OWNER_MARKER_FILE), { force: true }).catch(() => {})
        }
      })
      .catch(() => {})
      .finally(() => this.pending.delete(task))
    page.closed = task
    this.pending.add(task)
    this.#changed(page.key, reason)
    return task
  }

  /** Closes the browsers of a removed session or project. Stopping an agent only ends its access. */
  clear(matches = () => true) {
    for (const page of [...this.pages.values()]) {
      if (matches({ session: page.session, project: page.project, held: true })) void this.close(page)
      else if (matches({ session: page.session, project: page.project, held: false })) {
        page.agentRun = null
        page.ask = null
        page.held = page.held && !page.heldRun
        page.approvedOrigins.clear()
        page.shared.clear()
        this.#changed(page.key)
      }
    }
  }

  async dispose() {
    for (const page of [...this.pages.values()]) void this.close(page)
    this.#sockets.dispose()
    await Promise.all([...this.pending])
  }

  /** Taking over and being asked for help both end with the turn they happened in. */
  sync(page, run) {
    if (page.heldRun && page.heldRun !== run) Object.assign(page, { held: false, heldRun: null })
    if (page.ask && page.ask.run !== run) page.ask = null
    if (page.agentRun && page.agentRun !== run) {
      page.agentRun = null
      void this.#layout(page)
    }
    return page
  }

  /** The agent has used the browser in the turn that is running now. */
  #driving(page, scope) {
    return !!page.agentRun && !page.held && scope.run?.() === page.agentRun
  }

  async #create(scope, { mode, profileName = null, channel, width, height }) {
    if (this.pages.size >= MAX_BROWSERS) {
      const idle = [...this.pages.values()].filter((p) => !p.held && !p.busy && p.mode !== 'desktop' && !this.viewers.get(p.key)?.size && !scope.isRunning?.(p.session))
        .sort((a, b) => a.usedAt - b.usedAt)[0]
      if (!idle) throw new Error('打开的浏览器太多，请先关闭一个')
      await this.close(idle)
    }
    const id = mode === 'desktop' ? `desktop-${randomUUID()}` : mode === 'persistent' ? `ws-${profileName}` : `dev-${randomUUID()}`
    const page = {
      key: keyOf(scope), session: scope.session, project: scope.project,
      id, mode, channel, profileName, ephemeral: mode === 'ephemeral',
      dir: mode === 'desktop' ? null : mode === 'persistent' ? profileDir(profileName) : join(hsocialHome(), 'browser-profiles', id),
      chrome: new BrowserManager('', false),
      // Nobody else can use a page that belongs to no session.
      held: !scope.session, heldRun: null, agentUsed: false, agentRun: null,
      approvedOrigins: new Set(), devOrigins: new Set(), shared: new Set(),
      tabs: new Map(), sids: new Map(), active: null, order: 0,
      preset: 'auto', width: width || 1280, height: height || 800, fixed: !!(width && height),
      busy: true, usedAt: Date.now(), lastAction: null, ask: null, notice: '', cast: null, queue: Promise.resolve(),
    }
    this.pages.set(page.key, page)
    this.#changed(page.key)
    try {
      if (mode === 'desktop') await page.chrome.connect({ sessionId: id, autoConnect: true, channel, newTab: false })
      else {
        if (page.dir) {
          await mkdir(page.dir, { recursive: true, mode: 0o700 })
          await writeFile(
            join(page.dir, OWNER_MARKER_FILE),
            `${JSON.stringify({ pid: null, ownerPid: process.pid, profile: id, ephemeral: page.ephemeral, createdAt: new Date().toISOString() })}\n`,
            { mode: 0o600 },
          ).catch(() => {})
        }
        const headless = this.#isHeadlessOnly()
        await page.chrome.launch({
          sessionId: id, profile: id, headless,
          ...(headless ? { scaleFactor: SCALE } : {}),
          windowSize: { width: page.width, height: page.height },
        })
        const chromePid = page.chrome.getSession(id)?.process?.pid ?? null
        if (page.dir) {
          await writeFile(
            join(page.dir, OWNER_MARKER_FILE),
            `${JSON.stringify({ pid: chromePid, ownerPid: process.pid, profile: id, ephemeral: page.ephemeral, createdAt: new Date().toISOString() })}\n`,
            { mode: 0o600 },
          ).catch(() => {})
        }
      }
      if (page.closed) throw new Error('浏览器已关闭')
      await this.#wire(page)
    } catch (err) {
      await this.close(page)
      throw err
    } finally {
      page.busy = false
    }
    this.#changed(page.key)
    return page
  }

  // ---------------------------------------------------------------- tabs

  async #wire(page) {
    const session = page.chrome.getSession(page.id)
    const cdp = (page.cdp = session.cdp)
    page.browserSession = session
    const on = (method, fn) => cdp.on(method, (e, sid) => {
      const tab = page.sids.get(sid)
      if (tab) fn(tab, e, sid)
    })
    cdp.onClose(() => { if (!page.closed) void this.close(page, '浏览器已意外关闭，可以重新打开') })

    cdp.on('Target.targetCreated', (e) => this.#target(page, e.targetInfo))
    cdp.on('Target.targetInfoChanged', (e) => this.#target(page, e.targetInfo))
    cdp.on('Target.targetDestroyed', (e) => this.#gone(page, e.targetId))
    cdp.on('Target.attachedToTarget', (e, parent) => {
      const { type, targetId } = e.targetInfo
      if (type === 'iframe') {
        const tab = page.sids.get(parent)
        if (tab) {
          page.sids.set(e.sessionId, tab)
          this.#guard(page, e.sessionId)
        }
        void cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: e.sessionId }).catch(() => {})
        return
      }
      if (type !== 'page' || page.mode === 'desktop' || targetId === undefined) return
      const tab = this.#target(page, e.targetInfo)
      if (!tab || tab.sid) return
      this.#attach(page, tab, e.sessionId)
      const opener = page.tabs.get(e.targetInfo.openerId)
      if (opener) {
        tab.owner = opener.owner
        // A dev page may open its own pages; a public one may not reach them.
        tab.trustLocal = isLocal(opener.url)
        tab.opener = opener.id
        if (page.shared.has(opener.id)) page.shared.add(tab.id)
        // A popup of the page being used is where the work goes on.
        if (page.active === opener.id) void this.#activate(page, tab.id).catch(() => {})
      }
    })
    cdp.on('Target.detachedFromTarget', (e) => { page.sids.delete(e.sessionId) })

    on('Fetch.requestPaused', (tab, e, sid) => void this.#filter(page, tab, e, sid))
    on('Page.frameStartedLoading', (tab, e) => { if (e.frameId === tab.id) { tab.loading = true; this.#changed(page.key) } })
    on('Page.frameStoppedLoading', (tab, e) => { if (e.frameId === tab.id) this.#loaded(page, tab) })
    on('Page.domContentEventFired', (tab, _e, sid) => { if (sid === tab.sid) { tab.ready = true; tab.wake?.() } })
    on('Page.frameNavigated', (tab, e) => {
      if (e.frame.parentId || e.frame.id !== tab.id) return
      Object.assign(tab, { url: e.frame.url, world: null, trustLocal: false, dialog: null, chooser: null, logs: [], requests: new Map() })
      void this.#history(page, tab)
    })
    on('Page.navigatedWithinDocument', (tab, e) => { if (e.frameId === tab.id) { tab.url = e.url; void this.#history(page, tab) } })
    on('Page.javascriptDialogOpening', (tab, e) => {
      tab.dialog = { type: e.type, message: String(e.message || '').slice(0, 1000), value: e.defaultPrompt || '' }
      tab.wake?.()
      this.#changed(page.key)
    })
    on('Page.javascriptDialogClosed', (tab) => { tab.dialog = null; this.#changed(page.key) })
    on('Page.fileChooserOpened', (tab, e) => {
      tab.chooser = { node: e.backendNodeId, multiple: e.mode === 'selectMultiple' }
      this.#changed(page.key)
    })
    on('Input.dragIntercepted', (tab, e) => tab.pointer.intercepted(e.data))
    on('Inspector.targetCrashed', (tab) => { tab.crashed = true; tab.wake?.(); page.notice = '这个网页崩溃了，刷新后可以继续'; this.#changed(page.key) })
    on('Page.screencastFrame', (tab, e, sid) => this.#picture(page, e, sid))

    const log = (tab, level, text) => {
      if (!text) return
      tab.logs.push({ level, text: String(redact(String(text))).slice(0, 400) })
      if (tab.logs.length > MAX_LOGS) tab.logs.shift()
      if (level === 'error') this.#changed(page.key)
    }
    on('Runtime.consoleAPICalled', (tab, e) => log(tab, e.type === 'warning' ? 'warn' : String(e.type || 'log'),
      (e.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || '')).join(' ')))
    on('Runtime.exceptionThrown', (tab, e) => log(tab, 'error', e.exceptionDetails?.exception?.description || e.exceptionDetails?.text || 'Uncaught exception'))
    on('Log.entryAdded', (tab, e) => { if (e.entry?.level === 'error') log(tab, 'error', `${e.entry.text}${e.entry.url ? ` · ${publicUrl(e.entry.url)}` : ''}`) })
    on('Network.requestWillBeSent', (tab, e) => {
      tab.requests.set(e.requestId, { method: e.request.method, url: publicUrl(e.request.url), type: e.type, status: null })
      if (tab.requests.size > MAX_REQUESTS) tab.requests.delete(tab.requests.keys().next().value)
    })
    on('Network.responseReceived', (tab, e) => { const r = tab.requests.get(e.requestId); if (r) r.status = e.response?.status ?? null })
    on('Network.loadingFailed', (tab, e) => { const r = tab.requests.get(e.requestId); if (r && !e.canceled) r.error = e.blockedReason || e.errorText })
    cdp.on('Browser.downloadWillBegin', (e) => {
      page.notice = `网页想下载「${String(e.suggestedFilename || '文件').slice(0, 80)}」，这里的浏览器不保存下载。需要的话，请在系统浏览器里打开`
      this.#changed(page.key)
    })

    page.agentString = String((await cdp.send('Browser.getVersion').catch(() => null))?.userAgent || '')
    await cdp.send('Target.setDiscoverTargets', { discover: true })
    if (page.mode === 'desktop') {
      const own = session.cdp_session_id
      const first = page.tabs.get(session.target_id) || page.tabs.values().next().value
      if (first) await this.#activate(page, first.id)
      else await this.#open(page, '', 'user')
      await cdp.send('Target.detachFromTarget', { sessionId: own }).catch(() => {})
      return
    }
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true })
    // Every tab, popups included, is held until its requests are being filtered.
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] })
    const own = session.cdp_session_id
    const first = await this.#tab(page, session.target_id)
    await this.#activate(page, first.id)
    await cdp.send('Target.detachFromTarget', { sessionId: own }).catch(() => {})
  }

  #target(page, info) {
    if (info.type !== 'page' || /^(devtools|chrome|chrome-extension|edge):/.test(info.url)) return null
    let tab = page.tabs.get(info.targetId)
    if (!tab) {
      tab = {
        id: info.targetId, sid: null, n: ++page.order, owner: 'user', opener: null, url: info.url, title: '', loading: false, ready: true,
        world: null, dialog: null, chooser: null, logs: [], requests: new Map(), back: false, forward: false, trustLocal: false,
      }
      tab.send = (method, params = {}, timeoutMs = 8000) => (tab.sid
        ? page.cdp.send(method, params, { sessionId: tab.sid, timeoutMs }) : Promise.reject(new Error('标签页已关闭')))
      tab.pointer = new Pointer((method, params) => tab.send(method, params, 4000).catch(() => {}))
      page.tabs.set(tab.id, tab)
    }
    // An attached tab is asked directly: these events come late and name untitled pages by address.
    if (!tab.sid) Object.assign(tab, { title: String(info.title || '').slice(0, 160), url: info.url })
    this.#changed(page.key)
    return tab
  }

  #gone(page, id) {
    const tab = page.tabs.get(id)
    if (!tab) return
    page.tabs.delete(id)
    page.shared.delete(id)
    if (tab.sid) page.sids.delete(tab.sid)
    tab.sid = null
    tab.wake?.()
    if (page.closed) return
    if (page.active === id) {
      page.active = null
      const next = page.tabs.get(tab.opener) || [...page.tabs.values()].at(-1)
      if (!next) return void this.close(page)
      void this.#activate(page, next.id).catch(() => {})
    }
    this.#changed(page.key)
  }

  async #tab(page, id) {
    for (let i = 0; i < 200; i++) {
      const tab = page.tabs.get(id)
      if (tab?.sid) {
        await tab.setup
        return tab
      }
      await sleep(20)
    }
    throw new Error('标签页没有响应')
  }

  #guard(page, sid) {
    const send = (method, params) => page.cdp.send(method, params, { sessionId: sid, timeoutMs: 8000 }).catch(() => {})
    void send('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] })
    void send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe' }] })
  }

  #attach(page, tab, sid) {
    tab.sid = sid
    page.sids.set(sid, tab)
    const send = (method, params) => tab.send(method, params).catch(() => {})
    // Commands of one tab run in order, so the page only starts once it is filtered and measured.
    const all = [send('Page.enable'), send('Runtime.enable'), send('Log.enable'), send('Network.enable')]
    if (page.mode !== 'desktop') {
      this.#guard(page, sid)
      all.push(send('Page.setInterceptFileChooserDialog', { enabled: true }), send('Input.setInterceptDrags', { enabled: true }), ...this.#measure(page, tab))
      all.push(send('Runtime.runIfWaitingForDebugger'))
    }
    tab.setup = Promise.all(all)
  }

  async #activate(page, id) {
    const tab = page.tabs.get(id)
    if (!tab) throw new Error('标签页不存在或已关闭')
    const before = page.tabs.get(page.active)
    if (!tab.sid) {
      if (page.mode !== 'desktop') await this.#tab(page, id)
      else {
        const { sessionId } = await page.cdp.send('Target.attachToTarget', { targetId: id, flatten: true })
        this.#attach(page, tab, sessionId)
      }
    }
    before?.pointer.release()
    page.active = id
    page.browserSession.target_id = id
    page.browserSession.cdp_session_id = tab.sid
    if (before || page.mode !== 'desktop') await page.cdp.send('Target.activateTarget', { targetId: id }).catch(() => {})
    if (page.mode === 'desktop' && before && before !== tab && before.sid) {
      const old = before.sid
      before.sid = null
      page.sids.delete(old)
      void page.cdp.send('Target.detachFromTarget', { sessionId: old }).catch(() => {})
    } else await Promise.all(this.#measure(page, tab))
    void this.#history(page, tab)
    this.#cast(page, true)
    this.#changed(page.key)
    return tab
  }

  async #open(page, url, owner) {
    const { targetId } = await page.cdp.send('Target.createTarget', { url: 'about:blank' })
    if (page.mode === 'desktop') {
      for (let i = 0; i < 100 && !page.tabs.has(targetId); i++) await sleep(20)
    } else await this.#tab(page, targetId)
    const tab = page.tabs.get(targetId)
    if (!tab) throw new Error('标签页没有响应')
    tab.owner = owner
    if (owner === 'agent') page.shared.add(targetId)
    await this.#activate(page, targetId)
    if (url) await this.#goto(page, tab, url)
    return tab
  }

  async #history(page, tab) {
    const h = await tab.send('Page.getNavigationHistory').catch(() => null)
    if (!h) return
    tab.back = h.currentIndex > 0 && !(h.currentIndex === 1 && h.entries[0].url === 'about:blank')
    tab.forward = h.currentIndex < h.entries.length - 1
    this.#changed(page.key)
  }

  #loaded(page, tab) {
    tab.loading = false
    tab.ready = true
    tab.wake?.()
    void this.#titled(page, tab)
    this.#changed(page.key)
  }

  // ---------------------------------------------------------------- requests

  /** Web pages may not reach this computer or its network; a dev server only after someone opened it here. */
  async #filter(page, tab, e, sid) {
    const url = e.request.url
    let allowed = false
    if (isLocal(url)) {
      const main = e.resourceType === 'Document' && e.frameId === tab.id
      allowed = page.devOrigins.has(new URL(url).origin) && (main ? tab.trustLocal || isLocal(tab.url) : isLocal(tab.url))
      if (!allowed && isLocal(tab.url)) {
        tab.logs.push({ level: 'error', text: `已拦截对 ${new URL(url).origin} 的请求：先用 navigate 打开一次这个地址，允许后页面才能访问它` })
      }
    } else allowed = await this.#public(url)
    void page.cdp.send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest',
      { requestId: e.requestId, ...(allowed ? {} : { errorReason: 'BlockedByClient' }) }, { sessionId: sid }).catch(() => {})
  }

  /** Looking a host up for every request would slow pages with hundreds of them. */
  #public(url) {
    const { host } = new URL(url)
    const known = this.#hosts.get(host)
    if (known && known.until > Date.now()) return known.ok
    const ok = authorizedBrowserUrl(url, '').then(() => true, () => false)
    if (this.#hosts.size > 500) this.#hosts.clear()
    this.#hosts.set(host, { ok, until: Date.now() + 15_000 })
    return ok
  }

  /** Waits until `done()`, a dialog, a crash or the time limit. */
  async #until(tab, done, ms) {
    const end = Date.now() + ms
    while (!done() && !tab.dialog && !tab.crashed && tab.sid && Date.now() < end) {
      await new Promise((ok) => {
        const timer = setTimeout(ok, Math.min(200, Math.max(1, end - Date.now())))
        tab.wake = () => { clearTimeout(timer); ok() }
      })
    }
  }

  async #goto(page, tab, url) {
    if (isLocal(url)) page.devOrigins.add(new URL(url).origin)
    else if (page.mode !== 'desktop') await authorizedBrowserUrl(url, '')
    Object.assign(tab, { trustLocal: isLocal(url), crashed: false, ready: false, loading: true })
    page.notice = ''
    this.#changed(page.key)
    let result = null
    let failed = null
    tab.send('Page.navigate', { url }, 20_000).then((r) => { result = r; tab.wake?.() }, (err) => { failed = err; tab.wake?.() })
    await this.#until(tab, () => result || failed, 20_000)
    const code = result?.errorText?.replace(/^net::/, '')
    if (failed || (code && code !== 'ERR_ABORTED')) {
      this.#loaded(page, tab)
      throw new Error(code ? `网页打不开：${NET_ERRORS[code] || code}` : '网页没有响应')
    }
    if (code || !result?.loaderId) this.#loaded(page, tab)
    await this.#until(tab, () => tab.ready, 12_000)
    await this.#titled(page, tab)
  }

  /** Chrome reports a new title late. */
  async #titled(page, tab) {
    if (tab.dialog || tab.crashed || !tab.sid) return
    const r = await tab.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, 1500).catch(() => null)
    const title = typeof r?.result?.value === 'string' ? r.result.value.slice(0, 160) : tab.title
    if (title === tab.title) return
    tab.title = title
    this.#changed(page.key)
  }

  async #step(page, tab, action) {
    if (action === 'reload') {
      Object.assign(tab, { trustLocal: isLocal(tab.url), crashed: false, ready: false })
      await tab.send('Page.reload')
    } else {
      const h = await tab.send('Page.getNavigationHistory')
      const entry = h.entries[h.currentIndex + (action === 'back' ? -1 : 1)]
      if (!entry) return
      Object.assign(tab, { trustLocal: isLocal(entry.url), ready: false })
      await tab.send('Page.navigateToHistoryEntry', { entryId: entry.id })
      // Moving inside one document fires no load event.
      setTimeout(() => { if (!tab.loading) this.#loaded(page, tab) }, 300)
    }
    await this.#until(tab, () => tab.ready, 10_000)
    await this.#titled(page, tab)
  }

  // ---------------------------------------------------------------- layout

  #measure(page, tab) {
    if (page.mode === 'desktop' || !tab.sid) return []
    const mobile = page.preset === 'mobile' || page.preset === 'tablet'
    const send = (method, params) => tab.send(method, params).catch(() => {})
    const major = /Chrome\/(\d+)/.exec(page.agentString || '')?.[1] || '140'
    const calls = [send('Emulation.setDeviceMetricsOverride', { width: page.width, height: page.height, deviceScaleFactor: SCALE, mobile })]
    if (mobile || tab.mobile) calls.push(send('Emulation.setTouchEmulationEnabled', { enabled: mobile }))
    if (tab.mobile !== mobile || tab.device !== page.preset) {
      // The user operates this browser by hand, so sites should treat it as the ordinary Chrome it is.
      calls.push(send('Emulation.setUserAgentOverride', { userAgent: mobile
        ? `Mozilla/5.0 (Linux; Android 14; ${page.preset === 'tablet' ? 'Pixel Tablet' : 'Pixel 8'}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${page.preset === 'tablet' ? '' : 'Mobile '}Safari/537.36` : page.agentString.replace('HeadlessChrome', 'Chrome') }))
    }
    tab.device = page.preset
    tab.mobile = mobile
    return calls
  }

  /** Lays the page out for the chosen device, filling the panel where the device leaves room for it. */
  async #layout(page) {
    if (page.mode === 'desktop') return
    let [w, h] = PRESETS[page.preset] || [page.width, page.height]
    const view = [...(this.viewers.get(page.key) || [])].map((v) => v.view).filter((v) => v.visible).at(-1)
    if (page.preset === 'custom') [w, h] = page.custom
    else if (!PRESETS[page.preset]) {
      if (view) {
        // Readable while the user browses. While the agent works here it gets the desktop layout, shown smaller.
        const fit = page.preset === 'fit' || (page.preset === 'auto' && !page.agentRun)
        w = fit ? clamp(view.w, 320, 1920) : clamp(view.w, 1280, 1920)
        h = clamp(Math.round((w * view.h) / view.w), 480, 2600)
      } else if (!page.fixed) [w, h] = [1280, 800]
    }
    if (w === page.width && h === page.height && page.laid === page.preset) return
    Object.assign(page, { width: Math.round(w), height: Math.round(h), laid: page.preset })
    const tab = page.tabs.get(page.active)
    if (tab) await Promise.all(this.#measure(page, tab))
    this.#cast(page)
    this.#changed(page.key)
  }

  // ---------------------------------------------------------------- inside the page

  async #run(tab, method, args = [], timeoutMs = 5000) {
    for (let attempt = 0; ; attempt++) {
      if (tab.dialog) throw new Error(dialogText(tab.dialog))
      try {
        if (!tab.world) {
          const { executionContextId } = await tab.send('Page.createIsolatedWorld', { frameId: tab.id, worldName: 'hsocial' }, timeoutMs)
          await tab.send('Runtime.evaluate', { contextId: executionContextId, expression: `${HELPERS};0` }, timeoutMs)
          tab.world = executionContextId
        }
        const r = await tab.send('Runtime.evaluate', {
          contextId: tab.world, expression: `__hs.${method}(${args.map((a) => JSON.stringify(a) ?? 'undefined').join(',')})`,
          awaitPromise: true, returnByValue: method !== 'find',
        }, timeoutMs)
        if (!r.exceptionDetails) return method === 'find' ? r.result : r.result?.value
        const text = String(r.exceptionDetails.exception?.description || '')
        const code = /Error: ([A-Z_]+)(?::([^\n]*))?/.exec(text)
        if (code?.[1] === 'COVERED') throw Object.assign(new Error(`这个元素被「${code[2]}」挡住了，请先处理它（例如关闭弹窗）`), { page: true })
        throw Object.assign(new Error(PAGE_ERRORS[code?.[1]] || '页面无法完成这个操作'), { page: true })
      } catch (err) {
        tab.world = err.page ? tab.world : null
        // The page moved on between two commands: its helpers are gone, not the page.
        if (err.page || attempt || tab.dialog || !tab.sid) throw tab.dialog ? new Error(dialogText(tab.dialog)) : err
        await sleep(80)
      }
    }
  }

  /** Lets the page react to what was just done, so the answer shows the result and not the moment before. */
  async #settle(tab) {
    await sleep(60)
    if (tab.loading) await this.#until(tab, () => !tab.loading, 6000)
    if (!tab.dialog) await Promise.race([this.#run(tab, 'quiet', [150, 1200], 3000).catch(() => {}), this.#until(tab, () => false, 1500)])
  }

  async #shot(page, tab, { quality = 80, ref, full } = {}) {
    if (tab.dialog) throw new Error(dialogText(tab.dialog))
    const m = await tab.send('Page.getLayoutMetrics')
    const v = m.cssVisualViewport
    let clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight }
    if (ref) clip = await this.#run(tab, 'rect', [ref])
    else if (full) clip = { x: 0, y: 0, width: v.clientWidth, height: Math.min(8000, m.cssContentSize.height) }
    if (!(clip.width >= 1 && clip.height >= 1)) throw new Error('这个元素没有可截取的画面')
    const dpr = page.mode === 'desktop'
      ? (await tab.send('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true })).result?.value || 1 : SCALE
    const { data } = await tab.send('Page.captureScreenshot', {
      format: 'jpeg', quality, captureBeyondViewport: !!(ref || full), clip: { ...clip, scale: (v.scale || 1) / dpr },
    }, 15_000)
    const zoom = v.scale || 1
    return { image: data, width: Math.round(clip.width * zoom), height: Math.round(clip.height * zoom) }
  }

  async #press(tab, page, { x, y, button = 'left', clicks = 1 }) {
    const touch = !!tab.mobile
    const b = button === 'right' ? 2 : 0
    void tab.pointer.move({ x, y, touch })
    for (let c = 1; c <= (touch ? 1 : clicks); c++) {
      // A click that opens a dialog only returns once the dialog is answered.
      void tab.pointer.down({ x, y, button: b, clicks: c, touch })
      const up = tab.pointer.up({ x, y, button: b, clicks: c })
      let done = false
      void up.then(() => { done = true; tab.wake?.() })
      await this.#until(tab, () => done, 4000)
    }
    this.#changed(page.key)
  }

  // ---------------------------------------------------------------- live picture

  #state(page, scope) {
    if (!page) return { open: false }
    this.sync(page, scope.run?.() || null)
    const tab = page.tabs.get(page.active)
    return {
      open: true, starting: page.busy, id: page.id, mode: page.mode, channel: page.channel, profile: page.profileName,
      held: page.held, agentUsed: page.agentUsed, driving: this.#driving(page, scope),
      url: tab?.url || '', title: tab?.title || '', loading: page.busy || !!tab?.loading, back: !!tab?.back, forward: !!tab?.forward,
      tabs: this.#list(page), preset: page.preset, width: page.width, height: page.height,
      dialog: tab?.dialog || null, chooser: tab?.chooser ? { multiple: tab.chooser.multiple } : null,
      ask: page.ask?.open ? page.ask.text : null, action: page.lastAction, notice: page.notice,
      errors: tab ? tab.logs.filter((l) => l.level === 'error').length : 0,
    }
  }

  #list(page, agent = false) {
    return [...page.tabs.values()].filter((t) => !agent || page.mode !== 'desktop' || page.shared.has(t.id)).sort((a, b) => a.n - b.n)
      .map((t) => ({ targetId: t.id, title: t.title || t.url, url: agent ? publicUrl(t.url) : t.url, active: t.id === page.active, ...(agent && t.owner === 'user' ? { openedByUser: true } : {}) }))
  }

  /** Used by the phone's overview. */
  async _listPageTabs(page) {
    return page.tabs ? this.#list(page) : []
  }

  #changed(key, message) {
    for (const v of this.viewers.get(key) || []) {
      if (message) v.message = message
      v.timer ??= setTimeout(() => { v.timer = null; v.push() }, 12)
    }
  }

  /** Starts, resizes or stops the live picture to match who is watching. */
  #cast(page, restart = false) {
    const views = [...(this.viewers.get(page.key) || [])].map((v) => v.view).filter((v) => v.visible)
    const tab = page.tabs.get(page.active)
    const old = page.cast
    if (!views.length || !tab?.sid || page.closed) {
      if (old) void old.tab.send('Page.stopScreencast').catch(() => {})
      page.cast = null
      return
    }
    const width = Math.max(...views.map((v) => Math.ceil((v.w * v.dpr) / 80) * 80))
    if (!restart && old?.tab === tab && old.width === width && old.shape === `${page.width}x${page.height}`) return
    // Chrome keeps the old size unless it is stopped first.
    if (old) void old.tab.send('Page.stopScreencast').catch(() => {})
    const cast = (page.cast = { tab, sid: tab.sid, width, shape: `${page.width}x${page.height}`, seen: false })
    void tab.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: width, maxHeight: 8000, everyNthFrame: 1 }).catch(() => {})
    // A page that is not drawing sends nothing on its own.
    setTimeout(async () => {
      if (page.cast !== cast || cast.seen || tab.dialog) return
      const shot = await this.#shot(page, tab).catch(() => null)
      if (shot && page.cast === cast && !cast.seen) this.#show(page, Buffer.from(shot.image, 'base64'), shot.width, shot.height)
    }, 900).unref()
  }

  #picture(page, e, sid) {
    const ack = () => void page.cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }, { sessionId: sid }).catch(() => {})
    if (page.cast?.sid !== sid) return ack()
    page.cast.seen = true
    page.cast.tab.zoom = e.metadata.pageScaleFactor || 1
    if (page.mode === 'desktop' && (page.width !== e.metadata.deviceWidth || page.height !== e.metadata.deviceHeight)) {
      page.width = Math.round(e.metadata.deviceWidth)
      page.height = Math.round(e.metadata.deviceHeight)
      this.#changed(page.key)
    }
    this.#show(page, Buffer.from(e.data, 'base64'), e.metadata.deviceWidth, e.metadata.deviceHeight, ack)
  }

  /** A picture is acknowledged once a window drew it, which keeps the picture current instead of queueing. */
  #show(page, jpeg, width, height, ack) {
    const head = Buffer.alloc(5)
    head[0] = 1
    head.writeUInt16BE(Math.round(width), 1)
    head.writeUInt16BE(Math.round(height), 3)
    const packet = Buffer.concat([head, jpeg])
    let acked = false
    const once = () => { if (!acked) { acked = true; ack?.() } }
    const viewers = [...(this.viewers.get(page.key) || [])].filter((v) => v.view.visible)
    if (!viewers.length) return once()
    for (const v of viewers) v.picture(packet, once)
  }

  #serve(ws, scope) {
    const key = keyOf(scope)
    const flying = []
    let latest = null
    let last = ''
    const viewer = {
      view: { w: 0, h: 0, dpr: 1, visible: false }, timer: null, message: '',
      push: () => {
        const page = this.pages.get(key)
        const state = JSON.stringify({ type: 'state', ...this.#state(page, scope), ...(viewer.message ? { message: viewer.message } : {}) })
        viewer.message = ''
        if (state === last) return
        last = state
        ws.sendText(state)
      },
      picture: (packet, ack) => {
        if (flying.length < 2) { flying.push(ack); ws.sendBinary(packet) } else { latest?.[1](); latest = [packet, ack] }
      },
    }
    let set = this.viewers.get(key)
    if (!set) this.viewers.set(key, (set = new Set()))
    set.add(viewer)
    // Whether the agent's turn is still running is only known by looking.
    const tick = setInterval(() => {
      const page = this.pages.get(key)
      const tab = page?.tabs.get(page.active)
      if (tab && viewer.view.visible) void this.#titled(page, tab)
      viewer.push()
    }, 700)
    ws.on('close', () => {
      clearInterval(tick)
      clearTimeout(viewer.timer)
      set.delete(viewer)
      if (!set.size) this.viewers.delete(key)
      for (const ack of flying) ack()
      latest?.[1]()
      const page = this.pages.get(key)
      if (page) { page.tabs.get(page.active)?.pointer.release(); this.#cast(page) }
    })
    let queue = Promise.resolve()
    ws.on('message', (data) => {
      let m
      try { m = JSON.parse(String(data)) } catch { return }
      if (m.op === 'ack') {
        flying.shift()?.()
        if (latest) { const [packet, ack] = latest; latest = null; viewer.picture(packet, ack) }
        return
      }
      const page = this.pages.get(key)
      if (m.op === 'view') {
        viewer.view = { w: clamp(m.w, 0, 4000), h: clamp(m.h, 0, 4000), dpr: clamp(m.dpr, 1, 3), visible: m.visible === true && m.w > 40 && m.h > 40 }
        if (page && !page.busy) { void this.#layout(page); this.#cast(page) }
        return
      }
      if (m.op !== 'input' || !Array.isArray(m.events) || !page || page.busy) return
      queue = queue.then(async () => {
        scope.check()
        if (this.#driving(page, scope)) {
          if (m.events.some((e) => e.t === 'down' || e.t === 'key')) ws.sendText('{"type":"blocked"}')
          return
        }
        for (const e of m.events.slice(0, 200)) await this.#input(page, e, (o) => ws.sendText(JSON.stringify(o)))
      }).catch(() => {})
    })
    viewer.push()
  }

  /** One event from the window. Nothing waits for the page except where the answer changes what is done. */
  async #input(page, e, reply) {
    const tab = page.tabs.get(page.active)
    if (!tab?.sid || tab.dialog) return
    page.usedAt = Date.now()
    const sx = clamp(e.x, 0, page.width - 1), sy = clamp(e.y, 0, page.height - 1)
    const zoom = tab.zoom || 1
    const x = sx / zoom, y = sy / zoom
    const modifiers = Number(e.m) & (ALT | CTRL | META | SHIFT)
    const touch = !!tab.mobile
    if (e.t === 'move') {
      void tab.pointer.move({ x, y, modifiers, touch })
      if (!tab.probing && !tab.pointer.buttons && !touch) {
        tab.probing = true
        void this.#run(tab, 'probe', [sx, sy], 1000).then((p) => {
          if (p && p.cursor !== tab.cursor) reply({ type: 'cursor', cursor: (tab.cursor = p.cursor) })
        }).catch(() => {}).finally(() => setTimeout(() => { tab.probing = false }, 40))
      }
    } else if (e.t === 'down') {
      const button = [0, 1, 2].includes(e.button) ? e.button : 0
      if (button === 0) {
        // Native dropdowns are drawn by the system, not the page, so the window shows its own.
        const found = await Promise.race([this.#run(tab, 'probe', [sx, sy], 400).catch(() => null), sleep(300)])
        if (found?.select) return reply({ type: 'select', ...found.select })
      }
      void tab.pointer.down({ x, y, button, clicks: clamp(e.clicks, 1, 3), modifiers, touch })
    } else if (e.t === 'up') void tab.pointer.up({ x, y, button: [0, 1, 2].includes(e.button) ? e.button : 0, clicks: clamp(e.clicks, 1, 3), modifiers })
    else if (e.t === 'wheel') void tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: clamp(e.dx, -4000, 4000), deltaY: clamp(e.dy, -4000, 4000), modifiers }).catch(() => {})
    else if (e.t === 'key') {
      const key = String(e.key || '').slice(0, 20), code = String(e.code || '').slice(0, 20)
      if (e.down && modifiers === (process.platform === 'darwin' ? META : CTRL) && (code === 'KeyC' || code === 'KeyX')) {
        const text = await this.#run(tab, 'selection', [], 1000).catch(() => '')
        if (text) void copyText(text).catch(() => {})
      }
      void tab.send('Input.dispatchKeyEvent', keyEvent({ down: e.down === true, key, code, keyCode: clamp(e.keyCode, 0, 255), modifiers, repeat: e.repeat === true })).catch(() => {})
    } else if (e.t === 'text') void tab.send('Input.insertText', { text: String(e.text || '').slice(0, 200_000) }).catch(() => {})
    else if (e.t === 'choose') await this.#run(tab, 'chooseIndex', [String(e.ref), clamp(e.index, 0, 10_000)]).catch(() => {})
    else if (e.t === 'release') tab.pointer.release()
  }

  // ---------------------------------------------------------------- calls

  async call(scope, action, params = {}) {
    scope.check()
    if (!scope.agent) return this.#user(scope, action, params)
    if (!AGENT_ACTIONS.has(action)) throw new Error('无效的浏览器操作')
    const page = this.pages.get(keyOf(scope))
    if (!page) return this.#agent(scope, action, params)
    // Parallel calls of one agent run one after another, on the page the previous one left.
    const turn = page.queue.then(() => this.#agent(scope, action, params))
    page.queue = turn.catch(() => {})
    return turn
  }

  /**
   * Chrome cannot open one profile twice. A session that has finished with it gives it up, so that
   * sign-ins are there for whoever needs them next.
   */
  async #claim(scope, name) {
    const owner = [...this.pages.values()].find((p) => p.profileName === name)
    if (!owner) return true
    if (owner.busy || owner.held || this.viewers.get(owner.key)?.size || scope.isRunning?.(owner.session)) return false
    await this.close(owner)
    return ![...this.pages.values()].some((p) => p.profileName === name)
  }

  async #user(scope, action, params) {
    const key = keyOf(scope)
    let page = this.pages.get(key)

    if (action === 'stream') return this.#sockets.open(scope)
    if (action === 'listProfiles') {
      return {
        profiles: await listWorkspaceProfiles(),
        external: await detectExternalBrowserProfiles(),
        mode: this.browserMode,
        channel: this.desktopChannel,
        profile: this.agentProfile || 'ephemeral',
        headlessOnly: this.#isHeadlessOnly(),
      }
    }
    if (action === 'setProfile') {
      if (params.profile !== undefined) this.agentProfile = sanitizeWorkspaceProfile(params.profile)
      if (typeof params.mode === 'string' && SAFE_BROWSER_MODES.has(params.mode)) this.browserMode = params.mode
      if (typeof params.channel === 'string' && SAFE_CHROME_CHANNELS.has(params.channel)) this.desktopChannel = params.channel
      return {
        mode: this.browserMode,
        channel: this.desktopChannel,
        profile: this.agentProfile,
        headlessOnly: this.#isHeadlessOnly(),
      }
    }
    if (action === 'clearProfile') {
      const name = sanitizeWorkspaceProfile(params.profile)
      if (!name) throw new Error('请指定要清理的持久化档案名')
      for (const p of [...this.pages.values()]) if (p.profileName === name) await this.close(p)
      return clearWorkspaceProfile(name)
    }
    if (action === 'importProfile') {
      const plan = await planImport(params)
      for (const p of [...this.pages.values()]) if (p.profileName === plan.targetProfile) await this.close(p)
      return importProfile(plan, params)
    }
    if (action === 'connectDesktop') {
      if (this.#isHeadlessOnly()) throw new Error('无桌面环境只能使用独立浏览器')
      if (page) await this.close(page)
      scope.check()
      page = await this.#create(scope, { mode: 'desktop', channel: SAFE_CHROME_CHANNELS.has(params.channel) ? params.channel : 'stable' })
      // Until the user shares a tab, the agent has no business in their own browser.
      page.held = true
      this.#changed(key)
      return this.#state(page, scope)
    }
    if (action === 'close') {
      if (page) await this.close(page)
      return { open: false }
    }
    if (!page && ['frame', 'take', 'release', 'answer'].includes(action)) return { open: false }
    if (page?.busy) {
      if (action === 'frame') return { open: true, loading: true, held: page.held, mode: page.mode, profile: page.profileName }
      for (let i = 0; i < 400 && page.busy; i++) await sleep(50)
      page = this.pages.get(key)
    }
    if (page && this.#driving(page, scope) && !USER_ANYTIME.has(action)) throw new Error('Agent 正在操作浏览器，请先接管')

    if (action === 'take') {
      page.held = true
      page.heldRun = scope.run?.() || null
    } else if (action === 'release' || action === 'answer') {
      if (page.ask?.open) Object.assign(page.ask, { open: false, done: params.done !== false })
      page.held = false
      page.heldRun = null
      const tab = page.tabs.get(page.active)
      if (tab) {
        page.shared.add(tab.id)
        if (originOf(tab.url)) page.approvedOrigins.add(originOf(tab.url))
      }
    }
    if (['take', 'release', 'answer'].includes(action)) {
      this.#changed(key)
      return { ...this.#state(page, scope), held: page.held }
    }

    if (action === 'navigate') {
      const url = target(params.url, this.reserved, true).href
      const explicitProfile = params.profile !== undefined
      const requestedMode = typeof params.mode === 'string' && SAFE_BROWSER_MODES.has(params.mode) ? params.mode : null
      const effectiveMode = explicitProfile
        ? 'managed'
        : requestedMode || (this.#isHeadlessOnly() ? 'managed' : this.browserMode)
      const channel = SAFE_CHROME_CHANNELS.has(params.channel) ? params.channel : this.desktopChannel
      let profile = page ? page.profileName : null
      if (explicitProfile) profile = sanitizeWorkspaceProfile(params.profile)
      if (page && page.mode !== 'desktop' && explicitProfile && profile !== page.profileName) {
        await this.close(page)
        page = null
      }
      let freshlyConnectedDesktop = false
      if (!page) {
        if (effectiveMode === 'desktop' && !this.#isHeadlessOnly()) {
          page = await this.#create(scope, { mode: 'desktop', channel })
          page.held = true
          freshlyConnectedDesktop = true
        } else if (effectiveMode === 'auto' && !this.#isHeadlessOnly()) {
          page = await this.#tryAutoConnectDesktop(scope, channel)
          if (page) {
            page.held = true
            freshlyConnectedDesktop = true
          }
        }
      }
      if (!page) {
        // Claiming can close an idle window. Only do it after attempting to share desktop Chrome.
        if (!explicitProfile && scope.session && this.agentProfile && await this.#claim(scope, this.agentProfile)) profile = this.agentProfile
        if (explicitProfile && profile && !await this.#claim(scope, profile)) throw new Error('另一个会话正在使用这个独立浏览器，请先在那边关闭，或在菜单里换一个档案')
        const size = params.width === undefined ? {} : { width: bounded(params.width, 320, 1920), height: bounded(params.height, 320, 1600) }
        page = await this.#create(scope, { mode: profile ? 'persistent' : 'ephemeral', profileName: profile, ...size })
        if (!page.fixed) await this.#layout(page)
      }
      const tab = page.tabs.get(page.active)
      // Never clobber an existing personal tab when freshly attaching to the user's real browser.
      if (freshlyConnectedDesktop || (params.newTab && tab.url !== 'about:blank')) await this.#open(page, url, 'user')
      else {
        tab.owner = 'user'
        if (page.mode !== 'desktop') page.shared.delete(tab.id)
        await this.#goto(page, tab, url)
      }
      return this.#state(page, scope)
    }

    if (!page) throw new Error('请先在当前会话打开网页')
    page.usedAt = Date.now()
    const tab = page.tabs.get(page.active)
    if (action === 'frame') {
      const state = this.#state(page, scope)
      const shot = tab.dialog ? {} : await this.#shot(page, tab, { quality: clamp(params.quality || 80, 20, 95) })
      return { ...state, ...shot, lastAction: page.lastAction, consoleErrorCount: state.errors }
    }
    if (action === 'newTab') await this.#open(page, params.url ? target(params.url, this.reserved, true).href : '', 'user')
    else if (action === 'switchTab') await this.#activate(page, String(params.targetId))
    else if (action === 'closeTab') {
      if (page.mode === 'desktop') throw new Error('请在你的 Chrome 里关闭标签页')
      await this.#closeTab(page, String(params.targetId || page.active))
    } else if (action === 'resize') await this.#resize(page, params)
    else if (['back', 'forward', 'reload'].includes(action)) await this.#step(page, tab, action)
    else if (action === 'stop') { await tab.send('Page.stopLoading'); this.#loaded(page, tab) }
    else if (action === 'dismiss') { page.notice = ''; this.#changed(key) }
    else if (action === 'dialog') await this.#answer(page, tab, params)
    else if (action === 'upload') {
      if (!tab.chooser) throw new Error('网页没有在等待文件')
      const files = Array.isArray(params.paths) ? params.paths.map(String).slice(0, 50) : []
      if (files.length) await tab.send('DOM.setFileInputFiles', { files, backendNodeId: tab.chooser.node })
      tab.chooser = null
      this.#changed(key)
    } else if (action === 'console') return { logs: tab.logs.slice(-40) }
    else if (action === 'click_at') {
      const { x, y } = await this.#run(tab, 'probe', [clamp(params.x, 0, page.width - 1), clamp(params.y, 0, page.height - 1)])
      await this.#press(tab, page, { x, y, button: params.button, clicks: Number(params.clicks) === 2 ? 2 : 1 })
    } else if (action === 'scroll') await this.#wheel(page, tab, params)
    else if (action === 'key') for (const e of parseShortcut(params.key)) await tab.send('Input.dispatchKeyEvent', e)
    else if (action === 'insert' && typeof params.text === 'string' && params.text.length < 8192) await tab.send('Input.insertText', { text: params.text })
    else throw new Error('无效的浏览器操作')
    return this.pages.get(key) === page ? this.#state(page, scope) : { open: false }
  }

  #wheel(page, tab, { delta, deltaX, x, y }) {
    return tab.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: x === undefined ? page.width / 2 : clamp(x, 0, page.width - 1), y: y === undefined ? page.height / 2 : clamp(y, 0, page.height - 1),
      deltaX: deltaX === undefined ? 0 : bounded(deltaX, -4000, 4000), deltaY: delta === undefined ? 0 : bounded(delta, -4000, 4000),
    })
  }

  async #answer(page, tab, { accept, text }) {
    if (!tab.dialog) throw new Error('网页没有弹出对话框')
    await tab.send('Page.handleJavaScriptDialog', { accept: accept !== false, ...(typeof text === 'string' ? { promptText: text.slice(0, 2000) } : {}) })
    tab.dialog = null
    this.#changed(page.key)
  }

  async #resize(page, { device, width, height }) {
    if (page.mode === 'desktop') throw new Error('这是你自己的 Chrome，不能调整它的尺寸')
    page.fixed = false
    if (device in PRESETS) page.preset = device
    else {
      page.custom = [bounded(width, 320, 1920), height === undefined ? 800 : bounded(height, 320, 1600)]
      page.preset = 'custom'
    }
    await this.#layout(page)
  }

  async #closeTab(page, id) {
    if (!page.tabs.has(id)) throw new Error('标签页不存在或已关闭')
    if (page.tabs.size <= 1) return this.close(page)
    if (id === page.active) {
      const list = this.#list(page)
      const at = list.findIndex((t) => t.targetId === id)
      await this.#activate(page, (page.tabs.get(page.tabs.get(id).opener) && page.tabs.get(id).opener) || (list[at + 1] || list[at - 1]).targetId)
    }
    await page.cdp.send('Target.closeTarget', { targetId: id }).catch(() => {})
    this.#gone(page, id)
  }

  // ---------------------------------------------------------------- agent

  async #approve(scope, page, origin) {
    if (!origin || page?.approvedOrigins.has(origin)) return
    if (scope.permissionMode !== 'full') await scope.approve(`允许本次会话浏览并操作网页 ${origin}，可随时在浏览器面板接管`)
    if (page?.closed) throw new Error('浏览器已关闭')
    page?.approvedOrigins.add(origin)
  }

  /** While the user has the browser, the agent's call waits for them. */
  async #turn(scope, page) {
    const run = scope.run?.() || null
    this.sync(page, run)
    if (page.held) {
      const end = Date.now() + this.waitMs
      await scope.wait(async () => {
        while (page.held && !page.closed && Date.now() < end) { await sleep(120); scope.check() }
      })
      if (page.closed) throw new Error('浏览器已关闭')
      if (page.held) {
        throw new Error(page.agentUsed || page.mode !== 'desktop'
          ? '用户已接管浏览器，还在操作。再次调用会继续等待；不要改用其他方式绕过'
          : '用户还没有共享 Chrome 标签页。请用户在浏览器面板点「交给 Agent」，然后再次调用')
      }
    }
    page.agentUsed = true
    page.agentRun = run
    page.usedAt = Date.now()
    await this.#layout(page)
  }

  async #agent(scope, action, params) {
    let page = this.pages.get(keyOf(scope))
    if (page?.busy) {
      for (let i = 0; i < 400 && page.busy; i++) await sleep(50)
      page = this.pages.get(keyOf(scope))
    }

    if (action === 'confirm') {
      const text = String(params.text || '').trim().slice(0, 500)
      if (!text) throw new Error('请写明要做的事')
      await scope.approve(`在网页上${text}`, { explicit: true })
      return { confirmed: true }
    }

    if (action === 'ask_user') {
      if (!page) throw new Error('请先打开网页')
      scope.check()
      const run = scope.run?.() || null
      if (!page.ask?.open || page.ask.run !== run) {
        const text = String(params.text || '').trim().slice(0, 300)
        if (!text) throw new Error('请写明需要用户做什么')
        await this.#turn(scope, page)
        page.ask = { text, open: true, done: false, run }
        Object.assign(page, { held: true, heldRun: run })
        this.#changed(page.key)
      }
      const { ask } = page
      const end = Date.now() + this.waitMs
      await scope.wait(async () => {
        while (ask.open && page.ask === ask && !page.closed && Date.now() < end) { await sleep(120); scope.check() }
      })
      if (page.closed) throw new Error('用户关闭了浏览器')
      if (ask.open) return { status: 'waiting', note: '用户还在操作，请再次调用 ask_user 继续等待' }
      await this.#turn(scope, page)
      return { status: ask.done ? 'done' : 'skipped', ...(await this.#outline(scope, page)) }
    }

    let url = null
    if (action === 'navigate' || (action === 'newTab' && params.url)) url = target(params.url, this.reserved).href
    if (!page) {
      if (action === 'close') return { open: false }
      if (!url) throw new Error('请先用 navigate 打开网页')
      await this.#approve(scope, null, originOf(url))
      scope.check()
      page = this.pages.get(keyOf(scope))
      if (!page) {
        if (!this.#isHeadlessOnly() && this.browserMode === 'desktop') {
          page = await this.#create(scope, { mode: 'desktop', channel: this.desktopChannel })
        } else if (!this.#isHeadlessOnly() && this.browserMode === 'auto') {
          page = await this.#tryAutoConnectDesktop(scope, this.desktopChannel)
        }
        if (!page) {
          const profile = this.agentProfile && await this.#claim(scope, this.agentProfile) ? this.agentProfile : null
          page = await this.#create(scope, { mode: profile ? 'persistent' : 'ephemeral', profileName: profile })
          const blank = page.tabs.get(page.active)
          blank.owner = 'agent'
          page.shared.add(blank.id)
          await this.#layout(page)
        }
      }
      page.approvedOrigins.add(originOf(url))
    }
    await this.#turn(scope, page)
    const act = (kind, label, at = {}) => {
      page.lastAction = { kind, label, ...at, at: Date.now() }
      this.#changed(page.key)
    }
    const guard = () => {
      scope.check()
      if (page.closed) throw new Error('浏览器已关闭')
      if (page.held) throw new Error('用户已接管浏览器')
    }

    if (action === 'tabs') return { tabs: this.#list(page, true) }
    if (action === 'close') {
      const own = [...page.tabs.values()].filter((t) => t.owner === 'agent')
      if (page.mode !== 'desktop' && own.length === page.tabs.size) await this.close(page)
      else for (const t of own) await this.#closeTab(page, t.id)
      return { open: !page.closed }
    }
    if (action === 'resize') {
      await this.#resize(page, params)
      act('resize', `切换到 ${page.width}×${page.height}`)
    }
    if (url) {
      await this.#approve(scope, page, originOf(url))
      guard()
      act('navigate', `打开 ${new URL(url).host}`)
      const current = page.tabs.get(page.active)
      // A tab the user opened is theirs: the agent gets one of its own (strictly isolated in real desktop Chrome too).
      if (
        action === 'newTab' ||
        (page.mode === 'desktop' && !page.shared.has(current.id)) ||
        (current.owner === 'user' && current.url !== 'about:blank' && !page.shared.has(current.id))
      ) await this.#open(page, url, 'agent')
      else {
        if (current.url === 'about:blank') { current.owner = 'agent'; page.shared.add(current.id) }
        await this.#goto(page, current, url)
      }
    } else if (action === 'newTab') await this.#open(page, '', 'agent')
    else if (action === 'switchTab' || (action === 'closeTab' && params.targetId)) {
      const id = String(params.targetId)
      if (!page.tabs.has(id) || (page.mode === 'desktop' && !page.shared.has(id))) throw new Error('标签页不存在或已关闭')
    }
    if (action === 'closeTab') {
      const id = String(params.targetId || page.active)
      if (page.mode === 'desktop' && page.tabs.get(id)?.owner !== 'agent') throw new Error('只能关闭你自己打开的标签页')
      await this.#closeTab(page, id)
      return page.closed ? { open: false } : { tabs: this.#list(page, true) }
    }
    if (action === 'switchTab') await this.#activate(page, String(params.targetId))

    let tab = page.tabs.get(page.active)
    if (page.mode === 'desktop' && !page.shared.has(tab.id)) throw new Error('这个标签页没有共享给你。用 navigate 打开自己的标签页，或请用户共享')
    if (action === 'dialog') {
      await this.#answer(page, tab, params)
      act('dialog', params.accept === false ? '取消对话框' : '确认对话框')
    } else if (tab.dialog) throw new Error(dialogText(tab.dialog))
    // Links and redirects can lead somewhere the user has not allowed yet.
    await this.#approve(scope, page, originOf(tab.url))
    guard()

    const ref = params.ref === undefined ? null : String(params.ref)
    const place = async (r) => {
      const p = await this.#run(tab, 'point', [r])
      guard()
      return p
    }
    const spot = () => ({ x: bounded(Math.round(Number(params.x)), 0, page.width), y: bounded(Math.round(Number(params.y)), 0, page.height) })

    if (action === 'extract') {
      const out = await this.#run(tab, 'extract')
      return { title: tab.title, url: publicUrl(tab.url), text: redact(out.text), links: out.links.map((l) => ({ text: l.text, href: publicUrl(l.href) })) }
    }
    if (action === 'console') return { url: publicUrl(tab.url), logs: tab.logs.slice(-40) }
    if (action === 'network') {
      const all = [...tab.requests.values()]
      const bad = all.filter((r) => r.error || r.status >= 400)
      return { url: publicUrl(tab.url), total: all.length, failed: bad.slice(-30), recent: all.filter((r) => ['Document', 'XHR', 'Fetch'].includes(r.type)).slice(-30) }
    }
    if (action === 'screenshot') {
      const shot = await this.#shot(page, tab, { ref, full: params.fullPage === true })
      guard()
      return { ...shot, url: publicUrl(tab.url), title: tab.title }
    }
    if (action === 'wait') {
      const ms = params.ms === undefined ? (params.text || params.gone ? 10_000 : 1200) : bounded(params.ms, 100, 30_000)
      const want = String(params.text || params.gone || '').trim().slice(0, 200)
      const end = Date.now() + ms
      let met = !want
      if (!want) await sleep(ms)
      while (!met && Date.now() < end) {
        guard()
        met = (await this.#run(tab, 'has', [want]).catch(() => !!params.gone)) === !params.gone
        if (!met) await sleep(150)
      }
      if (!met) return { ...(await this.#outline(scope, page)), waited: false, note: `等了 ${ms} 毫秒，「${want}」仍${params.gone ? '在' : '没有出现'}` }
    } else if (action === 'click' || action === 'hover') {
      const at = await place(ref)
      if (at.select && action === 'click') throw new Error('这是下拉选择框，请用 select 加 value 直接选择')
      act(action, `${action === 'click' ? '点击' : '指向'}${at.name ? `「${at.name.slice(0, 30)}」` : ''}`, { x: at.sx, y: at.sy })
      if (action === 'click') await this.#press(tab, page, { ...at, button: params.button, clicks: Number(params.clicks) === 2 ? 2 : 1 })
      else await tab.pointer.move(at)
    } else if (action === 'click_at') {
      const at = spot()
      const under = await this.#run(tab, 'probe', [at.x, at.y])
      if (under?.select) throw new Error(`这是下拉选择框，请用 select 选择（ref=${under.select.ref}）`)
      guard()
      act('click', '点击', at)
      await this.#press(tab, page, { x: under.x, y: under.y, button: params.button, clicks: Number(params.clicks) === 2 ? 2 : 1 })
    } else if (action === 'type') {
      if (typeof params.text !== 'string' || params.text.length > 20_000) throw new Error('输入内容过长')
      const field = await this.#run(tab, 'focus', [ref, params.clear !== false])
      guard()
      if (field.secret && !isLocal(tab.url)) throw new Error('这是密码或验证码输入框。请用 ask_user 让用户自己填写')
      act('type', `填写${field.name ? `「${field.name.slice(0, 30)}」` : ''}`, { x: field.sx, y: field.sy })
      if (params.text) await tab.send('Input.insertText', { text: params.text })
      else if (params.clear !== false) for (const e of parseShortcut('Backspace')) await tab.send('Input.dispatchKeyEvent', e)
      if (params.submit) {
        let done = false
        void (async () => { for (const e of parseShortcut('Enter')) await tab.send('Input.dispatchKeyEvent', e) })().catch(() => {}).then(() => { done = true; tab.wake?.() })
        await this.#until(tab, () => done, 4000)
      }
    } else if (action === 'select') {
      const picked = await this.#run(tab, 'choose', [ref, String(params.value ?? '')])
      act('select', `选择「${picked.chosen}」`)
    } else if (action === 'key') {
      const events = parseShortcut(params.key)
      act('key', `按键 ${params.key}`)
      let done = false
      void (async () => { for (const e of events) await tab.send('Input.dispatchKeyEvent', e) })().catch(() => {}).then(() => { done = true; tab.wake?.() })
      await this.#until(tab, () => done, 4000)
    } else if (action === 'scroll') {
      act('scroll', params.delta < 0 ? '向上滚动' : '滚动页面')
      if (ref) await this.#run(tab, 'scrollTo', [ref])
      else await this.#wheel(page, tab, params)
    } else if (action === 'drag') {
      const from = await place(ref)
      const to = await this.#run(tab, 'point', [String(params.toRef), { covered: true }])
      guard()
      act('drag', '拖动', { x: to.sx, y: to.sy })
      const touch = !!tab.mobile
      if (!touch) await tab.pointer.move(from)
      await tab.pointer.down({ ...from, touch })
      for (let i = 1; i <= 12; i++) {
        await tab.pointer.move({ x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12, touch })
        await sleep(16)
      }
      await tab.pointer.up({ x: to.x, y: to.y })
    } else if (action === 'upload') await this.#upload(scope, page, tab, ref, params.paths, guard, act)
    else if (['back', 'forward', 'reload'].includes(action)) {
      act(action, { back: '后退', forward: '前进', reload: '刷新页面' }[action])
      await this.#step(page, tab, action)
    }

    return this.#outline(scope, page, { action, ref: action === 'snapshot' ? ref : null })
  }

  /** Every upload is shown to the user with its full path, whatever the session's permissions. */
  async #upload(scope, page, tab, ref, paths, guard, act) {
    if (page.mode === 'desktop') throw new Error('不能往用户自己的 Chrome 里传文件，请用 ask_user 让用户选择')
    if (!Array.isArray(paths) || !paths.length || paths.length > 20) throw new Error('请给出 1 到 20 个文件路径')
    const cwd = await scope.cwd()
    const files = []
    for (const p of paths) {
      const file = await realpath(resolve(cwd, String(p))).catch(() => '')
      if (!file || !(await stat(file)).isFile()) throw new Error(`找不到文件：${basename(String(p))}`)
      files.push(file)
    }
    await scope.approve(`把 ${files.length} 个本机文件上传到 ${originOf(tab.url)}：\n${files.join('\n')}`, { explicit: true })
    guard()
    let where = tab.chooser && !ref ? { backendNodeId: tab.chooser.node } : null
    if (!where) {
      const { objectId } = await this.#run(tab, 'find', [ref])
      where = { objectId }
    }
    await tab.send('DOM.setFileInputFiles', { files, ...where }).catch(() => { throw new Error('这个元素不是文件选择框') })
    tab.chooser = null
    act('upload', `选择 ${files.length} 个文件`)
  }

  async #outline(scope, page, { action = 'snapshot', ref = null } = {}) {
    const start = page.tabs.get(page.active)
    if (start && action !== 'snapshot') await this.#settle(start)
    if (page.closed) return { open: false }
    const tab = page.tabs.get(page.active)
    await this.#titled(page, tab)
    const base = { url: publicUrl(tab.url), title: tab.title }
    if (tab.dialog) return { ...base, dialog: tab.dialog, note: dialogText(tab.dialog) }
    await this.#approve(scope, page, originOf(tab.url))
    scope.check()
    const out = await this.#run(tab, 'snapshot', [{ ...(ref ? { ref } : {}), max: action === 'snapshot' ? 24_000 : 12_000 }], 10_000)
    const errors = tab.logs.filter((l) => l.level === 'error').length
    return {
      ...base,
      ...(/Tab$/.test(action) ? { tabs: this.#list(page, true) } : page.tabs.size > 1 ? { tabCount: this.#list(page, true).length } : {}),
      ...(tab.loading ? { loading: true } : {}),
      ...(errors ? { consoleErrors: errors } : {}),
      ...(tab.chooser ? { note: '网页在等待选择文件，用 upload 提供 paths' } : {}),
      ...(page.notice ? { notice: page.notice } : {}),
      scroll: out.scroll,
      snapshot: redactOutline(out.snapshot),
      ...(out.truncated ? { truncated: '页面较长，只显示了前面部分。用 snapshot 加 ref 查看某一部分' } : {}),
    }
  }
}

const keyOf = (scope) => JSON.stringify([scope.owner, scope.project, scope.session])
const dialogText = (d) => `网页弹出了对话框（${d.type}）：「${String(redact(d.message)).slice(0, 300)}」。先用 dialog 处理（accept: true 或 false）`
