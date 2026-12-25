import { readPrivateText } from './dashboard-store.mjs'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, writeFileSync, lstatSync, renameSync, unlinkSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isLocalChromeHttpEndpointReady,
  resolveAutoConnectCdpUrl,
} from '../../dist/browser/manager.js'
import { redact } from '../../dist/core/log.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { ACTIVE_PLATFORMS, isExcludedPlatformToken } from './pack-filter.mjs'
import { sanitizePublicBusinessError } from './structured-data.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const IS_PACKAGED_RUNTIME = existsSync(join(__dirname, 'cli.js'))
export const RUNTIME_ROOT = IS_PACKAGED_RUNTIME ? __dirname : resolve(__dirname, '../..')
export const HSOCIAL_CLI_MAIN = IS_PACKAGED_RUNTIME
  ? join(__dirname, 'cli.js')
  : resolve(RUNTIME_ROOT, 'dist/cli/main.js')
export const HSOCIAL_SHIM_ENTRY = existsSync(join(__dirname, 'hsocial-shim.js'))
  ? join(__dirname, 'hsocial-shim.js')
  : resolve(__dirname, 'hsocial-shim.mjs')
export const AGENT_COLLAB_MCP_ENTRY = existsSync(join(__dirname, 'agent-collab-mcp.js'))
  ? join(__dirname, 'agent-collab-mcp.js')
  : resolve(__dirname, 'agent-collab-mcp.mjs')

export function resolveAbsoluteNpxBin() {
  const binName = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const alongsideNode = join(dirname(process.execPath), binName)
  if (existsSync(alongsideNode)) return alongsideNode
  const pathDirs = String(process.env.PATH || process.env.Path || '')
    .split(delimiter)
    .filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = join(dir, binName)
    if (existsSync(candidate)) return candidate
  }
  return binName
}

export function ensureVaultBrowserProfileDir(profile = 'hsocial-vault') {
  const profilesRoot = join(hsocialHome(), 'browser-profiles')
  const vaultDir = join(profilesRoot, profile)
  if (!existsSync(vaultDir)) {
    mkdirSync(vaultDir, { recursive: true, mode: 0o700 })
  }
  try {
    if (process.platform !== 'win32') {
      chmodSync(profilesRoot, 0o700)
      chmodSync(vaultDir, 0o700)
    }
  } catch {}
  return vaultDir
}

/**
 * Resolves `chrome-devtools-mcp` arguments strictly targeting the user's REAL open Desktop Google Chrome
 * (NEVER launching a separate headless or blank `hsocial-vault` Chrome window!):
 * 1. Explicit `HSOCIAL_CDP_URL` -> `--browserUrl=...`
 * 2. Readable or user-authorized real Desktop Chrome `DevToolsActivePort` -> `--wsEndpoint=ws://127.0.0.1:<port>/...`
 * 3. Live `http://127.0.0.1:9222/json/version` -> `--browserUrl=http://127.0.0.1:9222`
 * 4. Official `--autoConnect` (connects directly to user's current Chrome once authorized; never spawns a separate Chrome)
 */
export async function resolveSmartChromeDevtoolsMcpArgs() {
  const envCdp = process.env.HSOCIAL_CDP_URL?.trim()
  if (envCdp) {
    return ['-y', 'chrome-devtools-mcp@latest', `--browserUrl=${envCdp}`, '--no-usage-statistics']
  }
  try {
    const desktop = await resolveAutoConnectCdpUrl()
    return ['-y', 'chrome-devtools-mcp@latest', `--wsEndpoint=${desktop.wsUrl}`, '--no-usage-statistics']
  } catch {
    // Desktop Chrome DevToolsActivePort not yet authorized or remote debugging not yet toggled
  }
  if (await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222')) {
    return ['-y', 'chrome-devtools-mcp@latest', '--browserUrl=http://127.0.0.1:9222', '--no-usage-statistics']
  }
  return ['-y', 'chrome-devtools-mcp@latest', '--autoConnect', '--no-usage-statistics']
}

