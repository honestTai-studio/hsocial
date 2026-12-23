import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { capturePlatformSession } from '../browser/capture.js'
import { BrowserManager, findSystemChrome, validateCdpUrl } from '../browser/manager.js'
import { allAccounts } from '../cli/commands/auth.js'
import { config as runConfigCommand } from '../cli/commands/config.js'
import { doctor as runDoctorChecks } from '../cli/commands/doctor.js'
import { platformInfo } from '../cli/commands/platforms.js'
import { collectPages, invoke, prepare } from '../cli/exec.js'
import { parseFields, project } from '../cli/output.js'
import { listAccounts } from '../core/auth-store.js'
import { inspectAuthHealth } from '../core/health.js'
import { CooldownError, RECOVERY_HINT } from '../core/guard.js'
import { HsocialError, toHsocialError } from '../core/errors.js'
import { withHttpSignal } from '../core/http.js'
import { createLogger, redact } from '../core/log.js'
import { parseKey } from '../core/config.js'
import { packageJson } from '../core/paths.js'
import type { Endpoint, Page } from '../core/registry.js'
import { RAW } from '../core/schemas.js'
import { READ_ACTIONS } from '../core/vocab.js'
import { findPlatform, PLATFORMS, syncInstalledPlatformPlugins } from '../platforms/index.js'

/**
 * 统一 hsocial 开源 MCP 服务（纯 stdio）：
 * - 全平台统一工具（platforms / run / auth_list / auth_health / auth_status / auth_use / auth_logout / config / doctor）
 * - 内置 Chrome CDP 浏览器操控与通用登录态采集工具（默认回环限定、禁止任意落盘与默认 JS 求值）
 * - 支持热加载通过官方市场安装到 ~/.hsocial/plugins/ 的扩展平台
 */

export interface HsocialMcpDeps {
  browser?: BrowserManager
}

const DRY_RUN_REDACTED_KEYS = /cookie|token|password|secret|key|ticket|auth|cert|sign/i

function unwrapRaw(value: unknown, raw: boolean): unknown {
  if (!raw || value == null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => unwrapRaw(v, raw))
  return RAW in value ? (value as Record<symbol, unknown>)[RAW] : value
}

function shapeOutput(value: unknown, raw: boolean, fields: ReturnType<typeof parseFields> | null): unknown {
  const unwrapped = unwrapRaw(value, raw)
  if (!fields) return unwrapped
  return project(unwrapped, fields)
}

function summarizeDryRunOptions(options: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(options)) {
    if (DRY_RUN_REDACTED_KEYS.test(k)) {
      out[k] = v != null ? '<provided>' : null
    } else {
      out[k] = redact(v)
    }
  }
  return out
}

function jsonText(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  }
}

function toolError(err: unknown) {
  const e = toHsocialError(err)
  const remoteFailure = ['UPSTREAM', 'NETWORK', 'AUTH_EXPIRED', 'RISK_CONTROL', 'ERROR'].includes(e.code)
  const safe = remoteFailure ? {
    code: e.code, message: `工具调用失败（${e.code}）`,
    ...(e.code === 'RISK_CONTROL' && { hint: RECOVERY_HINT }),
    ...(e instanceof CooldownError && { detail: e.detail }),
  } : redact(e.toJSON())
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ ok: false, error: safe }, null, 2),
      },
    ],
  }
}

async function runTool(fn: () => Promise<unknown>) {
  try {
    return jsonText(await fn())
  } catch (err) {
    return toolError(err)
  }
}

function combineSignals(parent?: AbortSignal, extra?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  const sources = [parent, extra].filter((s): s is AbortSignal => Boolean(s))
  if (sources.some((source) => source.aborted)) {
    controller.abort()
    return { signal: controller.signal, cleanup: () => {} }
  }
  for (const s of sources) {
    s.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const s of sources) s.removeEventListener('abort', onAbort)
    },
  }
}

