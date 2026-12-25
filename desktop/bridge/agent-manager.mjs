import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  closeSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { loadConfig } from '../../dist/core/config.js'
import { HttpClient, withHttpSignal } from '../../dist/core/http.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { sanitizeSubprocessEnv } from './cli-runner.mjs'

const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const ANTIGRAVITY_MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const ANTIGRAVITY_ALLOWED_ARTIFACT_HOST = 'storage.googleapis.com'
const SHA512_HEX_RE = /^[a-f0-9]{128}$/i
const SEMVER_RE =
  /(?:^|[\s(/:=])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?=$|[\s),;])/
const DEFAULT_CHECK_INTERVAL_HOURS = 12
const INSTALL_TIMEOUT_MS = 5 * 60_000

/**
 * Curated, strictly allowlisted AI agent package & lifecycle catalog.
 * Arbitrary package names or shell commands are never accepted from clients.
 */
export const AGENT_LIFECYCLE_CATALOG = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex',
    strategy: 'npm',
    npmPackage: '@openai/codex',
    binaryNames: Object.freeze(['codex']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://github.com/openai/codex',
    manualGuide: null,
  }),
  'claude-code': Object.freeze({
    id: 'claude-code',
    name: 'Claude Code',
    strategy: 'npm',
    npmPackage: '@anthropic-ai/claude-code',
    binaryNames: Object.freeze(['claude']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://docs.anthropic.com/en/docs/claude-code',
    manualGuide: null,
  }),
  gemini: Object.freeze({
    id: 'gemini',
    name: 'Gemini',
    strategy: 'npm',
    npmPackage: '@google/gemini-cli',
    binaryNames: Object.freeze(['gemini']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://github.com/google-gemini/gemini-cli',
    manualGuide: null,
  }),
  qwen: Object.freeze({
    id: 'qwen',
    name: 'Qwen Code',
    strategy: 'npm',
    npmPackage: '@qwen-code/qwen-code',
    binaryNames: Object.freeze(['qwen']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://github.com/QwenLM/qwen-code',
    manualGuide: null,
  }),
  opencode: Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    strategy: 'npm',
    npmPackage: 'opencode-ai',
    binaryNames: Object.freeze(['opencode']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://opencode.ai',
    manualGuide: null,
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    name: 'Google Antigravity',
    strategy: 'antigravity-cli',
    npmPackage: null,
    binaryNames: Object.freeze(['agy']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://antigravity.google/docs/getting-started/?tab=cli',
    manualGuide: Object.freeze({
      zh: '支持一键安装 Antigravity CLI（agy）；桌面客户端已登录的账号凭证会通过系统钥匙串自动共享。',
      en: 'One-click installs Antigravity CLI (`agy`); desktop app credentials are shared via the OS keyring.',
    }),
  }),
  kimi: Object.freeze({
    id: 'kimi',
    name: 'Kimi Code',
    strategy: 'npm',
    npmPackage: '@moonshot-ai/kimi-code',
    binaryNames: Object.freeze(['kimi']),
    supportsAutoInstall: true,
    supportsAutoUpdate: true,
    homepage: 'https://code.kimi.com',
  }),
})

export function getAgentLifecycleSpec(agentId) {
  const id = String(agentId || '').trim()
  return Object.hasOwn(AGENT_LIFECYCLE_CATALOG, id) ? AGENT_LIFECYCLE_CATALOG[id] : null
}

/**
 * Parse a SemVer string (e.g. "0.104.2" or "v1.2.3-beta.1") into comparable components.
 */
export function parseSemver(raw) {
  const s = String(raw || '').trim()
  const m = SEMVER_RE.exec(s)
  if (!m) return null
  const dashIdx = m[1].indexOf('-')
  const core = dashIdx >= 0 ? m[1].slice(0, dashIdx) : m[1]
  const prerelease = dashIdx >= 0 ? m[1].slice(dashIdx + 1) : ''
  const parts = core.split('.').map((n) => Number(n))
  if (parts.length !== 3 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null
  return {
    raw: m[1],
    major: parts[0],
    minor: parts[1],
    patch: parts[2],
    prerelease: prerelease ? prerelease.split('.') : [],
  }
}

/**
 * Compare two SemVer strings: returns >0 if a > b, <0 if a < b, 0 if equal/uncomparable.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const av = aPre[i]
    const bv = bPre[i]
    if (av === bv) continue
    const aNum = /^\d+$/.test(av)
    const bNum = /^\d+$/.test(bv)
    if (aNum && bNum) return Number(av) - Number(bv)
    if (aNum) return -1
    if (bNum) return 1
    return av < bv ? -1 : 1
  }
  return 0
}

function ensureSecureDir(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const st = lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('智能体管理目录不安全，拒绝访问符号链接')
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700)
    } catch {}
  }
}

function assertNotSymlink(filePath) {
  if (!existsSync(filePath)) return
  const st = lstatSync(filePath)
  if (st.isSymbolicLink()) {
    throw new Error('智能体状态文件不安全，拒绝访问符号链接')
  }
}

function writeJsonAtomicSecure(filePath, obj) {
  ensureSecureDir(dirname(filePath))
  assertNotSymlink(filePath)
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
  const payload = Buffer.from(JSON.stringify(obj, null, 2), 'utf8')
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG, 0o600)
  try {
    let off = 0
    while (off < payload.length) {
      const n = writeSync(fd, payload, off, payload.length - off)
      if (n <= 0) throw new Error('状态文件写入失败')
      off += n
    }
  } finally {
    closeSync(fd)
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmp, 0o600)
    } catch {}
  }
  try {
    renameSync(tmp, filePath)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw err
  }
}

export function managedAgentsRoot() {
  return join(hsocialHome(), 'agents')
}

export function managedAgentDir(agentId) {
  const spec = getAgentLifecycleSpec(agentId)
  if (!spec) throw new Error('不支持的智能体标识')
  return join(managedAgentsRoot(), 'managed', spec.id)
}

function isPathInsideDir(targetPath, rootDir) {
  try {
    const realTarget = realpathSync(targetPath)
    const realRoot = realpathSync(rootDir)
    const normRoot = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
    if (process.platform === 'win32') {
      return realTarget.toLowerCase().startsWith(normRoot.toLowerCase()) || realTarget.toLowerCase() === realRoot.toLowerCase()
    }
    return realTarget.startsWith(normRoot) || realTarget === realRoot
  } catch {
    return false
  }
}

/**
 * Resolve a desktop-managed binary for `agentId` under `~/.hsocial/agents/managed/<id>/node_modules/.bin`.
 * Returns absolute path if present & contained inside the managed directory, else null.
 */
export function resolveManagedAgentBinary(agentId, binaryNames = null) {
  const spec = getAgentLifecycleSpec(agentId)
  if (!spec) return null
  const dir = managedAgentDir(spec.id)
  if (!existsSync(dir)) return null
  try {
    const st = lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
  } catch {
    return null
  }

  const names = Array.isArray(binaryNames) && binaryNames.length > 0 ? binaryNames : spec.binaryNames
  const isWin = process.platform === 'win32'
  const exts = isWin ? ['.cmd', '.exe', '.bat', ''] : ['']
  const searchDirs = [join(dir, 'node_modules', '.bin'), join(dir, 'bin')]
  for (const binDir of searchDirs) {
    if (!existsSync(binDir)) continue
    for (const name of names) {
      for (const ext of exts) {
        const candidate = join(binDir, `${name}${ext}`)
        if (existsSync(candidate) && isPathInsideDir(candidate, dir)) {
          return candidate
        }
      }
    }
  }
  return null
}

/**
 * Fast, spawn-free version read for desktop-managed npm packages.
 */
export function readManagedAgentPackageVersion(agentId) {
  const spec = getAgentLifecycleSpec(agentId)
  if (!spec || !spec.npmPackage) return null
  try {
    const dir = managedAgentDir(spec.id)
    const pkgJsonPath = join(dir, 'node_modules', ...spec.npmPackage.split('/'), 'package.json')
    if (!existsSync(pkgJsonPath) || !isPathInsideDir(pkgJsonPath, dir)) return null
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const ver = parseSemver(parsed?.version)
    return ver ? ver.raw : null
  } catch {
    return null
  }
}

/**
 * Spawn-free version read for desktop-managed standalone binary agents (e.g. Antigravity CLI).
 */
export function readManagedBinaryVersion(agentId) {
  const spec = getAgentLifecycleSpec(agentId)
  if (!spec || spec.strategy !== 'antigravity-cli') return null
  try {
    const dir = managedAgentDir(spec.id)
    const manifestPath = join(dir, 'manifest.json')
    if (!existsSync(manifestPath) || !isPathInsideDir(manifestPath, dir)) return null
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const ver = parseSemver(parsed?.version)
    return ver ? ver.raw : null
  } catch {
    return null
  }
}

export function resolveAntigravityPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    if (arch === 'x64') return 'windows_amd64'
    if (arch === 'arm64') return 'windows_arm64'
  } else if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin_arm64'
    if (arch === 'x64') return 'darwin_amd64'
  } else if (platform === 'linux') {
    if (arch === 'x64') return 'linux_amd64'
    if (arch === 'arm64') return 'linux_arm64'
  }
  return null
}

