import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeOption, flagName } from '../core/options.js'
import { PACKAGE_ROOT } from '../core/paths.js'
import { type AvailableEndpoint, type Command, ENDPOINTS, type Endpoint, type Platform, sortCommands } from '../core/registry.js'
import { PLATFORMS } from '../platforms/index.js'

/** 帮助（AGENTS 4.10）：内容由注册表生成，写到 stdout。 */

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/

function width(s: string): number {
  let w = 0
  for (const ch of s) w += WIDE.test(ch) ? 2 : 1
  return w
}

/** 按显示宽度对齐的多列文本，最后一列不补空格。 */
function table(rows: string[][], indent = '  '): string {
  const widths: number[] = []
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, width(cell))))
  return rows
    .map((row) => {
      const cells = row.map((cell, i) => (i === row.length - 1 ? cell : cell + ' '.repeat(widths[i]! - width(cell))))
      return (indent + cells.join('  ')).trimEnd()
    })
    .join('\n')
}

const GLOBAL_OPTIONS = [
  ['-a, --account <name>', '使用哪个账号'],
  ['-e, --endpoint <端>', 'web | app | pc，省略时用平台的默认端'],
  ['-o, --output <格式>', 'json | jsonl，默认 json'],
  ['    --raw', '用平台原始对象代替归一化对象'],
  ['    --fields <路径,...>', '只输出这些字段，如 id,url,author.name'],
  ['    --dry-run', '只校验参数、选项和登录态，不执行'],
  ['    --proxy <url>', '本次调用使用的代理'],
  ['-v, --verbose', '在 stderr 输出调试日志（已脱敏）'],
  ['-q, --quiet', '不输出提示和进度，只保留错误'],
  ['-y, --yes', '跳过危险操作的确认'],
  ['-h, --help', '帮助'],
  ['    --version', '版本信息'],
]

export function rootHelp(): string {
  const banner = readFileSync(join(PACKAGE_ROOT, 'assets', 'banner.txt'), 'utf8').trimEnd()
  const platforms = PLATFORMS.length
    ? table(PLATFORMS.map((p) => [p.id, p.name, p.aliases.length ? `别名 ${p.aliases.join('、')}` : '']))
    : '  （尚未安装平台插件，可在桌面端官方市场安装，或放置插件包到 ~/.hsocial/plugins/<id>/）'
  return [
    banner,
    '',
    '用法:',
    '  hsocial <platform> <resource> <action> [参数...] [选项...]',
    '  hsocial <全局命令>',
    '',
    '平台:',
    platforms,
    '',
    '全局命令:',
    table([
      ['platforms [platform]', '能力矩阵：已加载平台 × 端 × 命令的状态'],
      ['doctor [--auth]', '检查运行环境，带 --auth 时改为离线体检全部账号'],
      ['auth list', '所有已加载平台、所有端的账号'],
      ['auth health', '只读检查会话健康度，可用 --verify 在线校验'],
      ['browser status|capture|auto-bind', '从本机 Chrome 自动识别并采集已登录平台账号凭证入库'],
      ['config get|set|unset|list', '读写配置（~/.hsocial/config.toml）'],
      ['version', '版本、Node 版本、系统与架构'],
      ['mcp [install]', '启动统一 MCP stdio 服务，或安装配置到 AI Agent'],
    ]),
    '',
    '全局选项:',
    table(GLOBAL_OPTIONS),
    '',
    '示例:',
    '  hsocial platforms',
    '  hsocial doctor',
    '  hsocial mcp install --agent json',
    '',
    '平台的命令：hsocial <platform> --help',
  ].join('\n')
}

function endpointsLine(platform: Platform): string {
  return ENDPOINTS.map((e) => {
    const ep = platform.endpoints[e]
    return ep === 'planned' ? `${e} ○ planned` : `${e}${ep.label ? `（${ep.label}）` : ''} ✓${e !== 'web' && e === platform.defaultEndpoint ? ' 默认' : ''}`
  }).join(' · ')
}

function title(platform: Platform): string {
  const aliases = platform.aliases.length ? `   别名：${platform.aliases.join('、')}` : ''
  return `${platform.name} (${platform.id})${aliases}`
}

/** 请求的端还是 planned 时，列出平台默认端的命令作参考。 */
function listedEndpoint(platform: Platform, endpoint: Endpoint): { ep: AvailableEndpoint; notice: string | null } {
  const ep = platform.endpoints[endpoint]
  if (ep !== 'planned') return { ep, notice: null }
  return {
    ep: platform.endpoints[platform.defaultEndpoint] as AvailableEndpoint,
    notice: `${endpoint} 端尚未实现，所有命令都返回 NOT_IMPLEMENTED。下面是 ${platform.defaultEndpoint} 端的命令。`,
  }
}

