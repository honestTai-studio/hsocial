// 个人 Agent 工作台核心管理（干净底座 + 远程协议 + MCP 扩展库与技能软链路生态）：
// - Projects：管理本地工作目录 / Git 仓库，严格拒绝符号链接与系统根目录；仅注册/移除元数据，绝不删除磁盘文件；
// - MCP Server Library & Plugins：
//   * 支持官方目录一键添加 + 手动智能解析（URL / 命令 / claude mcp add / codex mcp add / mcpServers JSON）；
//   * 支持按智能体（agents）、按项目（projects）、按单工具（disabledTools）细粒度开关；
//   * 支持真实 stdio MCP 握手探测（initialize + tools/list）发现工具清单与健康状态；
//   * 密钥与环境变量值仅存本机 0600 文件，支持 ${ENV_VAR} 引用，绝不向前端或日志回传明文；
// - Unified Skills Hub：统一发现 ~/.agents/skills、~/.claude/skills、~/.gemini/config/skills 及项目内 .agents/skills，
//   支持一键开关与按 Agent 作用域挂载；
// - Community Social Pack（social-pack）：严格作为可选扩展插件存在，按需插拔。
import { MAX_ARTIFACT_GUIDE } from './artifacts.mjs'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, existsSync, readdirSync } from 'node:fs'
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { redact } from '../../dist/core/log.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { ensureSecurePrivateDir, readPrivateJsonStrict } from './mobile-link.mjs'
import { projectBranches, projectGitEnv, switchBranch } from './project-git.mjs'

const execFileAsync = promisify(execFile)
const __WB_DIR = dirname(fileURLToPath(import.meta.url))
const MAX_PROJECTS = 60
const MAX_CUSTOM_PLUGINS = 60
const MAX_SKILLS = 120
const MAX_PROJECT_FILE_BYTES = 512 * 1024 // 512 KiB source file cap
const MAX_GIT_DIFF_BYTES = 256 * 1024 // 256 KiB unified diff cap
const IGNORED_PROJECT_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', '.next', 'build', '.turbo', '.cache'])
const VALID_PERMS = new Set(['readonly', 'confirm_writes', 'full'])
const NPX_CMD = process.platform === 'win32' ? 'npx.cmd' : 'npx'

// Opening a folder can block a libuv worker on the macOS privacy dialog.
// Queue the first open for projects in the same protected folder and share
// concurrent reads of one project. Never save or emulate the user's grant.
export function macProjectAccess(home = homedir(), check = async (path) => {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  await handle.close()
}) {
  const pending = new Map()
  const groups = new Map()
  const roots = ['Documents', 'Desktop', 'Downloads'].map((name) => join(home, name))
  return (dir) => {
    const root = roots.find((r) => dir === r || dir.startsWith(r + sep))
    if (!root) return Promise.resolve()
    if (pending.has(dir)) return pending.get(dir)
    const previous = groups.get(root)
    const request = (async () => {
      if (previous) await previous.catch(() => {})
      try {
        await check(dir)
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES') {
          throw Object.assign(new Error('请检查项目文件夹读取权限'), {
            code: 'PROJECT_ACCESS', folder: basename(root),
          })
        }
        throw err
      }
    })().finally(() => {
      if (groups.get(root) === request) groups.delete(root)
      pending.delete(dir)
    })
    groups.set(root, request)
    pending.set(dir, request)
    return request
  }
}

export function isSocialPluginInstalled() {
  return false
}

function cleanStr(raw, max = 120) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
}

function safeServerKey(raw, fallback = 'plugin') {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
  return cleaned || fallback
}

function splitShellWords(raw) {
  const input = String(raw || '').trim()
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[++i]
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

function sanitizeEnvMap(env) {
  const cleanEnv = {}
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    for (const [k, v] of Object.entries(env).slice(0, 32)) {
      const ek = cleanStr(k, 80)
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ek) && typeof v === 'string') {
        cleanEnv[ek] = v.slice(0, 2000)
      }
    }
  }
  return cleanEnv
}

function sanitizeHeadersMap(headers) {
  const cleanHeaders = {}
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    for (const [k, v] of Object.entries(headers).slice(0, 16)) {
      const hk = cleanStr(k, 80)
      if (/^[A-Za-z0-9-]+$/.test(hk) && typeof v === 'string') {
        cleanHeaders[hk] = v.slice(0, 2000)
      }
    }
  }
  return cleanHeaders
}

function normalizeScopeList(raw, max = 50) {
  if (raw == null || raw === 'all') return null
  if (!Array.isArray(raw)) return null
  const list = [...new Set(raw.map((s) => cleanStr(s, 120)).filter(Boolean))].slice(0, max)
  return list.length > 0 ? list : null
}

function isEnvReference(val) {
  return typeof val === 'string' && /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(val)
}

function extractEnvPlaceholders(...values) {
  const keys = []
  const scan = (val) => {
    if (typeof val === 'string') {
      for (const m of val.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
        if (m[1]) keys.push(m[1])
      }
    } else if (Array.isArray(val)) {
      for (const item of val) scan(item)
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val)) scan(v)
    }
  }
  for (const v of values) scan(v)
  return [...new Set(keys)]
}

function resolveEnvValue(val, extraEnv = null) {
  const str = String(val ?? '')
  if (!str) return ''
  return str.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => {
    if (extraEnv && Object.prototype.hasOwnProperty.call(extraEnv, key) && extraEnv[key]) {
      return String(extraEnv[key])
    }
    return String(process.env[key] ?? '')
  })
}

function resolveServerRuntimeEnv(envMap) {
  const resolved = {}
  const missing = []
  for (const [k, rawVal] of Object.entries(envMap || {})) {
    const val = resolveEnvValue(rawVal)
    if (!String(rawVal || '').trim()) {
      missing.push(k)
    } else if (val) {
      resolved[k] = val
    } else if (isEnvReference(rawVal)) {
      missing.push(k)
    }
  }
  return { resolved, missing }
}

function resolveRuntimeArgs(args, extraEnv = null) {
  if (!Array.isArray(args)) return []
  return args.map((a) => resolveEnvValue(String(a ?? ''), extraEnv))
}

function deriveNameFromUrl(urlStr) {
  try {
    const u = new URL(urlStr)
    const hostPart = u.hostname.replace(/^www\./, '').split('.')[0] || 'remote'
    return safeServerKey(hostPart, 'remote_mcp')
  } catch {
    return 'remote_mcp'
  }
}

function deriveNameFromCommand(cmd, args) {
  const pkgArg = (args || []).find((a) => !a.startsWith('-') && (a.includes('/') || a.includes('mcp') || a.includes('server')))
  if (pkgArg) {
    const tail = pkgArg.split('/').pop().replace(/@[^@]+$/, '').replace(/^server-/, '').replace(/-mcp$/, '')
    if (tail) return safeServerKey(tail, 'mcp_server')
  }
  return safeServerKey(basename(cmd || '').replace(/\.(cmd|exe|bat|mjs|js)$/i, ''), 'mcp_server')
}

/**
 * Smart MCP config parser.
 * Accepts:
 *  - URL: https://docs.mcp.cloudflare.com/mcp
 *  - JSON: {"mcpServers": {"name": {...}}} or {"command": ..., "args": ...} or {"url": ...}
 *  - CLI snippet: `claude mcp add ...` / `codex mcp add ...`
 *  - Plain command: `npx -y @modelcontextprotocol/server-memory`
 */
export function parseMcpConfigInput(rawInput, fallbackName = '') {
  const text = String(rawInput || '').trim()
  if (!text) throw Object.assign(new Error('请输入 MCP 服务配置、命令或 URL'), { code: 'USAGE' })

  // 1. Direct HTTP(S) URL
  if (/^https?:\/\/\S+$/i.test(text)) {
    const url = text
    const name = cleanStr(fallbackName, 64) || deriveNameFromUrl(url)
    return {
      name,
      transport: 'http',
      url,
      command: NPX_CMD,
      args: ['-y', 'mcp-remote', url],
      env: {},
      headers: {},
    }
  }

  // 2. JSON config (`{"mcpServers": {...}}` or single server object)
  if (text.startsWith('{')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw Object.assign(new Error('JSON 格式无效，请检查括号与引号'), { code: 'USAGE' })
    }
    let entryName = cleanStr(fallbackName, 64)
    let entry = parsed
    if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers && !Array.isArray(parsed.mcpServers)) {
      const keys = Object.keys(parsed.mcpServers)
      if (keys.length === 0) throw Object.assign(new Error('mcpServers 中未包含任何服务定义'), { code: 'USAGE' })
      entryName = entryName || cleanStr(keys[0], 64)
      entry = parsed.mcpServers[keys[0]]
    } else if (parsed && typeof parsed.servers === 'object' && parsed.servers && !Array.isArray(parsed.servers)) {
      const keys = Object.keys(parsed.servers)
      if (keys.length === 0) throw Object.assign(new Error('servers 中未包含任何服务定义'), { code: 'USAGE' })
      entryName = entryName || cleanStr(keys[0], 64)
      entry = parsed.servers[keys[0]]
    }
    if (!entry || typeof entry !== 'object') {
      throw Object.assign(new Error('无效的 MCP 服务 JSON 结构'), { code: 'USAGE' })
    }
    const env = sanitizeEnvMap(entry.env)
    const headers = sanitizeHeadersMap(entry.headers)
    if (typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url.trim())) {
      const url = entry.url.trim()
      const args = ['-y', 'mcp-remote', url]
      for (const [hk, hv] of Object.entries(headers)) {
        args.push('--header', `${hk}: ${hv}`)
      }
      return {
        name: entryName || deriveNameFromUrl(url),
        transport: 'http',
        url,
        command: NPX_CMD,
        args,
        env,
        headers,
      }
    }
    const command = cleanStr(entry.command, 200)
    if (!command) throw Object.assign(new Error('JSON 中缺少 command 或 url 字段'), { code: 'USAGE' })
    const args = Array.isArray(entry.args) ? entry.args.map((a) => cleanStr(a, 300)).filter(Boolean) : []
    return {
      name: entryName || deriveNameFromCommand(command, args),
      transport: 'stdio',
      url: '',
      command,
      args,
      env,
      headers: {},
    }
  }

  // 3. `claude mcp add ...` or `codex mcp add ...`
  const words = splitShellWords(text)
  if (words.length >= 4 && /^(claude|codex)$/i.test(words[0]) && words[1] === 'mcp' && words[2] === 'add') {
    const rest = words.slice(3)
    const env = {}
    const headers = {}
    let transport = ''
    const positional = []
    let afterDoubleDash = false
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true
        continue
      }
      if (!afterDoubleDash && (tok === '--transport' || tok === '-t') && i + 1 < rest.length) {
        transport = rest[++i].toLowerCase()
        continue
      }
      if (!afterDoubleDash && (tok === '--scope' || tok === '-s') && i + 1 < rest.length) {
        i++
        continue
      }
      if (!afterDoubleDash && (tok === '--env' || tok === '-e') && i + 1 < rest.length) {
        const pair = rest[++i]
        const eq = pair.indexOf('=')
        if (eq > 0) env[pair.slice(0, eq).trim()] = pair.slice(eq + 1)
        continue
      }
      if (!afterDoubleDash && (tok === '--header' || tok === '-H') && i + 1 < rest.length) {
        const pair = rest[++i]
        const col = pair.indexOf(':')
        if (col > 0) headers[pair.slice(0, col).trim()] = pair.slice(col + 1).trim()
        continue
      }
      positional.push(tok)
    }
    const parsedName = cleanStr(fallbackName, 64) || cleanStr(positional[0], 64)
    const target = positional[1] || ''
    if (!parsedName || !target) {
      throw Object.assign(new Error('无法解析 mcp add 命令，请确认包含服务名称与命令/URL'), { code: 'USAGE' })
    }
    if (transport === 'http' || transport === 'sse' || /^https?:\/\//i.test(target)) {
      const cleanHeaders = sanitizeHeadersMap(headers)
      const args = ['-y', 'mcp-remote', target]
      for (const [hk, hv] of Object.entries(cleanHeaders)) {
        args.push('--header', `${hk}: ${hv}`)
      }
      return {
        name: parsedName,
        transport: 'http',
        url: target,
        command: NPX_CMD,
        args,
        env: sanitizeEnvMap(env),
        headers: cleanHeaders,
      }
    }
    return {
      name: parsedName,
      transport: 'stdio',
      url: '',
      command: cleanStr(target, 200),
      args: positional.slice(2).map((a) => cleanStr(a, 300)).filter(Boolean),
      env: sanitizeEnvMap(env),
      headers: {},
    }
  }

  // 4. Plain shell command (e.g. `npx -y @modelcontextprotocol/server-memory`)
  if (words.length === 0) {
    throw Object.assign(new Error('无法解析启动命令'), { code: 'USAGE' })
  }
  const command = cleanStr(words[0], 200)
  const args = words.slice(1).map((a) => cleanStr(a, 300)).filter(Boolean)
  return {
    name: cleanStr(fallbackName, 64) || deriveNameFromCommand(command, args),
    transport: 'stdio',
    url: '',
    command,
    args,
    env: {},
    headers: {},
  }
}

