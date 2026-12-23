import { resolveNetwork } from '../core/config.js'
import { guardHandler } from '../core/guard.js'
import { HsocialError } from '../core/errors.js'
import type { Logger } from '../core/log.js'
import type { Command, Endpoint, HandlerContext, Platform } from '../core/registry.js'
import type { GlobalFlags } from './argv.js'
import { checkAutoBind, createHandlerContext, credentialSnapshot, persistCredential, readFileOptions, resolveIdentity, settle, validate } from './dispatch.js'

// 进程内运行一条平台命令（AGENTS 4.13）。给终端界面用：不解析 argv、不写信封、不碰 stdout。
//
// 校验、身份解析、凭证落盘这些规则都在 dispatch.ts 里，这里只是按 runPlatform 的顺序把它们串起来。
// CLI 独有的几步不在这里：帮助、端为 planned 的判断、--dry-run、危险操作确认（界面不运行需要确认的命令）、从 stdin 读选项。
//
// dispatch.ts 的 runPlatform 新增一步检查或加工时，在这里补上同一步；tests/exec.test.ts 检查两边结果一致。

export interface Invocation {
  platform: Platform
  /** 目前界面只用 web 端。 */
  endpoint?: Endpoint
  command: Command
  /** 位置参数，按命令声明的顺序。 */
  words: string[]
  /** 选项，键为 camelCase（与 argv 解析后的形状相同）。 */
  given: Record<string, unknown>
  /** 相当于 `-a <账号>`；不给时取当前账号。 */
  account?: string
  /** 为 true 时仅校验与身份解析，不展开 @file 文件内容、不加载 handler。 */
  dryRun?: boolean
  /** 是否允许展开 @file / 本地敏感凭证文件路径选项（MCP 模式强制设为 false）。 */
  allowFileOptions?: boolean
  log: Logger
  signal: AbortSignal
  readOnly?: boolean
}

export interface Prepared {
  command: Command
  ctx: HandlerContext
  handler: (ctx: HandlerContext) => unknown
  /** 使用的账号名：游客为 `guest`，auth 命令没有账号时为 null。 */
  account: string | null
  /** 命令结束时调用：把请求中更新过的凭证落盘。 */
  finish(): Promise<void>
}

/** 运行前的准备，顺序与 runPlatform 一致：校验 → 身份 → 读文件选项 → 网络配置 → handler 与上下文 → 凭证快照。 */
export async function prepare(inv: Invocation): Promise<Prepared> {
  const { platform, command, log } = inv
  const endpoint = inv.endpoint ?? 'web'
  const ep = platform.endpoints[endpoint]
  if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 的 ${endpoint} 端尚未实现`, { detail: { endpoint, status: 'planned' } })

  const { args, options } = validate(platform, command, inv.words, inv.given)
  if (command.status === 'planned') {
    throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} (${endpoint}) 的 ${command.key} 尚未实现`, { detail: { coverage: command.coverage } })
  }
  const g: GlobalFlags = inv.account == null ? {} : { account: inv.account }
  if (command.key === 'auth login') checkAutoBind(platform, endpoint, options, g)
  const identity = await resolveIdentity(platform, endpoint, command, args, g, log, inv.dryRun || inv.readOnly)
  // 进程内调用方（如 MCP stdio）独占 stdin，严禁任何从 stdin 读取凭证或交互输入的选项
  if (options.cookie === '-') {
    throw new HsocialError('USAGE', '这里不能从 stdin 读取 cookie（--cookie -）', { hint: '请使用 browser_launch + browser_capture_session，或在终端 CLI 中执行' })
  }
  if (options.passwordStdin || options.tokenStdin || options.apiKeyStdin) {
    throw new HsocialError('USAGE', '进程内/MCP 模式禁止从 stdin 读取密码、Token 或 API Key', { hint: '请在终端 CLI 执行交互式登录，或使用 browser_capture_session' })
  }
  if (inv.allowFileOptions === false) {
    for (const key of ['text', 'cookie']) {
      if (typeof options[key] === 'string' && (options[key] as string).startsWith('@')) {
        throw new HsocialError('USAGE', `MCP 模式禁止通过 @文件 路径读取本地文件（选项 ${key}）`, {
          hint: '请直接传入文本内容，或使用 browser_capture_session 自动采集凭证',
        })
      }
    }
    for (const key of ['apiKeyFile', 'tokenFile']) {
      if (options[key]) {
        throw new HsocialError('USAGE', `MCP 模式禁止通过本地文件路径读取敏感凭证（选项 ${key}）`, {
          hint: '请在终端 CLI 手动执行登录',
        })
      }
    }
  }
  if (!inv.dryRun) await readFileOptions(options)
  const network = await resolveNetwork(platform.id, undefined, identity.account ?? g.account ?? (command.key === 'auth login' && !options.autoBind ? 'default' : null))
  const handler = inv.dryRun ? async () => null : guardHandler(await command.handler!(), command.stream)
  const snapshot = inv.dryRun || inv.readOnly ? null : credentialSnapshot(identity.credential, ep, command)
  const ctx = createHandlerContext({ platform, endpoint, command, args, options, identity, network, log, raw: false, signal: inv.signal, snapshot, readOnly: inv.readOnly })
  return { command, ctx, handler, account: identity.account, finish: () => persistCredential(ctx.credential, snapshot, log) }
}

/** 运行一条一次返回结果的命令（不是长连接）。分页命令返回 handler 的 `{ data, page }`，翻页由调用方按 page.cursor 继续。 */
export async function invoke(inv: Invocation): Promise<{ data: unknown; account: string | null }> {
  const run = await prepare(inv)
  try {
    const data = settle(run.command, run.ctx, await withHttpSignal(run.ctx.signal, () => run.handler(run.ctx)))
    return { data, account: run.account }
  } finally {
    await run.finish()
  }
}

export { collectPages, splitCursor } from './dispatch.js'
import { withHttpSignal } from '../core/http.js'