export function platformHelp(platform: Platform, endpoint: Endpoint): string {
  const { ep, notice } = listedEndpoint(platform, endpoint)
  const login = ep.login.methods.map((m) => (m === ep.login.default ? `${m}（默认）` : m)).join(' · ') || '无需登录'
  const scopes = ep.login.scopes?.length ? `；子站点：${ep.login.scopes.join('、')}` : ''
  const groups = new Map<string, string[]>()
  for (const c of sortCommands(ep.commands.values())) {
    const list = groups.get(c.resource) ?? groups.set(c.resource, []).get(c.resource)!
    list.push(c.status === 'planned' ? `${c.action}○` : c.action)
  }
  return [
    title(platform),
    `端:   ${endpointsLine(platform)}`,
    `登录: ${login}${scopes}`,
    '',
    `用法: hsocial ${platform.id} <resource> <action> [参数...] [选项...]`,
    '',
    ...(notice ? [notice, ''] : []),
    '命令（带 ○ 的是规划中，执行时返回 NOT_IMPLEMENTED）:',
    table([...groups].map(([r, actions]) => [r, actions.join(' ')])),
    '',
    `命令详情：hsocial ${platform.id} <resource> --help`,
  ].join('\n')
}

export function resourceHelp(platform: Platform, endpoint: Endpoint, resource: string): string {
  const { ep, notice } = listedEndpoint(platform, endpoint)
  const commands = sortCommands([...ep.commands.values()].filter((c) => c.resource === resource))
  const label = resource === 'item' ? `item（${platform.item}）` : resource
  return [
    `${platform.name} (${platform.id}) · ${label}`,
    '',
    ...(notice ? [notice, ''] : []),
    table(commands.map((c) => [c.action, c.summary, c.status === 'planned' ? '○ 规划中' : ''])),
    '',
    `用法: hsocial ${platform.id} ${resource} <action> [参数...] [选项...]`,
    `命令详情：hsocial ${platform.id} ${resource} <action> --help`,
  ].join('\n')
}

const COVERAGE_TEXT = { full: '✓ 完整支持', partial: '◐ 部分支持', none: '○ 规划中' }

function optionUsage(key: string, command: Command): string {
  const info = describeOption(command.options[key]!)
  const flag = `--${flagName(key)}`
  if (info.kind === 'boolean') return flag
  if (info.values) return `${flag} <${info.values.join('|')}>`
  return `${flag} <${info.kind === 'number' ? 'n' : '值'}>`
}

export function commandHelp(platform: Platform, endpoint: Endpoint, command: Command): string {
  const p = platform.id
  const e = endpoint === platform.defaultEndpoint ? '' : ` -e ${endpoint}`
  const argUsage = command.args.map((a) => (a.optional ? `[${a.name}]` : `<${a.name}>`))
  const optionKeys = Object.keys(command.options)
  const requiredOptions = optionKeys.filter((k) => describeOption(command.options[k]!).required)
  const endpoints = ENDPOINTS.map((name) => {
    const ep = platform.endpoints[name]
    if (ep === 'planned') return `${name} ○ planned`
    const c = ep.commands.get(command.key)
    return !c ? `${name} —` : c.status === 'planned' ? `${name} ○ planned` : `${name}${ep.label ? `（${ep.label}）` : ''} ✓${name !== 'web' && name === platform.defaultEndpoint ? ' 默认' : ''}`
  })
  const confirm = command.confirm === true ? '危险操作，执行前需要确认；-y 跳过' : command.confirm ? '部分情况需要确认（见选项）；-y 跳过' : null

  const lines = [
    `用法: hsocial ${p} ${command.key}${argUsage.map((a) => ' ' + a).join('')}${optionKeys.length ? ' [选项...]' : ''}`,
    '',
    command.summary,
    '',
    `端:   ${endpoints.join(' · ')}`,
    `登录: ${command.auth === 'required' ? '需要' : '可选'}`,
    `覆盖程度: ${command.coverage ? COVERAGE_TEXT[command.coverage] : 'core 实现'}`,
    ...(command.note ? [`说明: ${command.note}`] : []),
    ...(confirm ? [`确认: ${confirm}`] : []),
    `输出: ${command.output}${command.paged ? '，分页' : ''}${command.stream ? '，持续输出 jsonl' : ''}`,
  ]
  if (command.args.length) {
    lines.push('', '参数:')
    lines.push(table(command.args.map((a) => [a.optional ? `[${a.name}]` : `<${a.name}>`, a.summary])))
  }
  lines.push('', '选项:')
  if (optionKeys.length) {
    lines.push(
      table(
        optionKeys.map((k) => {
          const info = describeOption(command.options[k]!)
          const notes = [
            info.required ? '必填' : null,
            info.default !== undefined ? `默认 ${String(info.default)}` : null,
            info.kind === 'array' ? '可重复' : null,
          ].filter(Boolean)
          return [optionUsage(k, command), `${info.description ?? ''}${notes.length ? `（${notes.join('，')}）` : ''}`]
        }),
      ),
    )
  }
  lines.push('  全局选项见 hsocial --help')
  const example = [`hsocial ${p} ${command.key}`, ...command.args.filter((a) => !a.optional).map((a) => `<${a.name}>`)]
  for (const k of requiredOptions) example.push(optionUsage(k, command))
  lines.push('', '示例:', `  ${example.join(' ')}${e}`)
  return lines.join('\n')
}