function parseAntigravityManifest(raw) {
  const version = parseSemver(raw?.version)?.raw || null
  const sha512 = typeof raw?.sha512 === 'string' && SHA512_HEX_RE.test(raw.sha512.trim()) ? raw.sha512.trim().toLowerCase() : null
  let url = null
  if (typeof raw?.url === 'string' && raw.url.trim()) {
    try {
      const parsed = new URL(raw.url.trim())
      if (parsed.protocol === 'https:' && parsed.hostname === ANTIGRAVITY_ALLOWED_ARTIFACT_HOST) {
        url = parsed.toString()
      }
    } catch {}
  }
  if (!version || !url || !sha512) return null
  return { version, url, sha512 }
}

export function probeBinaryVersion(binary, timeoutMs = 4000) {
  return new Promise((resolvePromise) => {
    if (!binary) {
      resolvePromise(null)
      return
    }
    const isWinScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(binary))
    let child
    try {
      child = spawn(binary, ['--version'], {
        env: sanitizeSubprocessEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(isWinScript ? { shell: true } : {}),
      })
    } catch {
      resolvePromise(null)
      return
    }
    let stdout = ''
    let settled = false
    const done = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(val)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {}
      done(null)
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > 4096) stdout = stdout.slice(0, 4096)
    })
    // Drain stderr without ever parsing diagnostic/error output as a valid installed version
    child.stderr?.resume()
    child.on('error', () => done(null))
    child.on('close', (code) => {
      if (code !== 0) {
        done(null)
        return
      }
      const parsed = parseSemver(stdout)
      done(parsed ? parsed.raw : null)
    })
  })
}

function resolveNpmExecutable() {
  const isWin = process.platform === 'win32'
  const npmName = isWin ? 'npm.cmd' : 'npm'
  const alongsideNode = join(dirname(process.execPath), npmName)
  if (existsSync(alongsideNode)) return alongsideNode
  return npmName
}

function resolveNpmInvocation(targetDir, npmPackage) {
  for (const npmCliJs of [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]) {
    if (existsSync(npmCliJs)) {
      return {
        command: process.execPath,
        args: [npmCliJs, 'install', '--prefix', targetDir, '--no-audit', '--no-fund', '--loglevel=error', `${npmPackage}@latest`],
        useShell: false,
      }
    }
  }
  const npmBin = resolveNpmExecutable()
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(npmBin)
  // Pass '.' as --prefix (since cwd === targetDir) so spaces in user profile paths never split on Windows cmd.exe
  return {
    command: npmBin,
    args: ['install', '--prefix', '.', '--no-audit', '--no-fund', '--loglevel=error', `${npmPackage}@latest`],
    useShell: isWinCmd,
  }
}