export async function resolveWorkspaceRuntime(chromeEnabled = false) {
  return {
    wsDir: ensureIsolatedAgentWorkspace(),
    npxBin: chromeEnabled ? resolveAbsoluteNpxBin() : null,
    mcpArgs: chromeEnabled ? await resolveSmartChromeDevtoolsMcpArgs() : [],
  }
}

export const DEFAULT_INSTRUCTIONS = [
  '先确认目标设备、当前项目、Git 分支和已有改动。阅读仓库说明，保留用户正在做的工作。',
  '编码时先复现问题，做必要的修改，补充测试并核对最终差异。只汇报实际运行过的检查和仍未解决的风险。',
  '未经明确要求不要提交、推送、发布、部署或覆盖用户的文件。',
  '自媒体和办公任务使用当前会话已授权的工具。发布前确认账号和内容，交付文档保存至 exports/。',
].join('\n')

// The default workspace is separate from registered projects. Never edit a project's
// instructions or MCP files. Only migrate the exact, machine-generated v0.5 guide.
export function ensureIsolatedAgentWorkspace() {
  const wsDir = join(hsocialHome(), 'workspace')
  for (const dir of [wsDir, join(wsDir, 'exports')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error('工作目录不能是链接')
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
  }
  const guide = join(wsDir, 'AGENTS.md')
  const content = `# hsocial 个人工作区\n\n${DEFAULT_INSTRUCTIONS}\n`
  const info = lstatSync(guide, { throwIfNoEntry: false })
  if (!info) {
    try { writeFileSync(guide, content, { flag: 'wx', mode: 0o600 }) }
    catch (err) { if (err.code !== 'EEXIST') throw err }
  } else if (info.isFile() && info.size < 32768 && info.nlink === 1) {
    const text = readPrivateText(guide)
    if (createHash('sha256').update(text).digest('hex') === 'e069fbd2c78c8692858718a333ef59aa35e0d1b502c24677a0285b1df1dc8d6d') {
      const temp = `${guide}.${randomUUID()}.tmp`
      try {
        writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
        if (readPrivateText(guide) === text) renameSync(temp, guide)
      } finally { if (existsSync(temp)) unlinkSync(temp) }
    }
  }
  return wsDir
}

/**
 * Creates a shim directory containing a guaranteed-working `hsocial` executable
 * pinned to this Node runtime and `hsocial-shim`, so every ACP agent invokes
 * the packaged/local CLI cleanly, enforces read-only policy, and spools JSON envelopes.
 */
export function ensureHsocialBinShim() {
  const binDir = join(hsocialHome(), 'dashboard', 'bin')
  if (!existsSync(binDir)) {
    mkdirSync(binDir, { recursive: true, mode: 0o700 })
  }
  const shimPath = join(binDir, 'hsocial')
  const script = `#!/bin/sh\nexec "${process.execPath}" "${HSOCIAL_SHIM_ENTRY}" "$@"\n`
  try {
    writeFileSync(shimPath, script, { encoding: 'utf8', mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(shimPath, 0o755)
  } catch {}
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'hsocial.cmd')
    const cmdScript = `@echo off\r\n"${process.execPath}" "${HSOCIAL_SHIM_ENTRY}" %*\r\n`
    try {
      writeFileSync(cmdPath, cmdScript, { encoding: 'utf8' })
    } catch {}
  }
  return binDir
}

/** 严禁向第三方 Agent / 版本探测 / 安装器 / 终端子进程透传中继密钥、签名私钥、管理密钥等敏感环境变量（P1-11 / P1-17）。 */
export const STRIPPED_AGENT_ENV_KEYS = new Set([
  'HSOCIAL_CDK',
  'HSOCIAL_CDK_ADMIN_KEY',
  'HSOCIAL_RELAY_ACCESS_KEY',
  'RELAY_ACCESS_KEY',
  'HSOCIAL_MOBILE_RELAY_URL',
  'ADMIN_API_KEY',
  'ED25519_PRIVATE_KEY_JWK',
  'ED25519_PRIVATE_KEY_PKCS8_B64',
  'CF_ACCESS_CLIENT_ID',
  'CF_ACCESS_CLIENT_SECRET',
  'HSOCIAL_LICENSE_ALLOW_UNVERIFIED_DEV',
  'HSOCIAL_COLLAB_TOKEN',
  'HSOCIAL_MCP_TOKEN',
  'HSOCIAL_CONTROL_TOKEN',
])

export function sanitizeSubprocessEnv(extraEnv = {}, baseEnv = process.env, { allowKeys = null } = {}) {
  const allowed = allowKeys ? new Set([...allowKeys].map((k) => String(k).toUpperCase())) : null
  const sanitized = {}
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (STRIPPED_AGENT_ENV_KEYS.has(key.toUpperCase())) continue
    sanitized[key] = value
  }
  for (const [key, value] of Object.entries(extraEnv || {})) {
    const upper = key.toUpperCase()
    if (STRIPPED_AGENT_ENV_KEYS.has(upper) && !allowed?.has(upper)) continue
    sanitized[key] = value
  }
  return sanitized
}