export const GLOBAL_HELP: Record<string, string> = {
  platforms: [
    '用法: hsocial platforms [platform]',
    '',
    '能力矩阵：每个平台的端、命令、登录要求、状态（implemented / planned）和功能覆盖程度。',
    '带平台参数时只输出这个平台。',
  ].join('\n'),
  doctor: [
    '用法: hsocial doctor [--auth]',
    '加 --auth 时只返回全部账号的离线健康报告。',
    '',
    '逐项检查运行环境：Node 版本、~/.hsocial 权限、签名 vm、HTTP 库。',
    '有检查项不通过时退出码为 1，data 里仍是完整的检查结果。',
  ].join('\n'),
  auth: [
    '用法: hsocial auth list',
    '      hsocial auth health [--platform <平台>] [--account <账号>] [--verify]',
    'health 默认离线，--verify 逐账号在线检查登录状态，不回写凭证。',
    '',
    '列出所有平台、所有端的账号。',
    '登录、切换、登出请在平台下操作：',
    '  hsocial <platform> auth login|status|logout|list|use',
  ].join('\n'),
  config: [
    '用法:',
    '  hsocial config get <key>',
    '  hsocial config set <key> <value>',
    '  hsocial config unset <key>',
    '  hsocial config list',
    '',
    '配置项:',
    table([
      ['proxy', '全局代理，例如 http://127.0.0.1:7890、socks5://127.0.0.1:1080'],
      ['timeout', '单次请求超时（秒），默认 30'],
      ['<platform>.proxy', '平台代理，例如 <platform>.proxy'],
      ['<platform>.accounts.<account>.proxy', '账号代理，例如 <platform>.accounts.work.proxy'],
    ]),
    '',
    '代理的优先级：--proxy > <platform>.accounts.<account>.proxy > <platform>.proxy > proxy > 系统默认代理 / HTTP(S)_PROXY 环境变量（未挂代理时直连）。',
  ].join('\n'),
  version: ['用法: hsocial version（或 hsocial --version）', '', '输出 hsocial 版本、Node 版本、系统与架构。'].join('\n'),
  browser: [
    '用法:',
    '  hsocial browser status                                               检测桌面 Chrome 远程调试连接状态',
    '  hsocial browser auto-bind [platforms...] [-a default] [--overwrite-auth] [--open-login]',
    '                                                                       扫描当前桌面 Chrome 已登录平台并一键采集入库',
    '  hsocial browser capture <platform> [-a default] [--browser-mode desktop|isolated] [--open-login] [--overwrite-auth]',
    '                                                                       采集单个平台 Cookie、设备指纹与安全票据入库',
  ].join('\n'),
  mcp: [
    '用法:',
    '  hsocial mcp                                                        启动统一 MCP stdio 服务',
    '  hsocial mcp install --agent <json|claude|codex|cursor|kimi|all> [--with-chrome-devtools]',
    '',
    '提供统一跨平台 CLI 工具调用、账号会话健康体检、内置 Chrome CDP 浏览器操控与登录态采集，并支持热加载官方市场安装的扩展平台插件。',
    '',
    '选项:',
    table([
      ['--agent <目标>', '安装目标：json（输出配置模板）、claude、codex、cursor、kimi、all'],
      ['--with-chrome-devtools', '在生成的配置中一并加入官方 chrome-devtools-mcp'],
      ['--replace', '显式替换 Cursor 或 Kimi 中不同的同名 stdio 配置'],
    ]),
    '',
    '示例:',
    '  hsocial mcp',
    '  hsocial mcp install --agent json --with-chrome-devtools',
    '  hsocial mcp install --agent claude',
  ].join('\n'),
}
