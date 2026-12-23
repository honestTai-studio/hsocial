import { readFile } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { text as readStdin } from 'node:stream/consumers'
import { z } from 'zod'
import { checkAccountName, endpointFlag, getCurrent, GUEST, newCredential, readCredential, syncStatusUser, writeCredential } from '../core/auth-store.js'
import { resolveNetwork } from '../core/config.js'
import { withHttpSignal } from '../core/http.js'
import { guardHandler } from '../core/guard.js'
import { HsocialError, toHsocialError } from '../core/errors.js'
import { createLogger, type Logger, redact } from '../core/log.js'
import { describeOption, flagName, PAGING, parseDuration, STANDARD_VALUES } from '../core/options.js'
import {
  type AvailableEndpoint,
  type Command,
  ENDPOINTS,
  type Endpoint,
  type HandlerContext,
  type Page,
  type Platform,
} from '../core/registry.js'
import * as rand from '../core/rand.js'
import { type Account, type AuthStatus, type Credential, CredentialSchema } from '../core/schemas.js'
import { type Args, type Options, VOCAB } from '../core/vocab.js'
import { findPlatform, PLATFORMS, syncInstalledPlatformPlugins } from '../platforms/index.js'
import { collectOptionKinds, isMcpStdioInvocation, type GlobalFlags, type Parsed, parseArgv } from './argv.js'
import { allAccounts } from './commands/auth.js'
import { config } from './commands/config.js'
import { platformInfo } from './commands/platforms.js'
import { version } from './commands/version.js'
import { confirm } from './confirm.js'
import { nativeHint } from './hints.js'
import { commandHelp, GLOBAL_HELP, platformHelp, resourceHelp, rootHelp } from './help.js'
import { FORMATS, type Format, Output, parseFields } from './output.js'

z.config(z.locales.zhCN())

const GLOBAL_COMMANDS = ['platforms', 'doctor', 'auth', 'browser', 'config', 'version', 'mcp']

function printHelp(text: string): number {
  process.stdout.write(text + '\n')
  return 0
}

/** 执行一次 hsocial 调用，返回退出码。结果和错误都以信封写到 stdout（jsonl 时摘要写到 stderr）。 */
export async function run(argv: string[]): Promise<number> {
  const out = new Output()
  let stdio = argv[0] === 'mcp' && argv[1] !== 'install'
  try {
    await syncInstalledPlatformPlugins()
    const kinds = collectOptionKinds(PLATFORMS)
    stdio = isMcpStdioInvocation(argv, kinds)
    const parsed = parseArgv(argv, kinds)
    const g = parsed.global
    if (g.output != null) {
      if (!FORMATS.includes(g.output as Format)) throw new HsocialError('USAGE', `不支持的输出格式：${g.output}`, { hint: '-o json 或 -o jsonl' })
      out.format = g.output as Format
    }
    out.raw = g.raw ?? false
    if (g.fields != null) out.fields = parseFields(g.fields)
    const log = createLogger({ verbose: g.verbose, quiet: g.quiet })

    const [first, ...rest] = parsed.positionals
    if (first == null) {
      if (g.version && !g.help) return await runGlobal('version', [], parsed, out, log)
      return printHelp(rootHelp())
    }
    if (GLOBAL_COMMANDS.includes(first)) return await runGlobal(first, rest, parsed, out, log)
    const platform = findPlatform(first)
    if (!platform) {
      throw new HsocialError('USAGE', `未知的平台或命令：${first}`, { hint: 'hsocial platforms 列出所有平台；hsocial --help 查看用法' })
    }
    return await runPlatform(platform, rest, parsed, out, log)
  } catch (err) {
    const e = toHsocialError(err)
    if (stdio) process.stderr.write(`[hsocial:mcp] ${redact(e.message)}\n`)
    else out.fail(e)
    return e.exitCode
  }
}