export function buildAgentEnv(extraEnv = {}, options = {}) {
  const shimDir = ensureHsocialBinShim()
  const nodeDir = dirname(process.execPath)
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const appData = process.env.APPDATA || ''
  const localAppData = process.env.LOCALAPPDATA || ''
  // In packaged builds, append bundled runtime/node at the tail of PATH so externally installed
  // Node.js (Homebrew / nvm / fnm / Volta / Windows nodejs) always stays preferred inside project
  // terminals and Agent commands, while fresh machines without Node fall back to bundled Node cleanly.
  const parts =
    process.platform === 'win32'
      ? [
          shimDir,
          ...(IS_PACKAGED_RUNTIME ? [] : [nodeDir]),
          appData ? join(appData, 'npm') : '',
          home ? join(home, '.local', 'bin') : '',
          localAppData ? join(localAppData, 'Programs', 'nodejs') : '',
          process.env.PATH || process.env.Path || '',
          ...(IS_PACKAGED_RUNTIME ? [nodeDir] : []),
        ].filter(Boolean)
      : [
          shimDir,
          ...(IS_PACKAGED_RUNTIME ? [] : [nodeDir]),
          home ? join(home, '.local/bin') : '',
          '/opt/homebrew/bin',
          '/usr/local/bin',
          process.env.PATH || '',
          ...(IS_PACKAGED_RUNTIME ? [nodeDir] : []),
        ].filter(Boolean)

  const sanitizedEnv = sanitizeSubprocessEnv(extraEnv, process.env, options)

  // Agents reach the workbench's own tools on this computer, never through a proxy.
  const noProxy = [...new Set([...String(sanitizedEnv.NO_PROXY || sanitizedEnv.no_proxy || '').split(',').map((h) => h.trim()).filter(Boolean), '127.0.0.1', 'localhost'])].join(',')

  return {
    ...sanitizedEnv,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    PATH: [...new Set(parts.join(delimiter).split(delimiter).filter(Boolean))].join(delimiter),
  }
}

/**
 * Executes `hsocial <args...>` directly via CLI subprocess and ingests its JSON output
 * into `dashboardStore` (`hotSnapshots` / `datasets` / `operations`).
 */