export function createHsocialMcpServer(deps: HsocialMcpDeps = {}) {
  const pkg = packageJson()
  const browser = deps.browser ?? new BrowserManager()
  const log = createLogger({ quiet: true })

  const server = new McpServer(
    { name: 'hsocial', version: pkg.version },
    {
      capabilities: { tools: {} },
      instructions: [
        'hsocial 开源 MCP 提供两大能力：',
        '1) 统一平台能力（hsocial_platforms / hsocial_run / hsocial_auth_* / hsocial_config / hsocial_doctor），纯开源核心不包含内置社交平台，自动热加载从官方市场安装到 ~/.hsocial/plugins/ 的外部插件；',
        '2) 内置 Google Chrome CDP 操控工具（browser_*），可启动持久化 Chrome、浏览交互页面并校验入库登录态到 ~/.hsocial/。',
        '规则：遇到未登录或人机验证时，请使用 browser_launch 打开可见 Chrome 让用户人工完成登录或验证；所有写入、删除、切号与配置修改必须先向用户确认再携带 confirm=true。',
      ].join('\n'),
    },
  )

  // ================================================================ 1. 全平台统一工具（9 个）

  server.registerTool(
    'hsocial_platforms',
    {
      description: '列出所有已加载的平台插件，或查询指定平台的全部已实现命令、参数、选项与登录方式。动手调用 hsocial_run 前先用本工具确认命令与参数。',
      inputSchema: {
        platform: z.string().optional().describe('可选：已安装平台插件的 id 或别名；省略时返回全部已加载平台概览'),
        only_implemented: z.boolean().optional().default(true).describe('查询单平台时是否仅返回已实现命令（默认 true）'),
      },
    },
    async ({ platform, only_implemented }) =>
      runTool(async () => {
        if (!platform) {
          return {
            count: PLATFORMS.length,
            platforms: PLATFORMS.map((p) => {
              const ep = p.endpoints[p.defaultEndpoint]
              const implemented = ep === 'planned' ? 0 : [...ep.commands.values()].filter((c) => c.status === 'implemented').length
              return {
                id: p.id,
                name: p.name,
                aliases: p.aliases,
                item: p.item,
                default_endpoint: p.defaultEndpoint,
                login: ep === 'planned' ? null : ep.login,
                implemented_commands: implemented,
              }
            }),
          }
        }
        const found = findPlatform(platform)
        if (!found) throw new HsocialError('USAGE', `未知平台：${platform}`)
        const info = platformInfo(found)
        const commands = (only_implemented ? info.commands.filter((c) => c.status === 'implemented') : info.commands).map((c) => {
          const ep = found.endpoints[c.endpoint]
          const spec = ep !== 'planned' ? ep.commands.get(`${c.resource} ${c.action}`) : undefined
          return {
            ...c,
            summary: spec?.summary ?? '',
            args: spec?.args.map((a) => ({ name: a.name, optional: Boolean(a.optional), summary: a.summary })) ?? [],
            options: spec ? Object.keys(spec.options) : [],
            paged: Boolean(spec?.paged),
            stream: Boolean(spec?.stream),
          }
        })
        return { ...info, commands }
      }),
  )

  server.registerTool(
    'hsocial_run',
    {
      description:
        '执行任意已安装平台插件的 hsocial 命令（hsocial <platform> <resource> <action>）。支持分页读取、媒体下载、评论与流式事件监听。写操作、账号变更与危险操作默认受保护，必须显式传 confirm=true（或先 dry_run=true 预览）。',
      inputSchema: {
        platform: z.string().describe('已安装平台插件的 id 或别名'),
        resource: z.string().describe('资源名（如 item、user、comment、feed、msg、live 等）'),
        action: z.string().describe('动作名（如 search、get、list、download、publish、add、send、categories 等）'),
        args: z.array(z.string()).optional().default([]).describe('位置参数数组，按命令定义顺序传入'),
        options: z.record(z.string(), z.unknown()).optional().default({}).describe('命令选项对象（键使用 camelCase，如 sort、type、image、section 等）'),
        account: z.string().optional().describe('账号名（省略时使用该平台当前默认账号）'),
        endpoint: z.enum(['web', 'app', 'pc']).optional().describe('端类型（省略时使用平台默认端）'),
        limit: z.number().int().positive().max(200).optional().describe('分页命令最大抓取条数（自动翻页）'),
        cursor: z.string().optional().describe('从上次返回的 page.cursor 继续翻页'),
        raw: z.boolean().optional().default(false).describe('是否返回平台原始对象'),
        fields: z.string().optional().describe('逗号分隔的字段裁剪路径，如 id,title,author.name'),
        duration_seconds: z.number().int().positive().max(60).optional().default(10).describe('流式监听命令（listen）采集时长（秒，最大 60）'),
        max_events: z.number().int().positive().max(200).optional().default(50).describe('流式监听命令最大返回事件条数'),
        dry_run: z.boolean().optional().default(false).describe('仅校验参数与本地登录态，不读本地文件、不发远程请求'),
        confirm: z.boolean().optional().default(false).describe('执行写操作、账号变更或危险操作时必须显式设为 true'),
      },
    },
    async (input, extra) =>
      runTool(async () => {
        // 1. 先预解析输出裁剪字段，避免副作用已提交后才因非法 fields 报错
        const parsedFields = input.fields ? parseFields(input.fields) : null

        const platform = findPlatform(input.platform)
        if (!platform) throw new HsocialError('USAGE', `未知平台：${input.platform}`)
        const endpoint: Endpoint = input.endpoint ?? platform.defaultEndpoint
        const ep = platform.endpoints[endpoint]
        if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 的 ${endpoint} 端尚未实现`)
        const key = `${input.resource} ${input.action}`
        const command = ep.commands.get(key)
        if (!command) throw new HsocialError('UNSUPPORTED', `${platform.id} (${endpoint}) 不支持 ${key}`, { hint: '先调用 hsocial_platforms 查看该平台支持的命令' })
        if (command.status === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} (${endpoint}) 的 ${key} 尚未实现`)

        // MCP 独占 JSON-RPC stdin 且不经聊天文本传递明文凭证，禁止经 hsocial_run 触发交互式 auth login
        if (key === 'auth login') {
          throw new HsocialError('USAGE', 'MCP 模式禁止通过 hsocial_run 执行 auth login（避免争用 stdin 或在上下文暴露明文凭证）', {
            hint: '请使用 browser_launch + browser_capture_session 在可见 Chrome 中完成登录采集，或在终端直接运行 hsocial <platform> auth login',
          })
        }

        const given: Record<string, unknown> = { ...(input.options ?? {}) }
        if (input.cursor !== undefined) given.cursor = input.cursor
        if (input.limit !== undefined) given.limit = input.limit
        if (command.paged && typeof given.limit === 'number' && given.limit > 200) {
          throw new HsocialError('USAGE', 'MCP 分页最多返回 200 条')
        }
        if (command.paged && given.all === true && given.limit === undefined) {
          // 避免 MCP 工具调用因 --all 无界翻页耗尽上下文与内存
          given.limit = 200
          delete given.all
        }

        const isReadOnlyAuth = command.resource === 'auth' && (command.action === 'status' || command.action === 'list')
        const isWrite = !isReadOnlyAuth && !READ_ACTIONS.has(command.action) && !command.stream
        const needsConfirm = isWrite || command.confirm === true || (typeof command.confirm === 'function' && command.confirm(given))

        if (input.dry_run) {
          const run = await prepare({
            platform,
            endpoint,
            command,
            words: input.args ?? [],
            given,
            account: input.account,
            dryRun: true,
            allowFileOptions: false,
            log,
            signal: extra.signal,
          })
          return {
            ok: true,
            status: 'dry_run',
            platform: platform.id,
            endpoint,
            command: key,
            account: run.account,
            needs_confirm: needsConfirm,
            args: run.ctx.args,
            options: summarizeDryRunOptions(run.ctx.options),
          }
        }

        if (needsConfirm && !input.confirm) {
          throw new HsocialError(
            'CONFIRM_REQUIRED',
            `命令 "${platform.id} ${key}" 属于写操作、账号变更或危险操作，已拦截。请先向用户确认目标与内容，获得同意后携带 confirm=true 重新调用。`,
            { detail: { platform: platform.id, endpoint, command: key } },
          )
        }

        if (command.stream) {
          const timeoutController = new AbortController()
          const combined = combineSignals(extra.signal, timeoutController.signal)
          const timer = setTimeout(() => timeoutController.abort(), (input.duration_seconds ?? 10) * 1000)
          let run: Awaited<ReturnType<typeof prepare>> | null = null
          const events: unknown[] = []
          try {
            run = await prepare({
              platform,
              endpoint,
              command,
              words: input.args ?? [],
              given,
              account: input.account,
              allowFileOptions: false,
              log,
              signal: combined.signal,
            })
            await withHttpSignal(combined.signal, async () => {
              const iterable = run!.handler(run!.ctx) as AsyncIterable<unknown>
              for await (const ev of iterable) {
                events.push(shapeOutput(ev, Boolean(input.raw), parsedFields))
                if (events.length >= (input.max_events ?? 50) || combined.signal.aborted) {
                  timeoutController.abort()
                  break
                }
              }
            })
          } catch (error) {
            if (!timeoutController.signal.aborted) throw error
          } finally {
            clearTimeout(timer)
            combined.cleanup()
            if (run) await run.finish()
          }
          return { ok: true, platform: platform.id, endpoint, command: key, account: run?.account ?? null, count: events.length, data: events }
        }

        // 分页命令复用 CLI 共享 collectPages：固定单次解析的账号、完整 #skip 游标、重复游标熔断与平台延时
        if (command.paged) {
          const run = await prepare({
            platform,
            endpoint,
            command,
            words: input.args ?? [],
            given,
            account: input.account,
            allowFileOptions: false,
            log,
            signal: extra.signal,
          })
          try {
            const { items, page } = await collectPages(platform, run.ctx, run.handler, undefined, { maxPages: 50, maxItems: 200 })
            return {
              ok: true,
              platform: platform.id,
              endpoint,
              command: key,
              account: run.account,
              data: shapeOutput(items, Boolean(input.raw), parsedFields),
              page,
            }
          } finally {
            await run.finish()
          }
        }

        const res = await invoke({
          platform,
          endpoint,
          command,
          words: input.args ?? [],
          given,
          account: input.account,
          allowFileOptions: false,
          log,
          signal: extra.signal,
        })
        return {
          ok: true,
          platform: platform.id,
          endpoint,
          command: key,
          account: res.account,
          data: shapeOutput(res.data, Boolean(input.raw), parsedFields),
        }
      }),
  )

  server.registerTool(
    'hsocial_auth_list',
    {
      description: '列出所有平台或指定平台本地保存的账号与当前活跃账号。',
      inputSchema: {
        platform: z.string().optional().describe('可选平台 id 或别名；省略时返回全部平台账号'),
      },
    },
    async ({ platform }) =>
      runTool(async () => {
        if (!platform) return { accounts: await allAccounts() }
        const found = findPlatform(platform)
        if (!found) throw new HsocialError('USAGE', `未知平台：${platform}`)
        return { platform: found.id, endpoint: found.defaultEndpoint, accounts: await listAccounts(found.id, found.defaultEndpoint) }
      }),
  )

  server.registerTool(
    'hsocial_auth_health',
    {
      description: '只读检查账号健康、关键 Cookie 是否齐全、有效期和冷却状态。默认离线。',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: {
        platform: z.string().optional(),
        account: z.string().optional(),
        verify_online: z.boolean().optional().default(false),
      },
    },
    async ({ platform, account, verify_online }) =>
      runTool(() => inspectAuthHealth({ platform, account, verifyOnline: verify_online })),
  )

  server.registerTool(
    'hsocial_auth_status',
    {
      description: '在线校验指定平台与账号的登录态是否有效。无效时可使用 browser_launch + browser_capture_session 刷新登录态。',
      inputSchema: {
        platform: z.string().describe('平台 id 或别名'),
        account: z.string().optional().describe('账号名，省略时校验当前账号'),
      },
    },
    async ({ platform: pName, account }, extra) =>
      runTool(async () => {
        const platform = findPlatform(pName)
        if (!platform) throw new HsocialError('USAGE', `未知平台：${pName}`)
        const ep = platform.endpoints[platform.defaultEndpoint]
        if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
        const cmd = ep.commands.get('auth status')
        if (!cmd?.handler) return { platform: platform.id, logged_in: true, note: '该平台无需登录' }
        const res = await invoke({
          platform,
          endpoint: platform.defaultEndpoint,
          command: cmd,
          words: [],
          given: {},
          account,
          allowFileOptions: false,
          log,
          signal: extra.signal,
        })
        return { platform: platform.id, account: res.account, status: res.data }
      }),
  )

  server.registerTool(
    'hsocial_auth_use',
    {
      description: '切换指定平台的当前活跃账号（会修改本地 _current 指针，需显式 confirm=true）。',
      inputSchema: {
        platform: z.string().describe('平台 id 或别名'),
        account: z.string().describe('目标账号名'),
        confirm: z.boolean().optional().default(false).describe('切换当前活跃账号必须显式设为 true'),
      },
    },
    async ({ platform: pName, account, confirm }, extra) =>
      runTool(async () => {
        if (!confirm) {
          throw new HsocialError('CONFIRM_REQUIRED', `切换 ${pName} 当前活跃账号为 "${account}" 需显式确认（confirm=true）`)
        }
        const platform = findPlatform(pName)
        if (!platform) throw new HsocialError('USAGE', `未知平台：${pName}`)
        const ep = platform.endpoints[platform.defaultEndpoint]
        if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
        const cmd = ep.commands.get('auth use')!
        const res = await invoke({
          platform,
          endpoint: platform.defaultEndpoint,
          command: cmd,
          words: [account],
          given: {},
          allowFileOptions: false,
          log,
          signal: extra.signal,
        })
        return { platform: platform.id, current: res.data }
      }),
  )

  server.registerTool(
    'hsocial_auth_logout',
    {
      description: '登出并删除本地保存的指定平台账号凭证（高危操作，必须显式 confirm=true）。',
      inputSchema: {
        platform: z.string().describe('平台 id 或别名'),
        account: z.string().optional().describe('要登出的账号名（省略时作用于当前默认账号）'),
        confirm: z.boolean().optional().default(false).describe('删除本地凭证必须显式设为 true'),
      },
    },
    async ({ platform: pName, account, confirm }, extra) =>
      runTool(async () => {
        if (!confirm) {
          throw new HsocialError('CONFIRM_REQUIRED', `登出并删除 ${pName}${account ? ` (${account})` : ''} 凭证属于危险操作，需显式确认（confirm=true）`)
        }
        const platform = findPlatform(pName)
        if (!platform) throw new HsocialError('USAGE', `未知平台：${pName}`)
        const ep = platform.endpoints[platform.defaultEndpoint]
        if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
        const cmd = ep.commands.get('auth logout')!
        const res = await invoke({
          platform,
          endpoint: platform.defaultEndpoint,
          command: cmd,
          words: [],
          given: {},
          account,
          allowFileOptions: false,
          log,
          signal: extra.signal,
        })
        return { platform: platform.id, account: res.account, data: res.data }
      }),
  )

  server.registerTool(
    'hsocial_config',
    {
      description: '读取或修改 hsocial 本机配置（~/.hsocial/config.toml）。list/get 只读（自动对代理账密脱敏）；set/unset 需显式 confirm=true。',
      inputSchema: {
        action: z.enum(['list', 'get', 'set', 'unset']).default('list').describe('操作类型'),
        key: z.string().optional().describe('配置键（如 proxy、timeout、x.proxy）'),
        value: z.string().optional().describe('配置值（仅 action=set 时必需）'),
        confirm: z.boolean().optional().default(false).describe('修改或删除配置（set / unset）时必须显式设为 true'),
      },
    },
    async ({ action, key, value, confirm }) =>
      runTool(async () => {
        if (action === 'set' || action === 'unset') {
          const path = parseKey(key ?? '', (name) => findPlatform(name)?.id)
          if (path.join('.') !== 'timeout') {
            throw new HsocialError('UNSUPPORTED', '浏览器路径与代理配置仅允许由宿主在终端修改')
          }
          if (!confirm) throw new HsocialError('CONFIRM_REQUIRED', '修改配置需要显式确认（confirm=true）')
        }
        const words = action === 'list' ? [] : action === 'set' ? [key ?? '', value ?? ''] : [key ?? '']
        const res = await runConfigCommand(action, words)
        return { action, data: redact(res) }
      }),
  )

  server.registerTool(
    'hsocial_doctor',
    {
      description: '只读诊断 hsocial 运行环境（Node 版本、数据目录权限、签名 vm、wreq-js、canvas、onnx、模型包及本机 Chrome 可用性）。',
      inputSchema: {},
    },
    async () =>
      runTool(async () => {
        const checks = await runDoctorChecks({ readOnly: true })
        let chromeReady = false
        let chromeMessage = ''
        try {
          findSystemChrome()
          chromeReady = true
          chromeMessage = '本机已检测到可用的 Google Chrome / Chromium（支持 browser_launch）'
        } catch (err) {
          chromeReady = false
          chromeMessage = (err as Error).message
        }
        return {
          ok: checks.every((c) => c.ok),
          checks,
          mcp_runtime: {
            stdio: true,
            browser_eval_enabled: process.env.HSOCIAL_ALLOW_BROWSER_EVAL === '1',
            remote_cdp_enabled: process.env.HSOCIAL_ALLOW_REMOTE_CDP === '1',
            managed_chrome_ready: chromeReady,
            managed_chrome_note: chromeMessage,
          },
        }
      }),
  )

  // ================================================================ 2. 内置 Google Chrome CDP 控制与采集工具（17 个）

  server.registerTool(
    'browser_launch',
    {
      description:
        '启动本机 Google Chrome（由宿主查找受信任 Chrome，独立持久化 Profile，登录态自动保留），供 Agent 操作网页或引导用户登录并采集 Cookie/设备指纹。',
      inputSchema: {
        session_id: z.string().optional().describe('会话标识，默认与 profile 同名或 default'),
        profile: z.string().optional().describe('持久化 Profile 名称（存放于 ~/.hsocial/browser-profiles/<profile>），不同账号可使用不同 profile 隔离'),
        url: z.string().optional().describe('启动后经 CDP 导航打开的初始 http(s) URL'),
        headless: z.boolean().optional().default(false).describe('是否无头模式（需要用户扫码或验证时必须保持 false）'),
        user_agent: z.string().optional().describe('可选自定义 User-Agent'),
      },
    },
    async (args) =>
      runTool(() =>
        browser.launch({
          sessionId: args.session_id,
          profile: args.profile,
          url: args.url,
          proxy: process.env.HSOCIAL_BROWSER_PROXY ?? null,
          headless: args.headless,
          userAgent: args.user_agent,
        }),
      ),
  )

  server.registerTool(
    'browser_connect',
    {
      description: '连接本机已开启远程调试的 Google Chrome：支持 auto_connect=true（自动直连 Chrome 144+ 开启 chrome://inspect/#remote-debugging 的桌面 Chrome 复用现有登录态），或手动传入 cdp_url（需宿主在 HSOCIAL_CDP_URLS 中登记）。',
      inputSchema: {
        auto_connect: z.boolean().optional().describe('为 true 时自动读取本机 Chrome DevToolsActivePort 直连桌面 Chrome（会新建独立空白标签页，不打扰原有页面）'),
        channel: z.enum(['stable', 'canary', 'beta', 'dev', 'chromium', 'edge']).optional().describe('auto_connect 时指定浏览器通道，默认自动依次查找'),
        cdp_url: z.string().optional().describe('手动指定本机回环 CDP 地址（如 http://127.0.0.1:9222），与 auto_connect 二选一'),
        session_id: z.string().optional().describe('会话标识，默认 connected'),
      },
    },
    async ({ auto_connect, channel, cdp_url, session_id }) => runTool(() => {
      if (auto_connect) {
        if (cdp_url) throw new HsocialError('USAGE', 'auto_connect 与 cdp_url 不能同时传入')
        return browser.connect({ autoConnect: true, channel, sessionId: session_id })
      }
      if (!cdp_url) throw new HsocialError('USAGE', '请传入 auto_connect=true 或 cdp_url')
      const target = validateCdpUrl(cdp_url).href
      const allowed = (process.env.HSOCIAL_CDP_URLS ?? '').split(',').some((item) => {
        try {
          return validateCdpUrl(item).href === target
        } catch {
          return false
        }
      })
      if (!allowed) throw new HsocialError('USAGE', '请由宿主在 HSOCIAL_CDP_URLS 中登记授权的 CDP 地址')
      return browser.connect({ cdpUrl: target, sessionId: session_id })
    }),
  )

  server.registerTool(
    'browser_list_sessions',
    {
      description: '列出当前所有活跃的 Chrome 会话；指定 session_id 时同时列出该会话下的所有标签页（URL 已自动脱敏）。',
      inputSchema: {
        session_id: z.string().optional().describe('可选会话 ID，传入时额外返回标签页列表'),
      },
    },
    async ({ session_id }) =>
      runTool(async () => ({
        sessions: browser.listSessions(),
        ...(session_id ? { pages: (await browser.listPages(session_id)).map((page) => ({
          ...page,
          title: process.env.HSOCIAL_ALLOW_BROWSER_CONTENT === '1' ? page.title : null,
        })) } : {}),
      })),
  )

  server.registerTool(
    'browser_new_page',
    {
      description: '在指定 Chrome 会话中新建标签页并切换为当前活跃页（仅允许 http / https / about:blank）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        url: z.string().optional().default('about:blank').describe('打开的 URL'),
      },
    },
    async ({ session_id, url }) => runTool(() => browser.newPage(session_id, url)),
  )

  server.registerTool(
    'browser_select_page',
    {
      description: '将指定 target_id 的标签页切换为当前活跃控制目标（自动解绑旧标签页监听与会话）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        target_id: z.string().describe('来自 browser_list_sessions 的 target_id'),
      },
    },
    async ({ session_id, target_id }) => runTool(() => browser.selectPage(session_id, target_id)),
  )

  server.registerTool(
    'browser_navigate',
    {
      description: '在 Chrome 当前标签页打开指定 http(s) URL 并等待页面就绪。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        url: z.string().describe('目标网页绝对 http(s) URL'),
        wait_ms: z.number().int().min(0).max(10_000).optional().default(1500).describe('就绪后额外等待毫秒数'),
      },
    },
    async ({ session_id, url, wait_ms }) => runTool(async () => {
      const page = await browser.navigate(session_id, url, wait_ms)
      return { ...page, title: process.env.HSOCIAL_ALLOW_BROWSER_CONTENT === '1' ? page.title : null }
    }),
  )

  server.registerTool(
    'browser_snapshot',
    {
      description: '获取 Chrome 当前页面的结构化快照：脱敏 URL、标题、正文文本摘要及可交互元素列表（严禁读取输入框/密码框原值）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        max_text_chars: z.number().int().min(500).max(20_000).optional().default(4000).describe('正文最大字符数'),
        max_elements: z.number().int().min(10).max(200).optional().default(80).describe('最多返回的可交互元素数量'),
      },
    },
    async ({ session_id, max_text_chars, max_elements }) =>
      runTool(() => {
        if (process.env.HSOCIAL_ALLOW_BROWSER_CONTENT !== '1') throw new HsocialError('UNSUPPORTED', '页面内容输出需宿主授权 HSOCIAL_ALLOW_BROWSER_CONTENT=1')
        return browser.snapshot(session_id, { maxTextChars: max_text_chars, maxElements: max_elements })
      }),
  )

  server.registerTool(
    'browser_click',
    {
      description: '在 Chrome 当前页面点击指定元素（优先传来自 browser_snapshot 的 index，也支持 CSS selector 或按钮文字 text）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        index: z.number().int().nonnegative().optional().describe('browser_snapshot 返回的元素 index'),
        selector: z.string().optional().describe('CSS 选择器'),
        text: z.string().optional().describe('元素可见文本'),
      },
    },
    async ({ session_id, index, selector, text }) => runTool(async () => {
      const clicked = await browser.click(session_id, { index, selector, text })
      return { ...clicked, text: process.env.HSOCIAL_ALLOW_BROWSER_CONTENT === '1' ? clicked.text : null }
    }),
  )

  server.registerTool(
    'browser_type',
    {
      description: '在 Chrome 页面输入框中键入文本（支持先清空和输入后按回车提交）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        index: z.number().int().nonnegative().optional().describe('browser_snapshot 返回的元素 index'),
        selector: z.string().optional().describe('输入框 CSS 选择器'),
        text: z.string().describe('要输入的文本内容'),
        clear: z.boolean().optional().default(false).describe('输入前是否先清空'),
        submit: z.boolean().optional().default(false).describe('输入后是否按 Enter 提交'),
      },
    },
    async ({ session_id, index, selector, text, clear, submit }) =>
      runTool(() => browser.type(session_id, { index, selector, text, clear, submit })),
  )

  server.registerTool(
    'browser_press_key',
    {
      description: '向 Chrome 当前页面发送按键事件（如 Enter、Escape、Tab、ArrowDown）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        key: z.string().describe('按键名'),
      },
    },
    async ({ session_id, key }) => runTool(() => browser.pressKey(session_id, key)),
  )

  server.registerTool(
    'browser_wait',
    {
      description: '等待页面出现指定的 CSS 选择器或文本。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        selector: z.string().optional().describe('等待出现的 CSS 选择器'),
        text: z.string().optional().describe('等待出现的页面文字'),
        timeout_ms: z.number().int().min(500).max(60_000).optional().default(10_000).describe('最长等待毫秒数'),
      },
    },
    async ({ session_id, selector, text, timeout_ms }) =>
      runTool(() => browser.waitFor(session_id, { selector, text, timeoutMs: timeout_ms })),
  )

  server.registerTool(
    'browser_screenshot',
    {
      description: '对 Chrome 当前页面截图并以 PNG 返回。默认不落盘；如指定 save_path，仅接受纯 .png 文件名并排他写入 ~/.hsocial/cache/screenshots/（不覆盖已有文件）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        full_page: z.boolean().optional().default(false).describe('是否截取整页'),
        save_path: z.string().optional().describe('可选纯 .png 文件名（如 page.png），仅排他保存至 ~/.hsocial/cache/screenshots/'),
      },
    },
    async ({ session_id, full_page, save_path }) => {
      try {
        if (process.env.HSOCIAL_ALLOW_BROWSER_CONTENT !== '1') throw new HsocialError('UNSUPPORTED', '截图输出需宿主授权 HSOCIAL_ALLOW_BROWSER_CONTENT=1')
        const shot = await browser.screenshot(session_id, { fullPage: full_page, savePath: save_path })
        return {
          content: [
            { type: 'image' as const, data: shot.data, mimeType: shot.mimeType },
            { type: 'text' as const, text: JSON.stringify({ ok: true, saved_path: shot.saved_path }) },
          ],
        }
      } catch (err) {
        return toolError(err)
      }
    },
  )

  server.registerTool(
    'browser_evaluate',
    {
      description: '高权限调试工具：在 Chrome 页面上下文执行自定义 JavaScript（默认关闭以防页面凭据外泄，需宿主显式设置 HSOCIAL_ALLOW_BROWSER_EVAL=1 才启用）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        expression: z.string().describe('JavaScript 表达式（支持 Promise）'),
      },
    },
    async ({ session_id, expression }, extra) =>
      runTool(async () => {
        if (process.env.HSOCIAL_ALLOW_BROWSER_EVAL !== '1') {
          throw new HsocialError('UNSUPPORTED', 'browser_evaluate 默认已关闭以保护浏览器会话凭据不被任意读取', {
            hint: '请改用 browser_snapshot / browser_click / browser_capture_session；如确需调试，请由宿主环境设置 HSOCIAL_ALLOW_BROWSER_EVAL=1',
          })
        }
        return { ok: true, value: await browser.evaluate(session_id, expression, 30_000, extra.signal) }
      }),
  )

  server.registerTool(
    'browser_network_requests',
    {
      description: '查看当前 Chrome 标签页近期捕获的网络请求（URL 敏感查询参数已自动打码，不暴露请求头/Cookie）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
        url_filter: z.string().optional().describe('按 URL 子串过滤'),
        limit: z.number().int().min(1).max(200).optional().default(50).describe('最多返回条数'),
      },
    },
    async ({ session_id, url_filter, limit }) =>
      runTool(async () => ({
        session_id,
        requests: browser.networkRequests(session_id, { urlFilter: url_filter, limit }),
      })),
  )

  server.registerTool(
    'browser_get_fingerprint',
    {
      description: '采集当前 Chrome 实例的真实设备指纹（UA、platform、语言、屏幕/窗口尺寸、CPU、内存、WebGL 渲染器与 UA-CH）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
      },
    },
    async ({ session_id }) => runTool(() => browser.getFingerprint(session_id)),
  )

  server.registerTool(
    'browser_capture_session',
    {
      description:
        '从已登录的 Chrome 会话采集指定平台和 scope 的 Cookie、设备指纹与安全票据。在线校验通过后原子写入 ~/.hsocial/。覆盖已有账号需 overwrite=true 和 confirm=true。',
      inputSchema: {
        platform: z.string().describe('目标平台插件的 id 或别名'),
        account: z.string().optional().default('default').describe('保存到 ~/.hsocial/ 的账号名（默认 default）'),
        session_id: z.string().optional().default('default').describe('已启动或连接的 Chrome 会话 ID'),
        scope: z.string().optional().default('main').describe('可选子站点 Scope（默认 main，具体范围由插件声明）'),
        open_login_if_needed: z.boolean().optional().default(true).describe('未检测到登录态时是否自动导航至平台登录页'),
        verify: z.literal(true).optional().default(true).describe('采集结果必须先在线验收'),
        overwrite: z.boolean().optional().default(false).describe('覆盖本地已存在同名账号凭证时必须显式设为 true'),
        set_current: z.boolean().optional().describe('是否同时设为该平台当前活跃账号（省略时仅在尚无默认账号时自动设置）'),
        confirm: z.boolean().optional().default(false).describe('覆盖凭证或切换当前账号前须得到用户确认'),
      },
    },
    async (args, { signal }) =>
      runTool(() =>
        withHttpSignal(signal, () => capturePlatformSession(browser, {
          sessionId: args.session_id,
          platform: args.platform,
          account: args.account,
          scope: args.scope,
          openLoginIfNeeded: args.open_login_if_needed,
          verify: args.verify,
          overwrite: args.overwrite,
          setCurrent: args.set_current,
          confirm: args.confirm,
          signal,
        })),
      ),
  )

  server.registerTool(
    'browser_close',
    {
      description: '关闭指定的 Chrome 浏览器会话（托管模式会安全退出浏览器并等待进程回收，持久化 Profile 保留在磁盘）。',
      inputSchema: {
        session_id: z.string().optional().default('default').describe('浏览器会话 ID'),
      },
    },
    async ({ session_id }) => runTool(() => browser.close(session_id)),
  )

  return {
    server,
    browser,
    async dispose() {
      await Promise.allSettled([browser.closeAll()])
    },
  }
}

/** 通过 stdio 启动 hsocial MCP 服务器，直到标准输入关闭或收到终止信号。 */
export async function startHsocialMcpServer(): Promise<number> {
  await syncInstalledPlatformPlugins()
  const ctx = createHsocialMcpServer()
  const transport = new StdioServerTransport()
  try {
    await ctx.server.connect(transport)
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        process.stdin.off('end', done)
        process.stdin.off('close', done)
        process.off('SIGINT', done)
        process.off('SIGTERM', done)
        resolve()
      }
      process.stdin.once('end', done)
      process.stdin.once('close', done)
      process.once('SIGINT', done)
      process.once('SIGTERM', done)
    })
  } finally {
    await Promise.allSettled([ctx.server.close(), ctx.dispose()])
  }
  return 0
}