async function runGlobal(name: string, words: string[], parsed: Parsed, out: Output, log: Logger): Promise<number> {
  const action = words[0] ?? null
  out.meta = { platform: null, endpoint: null, resource: name, action: null, account: null }
  if (parsed.global.help) return printHelp(GLOBAL_HELP[name]!)
  if (parsed.global['dry-run']) throw new HsocialError('USAGE', '--dry-run 只用于平台命令', { hint: `hsocial ${name} --help` })
  if (name === 'mcp') {
    const { MCP_OPTIONS, runMcpCommand } = await import('./commands/mcp.js')
    const extra = Object.keys(parsed.options).filter((k) => !(k in MCP_OPTIONS))
    if (extra.length) throw new HsocialError('USAGE', `hsocial mcp 不接受选项 --${flagName(extra[0]!)}`, { hint: 'hsocial mcp --help' })
    if (words.length > 1) throw new HsocialError('USAGE', `多余的参数：${words.slice(1).join(' ')}`, { hint: 'hsocial mcp --help' })
    out.meta.action = action
    const isServe = action == null || action === 'serve' || action === 'qq'
    if (isServe) {
      try {
        return await runMcpCommand(action, parsed.options, (info) => out.result(info))
      } catch (err) {
        // stdio MCP 模式严禁向 stdout 写非 JSON-RPC 信封，启动/运行错误仅写入 stderr
        const e = toHsocialError(err)
        process.stderr.write(`[hsocial:mcp] ${e.message}${e.hint ? `（${e.hint}）` : ''}\n`)
        return e.exitCode
      }
    }
    return runMcpCommand(action, parsed.options, (info) => out.result(info))
  }
  if (name === 'browser') {
    const { BROWSER_OPTIONS, runBrowserCommand } = await import('./commands/browser.js')
    const extra = Object.keys(parsed.options).filter((k) => !(k in BROWSER_OPTIONS))
    if (extra.length) {
      throw new HsocialError('USAGE', `hsocial browser 不接受选项 --${flagName(extra[0]!)}`, {
        hint: 'hsocial browser --help',
      })
    }
    out.meta.action = action ?? 'status'
    const result = await runBrowserCommand(action, words.slice(1), parsed.options, parsed.global.account || 'default')
    out.result(result)
    return 0
  }
  const health = name === 'auth' && action === 'health'
  const allowed = health ? ['platform', 'verify'] : name === 'doctor' ? ['auth'] : []
  const extra = Object.keys(parsed.options).filter((key) => !allowed.includes(key))
  if (extra.length) throw new HsocialError('USAGE', `hsocial ${name} 不接受选项 --${flagName(extra[0]!)}`, { hint: `hsocial ${name} --help` })
  if (health || (name === 'doctor' && parsed.options.auth)) {
    if (words.length !== (health ? 1 : 0)) throw new HsocialError('USAGE', '会话体检不接受额外位置参数')
    const { inspectAuthHealth } = await import('../core/health.js')
    out.meta.action = action
    out.result(await inspectAuthHealth(health ? {
      platform: parsed.options.platform as string | undefined,
      account: parsed.global.account,
      verifyOnline: parsed.options.verify === true,
    } : {}))
    return 0
  }
  const noArgs = () => {
    if (words.length) throw new HsocialError('USAGE', `多余的参数：${words.join(' ')}`, { hint: `hsocial ${name} --help` })
  }

  switch (name) {
    case 'version':
      noArgs()
      out.result(version())
      return 0
    case 'platforms': {
      if (words.length > 1) throw new HsocialError('USAGE', `多余的参数：${words.slice(1).join(' ')}`, { hint: 'hsocial platforms --help' })
      if (action == null) {
        out.result(PLATFORMS.map(platformInfo))
        return 0
      }
      const platform = findPlatform(action)
      if (!platform) throw new HsocialError('USAGE', `未知的平台：${action}`, { hint: 'hsocial platforms' })
      out.result(platformInfo(platform))
      return 0
    }
    case 'doctor': {
      noArgs()
      const { doctor } = await import('./commands/doctor.js')
      const checks = await doctor()
      const failed = checks.filter((c) => !c.ok)
      if (!failed.length) {
        out.result(checks)
        return 0
      }
      const error = new HsocialError('ERROR', `${failed.length} 项检查未通过：${failed.map((c) => c.name).join('、')}`)
      out.result(checks, { error })
      return error.exitCode
    }
    case 'auth':
      if (action == null) return printHelp(GLOBAL_HELP.auth!)
      out.meta.action = action
      if (action !== 'list') {
        throw new HsocialError('USAGE', `auth ${action} 需要指定平台`, { hint: `hsocial <platform> auth ${action}` })
      }
      if (words.length > 1) throw new HsocialError('USAGE', `多余的参数：${words.slice(1).join(' ')}`, { hint: 'hsocial auth --help' })
      out.result(await allAccounts())
      return 0
    case 'config':
      if (action == null) return printHelp(GLOBAL_HELP.config!)
      out.meta.action = action
      out.result(await config(action, words.slice(1)))
      return 0
  }
  throw new HsocialError('ERROR', `未处理的全局命令：${name}`)
}