export const MCP_CATALOG = [
  {
    id: 'com.cloudflare/mcp',
    name: 'Cloudflare',
    enName: 'Cloudflare',
    category: 'cloud',
    author: 'Cloudflare',
    origin: 'vendor',
    featured: true,
    description: 'Cloudflare 官方 API MCP：管理 Workers、R2、D1、KV、Pages 与 DNS（需填写 API Token）。',
    enDescription: 'Official Cloudflare API MCP server for Workers, R2, D1, KV, Pages, and DNS (API token required).',
    transport: 'http',
    url: 'https://mcp.cloudflare.com/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.cloudflare.com/mcp', '--header', 'Authorization: Bearer ${CLOUDFLARE_API_TOKEN}'],
    headers: { Authorization: 'Bearer ${CLOUDFLARE_API_TOKEN}' },
    env: { CLOUDFLARE_API_TOKEN: '' },
  },
  {
    id: 'com.cloudflare/docs-mcp',
    name: 'Cloudflare Docs',
    enName: 'Cloudflare Docs',
    category: 'docs',
    author: 'Cloudflare',
    origin: 'vendor',
    featured: true,
    description: 'Cloudflare 官方文档 MCP：免密钥检索 Workers / R2 / D1 / Pages / Agents SDK 最新文档。',
    enDescription: 'Cloudflare official remote docs MCP server for Workers, R2, D1, and Pages.',
    transport: 'http',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://docs.mcp.cloudflare.com/mcp'],
    env: {},
  },
  {
    id: 'io.github.upstash/context7',
    name: 'Context7 文档库',
    enName: 'Context7 Docs',
    category: 'coding',
    author: 'Upstash',
    origin: 'vendor',
    featured: true,
    description: '实时拉取最新开源库与框架官方文档（React / Next.js / Rust / Tauri 等），编码零幻觉。',
    enDescription: 'Fetch up-to-date official library docs on demand for coding agents.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@upstash/context7-mcp@latest'],
    env: {},
  },
  {
    id: 'io.github.modelcontextprotocol/github',
    name: 'GitHub MCP',
    enName: 'GitHub MCP',
    category: 'developer',
    author: 'GitHub',
    origin: 'vendor',
    featured: true,
    description: '官方 GitHub MCP：检索仓库、读取/评审 PR、管理 Issue 与提交记录（需填写 PAT）。',
    enDescription: 'Official GitHub MCP server for repos, PR reviews, issues, and commits.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
  },
  {
    id: 'io.github.chromedevtools/mcp',
    name: 'Chrome DevTools MCP',
    enName: 'Chrome DevTools MCP',
    category: 'browser',
    author: 'ChromeDevTools',
    origin: 'vendor',
    featured: true,
    description: '连接本机 Chrome DevTools 检查 DOM、网络请求、控制台报错与性能剖析。',
    enDescription: 'Inspect DOM, network requests, console logs, and performance traces in Chrome.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', 'chrome-devtools-mcp@latest'],
    env: {},
  },
  {
    id: 'io.github.playwright/mcp',
    name: 'Playwright MCP',
    enName: 'Playwright MCP',
    category: 'browser',
    author: 'Microsoft',
    origin: 'vendor',
    featured: true,
    description: '微软官方 Playwright 浏览器自动化与端到端页面验证服务。',
    enDescription: 'Official Playwright browser automation and E2E testing MCP server.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@playwright/mcp@latest'],
    env: {},
  },
  {
    id: 'io.github.modelcontextprotocol/memory',
    name: 'Memory Graph',
    enName: 'Memory Graph',
    category: 'productivity',
    author: 'Model Context Protocol',
    origin: 'vendor',
    description: '本地持久化知识图谱记忆服务，跨会话保留实体关系与项目上下文。',
    enDescription: 'Persistent local knowledge-graph memory across agent sessions.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-memory'],
    env: {},
  },
  {
    id: 'io.github.modelcontextprotocol/sequential-thinking',
    name: 'Sequential Thinking',
    enName: 'Sequential Thinking',
    category: 'coding',
    author: 'Model Context Protocol',
    origin: 'vendor',
    description: '结构化分步推理工具，帮助模型拆解复杂架构设计与疑难排查。',
    enDescription: 'Structured step-by-step reasoning server for complex design and debugging.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    env: {},
  },
  {
    id: 'com.notion/mcp',
    name: 'Notion',
    enName: 'Notion',
    category: 'docs',
    author: 'Notion',
    origin: 'vendor',
    featured: true,
    description: 'Notion 官方 MCP：检索、读取与更新你的 Notion 文档与知识库。',
    enDescription: "Notion's official MCP server: search, read, and update your Notion workspace.",
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.notion.com/mcp'],
    env: {},
  },
  {
    id: 'app.linear/mcp',
    name: 'Linear',
    enName: 'Linear',
    category: 'dev',
    author: 'Linear',
    origin: 'vendor',
    featured: true,
    description: '查找并管理 Linear Issue、项目与工作流状态。',
    enDescription: 'Find and manage issues, projects, and workflows in your Linear workspace.',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.linear.app/mcp'],
    env: {},
  },
  {
    id: 'com.atlassian/mcp',
    name: 'Atlassian (Jira / Confluence)',
    enName: 'Atlassian (Jira / Confluence)',
    category: 'dev',
    author: 'Atlassian',
    origin: 'vendor',
    description: 'Atlassian 官方远程 MCP：检索与管理 Jira 任务单与 Confluence 知识库文档。',
    enDescription: 'Official Atlassian MCP server for Jira issues and Confluence documentation.',
    transport: 'http',
    url: 'https://mcp.atlassian.com/v2/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.atlassian.com/v2/mcp'],
    env: {},
  },
  {
    id: 'io.sentry/mcp',
    name: 'Sentry',
    enName: 'Sentry',
    category: 'dev',
    author: 'Sentry',
    origin: 'vendor',
    description: '错误监控与告警分析 MCP：直接检索线上异常堆栈与性能追踪。',
    enDescription: 'MCP server for Sentry error monitoring, issue tracking, and debugging.',
    transport: 'http',
    url: 'https://mcp.sentry.dev/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.sentry.dev/mcp'],
    env: {},
  },
  {
    id: 'com.stripe/mcp',
    name: 'Stripe',
    enName: 'Stripe',
    category: 'dev',
    author: 'Stripe',
    origin: 'vendor',
    description: 'Stripe 官方 MCP：查询支付、客户、订阅与账单接口。',
    enDescription: 'Official Stripe MCP server for customers, payments, and subscriptions.',
    transport: 'http',
    url: 'https://mcp.stripe.com',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.stripe.com'],
    env: {},
  },
  {
    id: 'com.vercel/mcp',
    name: 'Vercel',
    enName: 'Vercel',
    category: 'dev',
    author: 'Vercel',
    origin: 'vendor',
    description: 'Vercel 官方 MCP：查看部署日志、项目配置与域名状态。',
    enDescription: 'Official Vercel MCP server for deployments, logs, and project management.',
    transport: 'http',
    url: 'https://mcp.vercel.com',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.vercel.com'],
    env: {},
  },
  {
    id: 'com.figma/mcp',
    name: 'Figma MCP Server',
    enName: 'Figma MCP Server',
    category: 'design',
    author: 'Figma',
    origin: 'vendor',
    description: 'Figma 官方远程 MCP：直接读取设计稿节点、组件样式与切图标注。',
    enDescription: 'Official Figma MCP server to inspect frames, design tokens, and specs.',
    transport: 'http',
    url: 'https://mcp.figma.com/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.figma.com/mcp'],
    env: {},
  },
  {
    id: 'com.supabase/mcp',
    name: 'Supabase',
    enName: 'Supabase',
    category: 'database',
    author: 'Supabase',
    origin: 'vendor',
    description: 'Supabase 官方 MCP：管理数据库表结构、SQL 查询、Edge Functions 与文档。',
    enDescription: 'Official Supabase MCP server for database schemas, SQL, and docs.',
    transport: 'http',
    url: 'https://mcp.supabase.com/mcp',
    command: NPX_CMD,
    args: ['-y', 'mcp-remote', 'https://mcp.supabase.com/mcp'],
    env: {},
  },
  {
    id: 'tech.neon/mcp',
    name: 'Neon Postgres',
    enName: 'Neon Postgres',
    category: 'database',
    author: 'Neon',
    origin: 'vendor',
    description: 'Neon 官方 Serverless Postgres MCP：管理数据库分支、表结构与 SQL 迁移（需 API Key）。',
    enDescription: 'Official Neon Serverless Postgres MCP server for branches, schemas, and migrations.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@neondatabase/mcp-server-neon'],
    env: { NEON_API_KEY: '' },
  },
  {
    id: 'io.github.modelcontextprotocol/postgres',
    name: 'PostgreSQL',
    enName: 'PostgreSQL',
    category: 'database',
    author: 'Model Context Protocol',
    origin: 'vendor',
    description: '官方 PostgreSQL MCP：连接指定数据库执行只读 SQL 查询与表结构检视（需连接串）。',
    enDescription: 'Official PostgreSQL MCP server for schema inspection and SQL queries.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-postgres', '${POSTGRES_URL}'],
    env: { POSTGRES_URL: '' },
  },
  {
    id: 'com.gitlab/mcp',
    name: 'GitLab MCP',
    enName: 'GitLab MCP',
    category: 'developer',
    author: 'GitLab',
    origin: 'vendor',
    description: 'GitLab 官方 MCP：检索代码仓库、管理 Merge Request、Issue 与流水线（需 PAT）。',
    enDescription: 'Official GitLab MCP server for repositories, merge requests, and issues.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-gitlab'],
    env: { GITLAB_PERSONAL_ACCESS_TOKEN: '' },
  },
  {
    id: 'com.tavily/mcp',
    name: 'Tavily AI 搜索',
    enName: 'Tavily Search',
    category: 'search',
    author: 'Tavily',
    origin: 'vendor',
    featured: true,
    description: '专为 AI Agent 打造的实时联网搜索与网页正文提取 MCP（需 API Key）。',
    enDescription: 'Real-time AI web search and clean content extraction MCP server.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', 'tavily-mcp@latest'],
    env: { TAVILY_API_KEY: '' },
  },
  {
    id: 'dev.firecrawl/mcp',
    name: 'Firecrawl 网页抓取',
    enName: 'Firecrawl',
    category: 'search',
    author: 'Firecrawl',
    origin: 'vendor',
    description: 'Firecrawl 官方 MCP：整站抓取、动态页面渲染与结构化 Markdown 提取（需 API Key）。',
    enDescription: 'Official Firecrawl MCP server for web scraping, crawling, and structured extraction.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', 'firecrawl-mcp'],
    env: { FIRECRAWL_API_KEY: '' },
  },
  {
    id: 'ai.exa/mcp',
    name: 'Exa 语义搜索',
    enName: 'Exa Search',
    category: 'search',
    author: 'Exa',
    origin: 'vendor',
    description: 'Exa 官方神经网络语义搜索引擎 MCP：深度检索论文、技术文章与实时网页（需 API Key）。',
    enDescription: 'Official Exa neural web search MCP server for deep research and technical lookup.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', 'exa-mcp-server'],
    env: { EXA_API_KEY: '' },
  },
  {
    id: 'com.brave/search-mcp',
    name: 'Brave Search',
    enName: 'Brave Search',
    category: 'search',
    author: 'Brave',
    origin: 'vendor',
    description: 'Brave 官方网页与本地搜索 MCP：隐私友好的实时联网检索（需 API Key）。',
    enDescription: 'Official Brave web and local search MCP server.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    env: { BRAVE_API_KEY: '' },
  },
  {
    id: 'com.slack/mcp',
    name: 'Slack',
    enName: 'Slack',
    category: 'workspace',
    author: 'Slack',
    origin: 'vendor',
    description: 'Slack 官方 MCP：读取频道消息、检索团队对话与发送通知（需 Bot Token & Team ID）。',
    enDescription: 'Official Slack MCP server to read channels, search threads, and post updates.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@modelcontextprotocol/server-slack'],
    env: { SLACK_BOT_TOKEN: '', SLACK_TEAM_ID: '' },
  },
  {
    id: 'com.larksuite/mcp',
    name: '飞书 / Lark',
    enName: 'Lark / Feishu',
    category: 'workspace',
    author: '飞书 / Lark',
    origin: 'vendor',
    description: '飞书开放平台官方 MCP：读写云文档、多维表格、群消息与日程（需 App ID & Secret）。',
    enDescription: 'Official Lark / Feishu MCP server for docs, bitables, messages, and calendar.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp', '-a', '${LARK_APP_ID}', '-s', '${LARK_APP_SECRET}'],
    env: { LARK_APP_ID: '', LARK_APP_SECRET: '' },
  },
  {
    id: 'com.amap/mcp',
    name: '高德地图',
    enName: 'Amap Maps',
    category: 'maps',
    author: '高德地图',
    origin: 'vendor',
    description: '高德地图官方 MCP：地理编码、路线规划、周边 POI 检索与天气查询（需 API Key）。',
    enDescription: 'Official Amap Maps MCP server for geocoding, routing, POI search, and weather.',
    transport: 'stdio',
    command: NPX_CMD,
    args: ['-y', '@amap/amap-maps-mcp-server'],
    env: { AMAP_MAPS_API_KEY: '' },
  },
]

export const BUILTIN_PLUGINS = [
  {
    id: 'chrome-devtools',
    name: '连接日常 Chrome',
    enName: 'Chrome Browser Control',
    category: 'official',
    description: '允许授权项目中的 Agent 使用日常 Chrome 的标签页和登录状态。开发预览内置独立浏览器，无需启用。',
    enDescription: 'Use your existing Chrome tabs and sign-ins in allowed projects. The built-in preview works independently.',
    defaultEnabled: false,
    capabilities: ['browser', 'dom', 'network', 'screenshot'],
    setupHint: '默认复用本机 npx 运行官方浏览器控制扩展，无需手动修改各智能体全局配置。',
    enSetupHint: 'Runs via local npx and soft-links automatically without modifying global agent configs.',
    runtimeServer: null, // Managed directly by acp-host chrome-devtools resolver so toggle controls it cleanly
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare 官方连接器',
    enName: 'Cloudflare Official',
    category: 'official',
    description: '一键接入 Cloudflare 官方远程工具（Workers / D1 / R2 / KV / DNS / 文档），自动软链路到智能体。',
    enDescription: 'Connect Cloudflare official tools (Workers, D1, R2, KV, DNS, docs) via soft-link.',
    defaultEnabled: false,
    capabilities: ['workers', 'r2', 'd1', 'dns', 'docs'],
    setupHint: '启用后自动通过 npx mcp-remote 接入 Cloudflare 官方端点（首次调用按浏览器提示完成 OAuth 授权）。',
    enSetupHint: 'Connects via npx mcp-remote to Cloudflare official endpoint (complete OAuth in browser on first use).',
    runtimeServer: {
      name: 'cloudflare_official',
      command: NPX_CMD,
      args: ['-y', 'mcp-remote', 'https://docs.mcp.cloudflare.com/mcp'],
      env: {},
    },
  },
  {
    id: 'playwright',
    name: 'Playwright 浏览器自动化',
    enName: 'Playwright Automation',
    category: 'official',
    description: '官方无头/有头网页操作与端到端测试能力，启用后自动软链路给外部编码智能体。',
    enDescription: 'Official browser automation & E2E testing connector, soft-linked to external coding agents.',
    defaultEnabled: false,
    capabilities: ['e2e', 'web_actions', 'screenshots'],
    setupHint: '启用后自动以隔离配置挂载 @playwright/mcp，适合前端回归验证与网页任务。',
    enSetupHint: 'Mounts @playwright/mcp in an isolated per-session config for web tasks and E2E checks.',
    runtimeServer: {
      name: 'playwright_official',
      command: NPX_CMD,
      args: ['-y', '@playwright/mcp@latest'],
      env: {},
    },
  },
  {
    id: 'xcode',
    name: 'Xcode 与 iOS 模拟器',
    enName: 'Xcode & iOS Simulator',
    category: 'developer',
    description: '使用 Xcode 27 自带的官方工具编译、运行应用，并点按、滑动和检查 iOS 模拟器。在含 Xcode 工程的项目中自动启用。',
    enDescription: 'Build, run and operate apps in the iOS Simulator with the tools that ship with Xcode 27. Active in projects with an Xcode project.',
    defaultEnabled: true,
    capabilities: ['build', 'simulator', 'preview', 'tests'],
    setupHint: '首次使用时 Xcode 会弹窗询问是否允许该智能体，同意即可。',
    enSetupHint: 'Xcode asks once whether to allow the agent.',
    runtimeServer: { name: 'xcode', command: '/usr/bin/xcrun', args: ['mcpbridge'], env: {} },
  },
  {
    id: 'office-docs',
    name: '办公文档套件',
    enName: 'Office Docs',
    category: 'productivity',
    description: '支持生成与预览 PPT、Word、Excel、PDF 与视频等真实可编辑文件。',
    enDescription: 'Create and preview real editable PPT, Word, Excel, PDF, and video files.',
    defaultEnabled: true,
    capabilities: ['pptx', 'docx', 'xlsx', 'pdf', 'video', 'markdown'],
    setupHint: '内置 PPTX 幻灯片 / Word / Excel / PDF / 视频预览器，结合本机 Node / Python 即可直接产出文件。',
    enSetupHint: 'Built-in PPTX slides, Word, Excel, PDF, and video previewers with local Node/Python generation.',
    runtimeServer: null,
  },
  {
    id: 'github',
    name: 'GitHub 协作',
    enName: 'GitHub',
    category: 'developer',
    description: '连接本机 gh 登录态或自定义扩展，审查 PR、管理 Issue、查看 CI 与分支状态。',
    enDescription: 'Connect local gh auth or custom extension to review PRs, issues, and CI.',
    defaultEnabled: true,
    capabilities: ['repos', 'issues', 'pull_requests', 'actions'],
    setupHint: '在本机终端执行 `gh auth login` 即可自动识别状态（绝不读取或回传 Token）。',
    enSetupHint: 'Run `gh auth login` in your terminal to connect automatically (tokens are never read or returned).',
    runtimeServer: null,
  },
]