export async function runHsocialCliSubprocess(args, options = {}) {
  const {
    timeoutMs = 45_000,
    source = 'cli',
    agentId = null,
    modelId = null,
    sessionId = null,
    store = null,
    signal = null,
  } = options

  const cleanArgs = args.map(String).filter((a) => a !== '--pretty')
  const firstPositional = cleanArgs.find((a) => !a.startsWith('-')) || ''
  if (isExcludedPlatformToken(firstPositional)) {
    return {
      ok: false,
      exitCode: 2,
      durationMs: 0,
      platformId: firstPositional,
      datasetIds: [],
      count: 0,
      envelope: {
        ok: false,
        error: { code: 'UNSUPPORTED', message: `当前版本未启用平台：${firstPositional}` },
      },
      errorCode: 'UNSUPPORTED',
      error: `当前版本未启用平台：${firstPositional}`,
    }
  }

  const cliCommand = `hsocial ${cleanArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`
  const startedAt = Date.now()
  const isolatedCwd = ensureIsolatedAgentWorkspace()

  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [HSOCIAL_CLI_MAIN, ...cleanArgs], {
      cwd: isolatedCwd,
      env: buildAgentEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const durationMs = Date.now() - startedAt
      let datasetIds = []
      if (store) {
        datasetIds = store.ingestCliOutput(stdout, {
          cliCommand,
          platformId: cleanArgs[0] || '',
          resource: cleanArgs[1] || '',
          action: cleanArgs[2] || '',
          exitCode,
          durationMs,
          source,
          agentId,
          modelId,
          sessionId,
        })
      }
      let parsed = null
      try {
        parsed = JSON.parse(stdout.trim())
      } catch {}
      const itemCount = Array.isArray(parsed?.data)
        ? parsed.data.length
        : Array.isArray(parsed?.data?.items)
          ? parsed.data.items.length
          : parsed?.data && typeof parsed.data === 'object'
            ? 1
            : 0
      const errorCode = parsed?.error?.code || (exitCode !== 0 ? 'EXEC_FAILED' : null)
      const safeError =
        parsed?.error?.message
          ? sanitizePublicBusinessError(parsed.error.message, `任务执行失败（状态码 ${exitCode ?? 1}）`)
          : exitCode !== 0
            ? `任务执行失败（状态码 ${exitCode ?? 1}）`
            : null
      resolvePromise({
        ok: exitCode === 0 && (!parsed || parsed.ok !== false),
        exitCode: exitCode ?? 1,
        durationMs,
        platformId: cleanArgs[0] || '',
        datasetIds,
        count: itemCount,
        envelope: parsed ? redact(parsed) : null,
        errorCode,
        error: safeError,
      })
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish(124)
    }, timeoutMs)

    if (signal) {
      if (signal.aborted) {
        try {
          child.kill('SIGKILL')
        } catch {}
        finish(130)
        return
      }
      signal.addEventListener(
        'abort',
        () => {
          try {
            child.kill('SIGKILL')
          } catch {}
          finish(130)
        },
        { once: true },
      )
    }

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 12 * 1024 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      stderr += err.message
      finish(1)
    })
    child.on('close', (code) => finish(code ?? 0))
  })
}

/**
 * Discovers which active platforms implement `keyword hot`
 * and refreshes them in parallel via real `hsocial <platform> keyword hot` CLI calls.
 */
export function listHotCapablePlatforms() {
  const out = []
  for (const p of ACTIVE_PLATFORMS) {
    const ep = p.endpoints[p.defaultEndpoint]
    if (ep === 'planned') continue
    const hotCmd = ep.commands.get('keyword hot')
    if (hotCmd && hotCmd.status === 'implemented') {
      out.push({
        id: p.id,
        name: p.name,
        auth: hotCmd.auth,
        guest: Boolean(p.guest),
      })
    }
  }
  return out
}

export async function refreshHotTrendsViaCli({ platforms, store, healthyPlatforms }) {
  const capable = listHotCapablePlatforms()
  const targetIds = Array.isArray(platforms) && platforms.length > 0
    ? capable.filter((p) => platforms.includes(p.id))
    : capable.filter((p) => p.auth !== 'required' || p.guest || healthyPlatforms.has(p.id))

  const settled = await Promise.all(
    targetIds.map(async (p) => {
      const res = await runHsocialCliSubprocess([p.id, 'keyword', 'hot'], {
        timeoutMs: 25_000,
        source: 'hot_bg',
        store,
      })
      return {
        platformId: p.id,
        name: p.name,
        ok: res.ok,
        error: res.ok ? null : sanitizePublicBusinessError(res.error, `${p.name} 热榜刷新失败，请稍后重试`),
        durationMs: res.durationMs,
      }
    }),
  )

  return {
    refreshed: settled.filter((x) => x.ok).map((x) => x.platformId),
    results: settled,
    hotSnapshots: store.getPublicHotSnapshots(),
  }
}