function parseEndpoint(value: string | undefined, fallback: Endpoint): Endpoint {
  if (value == null) return fallback
  if (!(ENDPOINTS as readonly string[]).includes(value)) {
    throw new HsocialError('USAGE', `不支持的端：${value}`, { hint: '-e web、-e app 或 -e pc' })
  }
  return value as Endpoint
}

/** 该平台任何可用端上声明过的扩展命令。端为 planned 时，词表命令和扩展命令都报 NOT_IMPLEMENTED。 */
function isExtension(platform: Platform, key: string): boolean {
  return ENDPOINTS.some((e) => {
    const ep = platform.endpoints[e]
    return ep !== 'planned' && ep.commands.get(key)?.extension === true
  })
}

function hasResource(platform: Platform, resource: string): boolean {
  return ENDPOINTS.some((e) => {
    const ep = platform.endpoints[e]
    return ep !== 'planned' && [...ep.commands.values()].some((c) => c.resource === resource)
  })
}

function unsupported(platform: Platform, endpoint: Endpoint, resource: string, action: string | undefined): HsocialError {
  const p = platform.id
  const key = action == null ? resource : `${resource} ${action}`
  const message = action == null ? `${p} 没有 ${resource} 这类命令` : `${p} (${endpoint}) 不支持 ${key}`
  const other = ENDPOINTS.find((e) => {
    const ep = platform.endpoints[e]
    return e !== endpoint && ep !== 'planned' && ep.commands.has(key)
  })
  const hint = other
    ? `这个命令在 ${other} 端：hsocial ${p} ${key} ... -e ${other}`
    : (nativeHint(p, resource, action) ??
      (hasResource(platform, resource) ? `hsocial ${p} ${resource} --help` : `hsocial ${p} --help`))
  return new HsocialError('UNSUPPORTED', message, { hint })
}

