import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { parse, stringify } from 'smol-toml'
import { ACCOUNT_RE } from './auth-store.js'
import { HsocialError } from './errors.js'
import { readTextIfExists, withFileTransaction, writeFileAtomic } from './fsutil.js'
import { configFile } from './paths.js'

export const DEFAULT_TIMEOUT = 30
const PROXY_SCHEMES = ['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:']
const KEYS_HINT = '可用的配置项：proxy、timeout、<platform>.proxy、<platform>.browser、<platform>.accounts.<account>.proxy'
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type Table = Record<string, unknown>
type ConfigPath = ['proxy' | 'timeout'] | [string, 'proxy' | 'browser'] | [string, 'accounts', string, 'proxy']

function unknownKey(key: string): HsocialError {
  return new HsocialError('USAGE', `未知的配置项：${key}`, { hint: KEYS_HINT })
}

function isTable(value: unknown): value is Table {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function ownValue(table: unknown, key: string): unknown {
  return isTable(table) && !RESERVED_KEYS.has(key) && Object.hasOwn(table, key) ? table[key] : undefined
}

export function checkProxy(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new HsocialError('USAGE', '代理地址不合法', { hint: '例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080' })
  }
  if (!PROXY_SCHEMES.includes(url.protocol)) {
    throw new HsocialError('USAGE', `不支持的代理协议：${url.protocol}`, { hint: '支持 http、https、socks4、socks5、socks5h' })
  }
  return value
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** <platform>.browser：本地 Chromium 的可执行文件，要求是已存在的绝对路径。 */
export function checkBrowser(value: string): string {
  if (!isAbsolute(value) || !statSync(value, { throwIfNoEntry: false })?.isFile() || !executable(value)) {
    throw new HsocialError('USAGE', `浏览器路径不存在、不是绝对路径，或者不可执行：${value}`, { hint: '填 Chromium 可执行文件的绝对路径' })
  }
  return value
}

function checkTimeout(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    throw new HsocialError('USAGE', `timeout 必须是大于 0 的秒数：${String(value)}`)
  }
  return n
}

/**
 * 解析配置键，平台段用规范 id。`resolvePlatform` 把平台 id 或别名映射成规范 id。
 */
export function parseKey(key: string, resolvePlatform: (name: string) => string | undefined): ConfigPath {
  if (key === 'proxy' || key === 'timeout') return [key]
  const parts = key.split('.')
  if (parts.some((part) => !part || RESERVED_KEYS.has(part))) throw unknownKey(key)
  const [platform, field, account, leaf] = parts
  const id = resolvePlatform(platform!)
  if (!id || RESERVED_KEYS.has(id)) throw unknownKey(key)
  if (parts.length === 2 && (field === 'proxy' || field === 'browser')) {
    return [id, field]
  }
  if (parts.length === 4 && field === 'accounts' && account && ACCOUNT_RE.exec(account)?.[0] === account && leaf === 'proxy') {
    return [id, 'accounts', account, 'proxy']
  }
  throw unknownKey(key)
}

export async function loadConfig(): Promise<Table> {
  const file = configFile()
  const text = await readTextIfExists(file)
  if (text == null) return {}
  try {
    return parse(text) as Table
  } catch (err) {
    throw new HsocialError('ERROR', `config.toml 格式错误：${(err as Error).message.split('\n')[0]}`, { hint: file })
  }
}

async function updateConfig(update: (config: Table) => void): Promise<void> {
  const file = configFile()
  await withFileTransaction(`${file}.sqlite`, async () => {
    const config = await loadConfig()
    update(config)
    await writeFileAtomic(file, stringify(config) + '\n')
  })
}

function lookup(config: Table, path: string[]): unknown {
  return path.reduce<unknown>(ownValue, config) ?? null
}

export async function getConfig(path: string[]): Promise<unknown> {
  return lookup(await loadConfig(), path)
}

export async function setConfig(path: string[], raw: string): Promise<{ key: string; value: unknown }> {
  const key = path.join('.')
  if (!path.length || path.some((part) => !part || RESERVED_KEYS.has(part))) throw unknownKey(key)
  const value = key === 'timeout' ? checkTimeout(raw) : path[1] === 'browser' ? checkBrowser(raw) : checkProxy(raw)
  await updateConfig((config) => {
    let table = config
    for (const part of path.slice(0, -1)) {
      const child = ownValue(table, part)
      table = isTable(child) ? child : (table[part] = {})
    }
    table[path.at(-1)!] = value
  })
  return { key, value }
}

export async function unsetConfig(path: string[]): Promise<{ key: string; value: null }> {
  const key = path.join('.')
  if (!path.length || path.some((part) => !part || RESERVED_KEYS.has(part))) throw unknownKey(key)
  function remove(table: Table, index: number): void {
    const part = path[index]!
    if (index === path.length - 1) {
      delete table[part]
      return
    }
    const child = ownValue(table, part)
    if (!isTable(child)) return
    remove(child, index + 1)
    if (Object.keys(child).length === 0) delete table[part]
  }
  await updateConfig((config) => remove(config, 0))
  return { key, value: null }
}

/** 所有已设置的项，键用点号展开，例如 `{ "proxy": "...", "<platform>.proxy": "..." }`。 */
export async function listConfig(): Promise<Table> {
  const out: Table = {}
  const walk = (table: Table, prefix: string) => {
    for (const [k, v] of Object.entries(table)) {
      if (isTable(v)) walk(v, `${prefix}${k}.`)
      else out[prefix + k] = v
    }
  }
  walk(await loadConfig(), '')
  return out
}

/** 一次调用的网络设置。显式代理优先级：命令行 > 账号 > 平台 > 全局；均未配置时返回 null，交由传输层跟随系统默认代理或直连。 */
export async function resolveNetwork(platform: string, cliProxy: string | undefined, account?: string | null): Promise<{ proxy: string | null; timeout: number }> {
  const config = await loadConfig()
  const fromFile = (path: string[]) => {
    const v = lookup(config, path)
    if (v == null) return null
    if (typeof v !== 'string') throw new HsocialError('ERROR', `config.toml 里的 ${path.join('.')} 必须是字符串`, { hint: configFile() })
    return checkProxy(v)
  }
  const proxy = cliProxy != null ? checkProxy(cliProxy) :
    (account ? fromFile([platform, 'accounts', account, 'proxy']) : null) ?? fromFile([platform, 'proxy']) ?? fromFile(['proxy'])
  const t = lookup(config, ['timeout'])
  return { proxy, timeout: t == null ? DEFAULT_TIMEOUT : checkTimeout(t) }
}
