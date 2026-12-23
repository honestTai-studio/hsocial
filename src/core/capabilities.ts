import { describeOption, FILTER_VALUES, flagName, LOGIN_METHODS, PAGING, STANDARD_VALUES } from './options.js'
import { type AvailableEndpoint, type Command, type Platform, sortCommands, type Coverage } from './registry.js'
import { VOCAB } from './vocab.js'

/** 生成 docs/capabilities.md（默认端能力矩阵）。只由注册表决定，`npm run gen:capabilities` 写盘，测试检查是否最新。 */

const SYMBOL: Record<Coverage, string> = { full: '✓', partial: '◐', none: '○' }

interface Section {
  title: string
  resources: string[]
  intro?: string | ((platforms: Platform[]) => string)
  outro?: string
}

const SECTIONS: Section[] = [
  {
    title: 'auth',
    resources: ['auth'],
    intro: (platforms) =>
      `\`login\` 见上表。\`logout\` / \`list\` / \`use\` 由 core 实现，所有平台都有；服务端登出只有 ${platforms
        .filter((p) => primary(p).logout)
        .map((p) => p.id)
        .join('、')}。`,
  },
  { title: 'user', resources: ['user'] },
  { title: 'item', resources: ['item'] },
  {
    title: 'product & reviews',
    resources: ['product'],
    outro:
      'Product reviews use `comment list <product>`: URLs are detected automatically; pass `--product` when supplying a raw product ID.',
  },
  { title: 'comment', resources: ['comment'] },
  { title: 'feed 与 keyword', resources: ['feed', 'keyword'] },
  { title: 'notice 与 msg', resources: ['notice', 'msg'] },
  { title: 'media、folder、series、history、topic、poi', resources: ['media', 'folder', 'series', 'history', 'topic', 'poi'] },
  { title: 'live', resources: ['live'] },
]

/** 不在命令表里出现的命令：login 有单独的表，list / use / logout 由 core 实现。 */
const OMITTED = new Set(['auth login', 'auth logout', 'auth list', 'auth use'])

const FILTERS = Object.keys(FILTER_VALUES)

function primary(platform: Platform): AvailableEndpoint {
  const ep = platform.endpoints[platform.defaultEndpoint]
  if (ep === 'planned') throw new Error(`${platform.id} 的默认端是 planned`)
  return ep
}

function row(cells: string[]): string {
  return `| ${cells.join(' | ')} |`
}

function header(first: string, platforms: Platform[]): string[] {
  return [row([first, ...platforms.map((p) => p.id)]), '|' + '---|'.repeat(platforms.length + 1)]
}

function loginTable(platforms: Platform[]): string[] {
  const logins = platforms.map((p) => primary(p).login)
  const lines = [...header('', platforms)]
  for (const method of LOGIN_METHODS) {
    lines.push(row([method, ...logins.map((l) => (l.methods.includes(method) ? '✓' : ''))]))
  }
  lines.push(row(['默认', ...logins.map((l) => l.default ?? '—')]))
  if (logins.some((l) => l.scopes?.length)) lines.push(row(['子站点', ...logins.map((l) => (l.scopes ?? []).join('、'))]))
  return lines
}

interface Row {
  label: string
  keys: string[]
  cells: string[]
  notes: (string | null)[]
}

function commandRows(platforms: Platform[], resources: string[]): Row[] {
  const rows: Row[] = []
  for (const key of Object.keys(VOCAB)) {
    const [resource, action] = key.split(' ') as [string, string]
    if (!resources.includes(resource) || OMITTED.has(key)) continue
    const commands = platforms.map((p) => primary(p).commands.get(key))
    const cells = commands.map((c) => (c?.coverage ? SYMBOL[c.coverage] : '—'))
    const notes = commands.map((c) => c?.note ?? null)
    const prev = rows.at(-1)
    // 同一 resource 下相邻、各平台状态和说明都相同的命令合并成一行，例如 user followers / following
    if (prev && prev.keys[0]!.startsWith(resource + ' ') && prev.cells.join() === cells.join() && prev.notes.join() === notes.join()) {
      prev.keys.push(key)
      prev.label += ` / ${action}`
    } else {
      rows.push({ label: key, keys: [key], cells, notes })
    }
  }
  return rows
}