async function runPlatform(platform: Platform, words: string[], parsed: Parsed, out: Output, log: Logger): Promise<number> {
  const g = parsed.global
  const endpoint = parseEndpoint(g.endpoint, platform.defaultEndpoint)
  const p = platform.id
  const [resource, action, ...argWords] = words
  out.meta = { platform: p, endpoint, resource: resource ?? null, action: action ?? null, account: null }

  // 命令不完整或带 -h 时，输出已到达层级的帮助
  if (resource == null) return printHelp(platformHelp(platform, endpoint))
  const ep = platform.endpoints[endpoint]
  const known = hasResource(platform, resource)
  if (action == null || g.help) {
    const listed = ep === 'planned' ? platform.endpoints[platform.defaultEndpoint] : ep
    const found = action != null && listed !== 'planned' ? listed.commands.get(`${resource} ${action}`) : undefined
    if (found) return printHelp(commandHelp(platform, endpoint, found))
    if (known) return printHelp(resourceHelp(platform, endpoint, resource))
    if (g.help) return printHelp(platformHelp(platform, endpoint))
    throw unsupported(platform, endpoint, resource, undefined)
  }

  const key = `${resource} ${action}`
  if (ep === 'planned') {
    if (VOCAB[key] || isExtension(platform, key)) {
      throw new HsocialError('NOT_IMPLEMENTED', `${p} 的 ${endpoint} 端尚未实现`, { detail: { endpoint, status: 'planned' } })
    }
    throw unsupported(platform, endpoint, resource, action)
  }
  const command = ep.commands.get(key)
  if (!command) throw unsupported(platform, endpoint, resource, action)

  const { args, options } = validate(platform, command, argWords, parsed.options)
  if (command.status === 'planned') {
    throw new HsocialError('NOT_IMPLEMENTED', `${p} (${endpoint}) 的 ${key} 尚未实现`, {
      detail: { coverage: command.coverage },
    })
  }

  if (key === 'auth login') checkAutoBind(platform, endpoint, options, g)
  const identity = await resolveIdentity(platform, endpoint, command, args, g, log)
  // auth login 没有当前账号时登录到 default（AGENTS 5.3），信封里写实际登录的账号
  out.meta.account = identity.account ?? (key === 'auth login' ? 'default' : null)

  const needConfirm = typeof command.confirm === 'function' ? command.confirm(options) : command.confirm === true
  // --dry-run：检查到这里为止，不确认、不读文件、不联网（AGENTS 6.1）
  if (g['dry-run']) {
    out.fields = null
    out.result({ args, options: redact(options), confirm: needConfirm })
    return 0
  }
  if (needConfirm) await confirm(`hsocial ${p} ${key} ${argWords.join(' ')}`.trim(), g.yes ?? false)

  await readFileOptions(options)
  const network = await resolveNetwork(p, g.proxy, identity.account ?? g.account ?? (options.autoBind ? null : out.meta.account))
  log.debug(`${p} (${endpoint}) ${key}`, { account: identity.account, ...network })
  const handler = guardHandler(await command.handler!(), command.stream)
  const controller = new AbortController()
  const snapshot = credentialSnapshot(identity.credential, ep, command)
  const ctx = createHandlerContext({ platform, endpoint, command, args, options, identity, network, log, raw: out.raw, signal: controller.signal, snapshot })
  try {
    if (command.stream) {
      out.format = 'jsonl'
      await runStream(ctx, handler(ctx) as AsyncIterable<unknown>, controller, out)
    } else if (command.paged) {
      await runPaged(platform, ctx, handler, out)
    } else {
      const data = await handler(ctx)
      // auth login 实际落盘的账号可能与目标不同（--auto-bind），信封里写实际的
      if (key === 'auth login' && data && typeof (data as Account).account === 'string') out.meta.account = (data as Account).account
      out.result(settle(command, ctx, data))
    }
  } finally {
    await persistCredential(ctx.credential, snapshot, log)
  }
  return 0
}

function isAuthStatus(value: unknown): value is AuthStatus {
  return typeof value === 'object' && value != null && 'logged_in' in value && 'user' in value
}

/** handler 的返回值在输出前的加工：auth status 在线校验拿到的新昵称 / 头像合并回凭证，随 persistCredential 落盘。 */
export function settle(command: Command, ctx: HandlerContext, data: unknown): unknown {
  return command.key === 'auth status' && isAuthStatus(data) ? syncStatusUser(ctx.credential, data) : data
}