export function mapInstallErrorToPublicMessage(rawErr, { agentName = 'AI 智能体', action = 'install' } = {}) {
  const verb = action === 'update' ? '更新' : '安装'
  if (rawErr && typeof rawErr === 'object' && rawErr._publicBusinessError === true && typeof rawErr.message === 'string') {
    return rawErr.message
  }
  const text = `${rawErr?.code || ''} ${rawErr?.message || ''} ${rawErr?.stderr || ''}`.toLowerCase()
  if (/abort|cancel|已取消/.test(text)) {
    return `已取消${agentName}${verb}`
  }
  if (/enoent|not recognized|command not found/.test(text)) {
    return `本机缺少 Node/npm 运行环境，无法自动${verb} ${agentName}`
  }
  if (/eacces|eperm|permission denied/.test(text)) {
    return `本地运行目录权限不足，无法完成 ${agentName} ${verb}`
  }
  if (/enospc|no space/.test(text)) {
    return `磁盘空间不足，无法完成 ${agentName} ${verb}`
  }
  if (/etimedout|timeout|timed out|econnrefused|econnreset|enotfound|eai_again|network|socket|fetch failed|tls|certificate|proxy|407|502|503|504/.test(text)) {
    return `网络连接受限或超时，无法下载 ${agentName}，请检查网络或代理设置后重试`
  }
  if (/404|not found|e404/.test(text)) {
    return `暂未获取到 ${agentName} 的官方发布包，请稍后重试`
  }
  return `${agentName} ${verb}未能完成，请检查网络连接后重试`
}

function createPublicError(message, code = 'AGENT_ERROR') {
  const err = new Error(message)
  err._publicBusinessError = true
  err.code = code
  return err
}

function cleanPrefs(raw) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 160) : null)
  return { followUp: ['steer', 'queue'].includes(raw?.followUp) ? raw.followUp : null, modelId: text(raw?.modelId), effort: text(raw?.effort) }
}

function defaultState() {
  return {
    autoUpdateEnabled: true,
    checkIntervalHours: DEFAULT_CHECK_INTERVAL_HOURS,
    lastCheckAt: null,
    onboarding: {
      completed: false,
      dismissed: false,
      completedAt: null,
      dismissedAt: null,
      lastStep: 0,
    },
    agents: {},
    /** agentId -> { followUp, modelId, effort } chosen by the user */
    prefs: {},
  }
}

export class AgentManager {
  constructor({
    emitEvent = () => {},
    isAgentBusy = () => false,
    onBeforeInstall = async () => {},
    onAgentUpdated = async () => {},
    fetchLatestVersionFn = null,
    fetchAntigravityManifestFn = null,
    runNpmInstallFn = null,
    runAntigravityInstallFn = null,
    probeVersionFn = null,
    skipAutoSchedule = false,
  } = {}) {
    this.emitEvent = emitEvent
    this.isAgentBusy = isAgentBusy
    this.onBeforeInstall = onBeforeInstall
    this.onAgentUpdated = onAgentUpdated
    this._fetchLatestVersionFn = fetchLatestVersionFn
    this._fetchAntigravityManifestFn = fetchAntigravityManifestFn
    this._runNpmInstallFn = runNpmInstallFn
    this._runAntigravityInstallFn = runAntigravityInstallFn
    this._probeVersionFn = probeVersionFn || probeBinaryVersion
    this.skipAutoSchedule = Boolean(skipAutoSchedule)

    /** agentId -> { jobId, agentId, action, trigger, status, phase, progress, message, error, startedAt, updatedAt, controller } */
    this.activeJobs = new Map()
    /** agentId -> { binary, version } */
    this.versionCache = new Map()
    this._checkInFlight = null
    this._startupTimer = null
    this._periodicTimer = null
    this._disposed = false

    this.state = this._loadState()
  }

  _statePath() {
    return join(managedAgentsRoot(), 'state.json')
  }