/** 表下的补充：◐ 的说明、筛选取值、平台私有选项。 */
function footnotes(platforms: Platform[], rows: Row[]): string[] {
  const lines: string[] = []
  for (const r of rows) {
    r.notes.forEach((note, i) => {
      if (note) lines.push(`- ${platforms[i]!.id} \`${r.label}\`：${note}`)
    })
  }
  for (const r of rows) {
    for (const key of r.keys) {
      const commands = platforms.map((p) => [p, primary(p).commands.get(key)] as const).filter(([, c]) => c) as [Platform, Command][]
      // 词表给了、平台不支持的标准选项（用了报 UNSUPPORTED）
      const without = commands.filter(([, c]) => c.unsupported.length)
      if (without.length) {
        lines.push(`- \`${key}\` 不支持的标准选项：${without.map(([p, c]) => `${p.id} ${c.unsupported.map((o) => `--${flagName(o)}`).join(' ')}`).join('；')}`)
      }
      // 有标准取值、平台只支持其中一部分的选项（例如 --visibility）
      for (const option of Object.keys(VOCAB[key]!.options).filter((o) => STANDARD_VALUES[o] && o !== 'method')) {
        const dflt = describeOption(VOCAB[key]!.options[option]!).values
        const differ = commands.filter(([, c]) => option in c.options && describeOption(c.options[option]!).values?.join() !== dflt?.join())
        if (!differ.length) continue
        const values = differ.map(([p, c]) => `${p.id} ${describeOption(c.options[option]!).values?.join(' / ')}`)
        lines.push(`- \`${key} --${flagName(option)}\` 取值：默认 ${dflt?.join(' / ')}；${values.join('；')}`)
      }
      const base = new Set([...Object.keys(VOCAB[key]!.options), ...Object.keys(PAGING)])
      const extra = [...new Set(commands.flatMap(([, c]) => Object.keys(c.options)))].filter((o) => !base.has(o))
      for (const option of extra) {
        const has = commands.filter(([, c]) => option in c.options)
        if (FILTERS.includes(option) || (STANDARD_VALUES[option] && option !== 'method')) {
          const values = has.map(([p, c]) => `${p.id} ${describeOption(c.options[option]!).values?.join(' / ')}`)
          lines.push(`- \`${key} --${flagName(option)}\` 取值：${values.join('；')}`)
        } else {
          lines.push(`- \`${key} --${flagName(option)}\`：${has.map(([p]) => p.id).join('、')}`)
        }
      }
    }
  }
  return lines
}

function extensions(platforms: Platform[]): string[] {
  const lines = [row(['平台', '命令']), '|---|---|']
  for (const p of platforms) {
    const ext = sortCommands(primary(p).commands.values()).filter((c) => c.extension)
    if (ext.length) lines.push(row([p.id, ext.map((c) => `\`${c.key}\` ${SYMBOL[c.coverage!]}`).join(' · ')]))
  }
  return lines
}

export function renderCapabilities(platforms: Platform[]): string {
  const out: string[] = [
    '# Capability Matrix / 能力矩阵',
    '',
    'The open-source core ships with no built-in proprietary social platform source code. Platform adapters are distributed as hot-loadable plugin packages under `~/.hsocial/plugins/<id>/`. See [README.md](../README.md) · [简体中文](../README.zh-CN.md).',
    '',
    '- Auto-generated from the platform registry via `npm run gen:capabilities`. Do not edit manually.',
    '',
    '| Symbol | Meaning | Registry `status` | Behavior |',
    '|---|---|---|---|',
    '| ✓ | Full support | `implemented` | Runs normally |',
    '| ◐ | Partial support (see `note`) | `implemented` | Runs with documented limits |',
    '| ○ | Planned | `planned` | `NOT_IMPLEMENTED` (exit code 4) |',
    '| — | Not applicable | unregistered | `UNSUPPORTED` (exit code 2) |',
    '',
  ]
  if (platforms.length === 0) {
    out.push(
      'Built-in platforms: **none** (pure open-source core; install platform plugins from the official marketplace or local packages).',
      '',
      'Run `hsocial platforms` after installing plugins to inspect the live capability matrix on your machine.',
    )
    return out.join('\n') + '\n'
  }
  out.push(
    `列顺序：${platforms.map((p) => p.id).join(' · ')}。`,
    '',
    '## 登录方式',
    '',
    ...loginTable(platforms),
  )
  for (const s of SECTIONS) {
    const rows = commandRows(platforms, s.resources)
    out.push('', `## ${s.title}`, '')
    if (s.intro) out.push(typeof s.intro === 'function' ? s.intro(platforms) : s.intro, '')
    out.push(...header('命令', platforms), ...rows.map((r) => row([r.label, ...r.cells])))
    const notes = footnotes(platforms, rows)
    if (notes.length) out.push('', ...notes)
    if (s.outro) out.push('', s.outro)
  }
  out.push('', '## 平台扩展', '', '以下为各平台提供的专有命令。', '', ...extensions(platforms))
  return out.join('\n') + '\n'
}
