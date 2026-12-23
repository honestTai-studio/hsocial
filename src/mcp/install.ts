import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { HsocialError } from '../core/errors.js'
import { ensureDir, withFileTransaction, writeFileAtomic } from '../core/fsutil.js'
import { hsocialHome, PACKAGE_ROOT } from '../core/paths.js'

/**
 * 一键将 hsocial MCP（以及可选的官方 chrome-devtools-mcp）安装到主流 AI Agent：
 * 支持 claude（Claude Code）、codex（Codex CLI）、cursor（Cursor）、kimi（Kimi Code）、all、json。
 */

export type TargetAgent = 'claude' | 'codex' | 'cursor' | 'kimi' | 'all' | 'json'

export interface McpServerEntry {
  command: string
  args: string[]
  cwd?: string
}

export function hsocialMcpEntry(root = PACKAGE_ROOT): McpServerEntry {
  const entry = join(root, 'dist', 'cli', 'main.js')
  return {
    command: process.execPath,
    args: [entry, 'mcp'],
    cwd: root,
  }
}

export function chromeDevtoolsMcpEntry(home = homedir()): McpServerEntry {
  const desktopPortFile =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort')
      : process.platform === 'win32'
        ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data', 'DevToolsActivePort')
        : join(home, '.config', 'google-chrome', 'DevToolsActivePort')

  let canUseAutoConnect = false
  try {
    if (existsSync(desktopPortFile)) {
      readFileSync(desktopPortFile, 'utf8')
      canUseAutoConnect = true
    }
  } catch {
    canUseAutoConnect = false
  }

  if (canUseAutoConnect) {
    return {
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest', '--autoConnect', '--no-usage-statistics'],
    }
  }

  const vaultDir = join(hsocialHome(), 'browser-profiles', 'hsocial-vault')
  return {
    command: 'npx',
    args: [
      '-y',
      'chrome-devtools-mcp@latest',
      `--userDataDir=${vaultDir}`,
      '--chromeArg=--remote-debugging-port=0',
      '--no-usage-statistics',
    ],
  }
}