  _loadState() {
    const base = defaultState()
    try {
      const fp = this._statePath()
      if (!existsSync(fp)) return base
      assertNotSymlink(fp)
      const parsed = JSON.parse(readFileSync(fp, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return base
      const interval = Number(parsed.checkIntervalHours)
      const ob = parsed.onboarding && typeof parsed.onboarding === 'object' ? parsed.onboarding : {}
      const agentsOut = {}
      if (parsed.agents && typeof parsed.agents === 'object') {
        for (const [id, rec] of Object.entries(parsed.agents)) {
          if (!Object.hasOwn(AGENT_LIFECYCLE_CATALOG, id) || !rec || typeof rec !== 'object') continue
          const lv = parseSemver(rec.latestVersion)
          const failV = parseSemver(rec.lastFailedAutoVersion)
          agentsOut[id] = {
            latestVersion: lv ? lv.raw : null,
            checkedAt: typeof rec.checkedAt === 'string' ? rec.checkedAt : null,
            lastUpdatedAt: typeof rec.lastUpdatedAt === 'string' ? rec.lastUpdatedAt : null,
            lastFailedAutoVersion: failV ? failV.raw : null,
          }
        }
      }
      return {
        autoUpdateEnabled: parsed.autoUpdateEnabled !== false,
        checkIntervalHours: Number.isFinite(interval) ? Math.max(1, Math.min(168, Math.round(interval))) : DEFAULT_CHECK_INTERVAL_HOURS,
        lastCheckAt: typeof parsed.lastCheckAt === 'string' ? parsed.lastCheckAt : null,
        onboarding: {
          completed: Boolean(ob.completed),
          dismissed: Boolean(ob.dismissed),
          completedAt: typeof ob.completedAt === 'string' ? ob.completedAt : null,
          dismissedAt: typeof ob.dismissedAt === 'string' ? ob.dismissedAt : null,
          lastStep: Number.isSafeInteger(ob.lastStep) && ob.lastStep >= 0 && ob.lastStep <= 10 ? ob.lastStep : 0,
        },
        agents: agentsOut,
        prefs: Object.fromEntries(Object.entries(parsed.prefs && typeof parsed.prefs === 'object' ? parsed.prefs : {})
          .filter(([id]) => Object.hasOwn(AGENT_LIFECYCLE_CATALOG, id)).map(([id, p]) => [id, cleanPrefs(p)])),
      }
    } catch {
      return base
    }
  }

  _saveState() {
    try {
      writeJsonAtomicSecure(this._statePath(), this.state)
      return true
    } catch {
      return false
    }
  }

  getPublicSettings() {
    return {
      autoUpdateEnabled: Boolean(this.state.autoUpdateEnabled),
      checkIntervalHours: this.state.checkIntervalHours,
      lastCheckAt: this.state.lastCheckAt,
    }
  }

  /** How the user wants this agent to behave. */
  agentPrefs(agentId) {
    return this.state.prefs[agentId] ?? cleanPrefs()
  }

  /** The user's model stands in for the default one everywhere a default is used. */
  applyPrefs(agent) {
    const { modelId, effort } = this.agentPrefs(agent.id)
    if (!modelId || !agent.models?.some((m) => m.id === modelId)) return agent
    return {
      ...agent, defaultModel: modelId,
      models: agent.models.map((m) => (m.id === modelId && effort && m.efforts?.includes(effort) ? { ...m, defaultEffort: effort } : m)),
      ...(effort && (agent.models.find((m) => m.id === modelId).efforts ?? agent.efforts)?.includes(effort) ? { defaultEffort: effort } : {}),
    }
  }

  updateSettings({ autoUpdateEnabled, checkIntervalHours, agentId, prefs } = {}) {
    if (agentId !== undefined) {
      if (!Object.hasOwn(AGENT_LIFECYCLE_CATALOG, String(agentId))) throw createPublicError('未知的智能体', 'USAGE')
      this.state.prefs[agentId] = cleanPrefs({ ...this.agentPrefs(agentId), ...(prefs && typeof prefs === 'object' ? prefs : {}) })
    }
    if (typeof autoUpdateEnabled === 'boolean') {
      this.state.autoUpdateEnabled = autoUpdateEnabled
    }
    if (checkIntervalHours !== undefined) {
      const n = Number(checkIntervalHours)
      if (!Number.isFinite(n) || n < 1 || n > 168) {
        throw createPublicError('自动检查间隔需在 1 至 168 小时之间', 'USAGE')
      }
      this.state.checkIntervalHours = Math.round(n)
    }
    if (!this._saveState()) {
      throw createPublicError('智能体更新设置保存失败，请检查本地目录权限', 'ERROR')
    }
    const settings = this.getPublicSettings()
    this._emitLifecycle({ reason: 'settings_updated', settings })
    return settings
  }

  getOnboardingState() {
    return { ...this.state.onboarding }
  }

  saveOnboardingState({ completed, dismissed, lastStep } = {}) {
    const prevOnboarding = { ...this.state.onboarding }
    const now = new Date().toISOString()
    if (typeof completed === 'boolean') {
      this.state.onboarding.completed = completed
      this.state.onboarding.completedAt = completed ? now : null
      if (completed) this.state.onboarding.dismissed = false
    }
    if (typeof dismissed === 'boolean') {
      this.state.onboarding.dismissed = dismissed
      this.state.onboarding.dismissedAt = dismissed ? now : null
    }
    if (lastStep !== undefined) {
      const s = Number(lastStep)
      if (Number.isSafeInteger(s) && s >= 0 && s <= 10) {
        this.state.onboarding.lastStep = s
      }
    }
    if (!this._saveState()) {
      this.state.onboarding = prevOnboarding
      throw createPublicError('新手引导状态保存失败，请检查本地目录权限', 'ERROR')
    }
    return this.getOnboardingState()
  }

  _projectPublicJob(job) {
    if (!job) return null
    return {
      jobId: job.jobId,
      agentId: job.agentId,
      action: job.action,
      trigger: job.trigger,
      status: job.status,
      phase: job.phase,
      progress: job.progress,
      message: job.message,
      error: job.error || null,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
    }
  }

  getPublicJob(agentId) {
    return this._projectPublicJob(this.activeJobs.get(String(agentId || '')))
  }

  _emitLifecycle(payload) {
    try {
      this.emitEvent({
        channel: 'agent:lifecycle',
        ...payload,
      })
    } catch {}
  }

  invalidateVersionCache(agentId = null) {
    if (agentId) {
      this.versionCache.delete(String(agentId))
    } else {
      this.versionCache.clear()
    }
  }

  async detectInstalledVersion(agentId, binary, installSource = 'none') {
    const id = String(agentId || '')
    if (!binary || installSource === 'none') return null
    // agy has no --version flag on some releases. Running it can load the
    // user's MCP configuration. This manually installed agent has no updater.
    if (id === 'antigravity' && installSource === 'system') return null
    if (installSource === 'managed') {
      const managedVer = readManagedAgentPackageVersion(id) || readManagedBinaryVersion(id)
      if (managedVer) {
        this.versionCache.set(id, { binary, version: managedVer })
        return managedVer
      }
    }
    const cached = this.versionCache.get(id)
    if (cached && cached.binary === binary && cached.version) {
      return cached.version
    }
    const probed = await this._probeVersionFn(binary)
    if (probed) {
      this.versionCache.set(id, { binary, version: probed })
    }
    return probed
  }

  /**
   * Enrich an agent descriptor from AcpHost with safe public lifecycle & update metadata.
   */
  async enrichAgentInfo(agentInfo, { binary = null, installSource = 'none' } = {}) {
    const spec = getAgentLifecycleSpec(agentInfo.id)
    const installedVersion = agentInfo.installed
      ? await this.detectInstalledVersion(agentInfo.id, binary, installSource)
      : null
    const cachedMeta = this.state.agents[agentInfo.id] || {}
    const latestVersion = cachedMeta.latestVersion || null
    const updateAvailable = Boolean(
      agentInfo.installed &&
        spec?.supportsAutoUpdate &&
        installedVersion &&
        latestVersion &&
        parseSemver(installedVersion) &&
        parseSemver(latestVersion) &&
        compareSemver(latestVersion, installedVersion) > 0,
    )

    return {
      ...agentInfo,
      installSource: agentInfo.installed ? installSource : 'none',
      installedVersion,
      latestVersion,
      updateAvailable,
      supportsAutoInstall: Boolean(spec?.supportsAutoInstall),
      supportsAutoUpdate: Boolean(spec?.supportsAutoUpdate),
      homepage: spec?.homepage || null,
      manualGuide: spec?.manualGuide || null,
      prefs: this.agentPrefs(agentInfo.id),
      lastCheckedAt: cachedMeta.checkedAt || null,
      lastUpdatedAt: cachedMeta.lastUpdatedAt || null,
      job: this.getPublicJob(agentInfo.id),
    }
  }

  async _createHttpClient(timeoutSeconds = 10) {
    const cfg = await loadConfig().catch(() => ({}))
    const proxy = typeof cfg?.proxy === 'string' && cfg.proxy.trim() ? cfg.proxy.trim() : null
    return new HttpClient({ proxy, timeout: timeoutSeconds })
  }

  async _fetchLatestNpmVersion(npmPackage) {
    if (!SAFE_NPM_PKG_RE.test(String(npmPackage || ''))) {
      throw createPublicError('无效的智能体包名', 'USAGE')
    }
    if (this._fetchLatestVersionFn) {
      const ver = await this._fetchLatestVersionFn(npmPackage)
      const parsed = parseSemver(ver)
      return parsed ? parsed.raw : null
    }
    const client = await this._createHttpClient(10)
    const encoded = encodeURIComponent(npmPackage).replace('%2F', '%2f')
    const data = await client.json({
      method: 'GET',
      url: `https://registry.npmjs.org/${encoded}/latest`,
      headers: {
        accept: 'application/json',
      },
      timeout: 10,
    })
    const parsed = parseSemver(data?.version)
    return parsed ? parsed.raw : null
  }

  async _fetchAntigravityManifest(signal = null) {
    const plat = resolveAntigravityPlatform()
    if (!plat) {
      throw createPublicError('当前系统架构暂不支持自动安装 Google Antigravity CLI', 'UNSUPPORTED')
    }
    if (this._fetchAntigravityManifestFn) {
      const raw = await this._fetchAntigravityManifestFn(plat)
      const parsed = parseAntigravityManifest(raw)
      if (!parsed) throw createPublicError('暂未获取到有效的 Google Antigravity 发布清单', 'AGENT_INSTALL_FAILED')
      return parsed
    }
    const client = await this._createHttpClient(15)
    const url = `${ANTIGRAVITY_MANIFEST_BASE_URL}/${plat}.json`
    const doFetch = () => client.json({
      method: 'GET',
      url,
      headers: { accept: 'application/json' },
      timeout: 15,
    })
    const data = signal ? await withHttpSignal(signal, doFetch) : await doFetch()
    const parsed = parseAntigravityManifest(data)
    if (!parsed) {
      throw createPublicError('暂未获取到有效的 Google Antigravity 发布清单', 'AGENT_INSTALL_FAILED')
    }
    return parsed
  }

  async checkUpdates({ force = false, installedAgentIds = null } = {}) {
    if (this._checkInFlight) return this._checkInFlight
    const lastMs = this.state.lastCheckAt ? Date.parse(this.state.lastCheckAt) : 0
    const staleMs = this.state.checkIntervalHours * 3600_000
    if (!force && lastMs > 0 && Date.now() - lastMs < staleMs) {
      return {
        checked: false,
        lastCheckAt: this.state.lastCheckAt,
        versions: Object.fromEntries(
          Object.entries(this.state.agents).map(([k, v]) => [k, v.latestVersion || null]),
        ),
      }
    }

    this._checkInFlight = (async () => {
      const targetSpecs = Object.values(AGENT_LIFECYCLE_CATALOG).filter((spec) => {
        if (!spec.supportsAutoUpdate) return false
        if (spec.strategy === 'npm' && !spec.npmPackage) return false
        if (Array.isArray(installedAgentIds) && installedAgentIds.length > 0) {
          return installedAgentIds.includes(spec.id)
        }
        return true
      })

      const versions = {}
      const now = new Date().toISOString()
      let anySucceeded = false
      await Promise.all(
        targetSpecs.map(async (spec) => {
          try {
            const latest =
              spec.strategy === 'antigravity-cli'
                ? (await this._fetchAntigravityManifest().catch(() => null))?.version || null
                : await this._fetchLatestNpmVersion(spec.npmPackage)
            if (latest) {
              anySucceeded = true
              versions[spec.id] = latest
              const prev = this.state.agents[spec.id] || {}
              this.state.agents[spec.id] = {
                ...prev,
                latestVersion: latest,
                checkedAt: now,
              }
            }
          } catch {
            // Keep prior cached latestVersion silently on transient network glitches
          }
        }),
      )

      if (anySucceeded) {
        this.state.lastCheckAt = now
        this._saveState()
        this._emitLifecycle({
          reason: 'updates_checked',
          lastCheckAt: now,
          settings: this.getPublicSettings(),
        })
      }

      return {
        checked: anySucceeded,
        lastCheckAt: this.state.lastCheckAt,
        versions,
      }
    })().finally(() => {
      this._checkInFlight = null
    })

    return this._checkInFlight
  }

  async _runNpmInstall(spec, targetDir, { signal, onPhase }) {
    if (!SAFE_NPM_PKG_RE.test(spec.npmPackage)) {
      throw createPublicError('无效的智能体包配置', 'USAGE')
    }
    ensureSecureDir(managedAgentsRoot())
    ensureSecureDir(join(managedAgentsRoot(), 'managed'))
    ensureSecureDir(targetDir)

    if (this._runNpmInstallFn) {
      return this._runNpmInstallFn({ spec, targetDir, signal, onPhase })
    }

    const invocation = resolveNpmInvocation(targetDir, spec.npmPackage)
    const cfg = await loadConfig().catch(() => ({}))
    const proxy = typeof cfg?.proxy === 'string' && cfg.proxy.trim() ? cfg.proxy.trim() : null
    const env = sanitizeSubprocessEnv()
    if (proxy) {
      env.HTTP_PROXY = proxy
      env.HTTPS_PROXY = proxy
      env.npm_config_proxy = proxy
      env.npm_config_https_proxy = proxy
    }
    env.npm_config_update_notifier = 'false'
    env.npm_config_fund = 'false'
    env.npm_config_audit = 'false'

    onPhase('downloading', 35, `正在下载 ${spec.name} 官方最新运行包…`)

    await new Promise((resolvePromise, rejectPromise) => {
      let child
      try {
        child = spawn(invocation.command, invocation.args, {
          cwd: targetDir,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(invocation.useShell ? { shell: true } : {}),
        })
      } catch (err) {
        rejectPromise(err)
        return
      }

      let stderrBuf = ''
      let settled = false
      const cleanup = () => {
        clearTimeout(timeoutId)
        clearTimeout(installPhaseTimer)
        signal?.removeEventListener('abort', onAbort)
      }
      const finishOk = () => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise()
      }
      const finishErr = (err) => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(err)
      }

      const installPhaseTimer = setTimeout(() => {
        if (!settled) {
          onPhase('installing', 70, `正在安装 ${spec.name} 依赖并配置本地入口…`)
        }
      }, 2800)

      const timeoutId = setTimeout(() => {
        try {
          child.kill('SIGTERM')
        } catch {}
        finishErr(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }))
      }, INSTALL_TIMEOUT_MS)

      const onAbort = () => {
        try {
          child.kill('SIGTERM')
        } catch {}
        finishErr(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      child.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8')
        if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192)
      })
      child.on('error', (err) => finishErr(err))
      child.on('close', (code) => {
        if (code === 0) {
          finishOk()
        } else {
          const err = new Error(`npm exit ${code ?? 1}`)
          err.exitCode = code ?? 1
          err.stderr = stderrBuf
          finishErr(err)
        }
      })
    })
  }

  async _runAntigravityInstall(spec, targetDir, { signal, onPhase }) {
    ensureSecureDir(managedAgentsRoot())
    ensureSecureDir(join(managedAgentsRoot(), 'managed'))
    ensureSecureDir(targetDir)

    if (this._runAntigravityInstallFn) {
      return this._runAntigravityInstallFn({ spec, targetDir, signal, onPhase })
    }

    onPhase('downloading', 20, `正在获取 ${spec.name} 官方版本清单…`)
    const manifest = await this._fetchAntigravityManifest(signal)
    if (signal?.aborted) {
      throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
    }

    const stagingDir = join(targetDir, `.staging-${randomUUID().slice(0, 8)}`)
    ensureSecureDir(stagingDir)

    try {
      const isTarGz = new URL(manifest.url).pathname.endsWith('.tar.gz')
      const binName = process.platform === 'win32' ? 'agy.exe' : 'agy'
      const stagingPayload = join(stagingDir, isTarGz ? 'agy.tar.gz' : binName)
      onPhase('downloading', 30, `正在下载 ${spec.name} v${manifest.version}…`)

      const client = await this._createHttpClient(600)
      const res = await withHttpSignal(signal, () => client.request({
        method: 'GET',
        url: manifest.url,
        redirect: 'manual',
        timeout: 600,
      }))
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`)
        err.code = res.status === 404 ? '404' : 'NETWORK'
        throw err
      }

      const hash = createHash('sha512')
      const totalBytes = Number(res.headers.get('content-length') || 0)
      let downloaded = 0
      let lastPct = 30
      assertNotSymlink(stagingPayload)
      const fd = openSync(stagingPayload, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG, 0o600)
      try {
        const writeChunk = (buf) => {
          hash.update(buf)
          let off = 0
          while (off < buf.length) {
            const n = writeSync(fd, buf, off, buf.length - off)
            if (n <= 0) throw new Error('安装包写入失败')
            off += n
          }
          downloaded += buf.length
          if (totalBytes > 0) {
            const pct = Math.min(75, 30 + Math.floor((downloaded / totalBytes) * 45))
            if (pct >= lastPct + 5) {
              lastPct = pct
              onPhase('downloading', pct, `正在下载 ${spec.name} v${manifest.version}…`)
            }
          }
        }
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader()
          try {
            while (true) {
              if (signal?.aborted) {
                await reader.cancel().catch(() => {})
                throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
              }
              const { done, value } = await reader.read()
              if (done) break
              if (value && value.length > 0) writeChunk(Buffer.from(value))
            }
          } finally {
            reader.releaseLock()
          }
        } else {
          const buf = Buffer.from(await res.arrayBuffer())
          if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
          writeChunk(buf)
        }
      } finally {
        closeSync(fd)
      }

      if (signal?.aborted) {
        throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
      }
      if (hash.digest('hex').toLowerCase() !== manifest.sha512) {
        throw createPublicError(`${spec.name} 安装包校验失败，请重试`, 'AGENT_INSTALL_FAILED')
      }

      onPhase('installing', 80, `正在校验并配置 ${spec.name} 本地入口…`)

      let extractedBin = stagingPayload
      if (isTarGz) {
        await new Promise((resolvePromise, rejectPromise) => {
          const child = spawn('tar', ['-xzf', stagingPayload, '-C', stagingDir, 'antigravity'], {
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stderrBuf = ''
          let settled = false
          const finishOk = () => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            resolvePromise()
          }
          const finishErr = (err) => {
            if (settled) return
            settled = true
            signal?.removeEventListener('abort', onAbort)
            rejectPromise(err)
          }
          const onAbort = () => {
            try { child.kill('SIGTERM') } catch {}
            finishErr(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
          }
          if (signal?.aborted) {
            onAbort()
            return
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          child.stderr?.on('data', (c) => { stderrBuf = (stderrBuf + c.toString('utf8')).slice(-4096) })
          child.on('error', finishErr)
          child.on('close', (code) => {
            if (code === 0) finishOk()
            else finishErr(Object.assign(new Error(`tar exit ${code ?? 1}`), { stderr: stderrBuf }))
          })
        })
        extractedBin = join(stagingDir, 'antigravity')
        if (!existsSync(extractedBin) || lstatSync(extractedBin).isSymbolicLink()) {
          throw createPublicError(`${spec.name} 安装包解包异常，请重试`, 'AGENT_INSTALL_FAILED')
        }
      }

      const binDir = join(targetDir, 'bin')
      ensureSecureDir(binDir)
      const finalBin = join(binDir, binName)
      assertNotSymlink(finalBin)
      try {
        await this.onBeforeInstall(spec.id)
      } catch {}
      if (process.platform !== 'win32') {
        chmodSync(extractedBin, 0o755)
      }
      try {
        renameSync(extractedBin, finalBin)
      } catch (err) {
        if (err?.code === 'EXDEV') {
          copyFileSync(extractedBin, finalBin)
          try { unlinkSync(extractedBin) } catch {}
        } else {
          throw err
        }
      }
      if (process.platform !== 'win32') {
        chmodSync(finalBin, 0o755)
      }
      writeJsonAtomicSecure(join(targetDir, 'manifest.json'), {
        version: manifest.version,
        installedAt: new Date().toISOString(),
      })
      return manifest.version
    } finally {
      try {
        rmSync(stagingDir, { recursive: true, force: true })
      } catch {}
    }
  }

  async installOrUpdateAgent(agentId, { action = 'install', trigger = 'manual' } = {}) {
    const spec = getAgentLifecycleSpec(agentId)
    if (!spec) {
      throw createPublicError('未找到指定的智能体', 'USAGE')
    }
    const canInstallNpm = spec.strategy === 'npm' && Boolean(spec.npmPackage)
    const canInstallAntigravity = spec.strategy === 'antigravity-cli'
    if (!spec.supportsAutoInstall || (!canInstallNpm && !canInstallAntigravity)) {
      throw createPublicError(
        spec.manualGuide?.zh || `${spec.name} 需通过官方安装器完成安装`,
        'UNSUPPORTED',
      )
    }

    const existingJob = this.activeJobs.get(spec.id)
    if (existingJob && (existingJob.status === 'running' || existingJob.inFlight)) {
      if (trigger === 'auto') {
        return { ok: false, deferred: true, reason: 'in_progress', job: this._projectPublicJob(existingJob) }
      }
      throw createPublicError(`${spec.name} 正在安装或更新中，请稍候`, 'AGENT_JOB_IN_PROGRESS')
    }

    if (this.isAgentBusy(spec.id)) {
      if (trigger === 'auto') {
        return { ok: false, deferred: true, reason: 'busy' }
      }
      throw createPublicError(
        `${spec.name} 当前正在执行会话或协作任务，请等待完成后再更新`,
        'AGENT_BUSY',
      )
    }

    const controller = new AbortController()
    const now = new Date().toISOString()
    const job = {
      jobId: `agj_${randomUUID().slice(0, 8)}`,
      agentId: spec.id,
      action: action === 'update' ? 'update' : 'install',
      trigger,
      status: 'running',
      phase: 'preparing',
      progress: 10,
      message: action === 'update' ? `正在准备更新 ${spec.name}…` : `正在准备安装 ${spec.name}…`,
      error: null,
      startedAt: now,
      updatedAt: now,
      inFlight: true,
      controller,
    }
    this.activeJobs.set(spec.id, job)

    const updateProgress = (phase, progress, message) => {
      job.phase = phase
      job.progress = progress
      job.message = message
      job.updatedAt = new Date().toISOString()
      this._emitLifecycle({
        reason: 'job_progress',
        agentId: spec.id,
        job: this._projectPublicJob(job),
      })
    }

    this._emitLifecycle({
      reason: 'job_started',
      agentId: spec.id,
      job: this._projectPublicJob(job),
    })

    const targetDir = managedAgentDir(spec.id)
    try {
      let installedManifestVersion = null
      if (spec.strategy === 'antigravity-cli') {
        installedManifestVersion = await this._runAntigravityInstall(spec, targetDir, {
          signal: controller.signal,
          onPhase: updateProgress,
        })
      } else {
        await this._runNpmInstall(spec, targetDir, {
          signal: controller.signal,
          onPhase: updateProgress,
        })
      }

      updateProgress('verifying', 90, `正在核验 ${spec.name} 版本与模型能力…`)

      const resolvedBin = resolveManagedAgentBinary(spec.id, spec.binaryNames)
      const hasCustomInstaller =
        spec.strategy === 'antigravity-cli' ? Boolean(this._runAntigravityInstallFn) : Boolean(this._runNpmInstallFn)
      if (!resolvedBin && !hasCustomInstaller) {
        throw createPublicError(`${spec.name} 安装完成但未找到可执行入口，请重试`, 'AGENT_ERROR')
      }

      this.invalidateVersionCache(spec.id)
      const installedVersion =
        readManagedAgentPackageVersion(spec.id) ||
        readManagedBinaryVersion(spec.id) ||
        installedManifestVersion ||
        (resolvedBin && spec.id !== 'antigravity' ? await this._probeVersionFn(resolvedBin) : null)

      const finishedAt = new Date().toISOString()
      const prev = this.state.agents[spec.id] || {}
      this.state.agents[spec.id] = {
        ...prev,
        latestVersion: installedVersion || prev.latestVersion || null,
        checkedAt: finishedAt,
        lastUpdatedAt: finishedAt,
        lastFailedAutoVersion: null,
      }
      this._saveState()

      await this.onAgentUpdated(spec.id, { action: job.action, trigger, installedVersion })

      job.status = 'done'
      job.phase = 'done'
      job.progress = 100
      job.message =
        job.action === 'update'
          ? `${spec.name} 已更新${installedVersion ? `至 v${installedVersion}` : '至最新版本'}`
          : `${spec.name} 安装完成${installedVersion ? `（v${installedVersion}）` : ''}，已就绪`
      job.updatedAt = finishedAt
      job.inFlight = false

      const pubJob = this._projectPublicJob(job)
      this._emitLifecycle({
        reason: trigger === 'auto' ? 'auto_updated' : 'job_completed',
        agentId: spec.id,
        installedVersion,
        job: pubJob,
      })

      // Keep terminal job briefly for immediate queries, then clear
      setTimeout(() => {
        if (this.activeJobs.get(spec.id)?.jobId === job.jobId) {
          this.activeJobs.delete(spec.id)
        }
      }, 4000).unref()

      return {
        ok: true,
        agentId: spec.id,
        installedVersion,
        job: pubJob,
      }
    } catch (err) {
      const cancelled = controller.signal.aborted
      const pubMsg = mapInstallErrorToPublicMessage(err, { agentName: spec.name, action: job.action })
      job.status = cancelled ? 'cancelled' : 'error'
      job.phase = cancelled ? 'cancelled' : 'error'
      job.message = pubMsg
      job.error = pubMsg
      job.updatedAt = new Date().toISOString()
      job.inFlight = false

      if (trigger === 'auto' && !cancelled) {
        const prev = this.state.agents[spec.id] || {}
        if (prev.latestVersion) {
          this.state.agents[spec.id] = {
            ...prev,
            lastFailedAutoVersion: prev.latestVersion,
          }
          this._saveState()
        }
      }

      const pubJob = this._projectPublicJob(job)
      this._emitLifecycle({
        reason: cancelled ? 'job_cancelled' : 'job_failed',
        agentId: spec.id,
        job: pubJob,
      })

      setTimeout(() => {
        if (this.activeJobs.get(spec.id)?.jobId === job.jobId) {
          this.activeJobs.delete(spec.id)
        }
      }, 4000).unref()

      if (trigger === 'auto') {
        return { ok: false, agentId: spec.id, error: pubMsg, job: pubJob }
      }
      throw createPublicError(pubMsg, cancelled ? 'AGENT_JOB_CANCELLED' : 'AGENT_INSTALL_FAILED')
    }
  }

  cancelJob(agentId) {
    const id = String(agentId || '')
    const job = this.activeJobs.get(id)
    if (!job || job.status !== 'running') {
      return { ok: false, cancelled: false }
    }
    try {
      job.controller.abort()
    } catch {}
    return { ok: true, cancelled: true, jobId: job.jobId }
  }

  /**
   * Run a background check + silent auto-update pass for installed idle agents.
   */
  async runAutoUpdateCycle(listAgentsFn) {
    const cycleEpoch = (this._autoUpdateEpoch ??= 0)
    const cycleStale = () => this._disposed || this._autoUpdateSuspended || this._autoUpdateEpoch !== cycleEpoch
    if (cycleStale()) return { checked: false, updated: [] }
    let catalog
    try {
      catalog = await listAgentsFn({ refresh: false })
    } catch {
      return { checked: false, updated: [] }
    }
    if (cycleStale()) return { checked: false, updated: [] }
    const installedIds = (catalog?.agents || [])
      .filter((a) => a.installed && getAgentLifecycleSpec(a.id)?.supportsAutoUpdate)
      .map((a) => a.id)
    if (installedIds.length === 0) return { checked: false, updated: [] }

    const checkRes = await this.checkUpdates({ force: false, installedAgentIds: installedIds })
    if (cycleStale() || !this.state.autoUpdateEnabled) {
      return { checked: checkRes.checked, updated: [] }
    }

    const updated = []
    for (const agent of catalog.agents || []) {
      if (cycleStale() || !this.state.autoUpdateEnabled) break
      if (!agent.installed) continue
      const spec = getAgentLifecycleSpec(agent.id)
      if (!spec?.supportsAutoUpdate) continue
      const meta = this.state.agents[agent.id]
      const latest = meta?.latestVersion
      if (!latest || !parseSemver(latest)) continue
      if (meta.lastFailedAutoVersion === latest) continue
      const currentVer = await this.detectInstalledVersion(
        agent.id,
        agent.binary || null,
        agent.installSource || 'system',
      )
      if (cycleStale() || !this.state.autoUpdateEnabled) break
      // Only auto-update when the current installed version is positively verified and strictly older than latest
      if (!currentVer || !parseSemver(currentVer) || compareSemver(latest, currentVer) <= 0) continue
      if (this.isAgentBusy(agent.id)) continue
      const res = await this.installOrUpdateAgent(agent.id, { action: 'update', trigger: 'auto' })
      if (res?.ok) {
        updated.push({ agentId: agent.id, version: res.installedVersion || latest })
      }
    }
    return { checked: checkRes.checked, updated }
  }

  startAutoUpdateLoop(listAgentsFn, { startupDelayMs = 15_000, pollIntervalMs = 60 * 60_000 } = {}) {
    if (this.skipAutoSchedule || this._disposed) return
    this.stopAutoUpdateLoop()
    this._autoUpdateEpoch = (this._autoUpdateEpoch ?? 0) + 1
    this._autoUpdateSuspended = false
    this._startupTimer = setTimeout(() => {
      void this.runAutoUpdateCycle(listAgentsFn).catch(() => {})
    }, startupDelayMs)
    this._startupTimer.unref()
    this._periodicTimer = setInterval(() => {
      void this.runAutoUpdateCycle(listAgentsFn).catch(() => {})
    }, pollIntervalMs)
    this._periodicTimer.unref()
  }

  stopAutoUpdateLoop() {
    this._autoUpdateEpoch = (this._autoUpdateEpoch ?? 0) + 1
    this._autoUpdateSuspended = true
    if (this._startupTimer) {
      clearTimeout(this._startupTimer)
      this._startupTimer = null
    }
    if (this._periodicTimer) {
      clearInterval(this._periodicTimer)
      this._periodicTimer = null
    }
  }

  cancelAllJobs() {
    let cancelled = 0
    for (const [agentId, job] of [...this.activeJobs.entries()]) {
      if (!job || job.status !== 'running') continue
      cancelled++
      try {
        job.controller?.abort()
      } catch {}
      try {
        job.status = 'cancelled'
        job.phase = 'cancelled'
        job.message = '授权失效或已取消'
        job.updatedAt = new Date().toISOString()
        this._emitLifecycle({
          reason: 'job_cancelled',
          agentId,
          job: this._projectPublicJob(job),
        })
      } catch {}
    }
    return { ok: true, cancelled }
  }

  dispose() {
    this._disposed = true
    this.stopAutoUpdateLoop()
    this.cancelAllJobs()
  }
}