/** `auth login --auto-bind` 按登录的用户决定账号名（AGENTS 5.3），不能再指定账号或子站点。 */
export function checkAutoBind(platform: Platform, endpoint: Endpoint, options: Options, g: GlobalFlags): void {
  if (!options.autoBind) return
  const p = platform.id
  const hint = `hsocial ${p} auth login --auto-bind${endpointFlag(endpoint)}`
  if (g.account != null) throw new HsocialError('USAGE', '--auto-bind 会自动选择账号，不能和 -a 一起用', { hint })
  if (options.scope != null) throw new HsocialError('USAGE', '--auto-bind 不能和 --scope 一起用：子站点要登录到已有账号，用 -a 指定', { hint: `hsocial ${p} auth login -a <账号> --scope ${options.scope}${endpointFlag(endpoint)}` })
}

// 本文件里带 export 的函数（settle、checkAutoBind 以及下面这些）同时给终端界面用（经 src/cli/exec.ts，AGENTS 4.13）：
// 界面在进程内运行同一批 handler，校验、身份、凭证落盘的规则只有这一份。runPlatform 里新增一步检查或加工时，
// 写成这样的导出函数，再在 exec.ts 的 prepare / invoke 里补上同一步，界面就跟着生效。

/** handler 的上下文；保存凭证只经 core（AGENTS 5.4）。 */
export function createHandlerContext(init: {
  platform: Platform
  endpoint: Endpoint
  command: Command
  args: Args
  options: Options
  identity: { account: string | null; credential: Credential }
  network: { proxy: string | null; timeout: number }
  log: Logger
  raw: boolean
  signal: AbortSignal
  readOnly?: boolean
  snapshot?: CredentialSnapshot | null
}): HandlerContext {
  const { platform, endpoint, command, options, identity, snapshot } = init
  return {
    platform,
    endpoint,
    resource: command.resource,
    action: command.action,
    args: init.args,
    options,
    account: identity.account,
    credential: identity.credential,
    cursor: (options.cursor as string | undefined) ?? null,
    raw: init.raw,
    config: init.network,
    log: init.log,
    signal: init.signal,
    readOnly: init.readOnly,
    rebaseCredential: (saved) => {
      if (!snapshot) return false
      const expected = JSON.stringify(saved)
      if (expected === snapshot.expected) return false
      snapshot.expected = expected
      return true
    },
    saveCredential: async (credential: Credential) => {
      if (init.readOnly) return
      if (credential.platform !== platform.id || credential.endpoint !== endpoint) throw new Error('saveCredential：平台或端不匹配')
      const active = credential === identity.credential ? snapshot : null
      const expected = active && credential.account === GUEST && !await readCredential(platform.id, endpoint, GUEST) ? null : active?.expected
      const saved = await writeCredential(credential, { expected })
      if (!saved.written) throw new HsocialError('ERROR', '账号凭证已变更，无法保存本次更新')
      if (active) active.expected = JSON.stringify(CredentialSchema.parse(credential))
    },
  }
}

/**
 * 命令开始前的凭证快照，结束时与之比较决定要不要落盘（persistCredential）。null 表示不落盘：
 * - 不支持游客态的端上，游客凭证只在内存里（见 resolveIdentity）；
 * - auth login 的新凭证由 finishLogin 落盘，结束时再写回目标账号的旧凭证会把它盖掉。
 */
interface CredentialSnapshot {
  expected: string
}

export function credentialSnapshot(credential: Credential, ep: AvailableEndpoint, command: Command): CredentialSnapshot | null {
  return command.key === 'auth login' || (credential.account === GUEST && !ep.guest) ? null : { expected: JSON.stringify(credential) }
}

/**
 * 请求中更新过的凭证（Set-Cookie、刷新的 token、新生成的游客设备数据）落盘。
 * 账号文件已被删除（logout）时不再写回；若插件声明了 hooks.mergeState，并发冲突时执行有界 CAS 合并。
 */