export function buildMcpConfig(opts: { root?: string; withChromeDevtools?: boolean } = {}): { mcpServers: Record<string, McpServerEntry> } {
  const mcpServers: Record<string, McpServerEntry> = {
    hsocial: hsocialMcpEntry(opts.root),
  }
  if (opts.withChromeDevtools) {
    mcpServers['chrome-devtools'] = chromeDevtoolsMcpEntry()
  }
  return { mcpServers }
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

async function mergeJsonFile(filePath: string, servers: Record<string, McpServerEntry>, replace: boolean): Promise<string> {
  const directory = dirname(filePath)
  await ensureDir(directory)
  if (!(await lstat(directory)).isDirectory()) throw new HsocialError('USAGE', 'MCP 配置目录不能是符号链接')
  return withFileTransaction(`${filePath}.hsocial.lock`, () => mergeJsonFileLocked(filePath, servers, replace))
}

async function mergeJsonFileLocked(filePath: string, servers: Record<string, McpServerEntry>, replace: boolean): Promise<string> {
  let doc: Record<string, any> = {}
  const readConfig = async (): Promise<string | null> => {
    const stat = await lstat(filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (!stat) return null
    if (!stat.isFile()) {
      throw new HsocialError('USAGE', `目标 MCP 配置文件不是普通文件或为符号链接，已拒绝写入：${filePath}`)
    }
    return readFile(filePath, 'utf8')
  }
  const raw = await readConfig()
  if (raw !== null) {
    if (raw.trim()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new HsocialError('ERROR', `现有 MCP 配置文件 JSON 语法损坏，已拒绝覆盖：${filePath}`)
      }
      if (!isPlainObject(parsed)) {
        throw new HsocialError('ERROR', `现有 MCP 配置文件根节点不是 JSON 对象，已拒绝覆盖：${filePath}`)
      }
      doc = parsed
    }
  }
  if (doc.mcpServers !== undefined && !isPlainObject(doc.mcpServers)) {
    throw new HsocialError('ERROR', `现有配置文件的 mcpServers 字段不是对象，已拒绝覆盖：${filePath}`)
  }
  const existingServers: Record<string, any> = isPlainObject(doc.mcpServers) ? { ...doc.mcpServers } : {}
  for (const [name, entry] of Object.entries(servers)) {
    const prev = existingServers[name]
    if (prev === undefined) {
      existingServers[name] = entry
      continue
    }
    if (isPlainObject(prev) && Object.entries(entry).every(([key, value]) => isDeepStrictEqual(prev[key], value))) continue
    if (!replace) throw new HsocialError('USAGE', `已存在不同的 ${name} 配置，可用 --replace 显式替换`)
    if (!isPlainObject(prev) || 'url' in prev || (prev.type !== undefined && prev.type !== 'stdio')) {
      throw new HsocialError('USAGE', `已有 ${name} 配置不是 stdio，请手动处理`)
    }
    existingServers[name] = { ...prev, ...entry }
  }
  if (isDeepStrictEqual(doc.mcpServers, existingServers)) return filePath
  doc.mcpServers = existingServers
  if ((await readConfig()) !== raw) throw new HsocialError('ERROR', 'MCP 配置已被其他进程修改，请重试')
  await writeFileAtomic(filePath, JSON.stringify(doc, null, 2) + '\n', { overwrite: raw !== null })
  return filePath
}

const execCli = promisify(execFile)

async function runCli(bin: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execCli(bin, args, { cwd, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
    return stdout
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & { killed?: boolean }
    if (failure.code === 'ENOENT') throw new HsocialError('ERROR', `未找到 ${bin} 命令，可用 --agent json 生成配置`)
    if (failure.killed) throw new HsocialError('ERROR', `${bin} 执行超时，请检查客户端配置后再试`)
    throw new HsocialError('ERROR', `${bin} 返回错误，请检查客户端配置`)
  }
}

async function requireUnusedCodexNames(names: string[], cwd: string): Promise<void> {
  const output = await runCli('codex', ['mcp', 'list', '--json'], cwd)
  let configured: unknown
  try {
    configured = JSON.parse(output)
  } catch {}
  if (!Array.isArray(configured) || configured.some((server) => typeof server?.name !== 'string')) {
    throw new HsocialError('ERROR', '无法检查 Codex 现有 MCP 配置，可用 --agent json 生成配置')
  }
  for (const name of names) {
    if (configured.some((server) => server.name === name)) throw new HsocialError('USAGE', `Codex 已配置 ${name}，请在客户端中处理冲突`)
  }
}

export async function installMcpConfig(opts: {
  agent: TargetAgent
  withChromeDevtools?: boolean
  root?: string
  home?: string
  cwd?: string
  replace?: boolean
}) {
  const root = opts.root ?? PACKAGE_ROOT
  const home = opts.home ?? homedir()
  const cwd = opts.cwd ?? process.cwd()
  const config = buildMcpConfig({ root, withChromeDevtools: opts.withChromeDevtools })

  if (opts.agent === 'json') {
    return { agent: 'json', config }
  }

  const targets: ('claude' | 'codex' | 'cursor' | 'kimi')[] = opts.agent === 'all' ? ['claude', 'codex', 'cursor', 'kimi'] : [opts.agent]
  const results: { agent: string; ok: boolean; target?: string; error?: string; installed?: string[] }[] = []

  for (const target of targets) {
    const installed: string[] = []
    try {
      if (target === 'cursor') {
        const path = await mergeJsonFile(join(home, '.cursor', 'mcp.json'), config.mcpServers, opts.replace === true)
        results.push({ agent: target, ok: true, target: path })
      } else if (target === 'kimi') {
        const path = await mergeJsonFile(join(cwd, '.kimi-code', 'mcp.json'), config.mcpServers, opts.replace === true)
        results.push({ agent: target, ok: true, target: path })
      } else if (target === 'claude') {
        for (const [name, entry] of Object.entries(config.mcpServers)) {
          await runCli('claude', ['mcp', 'add', '--transport', 'stdio', '--scope', 'local', name, '--', entry.command, ...entry.args], cwd)
          installed.push(name)
        }
        results.push({ agent: target, ok: true, installed, target: `claude local mcp config (${cwd})` })
      } else if (target === 'codex') {
        const configDir = resolve(process.env.CODEX_HOME || join(home, '.codex'))
        await withFileTransaction(join(configDir, 'hsocial-mcp-install.lock'), async () => {
          await requireUnusedCodexNames(Object.keys(config.mcpServers), cwd)
          for (const [name, entry] of Object.entries(config.mcpServers)) {
            await runCli('codex', ['mcp', 'add', name, '--', entry.command, ...entry.args], cwd)
            installed.push(name)
          }
        })
        results.push({ agent: target, ok: true, installed, target: 'codex user mcp config' })
      }
    } catch (err) {
      results.push({ agent: target, ok: false, installed, error: (err as Error).message })
    }
  }

  const ok_count = results.filter((r) => r.ok).length
  const failed_count = results.length - ok_count
  return {
    agent: opts.agent,
    with_chrome_devtools: Boolean(opts.withChromeDevtools),
    ok_count,
    failed_count,
    results,
    config,
  }
}