let xcodeTools = null
/** Xcode 27 and later. Asked once: a new Xcode is picked up when the app restarts. */
function hasXcodeTools() {
  if (process.platform !== 'darwin') return false
  try { xcodeTools ??= Boolean(execFileSync('/usr/bin/xcrun', ['--find', 'mcpbridge'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).length) } catch { xcodeTools = false }
  return xcodeTools
}

/** Its fifty tools only help where there is something to build. Looks a few folders deep. */
export function hasXcodeProject(dir, depth = 3) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
  const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !/^(?:node_modules|Pods|build|dist|target|DerivedData|vendor)$/.test(e.name))
  return folders.some((e) => /\.(?:xcodeproj|xcworkspace)$/.test(e.name)) ||
    (depth > 1 && folders.slice(0, 60).some((e) => hasXcodeProject(join(dir, e.name), depth - 1)))
}

async function probeGitRepo(dirPath) {
  try {
    const gitEntry = await lstat(join(dirPath, '.git')).catch(() => null)
    if (!gitEntry) return { isGit: false, branch: null }
    const { stdout } = await execFileAsync('git', ['-C', dirPath, 'symbolic-ref', '--quiet', 'HEAD'], {
      env: projectGitEnv(),
      timeout: 2500,
      windowsHide: true,
      maxBuffer: 16 * 1024,
    })
    const branch = stdout.trimEnd().replace(/^refs\/heads\//, '') || null
    return { isGit: true, branch }
  } catch {
    return { isGit: true, branch: null }
  }
}

async function probeBinary(cmd, args) {
  try {
    await execFileAsync(cmd, args, {
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 16 * 1024,
    })
    return true
  } catch {
    return false
  }
}

function resolveBundledNpxCli() {
  for (const candidate of [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function parseSkillFrontmatter(rawText, fallbackName) {
  const text = String(rawText || '')
  let name = fallbackName
  let description = ''
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (fm) {
    const block = fm[1]
    const nMatch = /^name\s*:\s*(.+)$/m.exec(block)
    const dMatch = /^description\s*:\s*(.+)$/m.exec(block)
    if (nMatch) name = cleanStr(nMatch[1].replace(/^['"]|['"]$/g, ''), 64) || fallbackName
    if (dMatch) description = cleanStr(dMatch[1].replace(/^['"]|['"]$/g, ''), 240)
  }
  if (!description) {
    const body = fm ? text.slice(fm[0].length) : text
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find((l) => l.length > 4)
    if (firstLine) description = cleanStr(firstLine, 200)
  }
  return { name, description }
}

function redactSecretStrings(text, secrets) {
  let out = String(text || '')
  for (const s of secrets || []) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.split(s).join('***')
    }
  }
  return out
    .replace(/\b(?:ghp|gho|ghu|ghs|sk|xoxb|xoxp|Bearer)[_\-\s][A-Za-z0-9._-]{10,}\b/g, '***')
    .slice(-1500)
}

function sanitizeArgsForPublic(args) {
  if (!Array.isArray(args)) return []
  const out = []
  let maskNextHeader = false
  for (const raw of args) {
    const s = String(raw ?? '')
    if (maskNextHeader) {
      maskNextHeader = false
      const colon = s.indexOf(':')
      out.push(colon > 0 ? `${s.slice(0, colon)}: ***` : '***')
      continue
    }
    if (s === '--header' || s === '-H') {
      maskNextHeader = true
      out.push(s)
      continue
    }
    const inlineHeader = /^(--header=|-H=)([^:]+):(.*)$/.exec(s)
    if (inlineHeader) {
      out.push(`${inlineHeader[1]}${inlineHeader[2]}: ***`)
      continue
    }
    out.push(s)
  }
  return out
}

const SCRIPT_INTERPRETER_BINS = new Set([
  'node', 'node.exe', 'python', 'python3', 'python.exe', 'deno', 'bun', 'ruby', 'bash', 'sh', 'zsh',
])
const INTERPRETER_INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '-m'])
const INTERPRETER_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--env-file', '--conditions', '-C'])

function expandHomePath(p) {
  if (typeof p !== 'string') return ''
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

export function findMissingLocalMcpTarget(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.transport === 'http') return null
  const command = String(entry.command || '').trim()
  if (!command) return null
  const expandedCmd = expandHomePath(command)
  if (isAbsolute(expandedCmd) && !existsSync(expandedCmd)) {
    return command
  }
  const base = basename(expandedCmd).toLowerCase()
  if (!SCRIPT_INTERPRETER_BINS.has(base)) return null
  const args = Array.isArray(entry.args) ? entry.args : []
  for (let i = 0; i < args.length; i++) {
    const tok = String(args[i] ?? '').trim()
    if (!tok) continue
    if (tok === '--') break
    if (INTERPRETER_INLINE_FLAGS.has(tok)) return null
    if (INTERPRETER_VALUE_FLAGS.has(tok)) {
      i++
      continue
    }
    if (tok.startsWith('-')) continue
    const expandedArg = expandHomePath(tok)
    if (isAbsolute(expandedArg) && !existsSync(expandedArg)) {
      return tok
    }
    break
  }
  return null
}

function resolveRuntimeHeaders(headersMap, extraEnv = null) {
  const out = {}
  for (const [k, rawVal] of Object.entries(headersMap || {})) {
    const val = resolveEnvValue(rawVal, extraEnv).trim()
    if (val) out[k] = val
  }
  return out
}

function sanitizeCustomPluginForPublic(p) {
  const rawEnv = p?.env && typeof p.env === 'object' && !Array.isArray(p.env) ? p.env : {}
  const envKeys = Object.keys(rawEnv).length > 0
    ? Object.keys(rawEnv).slice(0, 32)
    : Array.isArray(p?.envKeys)
      ? p.envKeys.slice(0, 32)
      : []
  const envRefs = {}
  const missingEnvKeys = []
  for (const k of envKeys) {
    const v = rawEnv[k]
    if (v === undefined) continue
    if (!String(v).trim()) {
      missingEnvKeys.push(k)
    } else if (isEnvReference(v)) {
      envRefs[k] = v
    }
  }
  const rawHeaders = p?.headers && typeof p.headers === 'object' && !Array.isArray(p.headers) ? p.headers : {}
  const headerKeys = Object.keys(rawHeaders).slice(0, 16)
  return {
    id: p.id,
    name: p.name,
    catalogId: p.catalogId || null,
    description: p.description || '',
    transport: p.transport === 'http' ? 'http' : 'stdio',
    url: p.url || '',
    command: p.command,
    args: sanitizeArgsForPublic(p.args),
    envKeys,
    envRefs,
    missingEnvKeys,
    headerKeys,
    missingTarget: findMissingLocalMcpTarget(p),
    agents: normalizeScopeList(p.agents),
    projects: normalizeScopeList(p.projects),
    sourceAgents: Array.isArray(p.sourceAgents) ? p.sourceAgents.slice(0, 12) : [],
    disabledTools: Array.isArray(p.disabledTools) ? p.disabledTools.slice(0, 200) : [],
    lastCheck: p.lastCheck || null,
    enabled: p.enabled !== false,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
}

const SKIP_DISCOVERED_MCP_NAMES = new Set(['workbench_agents', 'hsocial-collab', 'hsocial_collab'])

/**
 * Parse `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]` sections from `~/.codex/config.toml`.
 * Read-only, zero eval, never logs secret values.
 */
export function parseCodexTomlMcpServers(tomlText) {
  const servers = {}
  let currentName = null
  let currentSub = null // null | 'env' | 'http_headers'
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const secMatch = /^\[([^\]]+)\]$/.exec(line)
    if (secMatch) {
      const sec = secMatch[1].trim()
      const m = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+?))(?:\.(env|http_headers))?$/.exec(sec)
      if (m) {
        currentName = m[1] || m[2] || m[3]
        currentSub = m[4] || null
        if (!servers[currentName]) servers[currentName] = { env: {}, headers: {} }
      } else {
        currentName = null
        currentSub = null
      }
      continue
    }
    if (!currentName) continue
    const kvMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/.exec(line)
    if (!kvMatch) continue
    const key = kvMatch[1].replace(/^["']|["']$/g, '')
    // Strip inline comment outside quotes
    let valRaw = kvMatch[2].trim()
    if (!valRaw.startsWith('[') && !valRaw.startsWith('{')) {
      const hashIdx = valRaw.indexOf(' #')
      if (hashIdx > 0) valRaw = valRaw.slice(0, hashIdx).trim()
    }
    const target = servers[currentName]
    if (currentSub === 'env') {
      const strMatch = /^"(.*)"$|^'(.*)'$/.exec(valRaw)
      if (strMatch) target.env[key] = strMatch[1] ?? strMatch[2] ?? ''
      continue
    }
    if (currentSub === 'http_headers') {
      const strMatch = /^"(.*)"$|^'(.*)'$/.exec(valRaw)
      if (strMatch) target.headers[key] = strMatch[1] ?? strMatch[2] ?? ''
      continue
    }
    if (key === 'command' || key === 'url' || key === 'bearer_token_env_var') {
      const strMatch = /^"(.*)"$|^'(.*)'$/.exec(valRaw)
      if (strMatch) target[key] = strMatch[1] ?? strMatch[2] ?? ''
    } else if (key === 'enabled') {
      target.disabled = valRaw === 'false'
    } else if (key === 'args' && valRaw.startsWith('[')) {
      try {
        const jsonLike = valRaw.replace(/'([^']*)'/g, '"$1"')
        const arr = JSON.parse(jsonLike)
        if (Array.isArray(arr)) target.args = arr.map((a) => String(a))
      } catch {
        const items = [...valRaw.matchAll(/"([^"]*)"|'([^']*)'/g)].map((x) => x[1] ?? x[2] ?? '')
        if (items.length > 0) target.args = items
      }
    }
  }
  return servers
}

function parseCodexTomlEnabledPlugins(tomlText) {
  const plugins = new Map() // "plugin@marketplace" -> boolean
  let current = null
  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const secMatch = /^\[([^\]]+)\]$/.exec(line)
    if (secMatch) {
      const sec = secMatch[1].trim()
      const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_@.-]+))$/.exec(sec)
      current = m ? (m[1] || m[2] || m[3]) : null
      if (current && !plugins.has(current)) plugins.set(current, true)
      continue
    }
    if (!current) continue
    const kv = /^enabled\s*=\s*(true|false)\b/.exec(line)
    if (kv) plugins.set(current, kv[1] === 'true')
  }
  return plugins
}

function expandPluginRootInEntry(raw, pluginDir) {
  if (!raw || typeof raw !== 'object' || !pluginDir) return raw
  const replaceStr = (s) =>
    typeof s === 'string'
      ? s
          .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginDir)
          .replace(/\$\{PLUGIN_ROOT\}/g, pluginDir)
          .replace(/\$\{extensionPath\}/g, pluginDir)
      : s
  const out = { ...raw }
  if (typeof out.command === 'string') out.command = replaceStr(out.command)
  else if (Array.isArray(out.command)) out.command = out.command.map(replaceStr)
  if (Array.isArray(out.args)) out.args = out.args.map(replaceStr)
  if (out.env && typeof out.env === 'object' && !Array.isArray(out.env)) {
    out.env = Object.fromEntries(Object.entries(out.env).map(([k, v]) => [k, replaceStr(v)]))
  }
  return out
}

function normalizeExternalMcpEntry(name, raw) {
  if (!raw || typeof raw !== 'object') return null
  const cleanName = cleanStr(name, 64)
  if (!cleanName || SKIP_DISCOVERED_MCP_NAMES.has(cleanName.toLowerCase())) return null
  const env = sanitizeEnvMap(raw.env || raw.environment)
  const headers = sanitizeHeadersMap(raw.headers || raw.http_headers)
  const bearerVar = typeof raw.bearer_token_env_var === 'string' ? cleanStr(raw.bearer_token_env_var, 80) : ''
  if (bearerVar && /^[A-Za-z_][A-Za-z0-9_]*$/.test(bearerVar) && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
    headers.Authorization = `Bearer \${${bearerVar}}`
  }
  const disabled = Boolean(raw.disabled) || raw.enabled === false
  const url = typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url.trim())
    ? raw.url.trim()
    : typeof raw.serverUrl === 'string' && /^https?:\/\//i.test(raw.serverUrl.trim())
      ? raw.serverUrl.trim()
      : ''
  if (url) {
    const args = ['-y', 'mcp-remote', url]
    for (const [hk, hv] of Object.entries(headers)) {
      args.push('--header', `${hk}: ${hv}`)
    }
    return {
      name: cleanName,
      transport: 'http',
      url,
      command: NPX_CMD,
      args,
      env,
      headers,
      disabled,
    }
  }
  let command = ''
  let args = []
  if (Array.isArray(raw.command) && raw.command.length > 0) {
    command = cleanStr(raw.command[0], 240)
    args = raw.command.slice(1).map((a) => cleanStr(a, 300)).filter(Boolean).slice(0, 32)
  } else {
    command = cleanStr(raw.command, 240)
    args = Array.isArray(raw.args) ? raw.args.map((a) => cleanStr(a, 300)).filter(Boolean).slice(0, 32) : []
  }
  if (!command) return null
  return {
    name: cleanName,
    transport: 'stdio',
    url: '',
    command,
    args,
    env,
    headers,
    disabled,
  }
}

/**
 * Spawn an MCP stdio server briefly, perform MCP JSON-RPC `initialize` + `tools/list`,
 * and return discovered tools + masked stderr without leaking any secret values.
 */