export async function persistCredential(credential: Credential, snapshot: CredentialSnapshot | null, log?: Logger): Promise<void> {
  if (snapshot == null || JSON.stringify(CredentialSchema.parse(credential)) === snapshot.expected) return
  const { platform, endpoint, account } = credential
  if (account !== GUEST) {
    const first = await writeCredential(credential, { expected: snapshot.expected })
    if (first.written) return
    const mergeState = findPlatform(platform)?.hooks?.mergeState
    if (!mergeState) return
    let hadMergeCandidate = false
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = await readCredential(platform, endpoint as Endpoint, account)
      if (!latest) return
      const merged = mergeState(latest, credential)
      if (!merged) return
      hadMergeCandidate = true
      const retried = await writeCredential(merged, { expected: JSON.stringify(latest) })
      if (retried.written) return
    }
    if (hadMergeCandidate) {
      log?.warn(`账号 ${platform}/${account} 并发写入冲突，经过 3 次合并重试后仍未持久化最新状态，将在下次请求自动重同步`)
    }
    return
  }
  const saved = await readCredential(platform, endpoint as Endpoint, account)
  await writeCredential(credential, { expected: saved ? snapshot.expected : null })
}

/** 选项与参数校验：不适用的选项 → 标准取值 → 位置参数个数 → zod → 跨参数约束。 */
export function validate(platform: Platform, command: Command, words: string[], given: Options): { args: Args; options: Options } {
  const p = platform.id
  const help = `hsocial ${p} ${command.key} --help`
  for (const key of Object.keys(given)) {
    if (command.unsupported.includes(key)) {
      const usable = Object.keys(command.options).filter((k) => !(k in PAGING))
      throw new HsocialError('UNSUPPORTED', `${p} 的 ${command.key} 不支持 --${flagName(key)}`, {
        hint: usable.length ? `可用的选项：${usable.map((k) => `--${flagName(k)}`).join('、')}` : help,
      })
    }
    if (!(key in command.options)) {
      throw new HsocialError('USAGE', `选项 --${flagName(key)} 不适用于 ${p} ${command.key}`, { hint: help })
    }
    const standard = STANDARD_VALUES[key]
    if (!standard) continue
    if (command.extension && !describeOption(command.options[key]!).values?.some((v) => standard.includes(v))) continue
    const value = String(given[key])
    const flag = `--${flagName(key)}`
    // 两种错误的 hint 都只列本平台支持的取值，照着 hint 改不会再撞 UNSUPPORTED
    const supported = describeOption(command.options[key]!).values ?? standard
    if (!standard.includes(value)) {
      throw new HsocialError('USAGE', `${flag} 的取值不对：${value}`, { hint: `可选：${supported.join('、')}` })
    }
    if (!supported.includes(value)) {
      throw new HsocialError('UNSUPPORTED', `${p} 的 ${command.key} 不支持 ${flag} ${value}`, { hint: `可选：${supported.join('、')}` })
    }
  }

  const min = command.args.filter((a) => !a.optional).length
  if (words.length < min) {
    throw new HsocialError('USAGE', `缺少参数 <${command.args[words.length]!.name}>`, { hint: help })
  }
  if (words.length > command.args.length) {
    throw new HsocialError('USAGE', `多余的参数：${words.slice(command.args.length).join(' ')}`, {
      hint: `含空格的文本请加引号；以 - 开头的参数放在 -- 之后。${help}`,
    })
  }

  const result = z.object(command.options).safeParse(given)
  if (!result.success) {
    const issue = result.error.issues[0]!
    const key = String(issue.path[0] ?? '')
    throw new HsocialError('USAGE', `${key ? `--${flagName(key)}：` : ''}${issue.message}`, { hint: help })
  }
  const options = result.data as Options
  const args: Args = Object.fromEntries(command.args.map((a, i) => [a.name, words[i] ?? a.default]))
  const problem = command.check?.(args, options)
  if (problem) throw new HsocialError('USAGE', problem, { hint: help })
  return { args, options }
}

/** 身份：-a > _current > 游客（AGENTS 5.2）。auth 命令只解析账号名，不做登录检查。 */
export async function resolveIdentity(
  platform: Platform,
  endpoint: Endpoint,
  command: Command,
  args: Args,
  g: GlobalFlags,
  log: Logger,
  readOnly = false,
): Promise<{ account: string | null; credential: Credential }> {
  const p = platform.id
  const e = endpointFlag(endpoint)
  const ep = platform.endpoints[endpoint] as AvailableEndpoint
  const blank = () => newCredential({ platform: p, endpoint, account: GUEST, method: 'guest' })
  // 不支持游客态的端上没有 guest.json：auth 命令没有账号时用一份不落盘的空凭证（AGENTS 5.2）
  const guest = async () => (ep.guest ? ((await readCredential(p, endpoint, GUEST).catch(() => null)) ?? blank()) : blank())
  if (command.resource === 'auth') {
    // -a guest 只对 auth status 有意义；登录、登出到 guest 都不行（guest 是保留名）
    const allowGuest = command.key === 'auth status'
    const account = g.account != null ? checkAccountName(g.account, { allowGuest }) : await getCurrent(p, endpoint)
    const credential = account == null || account === GUEST ? null : await readCredential(p, endpoint, account).catch(() => null)
    return { account: account === GUEST ? null : account, credential: credential ?? (await guest()) }
  }

  if (g.account != null && g.account !== GUEST) {
    const account = checkAccountName(g.account)
    const credential = await readCredential(p, endpoint, account)
    if (!credential) {
      throw new HsocialError('AUTH_REQUIRED', `账号 ${account} 不存在`, { hint: `hsocial ${p} auth login -a ${account}${e}` })
    }
    return { account, credential }
  }
  const current = g.account == null ? await getCurrent(p, endpoint) : null
  if (current) return { account: current, credential: (await readCredential(p, endpoint, current))! }

  const login = `hsocial ${p} auth login${e}`
  if (command.auth === 'required') throw new HsocialError('AUTH_REQUIRED', `${command.key} 需要登录`, { hint: login })
  if (command.args.some((a) => a.name === 'user' && args[a.name] === 'me')) {
    throw new HsocialError('AUTH_REQUIRED', 'me 表示当前账号，需要先登录', { hint: login })
  }
  if (g.account !== GUEST && ep.login.methods.length > 0) {
    log.info(`未登录 ${p} (${endpoint})，本次以游客身份访问，结果可能不完整；很多操作需要登录。登录：${login}`)
  }
  return { account: GUEST, credential: await guest() }
}

/**
 * `--text @file`、`--cookie @file|-`：从文件或 stdin 读取。
 * `--text @file` 同时把文件的绝对路径记在 `textFile` 里，正文里的相对路径（如 Markdown 插图）按它所在目录解析。
 */
export async function readFileOptions(options: Options): Promise<void> {
  for (const key of ['text', 'cookie']) {
    const v = options[key]
    if (typeof v !== 'string') continue
    if (key === 'cookie' && v === '-') options[key] = (await readStdin(process.stdin)).trim()
    else if (v.startsWith('@')) {
      options[key] = await readFile(v.slice(1), 'utf8').catch(() => {
        throw new HsocialError('USAGE', `读取文件失败：${v.slice(1)}`)
      })
      if (key === 'text') options.textFile = resolvePath(v.slice(1))
    }
  }
}

/** 截在一页中间时的游标后缀：`<这一页的游标>#skip=N`，续翻时重取这一页、跳过已经输出的 N 条。 */
const SKIP_RE = /#skip=(\d+)$/

export function splitCursor(cursor: string | null): { cursor: string | null; skip: number } {
  const m = cursor == null ? null : SKIP_RE.exec(cursor)
  if (!m) return { cursor, skip: 0 }
  const base = cursor!.slice(0, m.index)
  return { cursor: base === '' ? null : base, skip: Number(m[1]) }
}