async function probeMcpStdioServer({ command, args = [], env = {}, timeoutMs = 15000 }) {
  const { resolved, missing } = resolveServerRuntimeEnv(env)
  if (missing.length > 0) {
    return {
      status: 'needs_config',
      checkedAt: new Date().toISOString(),
      tools: [],
      error: `缺少必填环境变量：${missing.join(', ')}`,
      stderrTail: '',
    }
  }
  const secretValues = Object.values(resolved).filter((v) => v && v.length >= 6)
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)

  return new Promise((resolveProbe) => {
    let finished = false
    let stderrBuf = ''
    let stdoutBuf = ''
    let child
    const done = (result) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try {
        child?.kill('SIGTERM')
      } catch {}
      setTimeout(() => {
        try {
          child?.kill('SIGKILL')
        } catch {}
      }, 400).unref?.()
      resolveProbe({
        ...result,
        checkedAt: new Date().toISOString(),
        stderrTail: redactSecretStrings(stderrBuf, secretValues),
      })
    }

    const timer = setTimeout(() => {
      const authHint = /oauth|login|sign.?in|authorize|unauthorized|401|consent/i.test(stderrBuf)
      done({
        status: authHint ? 'needs_auth' : 'error',
        tools: [],
        error: authHint ? '需要完成 OAuth 或账号登录授权' : '连接 MCP 服务超时（15 秒未返回工具列表）',
      })
    }, timeoutMs)

    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: isWinCmd,
        env: { ...process.env, ...resolved },
      })
    } catch (err) {
      return done({
        status: 'error',
        tools: [],
        error: `启动失败：${err instanceof Error ? err.message : String(err)}`,
      })
    }

    const sendJson = (obj) => {
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`)
      } catch {}
    }

    let initialized = false
    const handleMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.id === 1 && !initialized) {
        if (msg.error) {
          return done({
            status: 'error',
            tools: [],
            error: cleanStr(msg.error.message || 'MCP initialize 失败', 240),
          })
        }
        initialized = true
        sendJson({ jsonrpc: '2.0', method: 'notifications/initialized' })
        sendJson({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      } else if (msg.id === 2) {
        if (msg.error) {
          return done({
            status: 'error',
            tools: [],
            error: cleanStr(msg.error.message || 'tools/list 失败', 240),
          })
        }
        const rawTools = Array.isArray(msg.result?.tools) ? msg.result.tools : []
        const tools = rawTools.slice(0, 200).map((t) => ({
          name: cleanStr(t?.name, 120),
          description: cleanStr(t?.description, 220),
        })).filter((t) => t.name)
        done({
          status: 'connected',
          tools,
          error: null,
        })
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      // Support both newline-delimited JSON and Content-Length framing
      while (stdoutBuf.length > 0) {
        if (stdoutBuf.startsWith('Content-Length:')) {
          const headerEnd = stdoutBuf.indexOf('\r\n\r\n')
          if (headerEnd < 0) break
          const header = stdoutBuf.slice(0, headerEnd)
          const lenMatch = /Content-Length:\s*(\d+)/i.exec(header)
          const bodyLen = lenMatch ? Number(lenMatch[1]) : 0
          const total = headerEnd + 4 + bodyLen
          if (Buffer.byteLength(stdoutBuf, 'utf8') < total) break
          const body = stdoutBuf.slice(headerEnd + 4, headerEnd + 4 + bodyLen)
          stdoutBuf = stdoutBuf.slice(headerEnd + 4 + bodyLen)
          try {
            handleMessage(JSON.parse(body))
          } catch {}
        } else {
          const nl = stdoutBuf.indexOf('\n')
          if (nl < 0) break
          const line = stdoutBuf.slice(0, nl).trim()
          stdoutBuf = stdoutBuf.slice(nl + 1)
          if (!line || !line.startsWith('{')) continue
          try {
            handleMessage(JSON.parse(line))
          } catch {}
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4000)
    })

    child.on('error', (err) => {
      done({
        status: 'error',
        tools: [],
        error: `进程启动失败：${err.message}`,
      })
    })

    child.on('close', (code) => {
      if (finished) return
      const authHint = /oauth|login|sign.?in|authorize|unauthorized|401/i.test(stderrBuf)
      done({
        status: authHint ? 'needs_auth' : 'error',
        tools: [],
        error: authHint ? '需要完成 OAuth 或账号登录授权' : `进程异常退出（code ${code ?? -1}）`,
      })
    })

    sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hsocial-workbench', version: '0.5.0' },
      },
    })
  })
}

/** What a server really is, whatever name it was given: its address, its package, or its program. */
export function mcpSignature({ url = '', command = '', args = [] } = {}) {
  const target = url || (args.includes('mcp-remote') ? args.find((a) => /^https?:\/\//i.test(a)) : '')
  if (target) return `url:${target.toLowerCase().replace(/\/+$/, '')}`
  const program = basename(String(command)).replace(/\.(?:cmd|exe)$/i, '').toLowerCase()
  const rest = args.map(String)
  if (['npx', 'bunx', 'pnpx', 'uvx', 'pipx'].includes(program)) {
    const pkg = rest.find((a) => !a.startsWith('-') && !['run', 'dlx', 'exec'].includes(a))
    // Same package with other options can be another account or database.
    const options = rest.slice(rest.indexOf(pkg) + 1).filter((a) => !/^--?(?:y|yes|stdio)$/.test(a))
    return `pkg:${String(pkg ?? '').replace(/(.)@[^/@]*$/, '$1').toLowerCase()} ${options.join(' ')}`.trim()
  }
  return `run:${program} ${rest.join(' ')}`.trim()
}

/** Core identity ignoring version and extra CLI flags, matching desktop/src/lib/mcp-identity.ts. */
export function mcpCoreIdentity({ url = '', command = '', args = [] } = {}) {
  const rest = Array.isArray(args) ? args.map(String) : []
  const target = url || (rest.includes('mcp-remote') ? rest.find((a) => /^https?:\/\//i.test(a)) : '')
  if (target) return `url:${target.toLowerCase().replace(/\/+$/, '')}`
  const program = basename(String(command)).replace(/\.(?:cmd|exe)$/i, '').toLowerCase()
  if (['npx', 'bunx', 'pnpx', 'uvx', 'pipx'].includes(program)) {
    const pkg = rest.find((a) => !a.startsWith('-') && !['run', 'dlx', 'exec'].includes(a)) ?? ''
    return `pkg:${String(pkg).replace(/(.)@[^/@]*$/, '$1').toLowerCase()}`
  }
  return `run:${program} ${rest.join(' ')}`.trim()
}

/** An MCP published in the marketplace, in the shape of the built-in catalogue. */
function marketEntry(item) {
  const spec = item?.kind === 'mcp' ? item.mcpSpec : null
  if (!spec?.url && !spec?.command) return null
  const transport = spec.transport || (spec.url ? 'http' : 'stdio')
  const url = typeof spec.url === 'string' ? spec.url.trim() : ''
  const headers = sanitizeHeadersMap(spec.headers)
  let command = cleanStr(spec.command || '', 200)
  let args = Array.isArray(spec.args) ? spec.args.map((a) => cleanStr(a, 300)).filter(Boolean) : []
  if (transport === 'http' && url && !command) {
    command = NPX_CMD
    args = ['-y', 'mcp-remote', url]
    for (const [hk, hv] of Object.entries(headers)) {
      args.push('--header', `${hk}: ${hv}`)
    }
  }
  const placeholderKeys = extractEnvPlaceholders(headers, args)
  const requiredKeys = [
    ...(Array.isArray(spec.requiredEnvKeys) ? spec.requiredEnvKeys : []),
    ...placeholderKeys,
  ]
  return {
    id: item.id,
    name: item.name,
    description: item.description || '',
    transport,
    url,
    command,
    args,
    headers,
    env: {
      ...Object.fromEntries(requiredKeys.map((key) => [cleanStr(key, 80), '']).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))),
      ...sanitizeEnvMap(spec.env),
    },
  }
}

/** Two entries for one server. Different keys or headers mean different accounts, and both stay. */
export function isSameMcp(a, b) {
  const agree = (x = {}, y = {}) => Object.entries(x).every(([k, v]) => !v || !y[k] || y[k] === v)
  return mcpSignature(a) === mcpSignature(b) && agree(a.env, b.env) && agree(a.headers, b.headers)
}

function isSameCoreWithCompatibleEnv(a, b) {
  const agree = (x = {}, y = {}) => Object.entries(x).every(([k, v]) => !v || !y[k] || y[k] === v)
  return mcpCoreIdentity(a) === mcpCoreIdentity(b) && agree(a.env, b.env) && agree(a.headers, b.headers)
}

async function probeMcpHttpServer({ url, headers = {}, env = {}, timeoutMs = 15000 }) {
  const { resolved, missing } = resolveServerRuntimeEnv(env)
  if (missing.length > 0) {
    return {
      status: 'needs_config',
      checkedAt: new Date().toISOString(),
      tools: [],
      error: `缺少必填环境变量：${missing.join(', ')}`,
      stderrTail: '',
    }
  }
  const secretValues = Object.values(resolved).filter((v) => v && v.length >= 6)
  const runtimeHeaders = resolveRuntimeHeaders(headers, resolved)
  const client = new Client({ name: 'hsocial-workbench', version: '1.0.0' }, { capabilities: {} })
  try {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: runtimeHeaders },
    })
    await client.connect(transport, { timeout: timeoutMs })
    const listed = await client.listTools({}, { timeout: timeoutMs })
    const rawTools = Array.isArray(listed?.tools) ? listed.tools : []
    const tools = rawTools.slice(0, 200).map((t) => ({
      name: cleanStr(t?.name, 120),
      description: cleanStr(t?.description, 220),
    })).filter((t) => t.name)
    return {
      status: 'connected',
      checkedAt: new Date().toISOString(),
      tools,
      error: null,
      stderrTail: '',
    }
  } catch (err) {
    const msg = redactSecretStrings(err instanceof Error ? err.message : String(err), secretValues)
    const code = Number(err?.code || 0)
    const needsAuth = code === 401 || code === 403 || /401|403|unauthorized|oauth|authorize|sign.?in/i.test(msg)
    return {
      status: needsAuth ? 'needs_auth' : 'error',
      checkedAt: new Date().toISOString(),
      tools: [],
      error: needsAuth ? '需要完成 OAuth 登录授权或检查 API Token 权限' : cleanStr(msg || '连接远程 MCP 失败', 240),
      stderrTail: msg,
    }
  } finally {
    await client.close().catch(() => {})
  }
}

export class WorkbenchManager {
  constructor({ homeDir, skillRoots = null, emitEvent = () => {}, log = () => {}, autoImport = false, onToolsChanged = () => {} }) {
    this.autoImport = autoImport
    this.onToolsChanged = onToolsChanged
    /** Servers the user removed. They are not picked up again from an agent's settings. */
    this.dismissedMcps = []
    /** Shared Google sign-in, see google-connect.mjs. */
    this.google = null
    this.dir = homeDir
    this.customSkillRoots = Array.isArray(skillRoots) ? skillRoots : null
    this.checkProjectAccess = process.platform === 'darwin' ? macProjectAccess() : null
    this.emitEvent = typeof emitEvent === 'function' ? emitEvent : () => {}
    this.log = typeof log === 'function' ? log : () => {}
    this.projects = []
    this.switchingProjects = new Set()
    this.instructions = ''
    this.artifactGuide = ''
    this.computerAccess = false // agents of local sessions may use every app without asking
    this.computerSilent = true // prefer background screenshot/AX/postToPid without raising windows
    this.computerFallback = 'strict' // 'strict' | 'idle_borrow'
    this.computerNotifyMode = 'once_silent' // 'once_silent' | 'island_pill'
    this.pluginStates = {} // pluginId -> boolean
    this.builtinScopes = {} // pluginId -> { agents, projects, lastCheck }
    this.skillStates = {} // skillId -> boolean (default true)
    this.skillAgents = {} // skillId -> string[] | null
    this.customPlugins = []
    this.discoveredMcps = []
    this._discoveredMcpSpecs = new Map()
    this.skills = []
    this.probes = {}
    this.saveChain = Promise.resolve()
    this.disposed = false
  }

  get files() {
    return {
      lock: join(this.dir, '.workbench.lock'),
      state: join(this.dir, 'workbench.json'),
    }
  }

  async init() {
    if (this.disposed) return this.getSnapshot()
    await ensureSecurePrivateDir(this.dir)
    const saved = await withFileTransaction(this.files.lock, () => readPrivateJsonStrict(this.files.state))
    if (saved && typeof saved === 'object') {
      this.instructions = typeof saved.instructions === 'string' ? saved.instructions.slice(0, 6000) : ''
      this.artifactGuide = typeof saved.artifactGuide === 'string' ? saved.artifactGuide.slice(0, MAX_ARTIFACT_GUIDE) : ''
      this.computerAccess = saved.computerAccess === true
      this.computerSilent = saved.computerSilent !== false
      this.computerFallback = saved.computerFallback === 'idle_borrow' ? 'idle_borrow' : 'strict'
      this.computerNotifyMode = saved.computerNotifyMode === 'island_pill' ? 'island_pill' : 'once_silent'
      this.projects = Array.isArray(saved.projects) ? saved.projects.slice(0, MAX_PROJECTS) : []
      this.pluginStates = saved.pluginStates && typeof saved.pluginStates === 'object' && !Array.isArray(saved.pluginStates)
        ? { ...saved.pluginStates }
        : {}
      this.builtinScopes = saved.builtinScopes && typeof saved.builtinScopes === 'object' && !Array.isArray(saved.builtinScopes)
        ? { ...saved.builtinScopes }
        : {}
      this.skillStates = saved.skillStates && typeof saved.skillStates === 'object' && !Array.isArray(saved.skillStates)
        ? { ...saved.skillStates }
        : {}
      this.skillAgents = saved.skillAgents && typeof saved.skillAgents === 'object' && !Array.isArray(saved.skillAgents)
        ? { ...saved.skillAgents }
        : {}
      this.customPlugins = Array.isArray(saved.customPlugins) ? saved.customPlugins.slice(0, MAX_CUSTOM_PLUGINS) : []
      this.dismissedMcps = Array.isArray(saved.dismissedMcps) ? saved.dismissedMcps.filter((x) => typeof x === 'string').slice(-200) : []
    }
    await Promise.all([this.refreshProbes(), this.scanSkills(), this.scanAgentMcps()])
    if (this.autoImport) await this.mergeAgentMcps().catch((err) => this.log('merging MCP servers failed', err?.message))
    this._emitUpdated()
    return this.getSnapshot()
  }

  dispose() {
    this.disposed = true
  }

  _persist() {
    if (this.disposed) return Promise.resolve()
    const payload = {
      v: 3,
      instructions: this.instructions,
      artifactGuide: this.artifactGuide,
      computerAccess: this.computerAccess,
      computerSilent: this.computerSilent,
      computerFallback: this.computerFallback,
      computerNotifyMode: this.computerNotifyMode,
      projects: this.projects,
      pluginStates: this.pluginStates,
      builtinScopes: this.builtinScopes,
      skillStates: this.skillStates,
      skillAgents: this.skillAgents,
      customPlugins: this.customPlugins,
      dismissedMcps: this.dismissedMcps,
    }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    const op = this.saveChain.then(async () => {
      await ensureSecurePrivateDir(this.dir)
      await withFileTransaction(this.files.lock, () => writeFileAtomic(this.files.state, text))
    })
    this.saveChain = op.catch((err) => {
      this.log('workbench-manager persist failed', err?.message)
    })
    return op
  }

  async setInstructions(value) {
    if (typeof value !== 'string' || value.length > 6000 || value.includes('\0')) throw new Error('个人指令最多 6000 字符')
    const previous = this.instructions
    this.instructions = value.trim()
    try { await this._persist() } catch (err) { this.instructions = previous; throw err }
    return { instructions: this.instructions }
  }

  getComputerPrefs() {
    return {
      silent: this.computerSilent !== false,
      fallback: this.computerFallback === 'idle_borrow' ? 'idle_borrow' : 'strict',
      notifyMode: this.computerNotifyMode === 'island_pill' ? 'island_pill' : 'once_silent',
    }
  }

  async setComputerAccess(on) {
    const previous = this.computerAccess
    this.computerAccess = Boolean(on)
    try { await this._persist() } catch (err) { this.computerAccess = previous; throw err }
  }

  async setComputerPrefs(patch = {}) {
    const applied = {}
    if (typeof patch.allowed === 'boolean') {
      applied.allowed = { prev: this.computerAccess, next: patch.allowed }
      this.computerAccess = patch.allowed
    }
    if (typeof patch.silent === 'boolean') {
      applied.silent = { prev: this.computerSilent, next: patch.silent }
      this.computerSilent = patch.silent
    }
    if (patch.fallback === 'strict' || patch.fallback === 'idle_borrow') {
      applied.fallback = { prev: this.computerFallback, next: patch.fallback }
      this.computerFallback = patch.fallback
    }
    if (patch.notifyMode === 'once_silent' || patch.notifyMode === 'island_pill') {
      applied.notifyMode = { prev: this.computerNotifyMode, next: patch.notifyMode }
      this.computerNotifyMode = patch.notifyMode
    }
    try {
      await this._persist()
    } catch (err) {
      if (applied.allowed && this.computerAccess === applied.allowed.next) this.computerAccess = applied.allowed.prev
      if (applied.silent && this.computerSilent === applied.silent.next) this.computerSilent = applied.silent.prev
      if (applied.fallback && this.computerFallback === applied.fallback.next) this.computerFallback = applied.fallback.prev
      if (applied.notifyMode && this.computerNotifyMode === applied.notifyMode.next) this.computerNotifyMode = applied.notifyMode.prev
      throw err
    }
    return { allowed: this.computerAccess, ...this.getComputerPrefs() }
  }

  /** The user's own design rules, added to the built-in artifact guide. */
  async setArtifactGuide(value) {
    if (typeof value !== 'string' || value.length > MAX_ARTIFACT_GUIDE || value.includes('\0')) throw new Error(`设计规范最多 ${MAX_ARTIFACT_GUIDE} 字符`)
    const previous = this.artifactGuide
    this.artifactGuide = value.trim()
    try { await this._persist() } catch (err) { this.artifactGuide = previous; throw err }
    return { instructions: this.artifactGuide }
  }

  _emitUpdated(changedProjectId) {
    if (this.disposed) return
    try {
      this.emitEvent({ channel: 'workbench:updated', ...this.getSnapshot(), ...(changedProjectId && { changedProjectId }) })
    } catch {}
  }

  listMcpCatalog() {
    const installedCatalogIds = new Set(this.customPlugins.map((c) => c.catalogId).filter(Boolean))
    return MCP_CATALOG.map((item) => ({
      id: item.id,
      name: item.name,
      enName: item.enName,
      category: item.category,
      origin: item.origin || 'vendor',
      author: item.author || 'Model Context Protocol',
      featured: Boolean(item.featured),
      description: item.description,
      enDescription: item.enDescription,
      transport: item.transport,
      url: item.url || '',
      command: item.command,
      args: [...item.args],
      requiredEnvKeys: [...new Set([...Object.keys(item.env || {}), ...extractEnvPlaceholders(item.headers, item.args)])],
      installed: installedCatalogIds.has(item.id),
    }))
  }

  async refreshProbes() {
    const bundledNpxCli = resolveBundledNpxCli()
    const [hasGh, ghAuthed, hasPython3, hasNode, hasNpx, hasLibreOffice] = await Promise.all([
      probeBinary('gh', ['--version']),
      probeBinary('gh', ['auth', 'status']),
      probeBinary('python3', ['--version']),
      probeBinary(process.execPath, ['--version']),
      bundledNpxCli
        ? probeBinary(process.execPath, [bundledNpxCli, '--version'])
        : probeBinary(NPX_CMD, ['--version']),
      probeBinary('soffice', ['--version']),
    ])
    this.probes = {
      'chrome-devtools': {
        status: this.isPluginEnabled('chrome-devtools') ? (hasNpx ? 'connected' : 'needs_setup') : 'disabled',
        npx: hasNpx,
      },
      cloudflare: {
        status: this.isPluginEnabled('cloudflare') ? (hasNpx ? 'connected' : 'needs_setup') : 'disabled',
        npx: hasNpx,
      },
      playwright: {
        status: this.isPluginEnabled('playwright') ? (hasNpx ? 'connected' : 'needs_setup') : 'disabled',
        npx: hasNpx,
      },
      xcode: { status: !hasXcodeTools() ? 'not_installed' : this.isPluginEnabled('xcode') ? 'connected' : 'disabled' },
      github: {
        status: hasGh ? (ghAuthed ? 'connected' : 'needs_auth') : 'not_installed',
        cliInstalled: hasGh,
        authenticated: hasGh && ghAuthed,
      },
      'office-docs': {
        status: hasNode || hasPython3 ? 'connected' : 'needs_setup',
        python3: hasPython3,
        node: hasNode,
        libreOffice: hasLibreOffice,
      },
      'social-pack': {
        status: !isSocialPluginInstalled()
          ? 'not_installed'
          : this.isPluginEnabled('social-pack')
            ? 'connected'
            : 'disabled',
        installed: isSocialPluginInstalled(),
      },
    }
    return this.probes
  }

  _skillSearchRoots() {
    if (this.customSkillRoots) return this.customSkillRoots
    const home = homedir()
    const roots = [
      { source: 'user', label: '~/.agents/skills', dir: join(home, '.agents', 'skills') },
      { source: 'user', label: '~/.claude/skills', dir: join(home, '.claude', 'skills') },
      { source: 'user', label: '~/.gemini/config/skills', dir: join(home, '.gemini', 'config', 'skills') },
      { source: 'workbench', label: 'workbench/skills', dir: join(this.dir, 'skills') },
    ]
    for (const proj of this.projects) {
      roots.push({
        source: 'project',
        label: proj.name,
        projectPath: proj.path,
        dir: join(proj.path, '.agents', 'skills'),
      })
    }
    return roots
  }

  /** 统一发现本机全部 Agent（Claude Code / Codex / Kimi Code / Antigravity / Gemini / Qwen / OpenCode / Cursor）已安装的 MCP 服务与插件。 */
  async scanAgentMcps(homeOverride = null) {
    const home = homeOverride || homedir()
    const jsonSources = [
      { agentId: 'claude-code', agentName: 'Claude Code', label: '~/.claude.json', file: join(home, '.claude.json') },
      { agentId: 'claude-code', agentName: 'Claude Code', label: '~/.claude/settings.json', file: join(home, '.claude', 'settings.json') },
      { agentId: 'claude-code', agentName: 'Claude Code', label: '~/.claude/mcp.json', file: join(home, '.claude', 'mcp.json') },
      { agentId: 'kimi', agentName: 'Kimi Code', label: '~/.kimi-code/mcp.json', file: join(home, '.kimi-code', 'mcp.json') },
      { agentId: 'kimi', agentName: 'Kimi Code', label: '~/.kimi/mcp.json', file: join(home, '.kimi', 'mcp.json') },
      { agentId: 'antigravity', agentName: 'Antigravity', label: '~/.gemini/config/mcp_config.json', file: join(home, '.gemini', 'config', 'mcp_config.json') },
      { agentId: 'antigravity', agentName: 'Antigravity', label: '~/.gemini/antigravity/mcp_config.json', file: join(home, '.gemini', 'antigravity', 'mcp_config.json') },
      { agentId: 'gemini', agentName: 'Gemini CLI', label: '~/.gemini/settings.json', file: join(home, '.gemini', 'settings.json') },
      { agentId: 'qwen', agentName: 'Qwen Code', label: '~/.qwen/settings.json', file: join(home, '.qwen', 'settings.json') },
      { agentId: 'opencode', agentName: 'OpenCode', label: '~/.config/opencode/opencode.json', file: join(home, '.config', 'opencode', 'opencode.json'), keyField: 'mcp' },
      { agentId: 'opencode', agentName: 'OpenCode', label: '~/.config/opencode/config.json', file: join(home, '.config', 'opencode', 'config.json'), keyField: 'mcp' },
      { agentId: 'cursor', agentName: 'Cursor', label: '~/.cursor/mcp.json', file: join(home, '.cursor', 'mcp.json') },
    ]

    const aggregated = new Map() // lowerName -> { spec, sources: [] }
    const addEntry = (rawName, rawEntry, sourceMeta) => {
      const norm = normalizeExternalMcpEntry(rawName, rawEntry)
      if (!norm) return
      const key = norm.name.toLowerCase()
      let item = aggregated.get(key)
      if (!item) {
        item = { spec: norm, sources: [], native: [] }
        aggregated.set(key, item)
      } else {
        // Merge non-empty env keys and prefer a healthy local target if the first agent's path was broken
        const mergedEnv = { ...(item.spec.env || {}) }
        for (const [ek, ev] of Object.entries(norm.env || {})) {
          if (ev && !String(mergedEnv[ek] || '').trim()) mergedEnv[ek] = ev
          else if (!(ek in mergedEnv)) mergedEnv[ek] = ev
        }
        const mergedHeaders = { ...(norm.headers || {}), ...(item.spec.headers || {}) }
        const preferNorm = Boolean(findMissingLocalMcpTarget(item.spec)) && !findMissingLocalMcpTarget(norm)
        item.spec = {
          ...(preferNorm ? norm : item.spec),
          env: mergedEnv,
          headers: mergedHeaders,
        }
      }
      if (!norm.disabled) item.native.push([sourceMeta.agentId, norm])
      if (!item.sources.some((s) => s.agentId === sourceMeta.agentId && s.configPath === sourceMeta.label)) {
        item.sources.push({
          agentId: sourceMeta.agentId,
          agentName: sourceMeta.agentName,
          configPath: sourceMeta.label,
          disabled: norm.disabled,
        })
      }
    }

    await Promise.all(
      jsonSources.map(async (src) => {
        try {
          const txt = await readFile(src.file, 'utf8')
          const parsed = JSON.parse(txt)
          const maps = [
            src.keyField && parsed?.[src.keyField] && typeof parsed[src.keyField] === 'object' ? parsed[src.keyField] : null,
            parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null,
          ].filter(Boolean)
          for (const map of maps) {
            for (const [name, entry] of Object.entries(map)) {
              addEntry(name, entry, src)
            }
          }
        } catch {}
      }),
    )

    // Servers that come with Claude Code plugins (`.mcp.json` or `.claude-plugin/plugin.json`)
    try {
      const claude = join(home, '.claude')
      const [installed, settings] = await Promise.all(['plugins/installed_plugins.json', 'settings.json'].map(async (f) => JSON.parse(await readFile(join(claude, f), 'utf8'))))
      for (const [id, records] of Object.entries(installed.plugins ?? {})) {
        const dir = [records].flat()[0]?.installPath
        if (!settings.enabledPlugins?.[id] || typeof dir !== 'string' || !isAbsolute(dir)) continue
        const map =
          (await readFile(join(dir, '.mcp.json'), 'utf8').then(JSON.parse).catch(() => null)) ??
          (await readFile(join(dir, '.claude-plugin', 'plugin.json'), 'utf8').then(JSON.parse).catch(() => null))
        const servers = map?.mcpServers && typeof map.mcpServers === 'object' ? map.mcpServers : map && !map.name && !map.version ? map : null
        if (!servers || typeof servers !== 'object') continue
        for (const [name, rawEntry] of Object.entries(servers)) {
          const entry = expandPluginRootInEntry(rawEntry, dir)
          if (!JSON.stringify(entry).includes('${CLAUDE_PLUGIN_')) {
            addEntry(name, entry, { agentId: 'claude-code', agentName: 'Claude Code', label: '~/.claude/plugins' })
          }
        }
      }
    } catch {}

    // Servers that come with Antigravity plugins (`~/.gemini/config/plugins/<name>/mcp.json` or `mcp_config.json`)
    for (const [agyLabel, agyRoot] of [
      ['~/.gemini/config/plugins', join(home, '.gemini', 'config')],
      ['~/.gemini/antigravity/plugins', join(home, '.gemini', 'antigravity')],
    ]) {
      try {
        const cfg = await readFile(join(agyRoot, 'config.json'), 'utf8').then(JSON.parse).catch(() => null)
        const pluginStates = cfg?.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {}
        const pluginsDir = join(agyRoot, 'plugins')
        const entries = await readdir(pluginsDir, { withFileTypes: true }).catch(() => [])
        for (const ent of entries) {
          if (!ent.name || ent.name.startsWith('.') || !ent.isDirectory() || ent.isSymbolicLink()) continue
          if (pluginStates[ent.name]?.enabled === false) continue
          const dir = join(pluginsDir, ent.name)
          const parsed =
            (await readFile(join(dir, 'mcp.json'), 'utf8').then(JSON.parse).catch(() => null)) ??
            (await readFile(join(dir, 'mcp_config.json'), 'utf8').then(JSON.parse).catch(() => null))
          const map = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null
          if (!map) continue
          for (const [name, rawEntry] of Object.entries(map)) {
            const entry = expandPluginRootInEntry(rawEntry, dir)
            const serialized = JSON.stringify(entry)
            if (serialized.includes('${PLUGIN_ROOT}') || serialized.includes('${CLAUDE_PLUGIN_')) continue
            addEntry(name, entry, {
              agentId: 'antigravity',
              agentName: 'Antigravity',
              label: `${agyLabel}/${ent.name}`,
            })
          }
        }
      } catch {}
    }

    // Servers that come with Gemini CLI & Qwen Code extensions (`~/.gemini/extensions/<name>/gemini-extension.json`, `~/.qwen/extensions/<name>/qwen-extension.json`)
    for (const extSpec of [
      { agentId: 'gemini', agentName: 'Gemini CLI', root: join(home, '.gemini', 'extensions'), manifest: 'gemini-extension.json', label: '~/.gemini/extensions' },
      { agentId: 'qwen', agentName: 'Qwen Code', root: join(home, '.qwen', 'extensions'), manifest: 'qwen-extension.json', label: '~/.qwen/extensions' },
    ]) {
      try {
        const enablement = await readFile(join(extSpec.root, 'extension-enablement.json'), 'utf8').then(JSON.parse).catch(() => null)
        const entries = await readdir(extSpec.root, { withFileTypes: true }).catch(() => [])
        for (const ent of entries) {
          if (!ent.name || ent.name.startsWith('.') || !ent.isDirectory() || ent.isSymbolicLink()) continue
          if (enablement?.[ent.name]?.enabled === false) continue
          const dir = join(extSpec.root, ent.name)
          const parsed = await readFile(join(dir, extSpec.manifest), 'utf8').then(JSON.parse).catch(() => null)
          const map = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null
          if (!map) continue
          for (const [name, rawEntry] of Object.entries(map)) {
            const entry = expandPluginRootInEntry(rawEntry, dir)
            addEntry(name, entry, {
              agentId: extSpec.agentId,
              agentName: extSpec.agentName,
              label: `${extSpec.label}/${ent.name}`,
            })
          }
        }
      } catch {}
    }

    // Codex `~/.codex/config.toml` + enabled user/curated Codex plugins under `~/.codex/plugins/cache/`
    try {
      const codexToml = await readFile(join(home, '.codex', 'config.toml'), 'utf8')
      const codexMap = parseCodexTomlMcpServers(codexToml)
      for (const [name, entry] of Object.entries(codexMap)) {
        addEntry(name, entry, {
          agentId: 'codex',
          agentName: 'Codex',
          label: '~/.codex/config.toml',
        })
      }
      const codexPlugins = parseCodexTomlEnabledPlugins(codexToml)
      const CODEX_INTERNAL_MARKETPLACES = new Set(['openai-bundled', 'openai-primary-runtime'])
      const cacheRoot = join(home, '.codex', 'plugins', 'cache')
      for (const [pluginKey, enabled] of codexPlugins.entries()) {
        if (!enabled) continue
        const atIdx = pluginKey.lastIndexOf('@')
        if (atIdx <= 0) continue
        const pluginName = pluginKey.slice(0, atIdx)
        const marketplace = pluginKey.slice(atIdx + 1)
        if (!pluginName || !marketplace || CODEX_INTERNAL_MARKETPLACES.has(marketplace)) continue
        const pluginVersionsDir = join(cacheRoot, marketplace, pluginName)
        const versions = (await readdir(pluginVersionsDir, { withFileTypes: true }).catch(() => []))
          .filter((e) => !e.name.startsWith('.') && e.isDirectory() && !e.isSymbolicLink())
          .map((e) => e.name)
          .sort()
        const latestVer = versions[versions.length - 1]
        if (!latestVer) continue
        const verDir = join(pluginVersionsDir, latestVer)
        const parsed = await readFile(join(verDir, '.mcp.json'), 'utf8').then(JSON.parse).catch(() => null)
        const map = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null
        if (!map) continue
        for (const [name, rawEntry] of Object.entries(map)) {
          const entry = expandPluginRootInEntry(rawEntry, verDir)
          if (entry?.enabled === false) continue
          addEntry(name, entry, {
            agentId: 'codex',
            agentName: 'Codex',
            label: `~/.codex/plugins/${pluginName}`,
          })
        }
      }
    } catch {}

    this._nativeMcps = new Map()
    for (const { native } of aggregated.values()) {
      for (const [agentId, spec] of native) this._nativeMcps.set(agentId, [...(this._nativeMcps.get(agentId) ?? []), spec])
    }
    const specs = new Map()
    const publicList = []
    for (const [key, { spec, sources }] of aggregated.entries()) {
      const managed = this._findManagedForDiscovered(key, spec)
      const id = `ext_${safeServerKey(spec.name, 'mcp')}`
      specs.set(key, { id, spec, sources })
      publicList.push({
        id,
        name: spec.name,
        transport: spec.transport,
        url: spec.url,
        command: spec.command,
        args: sanitizeArgsForPublic(spec.args),
        envKeys: Object.keys(spec.env || {}).slice(0, 32),
        headerKeys: Object.keys(spec.headers || {}).slice(0, 16),
        missingTarget: findMissingLocalMcpTarget(spec),
        sources,
        imported: Boolean(managed),
        managedId: managed?.id || null,
        isBuiltinHsocial: key === 'hsocial',
      })
    }
    publicList.sort((a, b) => Number(a.isBuiltinHsocial) - Number(b.isBuiltinHsocial) || b.sources.length - a.sources.length || a.name.localeCompare(b.name))
    this._discoveredMcpSpecs = specs
    this.discoveredMcps = publicList
    return publicList
  }

  /** 一键将各 Agent 上已发现的 MCP 纳入 hsocial 统一统筹库（跨所有 Agent 共享并防重复挂载）。 */
  async importDiscoveredMcps({ names = 'all', enable = true } = {}) {
    if (this.disposed) throw Object.assign(new Error('工作台服务已关闭'), { code: 'DISPOSED' })
    if (this._discoveredMcpSpecs.size === 0) {
      await this.scanAgentMcps()
    }
    const targetNames =
      names === 'all'
        ? [...this._discoveredMcpSpecs.keys()]
        : Array.isArray(names)
          ? names.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean)
          : [String(names || '').trim().toLowerCase()].filter(Boolean)

    const imported = []
    const skipped = []
    for (const key of targetNames) {
      if (key === 'hsocial') {
        skipped.push(key)
        continue
      }
      const found = this._discoveredMcpSpecs.get(key)
      if (!found) continue
      const sourceAgents = [...new Set(found.sources.map((s) => s.agentId))]
      const existing = this._findManagedForDiscovered(key, found.spec)
      if (existing) {
        existing.sourceAgents = [...new Set([...(existing.sourceAgents || []), ...sourceAgents])]
        const nextEnv = { ...(existing.env || {}) }
        for (const [ek, ev] of Object.entries(found.spec.env || {})) {
          if (ev && !String(nextEnv[ek] || '').trim()) nextEnv[ek] = ev
        }
        existing.env = nextEnv
        if (findMissingLocalMcpTarget(existing) && !findMissingLocalMcpTarget(found.spec)) {
          existing.command = found.spec.command
          existing.args = [...found.spec.args]
          existing.url = found.spec.url
          existing.transport = found.spec.transport
        }
        // Merging on its own never turns something back on that the user switched off.
        if (enable) existing.enabled = true
        existing.updatedAt = new Date().toISOString()
        imported.push(sanitizeCustomPluginForPublic(existing))
        continue
      }
      if (this.customPlugins.length >= MAX_CUSTOM_PLUGINS) break
      const now = new Date().toISOString()
      const plugin = {
        id: `mcp_${randomUUID().slice(0, 10)}`,
        catalogId: null,
        name: found.spec.name,
        description: `从 ${found.sources.map((s) => s.agentName).join(' / ')} 自动发现并由 hsocial 统一统筹`,
        transport: found.spec.transport,
        url: found.spec.url,
        command: found.spec.command,
        args: [...found.spec.args],
        env: { ...(found.spec.env || {}) },
        headers: { ...(found.spec.headers || {}) },
        agents: null,
        projects: null,
        sourceAgents,
        disabledTools: [],
        lastCheck: null,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      }
      this.customPlugins = [plugin, ...this.customPlugins]
      imported.push(sanitizeCustomPluginForPublic(plugin))
    }

    if (imported.length > 0) {
      await this._persist()
      await this.scanAgentMcps()
      this._toolsChanged()
    }
    return {
      importedCount: imported.length,
      skippedCount: skipped.length,
      imported,
      discoveredMcps: this.discoveredMcps,
    }
  }

  /** 统一发现本机与项目内全部 SKILL.md 技能，供所有外部 Agent 共享挂载。 */
  async scanSkills() {
    const roots = this._skillSearchRoots()
    const discovered = []
    const seenIds = new Set()

    for (const root of roots) {
      if (discovered.length >= MAX_SKILLS) break
      if (root.projectPath && this.checkProjectAccess) {
        try { await this.checkProjectAccess(root.projectPath) } catch { continue }
      }
      const dirInfo = await stat(root.dir).catch(() => null)
      if (!dirInfo?.isDirectory()) continue
      let entries = []
      try {
        entries = await readdir(root.dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (discovered.length >= MAX_SKILLS) break
        if (!entry.name || entry.name.startsWith('.')) continue
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        const skillDir = join(root.dir, entry.name)
        const skillFile = join(skillDir, 'SKILL.md')
        const st = await stat(skillFile).catch(() => null)
        if (!st?.isFile() || st.size > 256 * 1024) continue
        let content = ''
        try {
          content = await readFile(skillFile, 'utf8')
        } catch {
          continue
        }
        const { name, description } = parseSkillFrontmatter(content, entry.name)
        const id = `${root.source}:${safeServerKey(entry.name, 'skill')}`
        if (seenIds.has(id)) continue
        seenIds.add(id)
        discovered.push({
          id,
          slug: cleanStr(entry.name, 64),
          name,
          description,
          source: root.source,
          sourceLabel: root.label,
          path: skillFile,
          enabled: id in this.skillStates ? Boolean(this.skillStates[id]) : true,
          agents: normalizeScopeList(this.skillAgents[id]),
        })
      }
    }

    this.skills = discovered
    return this.skills
  }

  async toggleSkill(id, enabled, agents = undefined) {
    const key = cleanStr(id, 100)
    if (!key) throw Object.assign(new Error('技能 ID 不能为空'), { code: 'USAGE' })
    if (enabled !== undefined) {
      this.skillStates[key] = Boolean(enabled)
    }
    if (agents !== undefined) {
      const norm = normalizeScopeList(agents)
      if (norm) this.skillAgents[key] = norm
      else delete this.skillAgents[key]
    }
    this.skills = this.skills.map((s) =>
      s.id === key
        ? {
            ...s,
            enabled: key in this.skillStates ? Boolean(this.skillStates[key]) : s.enabled,
            agents: normalizeScopeList(this.skillAgents[key]),
          }
        : s,
    )
    await this._persist()
    this._emitUpdated()
    return { id: key, enabled: this.skillStates[key] !== false, agents: normalizeScopeList(this.skillAgents[key]) }
  }

  /** 按已发现且启用的技能 ID 或 slug 安全读取 SKILL.md 原文（供外部 Agent 调用 read_skill 或 UI 预览）。 */
  async readSkillContent(idOrSlug, { allowDisabled = false } = {}) {
    const q = cleanStr(idOrSlug, 100).toLowerCase()
    if (!q) throw Object.assign(new Error('请提供要读取的技能名称或 ID'), { code: 'USAGE' })
    if (this.skills.length === 0) await this.scanSkills()
    const match = this.skills.find(
      (s) =>
        (allowDisabled || s.enabled !== false) &&
        (s.id.toLowerCase() === q || s.slug.toLowerCase() === q || s.name.toLowerCase() === q),
    )
    if (!match) {
      throw Object.assign(new Error(`未找到已启用的技能「${idOrSlug}」`), { code: 'NOT_FOUND' })
    }
    const content = await readFile(match.path, 'utf8')
    return {
      id: match.id,
      slug: match.slug,
      name: match.name,
      source: match.source,
      sourceLabel: match.sourceLabel,
      content: content.slice(0, 128 * 1024),
    }
  }

  /** 返回匹配当前 agentId 与 projectId 的全部已启用官方 + 自定义 MCP 服务定义，供 acp-host 软链路注入。 */
  resolveRuntimeMcpServers({ agentId = null, projectId = null, skipMissingTargets = false } = {}) {
    const out = []
    if (this.google?.offered) out.push({ id: 'google', displayName: 'Google', name: 'hsocial_google', transport: 'builtin', command: '', args: [], env: {}, disabledTools: [], missingTarget: null, official: true })
    const usedNames = new Set()
    const normAgent = agentId ? cleanStr(agentId, 64) : null
    const normProject = projectId ? cleanStr(projectId, 64) : null

    // One of each: an agent never gets the same server twice under different names.
    // If the user already installed the same server natively in this agent (even with custom flags),
    // defer to the user's native installation and never mount a duplicate.
    const nativeForAgent = (normAgent && this._nativeMcps?.get(normAgent)) || []
    const seen = [...nativeForAgent]
    const isNew = (spec) => !seen.some((s) => isSameMcp(s, spec)) && Boolean(seen.push(spec))
    const hasNativeEquivalent = (spec) => nativeForAgent.some((n) => isSameCoreWithCompatibleEnv(n, spec))
    const matchesScope = (agents, projects) => {
      if (normAgent && Array.isArray(agents) && agents.length > 0 && !agents.includes(normAgent)) {
        return false
      }
      if (Array.isArray(projects) && projects.length > 0) {
        if (!normProject || !projects.includes(normProject)) return false
      }
      return true
    }

    const chrome = this.builtinScopes['chrome-devtools'] || {}
    if (this.isPluginEnabled('chrome-devtools') && matchesScope(chrome.agents, chrome.projects)) seen.push({ command: 'npx', args: ['chrome-devtools-mcp'] })
    for (const bp of BUILTIN_PLUGINS) {
      if (!bp.runtimeServer) continue
      if (!this.isPluginEnabled(bp.id)) continue
      if (bp.id === 'xcode') {
        const path = this.projects.find((p) => p.id === normProject)?.path
        if (!path || !this.hasXcodeTools() || !hasXcodeProject(path)) continue
      }
      const scope = this.builtinScopes[bp.id] || {}
      if (!matchesScope(scope.agents, scope.projects)) continue
      const srv = bp.runtimeServer
      if (usedNames.has(srv.name)) continue
      if (!isNew(srv)) continue
      usedNames.add(srv.name)
      const { resolved } = resolveServerRuntimeEnv(srv.env || {})
      out.push({
        id: bp.id,
        displayName: bp.name,
        name: srv.name,
        transport: srv.transport === 'http' && srv.url ? 'http' : 'stdio',
        url: srv.url || '',
        headers: srv.headers ? resolveRuntimeHeaders(srv.headers) : {},
        command: srv.command,
        args: [...srv.args],
        env: resolved,
        disabledTools: Array.isArray(scope.disabledTools) ? [...scope.disabledTools] : [],
        missingTarget: null,
        official: true,
      })
    }

    for (const cp of this.customPlugins) {
      if (cp.enabled === false) continue
      if (!matchesScope(cp.agents, cp.projects)) continue
      // If this MCP was imported from an agent's own native config and user left scope as global (`agents: null`),
      // avoid injecting a duplicate copy back into that same agent (it already loads its native entry),
      // while seamlessly sharing it with every OTHER agent under hsocial!
      if (normAgent && (!Array.isArray(cp.agents) || cp.agents.length === 0) && Array.isArray(cp.sourceAgents) && cp.sourceAgents.includes(normAgent)) {
        continue
      }
      if (hasNativeEquivalent(cp)) continue
      const { resolved, missing } = resolveServerRuntimeEnv(cp.env || {})
      if (missing.length > 0) continue
      const missingTarget = findMissingLocalMcpTarget(cp)
      if (skipMissingTargets && missingTarget) continue
      if (!isNew(cp)) continue
      const baseName = `plugin_${safeServerKey(cp.name || cp.id, 'custom')}`
      const uniqueName = usedNames.has(baseName) ? `${baseName}_${cp.id.slice(-4)}` : baseName
      usedNames.add(uniqueName)
      const isHttp = cp.transport === 'http' && typeof cp.url === 'string' && /^https?:\/\//i.test(cp.url.trim())
      out.push({
        id: cp.id,
        displayName: cp.name,
        name: uniqueName,
        transport: isHttp ? 'http' : 'stdio',
        url: isHttp ? cp.url.trim() : '',
        headers: isHttp ? resolveRuntimeHeaders(cp.headers || {}, resolved) : {},
        command: cp.command,
        args: resolveRuntimeArgs(Array.isArray(cp.args) ? cp.args : [], resolved),
        env: resolved,
        disabledTools: Array.isArray(cp.disabledTools) ? [...cp.disabledTools] : [],
        missingTarget,
        official: false,
      })
    }

    return out
  }

  /** 生成紧凑的统一技能索引摘要（支持按 agentId 过滤）。 */
  resolveActiveSkillsSummary(maxOrOpts = 24) {
    const maxItems = typeof maxOrOpts === 'number' ? maxOrOpts : Number(maxOrOpts?.maxItems || 24)
    const agentId = typeof maxOrOpts === 'object' && maxOrOpts?.agentId ? cleanStr(maxOrOpts.agentId, 64) : null
    const active = this.skills
      .filter((s) => s.enabled !== false && (!agentId || !s.agents || s.agents.length === 0 || s.agents.includes(agentId)))
      .slice(0, maxItems)
    if (active.length === 0) return ''
    const lines = ['[工作台统一技能库（按需阅读对应 SKILL.md 遵循规范）]']
    for (const s of active) {
      lines.push(`- ${s.name} (${s.path}): ${s.description || '专用技能'}`)
    }
    return lines.join('\n')
  }

  hasXcodeTools() {
    return hasXcodeTools()
  }

  isPluginEnabled(id) {
    const key = cleanStr(id, 64)
    if (key === 'social-pack' && !isSocialPluginInstalled()) return false
    const builtin = BUILTIN_PLUGINS.find((p) => p.id === key)
    if (builtin) {
      return key in this.pluginStates ? Boolean(this.pluginStates[key]) : builtin.defaultEnabled
    }
    const custom = this.customPlugins.find((p) => p.id === key)
    return custom ? custom.enabled !== false : false
  }

  async getEnrichedProjects() {
    const current = this.projects
    if (this.projectReads?.projects === current) return this.projectReads.result
    const result = this._readProjects(current)
    this.projectReads = { projects: current, result }
    try { return await result }
    finally { if (this.projectReads?.result === result) this.projectReads = null }
  }

  async _readProjects(projects) {
    const out = []
    for (const proj of projects) {
      // macOS may deny even the metadata lookup on a nested directory.
      // Keep the project selected and report the affected switch locally.
      try {
        await this.checkProjectAccess?.(proj.path)
      } catch (err) {
        if (err.code === 'PROJECT_ACCESS') {
          out.push({ ...proj, deniedFolder: err.folder, isGit: false, branch: null })
        } else {
          out.push({ ...proj, exists: false, isGit: false, branch: null })
        }
        continue
      }
      const info = await lstat(proj.path).catch(() => null)
      const validDir = Boolean(info && info.isDirectory() && !info.isSymbolicLink())
      const git = validDir ? await probeGitRepo(proj.path) : { isGit: false, branch: null }
      out.push({
        ...proj,
        exists: validDir,
        isGit: git.isGit,
        branch: git.branch,
      })
    }
    return out
  }

  getSnapshot() {
    const plugins = BUILTIN_PLUGINS.filter((p) => p.id !== 'xcode' || process.platform === 'darwin').map(({ runtimeServer: _rs, ...p }) => {
      const scope = this.builtinScopes[p.id] || {}
      return {
        ...p,
        enabled: this.isPluginEnabled(p.id),
        softLinked: Boolean(_rs) || p.id === 'chrome-devtools',
        agents: normalizeScopeList(scope.agents),
        projects: normalizeScopeList(scope.projects),
        lastCheck: scope.lastCheck || null,
        probe: this.probes[p.id] || { status: 'unconfigured' },
      }
    })
    return {
      projects: this.projects.map((p) => ({ ...p })),
      plugins,
      customPlugins: this.customPlugins.map(sanitizeCustomPluginForPublic),
      discoveredMcps: this.discoveredMcps.map((d) => ({ ...d, sources: d.sources.map((s) => ({ ...s })) })),
      mcpCatalog: this.listMcpCatalog(),
      skills: this.skills.map((s) => ({ ...s })),
      socialPackEnabled: this.isPluginEnabled('social-pack'),
      chromeDevtoolsEnabled: this.isPluginEnabled('chrome-devtools'),
      updatedAt: new Date().toISOString(),
    }
  }

  async getSnapshotAsync() {
    const projects = await this.getEnrichedProjects()
    return {
      ...this.getSnapshot(),
      projects,
    }
  }

  async addProject({ path: rawPath, name, defaultAgentId = '', defaultPermission = 'confirm_writes' } = {}) {
    if (this.disposed) throw Object.assign(new Error('工作台服务已关闭'), { code: 'DISPOSED' })
    if (this.projects.length >= MAX_PROJECTS) {
      throw Object.assign(new Error(`最多注册 ${MAX_PROJECTS} 个项目目录`), { code: 'USAGE' })
    }
    const cleanedPath = cleanStr(rawPath, 500)
    if (!cleanedPath) throw Object.assign(new Error('请输入项目目录路径'), { code: 'USAGE' })
    const absPath = resolve(cleanedPath)
    if (absPath === parse(absPath).root) {
      throw Object.assign(new Error('不允许直接注册磁盘根目录，请选择具体项目文件夹'), { code: 'USAGE' })
    }
    const lst = await lstat(absPath).catch(() => null)
    if (!lst) throw Object.assign(new Error('该目录不存在'), { code: 'NOT_FOUND' })
    if (lst.isSymbolicLink()) {
      throw Object.assign(new Error('出于安全考虑，不支持将符号链接注册为项目目录'), { code: 'USAGE' })
    }
    if (!lst.isDirectory()) {
      throw Object.assign(new Error('所选路径不是文件夹'), { code: 'USAGE' })
    }
    await this.checkProjectAccess?.(absPath)

    const dup = this.projects.find((p) => p.path === absPath)
    if (dup) {
      const git = await probeGitRepo(absPath)
      return { ...dup, exists: true, isGit: git.isGit, branch: git.branch }
    }

    const now = new Date().toISOString()
    const proj = {
      id: `prj_${randomUUID().slice(0, 10)}`,
      name: cleanStr(name, 64) || basename(absPath) || 'Project',
      path: absPath,
      defaultAgentId: cleanStr(defaultAgentId, 40),
      defaultPermission: VALID_PERMS.has(defaultPermission) ? defaultPermission : 'confirm_writes',
      shareExports: false,
      shareGit: false,
      createdAt: now,
      updatedAt: now,
    }
    this.projects = [proj, ...this.projects]
    await this._persist()
    await this.scanSkills()
    this._emitUpdated(proj.id)
    const git = await probeGitRepo(absPath)
    return { ...proj, exists: true, isGit: git.isGit, branch: git.branch }
  }

  previewProjects(remote) {
    return remote ? this.projects.filter((p) => p.shareExports === true) : this.projects
  }

  async setProjectExportSharing(id, enabled) {
    return this.setProjectSharing(id, 'shareExports', enabled)
  }

  async setProjectSharing(id, key, enabled) {
    if (!['shareGit', 'shareExports'].includes(key)) throw new Error('未知共享设置')
    const project = this.getProjectSync(id)
    if (!project || typeof enabled !== 'boolean') throw new Error('请选择项目并指定共享范围')
    const previous = project[key]
    project[key] = enabled
    try {
      await this._persist()
    } catch (error) {
      project[key] = previous
      throw error
    }
    this._emitUpdated(project.id)
    return { id: project.id, [key]: enabled }
  }

  async removeProject(id) {
    const key = cleanStr(id, 64)
    const before = this.projects.length
    this.projects = this.projects.filter((p) => p.id !== key)
    if (this.projects.length === before) return false
    await this._persist()
    await this.scanSkills()
    this._emitUpdated(key)
    return true
  }

  async resolveProjectDir(id) {
    const key = cleanStr(id, 64)
    const proj = this.projects.find((p) => p.id === key)
    if (!proj) return null
    try { await this.checkProjectAccess?.(proj.path) } catch (err) {
      if (err.code === 'PROJECT_ACCESS') throw err
      return null
    }
    const lst = await lstat(proj.path).catch(() => null)
    if (!lst || !lst.isDirectory() || lst.isSymbolicLink()) return null
    const st = await stat(proj.path).catch(() => null)
    if (!st?.isDirectory()) return null
    return { project: proj, dir: proj.path }
  }

  getProjectSync(id) {
    const key = cleanStr(id, 64)
    return this.projects.find((p) => p.id === key) || null
  }

  async _resolveSafeProjectPath(projectId, relPath = '') {
    const resolvedProj = await this.resolveProjectDir(projectId)
    if (!resolvedProj) throw Object.assign(new Error('未找到有效的已注册项目目录'), { code: 'NOT_FOUND' })
    const rootReal = await realpath(resolvedProj.dir)
    const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim()
    if (cleanRel.includes('\0') || cleanRel.split('/').includes('..')) {
      throw Object.assign(new Error('非法相对路径'), { code: 'USAGE' })
    }
    const targetAbs = cleanRel ? resolve(rootReal, cleanRel) : rootReal
    if (targetAbs !== rootReal && !targetAbs.startsWith(`${rootReal}${sep}`)) {
      throw Object.assign(new Error('禁止访问项目目录之外的路径'), { code: 'USAGE' })
    }
    const lst = await lstat(targetAbs).catch(() => null)
    if (!lst) throw Object.assign(new Error('目标路径不存在'), { code: 'NOT_FOUND' })
    if (lst.isSymbolicLink()) throw Object.assign(new Error('安全限制：不支持直接读取符号链接'), { code: 'USAGE' })
    const targetReal = await realpath(targetAbs)
    if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
      throw Object.assign(new Error('禁止访问项目目录之外的路径'), { code: 'USAGE' })
    }
    return { project: resolvedProj.project, rootReal, targetReal, lstatInfo: lst }
  }

  async listProjectFiles(projectId, relDir = '') {
    const { project, rootReal, targetReal, lstatInfo } = await this._resolveSafeProjectPath(projectId, relDir)
    if (!lstatInfo.isDirectory()) throw Object.assign(new Error('目标路径不是目录'), { code: 'USAGE' })
    const rawEntries = await readdir(targetReal, { withFileTypes: true })
    const entries = []
    for (const e of rawEntries) {
      if (!e.name || e.name === '.DS_Store') continue
      if (e.isSymbolicLink()) continue
      if (e.isDirectory() && IGNORED_PROJECT_DIRS.has(e.name)) continue
      const full = join(targetReal, e.name)
      const st = await lstat(full).catch(() => null)
      if (!st || st.isSymbolicLink()) continue
      entries.push({
        name: e.name,
        relPath: relative(rootReal, full).replace(/\\/g, '/'),
        isDir: st.isDirectory(),
        size: st.isFile() ? st.size : 0,
      })
      if (entries.length >= 300) break
    }
    entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
    return {
      projectId: project.id,
      projectName: project.name,
      relDir: relative(rootReal, targetReal).replace(/\\/g, '/'),
      entries,
    }
  }

  /** Agents often cite a file by its last path segments: look those up when the path itself doesn't exist. */
  async resolveProjectFile(projectId, relPath) {
    if (!relPath) throw Object.assign(new Error('请指定文件路径'), { code: 'USAGE' })
    let relPaths = [String(relPath).replace(/\\/g, '/').replace(/^\.?\/+/, '')]
    const locate = () => this._resolveSafeProjectPath(projectId, relPaths[0])
    const found = await locate().catch(async (err) => {
      const dir = err.code === 'NOT_FOUND' && (await this.resolveProjectDir(projectId))?.dir
      if (!dir) throw err
      const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', dir, 'ls-files', '-z', '-co', '--exclude-standard'],
        { env: projectGitEnv(), timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).catch(() => ({ stdout: '' }))
      const matches = [...new Set(stdout.split('\0'))].filter((path) => path.endsWith(`/${relPaths[0]}`)).slice(0, 12)
      if (!matches.length) throw err
      relPaths = matches
      return locate()
    })
    if (!found.lstatInfo.isFile()) throw Object.assign(new Error('目标路径不是普通文件'), { code: 'USAGE' })
    return { ...found, relPaths }
  }

  async readProjectFile(projectId, relPath) {
    const { project, rootReal, targetReal } = await this.resolveProjectFile(projectId, relPath)
    const handle = await open(targetReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const st = await handle.stat()
      const readLen = Math.min(st.size, MAX_PROJECT_FILE_BYTES)
      const buf = Buffer.alloc(readLen)
      let offset = 0
      while (offset < readLen) {
        const { bytesRead } = await handle.read(buf, offset, readLen - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      const slice = buf.subarray(0, offset)
      if (slice.includes(0)) {
        return {
          projectId: project.id,
          relPath: relative(rootReal, targetReal).replace(/\\/g, '/'),
          name: basename(targetReal),
          size: st.size,
          binary: true,
          text: '',
          truncated: false,
        }
      }
      return {
        projectId: project.id,
        relPath: relative(rootReal, targetReal).replace(/\\/g, '/'),
        name: basename(targetReal),
        size: st.size,
        binary: false,
        text: slice.toString('utf8'),
        truncated: st.size > MAX_PROJECT_FILE_BYTES,
      }
    } finally {
      await handle.close()
    }
  }

  async getProjectBranches({ projectId, summaryOnly }) {
    const project = await this.resolveProjectDir(projectId)
    if (!project || project.project.id !== projectId) throw new Error('未找到有效的已注册项目目录')
    const result = await projectBranches(project.dir, projectId, summaryOnly === true)
    if (project.project.shareGit === true) result.shareGit = true
    return result
  }

  async switchProjectBranch(params, checkAccess) {
    const { projectId } = params
    const project = await this.resolveProjectDir(projectId)
    if (!project || project.project.id !== projectId) throw new Error('未找到有效的已注册项目目录')
    if (this.switchingProjects.has(projectId)) throw new Error('项目正在切换分支，请稍后重试')
    this.switchingProjects.add(projectId)
    this.projectReads = null
    try {
      const result = await switchBranch(project.dir, params, () => {
        if (this.getProjectSync(projectId)?.path !== project.dir) throw new Error('项目已变化，请重新选择')
        checkAccess()
      })
      if (project.project.shareGit === true) result.shareGit = true
      this._emitUpdated(projectId)
      return result
    } finally {
      this.projectReads = null
      this.switchingProjects.delete(projectId)
    }
  }

  async getProjectGitStatus(projectId) {
    const resolvedProj = await this.resolveProjectDir(projectId)
    if (!resolvedProj) throw Object.assign(new Error('未找到有效的已注册项目目录'), { code: 'NOT_FOUND' })
    const git = await probeGitRepo(resolvedProj.dir)
    if (!git.isGit) {
      return { projectId: resolvedProj.project.id, isGit: false, branch: null, changedFiles: [] }
    }
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-optional-locks', '-C', resolvedProj.dir, 'status', '--porcelain=v1', '-z', '-uall'],
        { env: projectGitEnv(), timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      )
      const changedFiles = []
      const records = stdout.split('\0')
      for (let i = 0; i < records.length; i++) {
        const line = records[i]
        if (!line || line.length < 4) continue
        const x = line[0]
        const y = line[1]
        // -z prints the destination first, then a separate source for renames.
        if (/[RC]/.test(x + y)) i++
        changedFiles.push({
          path: line.slice(3),
          code: `${x}${y}`.trim() || 'M',
          staged: x !== ' ' && x !== '?',
          unstaged: y !== ' ',
          untracked: x === '?' && y === '?',
        })
        if (changedFiles.length >= 200) break
      }
      return {
        projectId: resolvedProj.project.id,
        projectName: resolvedProj.project.name,
        isGit: true,
        branch: git.branch,
        changedFiles,
      }
    } catch {
      throw new Error('无法读取 Git 状态，请检查项目目录并刷新')
    }
  }

  // Separate from full project access. Never fall back to reading an untracked file
  // even when the repository changes between status and diff.
  async reviewProjectChanges({ projectId, relPath, staged }) {
    const project = this.getProjectSync(projectId)
    const check = () => {
      if (!project || project.id !== projectId || this.getProjectSync(projectId) !== project || project.shareGit !== true) {
        throw new Error('请先在执行设备的项目设置中开启 Git 差异共享')
      }
    }
    check()
    const status = await this.getProjectGitStatus(projectId)
    check()
    const files = status.changedFiles.filter((f) => !f.untracked && !/(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|id_rsa|id_ed25519)|\.(?:pem|p12|key)$/i.test(f.path))
    if (relPath == null) {
      const counts = await this._gitLineCounts(projectId).catch(() => new Map())
      check()
      return { ...status, changedFiles: files.map((f) => ({ ...f, ...counts.get(f.path) })), limited: status.changedFiles.length >= 200 }
    }
    if (typeof staged !== 'boolean' || typeof relPath !== 'string' || !relPath || relPath.includes('\\') || !files.some((f) => f.path === relPath && (staged ? f.staged : f.unstaged))) {
      throw new Error('该文件不在当前可查看的改动中，请刷新')
    }
    const data = await this.getProjectGitDiff(projectId, relPath, staged, false)
    check()
    return { ...data, diff: redact(data.diff) }
  }

  /** Added and removed lines per tracked file since the last commit. Binary files and renames have none. */
  async _gitLineCounts(projectId) {
    const resolved = await this.resolveProjectDir(projectId)
    const { stdout } = await execFileAsync('git',
      ['--no-optional-locks', '-C', resolved.dir, 'diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', 'HEAD'],
      { env: projectGitEnv(), timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    const counts = new Map()
    for (const record of stdout.split('\0')) {
      const m = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(record)
      if (m) counts.set(m[3], { additions: Number(m[1]), deletions: Number(m[2]) })
    }
    return counts
  }

  async getProjectGitDiff(projectId, relPath = '', staged = false, includeUntracked = true) {
    const resolvedProj = await this.resolveProjectDir(projectId)
    if (!resolvedProj) throw Object.assign(new Error('未找到有效的已注册项目目录'), { code: 'NOT_FOUND' })
    const cleanRel = String(relPath || '').replace(/\\/g, '/')
    if (cleanRel.startsWith('/') || cleanRel.includes('\0') || cleanRel.split('/').includes('..')) {
      throw Object.assign(new Error('非法文件路径'), { code: 'USAGE' })
    }
    const args = ['--literal-pathspecs', '-C', resolvedProj.dir, '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color']
    if (staged) args.push('--cached')
    if (cleanRel) args.push('--', cleanRel)
    try {
      const { stdout } = await execFileAsync('git', args, {
        env: projectGitEnv(),
        timeout: 6000,
        windowsHide: true,
        maxBuffer: MAX_GIT_DIFF_BYTES * 2,
      })
      let diff = stdout || ''
      let clipped = false
      if (includeUntracked && !staged && !diff.trim() && cleanRel) {
        const { stdout: untracked } = await execFileAsync('git',
          ['--literal-pathspecs', '-C', resolvedProj.dir, 'ls-files', '-z', '--others', '--exclude-standard', '--', cleanRel],
          { env: projectGitEnv(), timeout: 5000, windowsHide: true })
        const preview = untracked === `${cleanRel}\0` && await this.readProjectFile(projectId, cleanRel).catch(() => null)
        if (preview && !preview.binary && preview.text) {
          clipped = preview.truncated || preview.text.split(/\r?\n/).length > 400
          const lines = preview.text.split(/\r?\n/).slice(0, 400).map((l) => `+${l}`).join('\n')
          diff = `--- /dev/null\n+++ b/${cleanRel}\n@@ -0,0 +1,${Math.min(400, preview.text.split(/\r?\n/).length)} @@\n${lines}`
        }
      }
      const truncated = clipped || Buffer.byteLength(diff, 'utf8') > MAX_GIT_DIFF_BYTES
      return {
        projectId: resolvedProj.project.id,
        relPath: cleanRel,
        staged: Boolean(staged),
        diff: truncated ? `${Buffer.from(diff).subarray(0, MAX_GIT_DIFF_BYTES).toString()}\n... [diff truncated]` : diff,
        truncated,
      }
    } catch {
      throw new Error('无法读取差异，文件过大或 Git 状态已变化')
    }
  }

  async togglePlugin(id, enabled) {
    const key = cleanStr(id, 64)
    const builtin = BUILTIN_PLUGINS.find((p) => p.id === key)
    if (builtin) {
      this.pluginStates[key] = Boolean(enabled)
      await this._persist()
      await this.refreshProbes()
      this._toolsChanged()
      return { id: key, enabled: Boolean(enabled) }
    }
    const custom = this.customPlugins.find((p) => p.id === key)
    if (!custom) throw Object.assign(new Error('未找到指定插件'), { code: 'NOT_FOUND' })
    custom.enabled = Boolean(enabled)
    custom.updatedAt = new Date().toISOString()
    await this._persist()
    await this.refreshProbes()
    this._toolsChanged()
    return { id: key, enabled: Boolean(enabled) }
  }

  async addCustomPlugin({
    name,
    description = '',
    command,
    args = [],
    env = {},
    headers = {},
    transport = 'stdio',
    url = '',
    catalogId = null,
    agents = null,
    projects = null,
  } = {}) {
    if (this.disposed) throw Object.assign(new Error('工作台服务已关闭'), { code: 'DISPOSED' })
    if (this.customPlugins.length >= MAX_CUSTOM_PLUGINS) {
      throw Object.assign(new Error(`最多添加 ${MAX_CUSTOM_PLUGINS} 个自定义扩展插件`), { code: 'USAGE' })
    }
    const cleanName = cleanStr(name, 64)
    const cleanCmd = cleanStr(command, 200)
    if (!cleanName || !cleanCmd) {
      throw Object.assign(new Error('插件名称与启动命令不能为空'), { code: 'USAGE' })
    }
    if (/[;&|`$<>]/.test(cleanCmd)) {
      throw Object.assign(new Error('启动命令仅支持可执行文件名或路径，禁止包含 shell 管道/拼接符号'), { code: 'USAGE' })
    }
    const cleanArgs = Array.isArray(args)
      ? args.map((a) => cleanStr(a, 300)).filter(Boolean).slice(0, 32)
      : splitShellWords(String(args || '')).map((a) => cleanStr(a, 300)).filter(Boolean).slice(0, 32)
    const cleanEnv = sanitizeEnvMap(env)
    const cleanHeaders = sanitizeHeadersMap(headers)
    const same = this._sameMcp({ url, command: cleanCmd, args: cleanArgs, env: cleanEnv, headers: cleanHeaders })
    if (same) {
      same.enabled = true
      same.env = { ...same.env, ...cleanEnv }
      same.headers = { ...same.headers, ...cleanHeaders }
      same.updatedAt = new Date().toISOString()
      if (catalogId && !same.catalogId) same.catalogId = cleanStr(catalogId, 120)
      await this._persist()
      await this.refreshProbes()
      this._toolsChanged()
      return sanitizeCustomPluginForPublic(same)
    }
    this.dismissedMcps = this.dismissedMcps.filter((x) => x !== mcpSignature({ url, command: cleanCmd, args: cleanArgs }))
    const now = new Date().toISOString()
    const plugin = {
      id: `mcp_${randomUUID().slice(0, 10)}`,
      catalogId: catalogId ? cleanStr(catalogId, 120) : null,
      name: cleanName,
      description: cleanStr(description, 200),
      transport: transport === 'http' ? 'http' : 'stdio',
      url: cleanStr(url, 500),
      command: cleanCmd,
      args: cleanArgs,
      env: cleanEnv,
      headers: cleanHeaders,
      agents: normalizeScopeList(agents),
      projects: normalizeScopeList(projects),
      disabledTools: [],
      lastCheck: null,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
    this.customPlugins = [plugin, ...this.customPlugins]
    await this._persist()
    await this.refreshProbes()
    this._toolsChanged()
    return sanitizeCustomPluginForPublic(plugin)
  }

  _toolsChanged() {
    this._emitUpdated()
    try { this.onToolsChanged() } catch {}
  }

  _sameMcp(spec) {
    return this.customPlugins.find((p) => isSameMcp(p, spec))
  }

  _findManagedForDiscovered(key, spec) {
    return (
      this._sameMcp(spec) ??
      this.customPlugins.find(
        (cp) => Array.isArray(cp.sourceAgents) && cp.sourceAgents.length > 0 && isSameCoreWithCompatibleEnv(cp, spec),
      ) ??
      this.customPlugins.find(
        (cp) => cp.name.toLowerCase() === key || safeServerKey(cp.name) === safeServerKey(spec.name),
      ) ??
      null
    )
  }

  /** Servers found in the agents' own settings are shared by all agents, without asking and without copies. */
  async mergeAgentMcps() {
    const names = [...this._discoveredMcpSpecs.entries()]
      .filter(([, { spec, sources }]) => !sources.every((s) => s.disabled) && !this.dismissedMcps.includes(mcpSignature(spec)))
      .filter(([key, { spec, sources }]) => {
        const known = this._findManagedForDiscovered(key, spec)
        return !known || sources.some((s) => !(known.sourceAgents ?? []).includes(s.agentId))
      })
      .map(([key]) => key)
    if (names.length) await this.importDiscoveredMcps({ names, enable: false })
  }

  /** Unified MCP add: accepts catalog id OR smart config string (URL / command / claude mcp add / JSON). */
  async addMcpServer({ marketItem = null, catalogId = '', catalog = catalogId, rawInput = '', config = rawInput, name = '', description = '', agents = null, projects = null, env = {} } = {}) {
    if (catalog) {
      // Official website backend catalog (marketItem) ALWAYS takes precedence over local fallback MCP_CATALOG
      const item = marketEntry(marketItem) ?? MCP_CATALOG.find((c) => c.id === catalog)
      if (!item) throw Object.assign(new Error(`未找到目录项「${catalog}」`), { code: 'NOT_FOUND' })
      const cleanExtraEnv = sanitizeEnvMap(env)
      const existing =
        this.customPlugins.find((p) => p.catalogId === item.id) ??
        this.customPlugins.find((p) => Array.isArray(p.sourceAgents) && p.sourceAgents.length > 0 && isSameCoreWithCompatibleEnv(p, item)) ??
        this._sameMcp({ ...item, env: { ...(item.env || {}), ...cleanExtraEnv } })
      if (existing) {
        existing.enabled = true
        if (Object.keys(cleanExtraEnv).length > 0) {
          existing.env = { ...(existing.env || {}), ...cleanExtraEnv }
        }
        existing.updatedAt = new Date().toISOString()
        await this._persist()
        await this.refreshProbes()
        this._toolsChanged()
        return sanitizeCustomPluginForPublic(existing)
      }
      return this.addCustomPlugin({
        catalogId: item.id,
        name: cleanStr(name, 64) || item.name,
        description: cleanStr(description, 200) || item.description,
        transport: item.transport,
        url: item.url || '',
        command: item.command,
        args: [...item.args],
        headers: item.headers ? { ...item.headers } : {},
        env: { ...(item.env || {}), ...cleanExtraEnv },
        agents,
        projects,
      })
    }
    const parsed = parseMcpConfigInput(config, name)
    return this.addCustomPlugin({
      name: cleanStr(name, 64) || parsed.name,
      description,
      transport: parsed.transport,
      url: parsed.url,
      command: parsed.command,
      args: parsed.args,
      env: { ...parsed.env, ...sanitizeEnvMap(env) },
      headers: parsed.headers,
      agents,
      projects,
    })
  }

  async updateMcpServer(id, patch = {}) {
    const key = cleanStr(id, 64)
    const builtin = BUILTIN_PLUGINS.find((p) => p.id === key)
    if (builtin) {
      const cur = this.builtinScopes[key] || {}
      if (patch.enabled !== undefined) this.pluginStates[key] = Boolean(patch.enabled)
      if (patch.agents !== undefined) cur.agents = normalizeScopeList(patch.agents)
      if (patch.projects !== undefined) cur.projects = normalizeScopeList(patch.projects)
      if (Array.isArray(patch.disabledTools)) {
        cur.disabledTools = [...new Set(patch.disabledTools.map((t) => cleanStr(t, 120)).filter(Boolean))].slice(0, 200)
      }
      this.builtinScopes[key] = cur
      await this._persist()
      await this.refreshProbes()
      this._toolsChanged()
      return this.getSnapshot().plugins.find((p) => p.id === key)
    }

    const custom = this.customPlugins.find((p) => p.id === key)
    if (!custom) throw Object.assign(new Error('未找到指定 MCP 服务'), { code: 'NOT_FOUND' })
    if (patch.name !== undefined && cleanStr(patch.name, 64)) custom.name = cleanStr(patch.name, 64)
    if (patch.description !== undefined) custom.description = cleanStr(patch.description, 200)
    if (patch.enabled !== undefined) custom.enabled = Boolean(patch.enabled)
    if (patch.agents !== undefined) custom.agents = normalizeScopeList(patch.agents)
    if (patch.projects !== undefined) custom.projects = normalizeScopeList(patch.projects)
    if (Array.isArray(patch.disabledTools)) {
      custom.disabledTools = [...new Set(patch.disabledTools.map((t) => cleanStr(t, 120)).filter(Boolean))].slice(0, 200)
    }
    if (patch.env && typeof patch.env === 'object' && !Array.isArray(patch.env)) {
      const nextEnv = { ...(custom.env || {}) }
      for (const [ek, ev] of Object.entries(patch.env)) {
        const cleanK = cleanStr(ek, 80)
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanK)) continue
        if (ev === null) delete nextEnv[cleanK]
        else if (typeof ev === 'string') nextEnv[cleanK] = ev.slice(0, 2000)
      }
      custom.env = nextEnv
      // If user saves an API key for an HTTP MCP discovered from an agent (e.g. Cloudflare),
      // wire up any catalog header template referencing that key so runtime auth uses it automatically.
      if (custom.transport === 'http' && custom.url) {
        const catMatch = MCP_CATALOG.find((c) => c.headers && mcpCoreIdentity(c) === mcpCoreIdentity(custom))
        if (catMatch?.headers) {
          const nextHeaders = { ...(custom.headers || {}) }
          let changedHeaders = false
          for (const [hk, hv] of Object.entries(catMatch.headers)) {
            if (nextHeaders[hk]) continue
            const placeholders = extractEnvPlaceholders(hv)
            if (placeholders.length > 0 && placeholders.every((pk) => Boolean(nextEnv[pk]?.trim()))) {
              nextHeaders[hk] = hv
              changedHeaders = true
            }
          }
          if (changedHeaders) {
            custom.headers = nextHeaders
            const baseArgs = Array.isArray(custom.args) && custom.args.includes('mcp-remote')
              ? custom.args.filter((a) => a !== '--header' && !/^Authorization:/i.test(String(a)))
              : ['-y', 'mcp-remote', custom.url]
            for (const [hk, hv] of Object.entries(nextHeaders)) {
              baseArgs.push('--header', `${hk}: ${hv}`)
            }
            custom.args = baseArgs
          }
        }
      }
    }
    custom.updatedAt = new Date().toISOString()
    await this._persist()
    await this.refreshProbes()
    this._toolsChanged()
    return sanitizeCustomPluginForPublic(custom)
  }

  async checkMcpServer(id) {
    const key = cleanStr(id, 64)
    const builtin = BUILTIN_PLUGINS.find((p) => p.id === key && p.runtimeServer)
    if (builtin) {
      const result = await probeMcpStdioServer({
        command: builtin.runtimeServer.command,
        args: builtin.runtimeServer.args,
        env: builtin.runtimeServer.env || {},
      })
      const cur = this.builtinScopes[key] || {}
      cur.lastCheck = result
      this.builtinScopes[key] = cur
      await this._persist()
      this._emitUpdated()
      return { id: key, ...result }
    }
    const custom = this.customPlugins.find((p) => p.id === key)
    if (!custom) throw Object.assign(new Error('未找到可检测的 MCP 服务'), { code: 'NOT_FOUND' })
    let result
    if (custom.transport === 'http' && typeof custom.url === 'string' && /^https?:\/\//i.test(custom.url.trim())) {
      result = await probeMcpHttpServer({
        url: custom.url.trim(),
        headers: custom.headers || {},
        env: custom.env || {},
      })
    } else {
      const { resolved } = resolveServerRuntimeEnv(custom.env || {})
      result = await probeMcpStdioServer({
        command: custom.command,
        args: resolveRuntimeArgs(custom.args || [], resolved),
        env: custom.env || {},
      })
    }
    custom.lastCheck = result
    custom.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()
    return { id: key, ...result }
  }

  async removeCustomPlugin(id) {
    const key = cleanStr(id, 64)
    const before = this.customPlugins.length
    const removed = this.customPlugins.filter((p) => p.id === key)
    this.customPlugins = this.customPlugins.filter((p) => p.id !== key)
    if (this.customPlugins.length === before) return false
    this.dismissedMcps = [...new Set([...this.dismissedMcps, ...removed.map(mcpSignature)])].slice(-200)
    await this._persist()
    await Promise.all([this.refreshProbes(), this.scanAgentMcps()])
    this._toolsChanged()
    return true
  }
}