/** 共享分页收集器：供 CLI runPaged 与 MCP hsocial_run 共用，统一 #skip 游标、重复游标熔断、平台翻页延时与 AbortSignal 取消。 */
export async function collectPages(
  platform: Platform,
  ctx: HandlerContext,
  handler: (ctx: HandlerContext) => unknown,
  onBatch?: (items: unknown[]) => void,
  bounds?: { maxPages: number; maxItems: number },
): Promise<{ items: unknown[]; page: Page }> {
  const { limit, all } = ctx.options as { limit?: number; all?: boolean }
  const target = limit ?? (all ? Infinity : null)
  const collected: unknown[] = []
  let count = 0
  let { cursor, skip } = splitCursor(ctx.cursor)
  let page: Page = { cursor: null, has_more: false }
  const seen = new Set<string | null>([cursor])
  const cap = Math.min(target ?? Infinity, bounds?.maxItems ?? Infinity)
  let emptyPages = 0
  for (let pageIndex = 0; pageIndex < (bounds?.maxPages ?? Infinity); pageIndex++) {
    if (ctx.signal.aborted) break
    const result = (await withHttpSignal(ctx.signal, () => handler({ ...ctx, cursor }))) as { data: unknown[]; page: Page }
    let items = result.data.slice(skip)
    const offset = skip
    skip = 0
    page = result.page
    if (count + items.length > cap) {
      // --limit 截在一页中间：游标指回这一页，续翻时跳过已经输出的，剩下的不丢
      const take = cap - count
      items = items.slice(0, take)
      page = { cursor: `${cursor ?? ''}#skip=${offset + take}`, has_more: true }
    }
    count += items.length
    if (onBatch) onBatch(items)
    else collected.push(...items)
    if (ctx.signal.aborted || target == null || count >= cap || !page.has_more || page.cursor == null) break
    emptyPages = items.length ? 0 : emptyPages + 1
    if (seen.has(page.cursor) || emptyPages >= 3) {
      ctx.log.warn('分页游标重复或连续空页，停止翻页')
      page = { ...page, has_more: false }
      break
    }
    cursor = page.cursor
    seen.add(cursor)
    if (pageIndex + 1 >= (bounds?.maxPages ?? Infinity)) break
    ctx.log.debug(`翻页：已取 ${count} 条`)
    await rand.sleep(platform.pageInterval, ctx.signal)
  }
  return { items: collected, page }
}

/** 分页：默认一页；--limit N 翻到取满 N 条；--all 翻到没有更多。jsonl 时边翻边输出。 */
async function runPaged(platform: Platform, ctx: HandlerContext, handler: (ctx: HandlerContext) => unknown, out: Output) {
  const { items, page } = await collectPages(platform, ctx, handler, out.format === 'jsonl' ? (batch) => batch.forEach((v) => out.item(v)) : undefined)
  out.result(items, { page, streamed: out.format === 'jsonl' })
}

/** 长连接：逐条输出 jsonl，直到 Ctrl-C 或 --duration 到期（退出码 0）。 */
async function runStream(ctx: HandlerContext, iterable: AsyncIterable<unknown>, controller: AbortController, out: Output) {
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  const duration = ctx.options.duration as string | undefined
  const timer = duration ? setTimeout(stop, parseDuration(duration)) : null
  const aborted = new Promise<null>((resolve) => controller.signal.addEventListener('abort', () => resolve(null), { once: true }))
  const it = iterable[Symbol.asyncIterator]()
  try {
    for (;;) {
      const next = await Promise.race([it.next(), aborted])
      if (next == null || next.done) break
      out.item(next.value)
    }
  } finally {
    if (timer) clearTimeout(timer)
    process.off('SIGINT', stop)
    controller.abort()
    // 生成器可能正卡在 await 上，return() 要等它恢复才会完成；不等它，免得进程挂住
    void Promise.resolve(it.return?.()).catch(() => {})
  }
  out.result(undefined, { streamed: true })
}
