// hsocial Bots（Grok 式个人 Agent 与常驻助理引擎）：
// - 默认提供开箱即用的「私人助理 (@assistant)」，编程和办公可选专职模板，自媒体通过项目或 Agent 授权的 MCP 接入；
// - 每个 Bot 拥有持久化主对话（mainSessionId），日常沟通连续记忆、流式回复，无需每次新建一次性会话；
// - 重任务 / 跨机 / 交接 / 定时任务在独立工作会话中运行，并在完成后自动向主对话回报摘要与产出文件；
// - 支持 LLM 自主动作标签（<<<BOT_MEMORY:...>>> / <<<BOT_DRAFT:...>>> / <<<BOT_HANDOFF:...>>>），
//   跨所有底层智能体通用：自动记住偏好、生成内联审批草稿、自主委派其他助理；
// - 支持启动时恢复 activeSessionMap（不再因重启卡死在「执行中」）、离线待办队列、防封频控与 RISK_CONTROL 自动熔断。
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from '../../dist/core/log.js'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { artifactPaths } from './artifact-paths.mjs'
import { nextRun, parseSchedule, pickAgent, scheduleText, stillUseful } from './bot-routines.mjs'
import { classifyPreviewExtension } from './file-preview.mjs'
import { ensureSecurePrivateDir, readPrivateJsonStrict } from './mobile-link.mjs'

const __BRIDGE_DIR = dirname(fileURLToPath(import.meta.url))

function loadOptionalSocialTemplatesSync() {
  return []
}

const MAX_BOTS = 24
const MAX_MEMORY_PER_BOT = 80
const MAX_LEDGER_PER_BOT = 80
const MAX_DRAFTS = 80
const MAX_PROCESSED_ENTRIES = 100
const MAX_HANDOFF_DEPTH = 4
const MAX_ROUTINES = 20
const ROUTINE_CHECK_MS = 20_000
const QUOTA_WAIT_MS = 1500
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/
const VALID_GRANTS = new Set(['readonly', 'confirm_writes', 'full'])
const GRANT_RANK = { readonly: 0, confirm_writes: 1, full: 2 }
const VALID_MEM_CATEGORIES = new Set(['style', 'lead', 'rule', 'fact'])
const VALID_DRAFT_ACTIONS = new Set(['publish', 'comment', 'reply_dm', 'outreach', 'report', 'email'])
const BOT_ACTION_TAG_RE = /<<<BOT_(MEMORY|DRAFT|HANDOFF|ROUTINE|ROUTINE_OFF):([\s\S]*?)>>>/g

function cleanStr(raw, max = 120) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
}

function cleanMultiline(raw, max = 8000) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
}

export function stripBotActionTags(text) {
  if (typeof text !== 'string' || !text) return ''
  return text.replace(BOT_ACTION_TAG_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

export function parseBotActionTags(text) {
  if (typeof text !== 'string' || !text) return []
  const out = []
  BOT_ACTION_TAG_RE.lastIndex = 0
  let match
  while ((match = BOT_ACTION_TAG_RE.exec(text)) !== null && out.length < 10) {
    const kind = match[1]
    const rawJson = String(match[2] || '').trim()
    try {
      const payload = JSON.parse(rawJson)
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        out.push({ kind, payload })
      }
    } catch {
      // Ignore malformed tag blocks so normal text stays unaffected.
    }
  }
  return out
}

function normalizeGrant(raw, fallback = 'confirm_writes') {
  const s = String(raw || '').trim()
  return VALID_GRANTS.has(s) ? s : fallback
}

function tighterGrant(a, b) {
  const ga = normalizeGrant(a, 'readonly')
  const gb = normalizeGrant(b, 'readonly')
  return GRANT_RANK[ga] <= GRANT_RANK[gb] ? ga : gb
}

function normalizeHandle(raw, fallback = 'bot') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  if (HANDLE_RE.test(cleaned)) return cleaned
  const base = fallback.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'bot'
  return `${base}-${randomUUID().slice(0, 6)}`
}

function todayKey(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function extractArtifactHints(text) {
  if (typeof text !== 'string' || !text) return []
  const out = []
  const seen = new Set()
  for (const clean of artifactPaths(text)) {
    if (!classifyPreviewExtension(clean) || clean.includes('..') ||
        !/^[\p{L}\p{N}_-][\p{L}\p{N}_.() /-]*$/u.test(clean) ||
        /^(?:git|cat|cd|ls|open|node|python3?|npm|rm|cp|mv|curl|bash|sh)\s/i.test(clean)) continue
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
      if (out.length >= 12) break
    }
  }
  return out
}

export const CORE_BOT_TEMPLATES = [
  {
    id: 'assistant',
    handle: 'assistant',
    name: '私人助理',
    avatar: 'sparkles',
    accent: '#18181B',
    description: '想到什么直接说。邮件、日程、查资料、写代码、做文档，都可以。',
    permissionCeiling: 'confirm_writes',
    requireApprovalForWrites: true,
    targetHostId: 'local',
    allowedPlatforms: [],
    rateLimits: { maxActionsPerHour: 60, maxActionsPerDay: 300, cooldownSec: 5 },
    roleMarkdown: [
      '# 角色：私人助理 (@assistant)',
      '',
      '## 风格与沟通',
      '- 直接、利落、像靠谱的真人搭档一样对话，先给结论再展开细节，绝不官僚或铺垫废话。',
      '- 能自己决定和查到的不要问用户。发送、发布、付款、删除和改账号一定先得到同意，其他直接做完再汇报。',
      '- 记住用户提到的偏好、技术栈、常用文档模板、语气与安全红线；连续追问时自然衔接上下文。',
      '',
      '## 核心能力',
      '- **开发与项目**：阅读与修改本地项目代码、排查 Bug、运行测试、审查 GitHub PR 与 Issue。',
      '- **办公与文档**：撰写 Word 方案/纪要、制作 PPT 汇报大纲或 `.pptx`、生成 Excel/CSV 表格与 PDF 报告。',
      '- **邮箱、日程与 Google 文件**：用 hsocial_google 工具（先 find_tools，再 read 或 write）。没登录时用户会看到登录按钮，请简短说明后停下。写好回信后直接用 write 调用 gmail.reply 或 gmail.send_message，用户会看到可以修改和发送的卡片，点发送后才会真正发出，不要再问一遍。',
      '- **查资料与操作网页**：用 workbench_agents 的 browser 工具打开网页核实，注明来源，用户能实时看到。',
      '- **安排别的智能体**：适合分头做的事，用 workbench_agents 的 start_session 交给其他智能体，你负责汇总结果。',
      '- 通过当前设备已授权的第三方 MCP 读取账号数据和管理自媒体内容。修改账号或发布前先确认账号、目标平台与内容。',
      '- 将报告、文档、幻灯片等成品保存在当前工作目录的 `exports/` 下，回复相对路径。',
      '- 当用户提出明确长期偏好或规则时，自动用 `<<<BOT_MEMORY:...>>>` 记住；需要公开发布/发评论/发私信前，用 `<<<BOT_DRAFT:...>>>` 提交审批草稿；要定时做的事用 `<<<BOT_ROUTINE:...>>>`；需要专职分身配合时，用 `<<<BOT_HANDOFF:...>>>` 转派。',
      '',
      '## 安全红线',
      '- 严禁编造数据或跳过安全/权限确认；如遇风控或授权失效，立即停止并如实说明。',
    ].join('\n'),
  },
  {
    id: 'coder',
    handle: 'coder',
    name: '编程搭档',
    avatar: 'bot',
    accent: '#2563EB',
    description: '专注本地代码仓库：读源码、修 Bug、写单测、审 PR 与做架构重构，严谨可验证。',
    permissionCeiling: 'confirm_writes',
    requireApprovalForWrites: true,
    targetHostId: 'local',
    allowedPlatforms: [],
    rateLimits: { maxActionsPerHour: 60, maxActionsPerDay: 300, cooldownSec: 5 },
    roleMarkdown: [
      '# 角色：编程搭档 (@coder)',
      '',
      '## 核心职责',
      '- 在已注册项目目录内直接读代码、做最小精准修改、跑 typecheck / lint / 测试并如实汇报。',
      '- 修改涉及多文件或架构决策前，先给简明方案；产出总结和 diff 重点。',
      '- 严禁打印或提交密钥、Token、私有凭证。',
    ].join('\n'),
  },
  {
    id: 'office',
    handle: 'office',
    name: '文档与 PPT 专家',
    avatar: 'pen',
    accent: '#7C3AED',
    description: '专注办公文档：生成可预览的 PPT 演示文稿、Word 方案/纪要、Excel 数据表与 PDF 汇报。',
    permissionCeiling: 'confirm_writes',
    requireApprovalForWrites: true,
    targetHostId: 'local',
    allowedPlatforms: [],
    rateLimits: { maxActionsPerHour: 40, maxActionsPerDay: 200, cooldownSec: 5 },
    roleMarkdown: [
      '# 角色：文档与 PPT 专家 (@office)',
      '',
      '## 核心职责',
      '- 把零散想法、代码进展或数据汇总成结构清晰的 `.pptx`、`.docx`、`.xlsx`、`.pdf` 或 `.md` 文件。',
      '- 将需要跨端查看的成品放在工作目录的 `exports/` 下，列出相对路径，方便用户直接预览。',
      '- 结论前置、金字塔结构、版面克制专业。',
    ].join('\n'),
  },
]

const OPTIONAL_SOCIAL_TEMPLATES = loadOptionalSocialTemplatesSync()
export const BOT_TEMPLATES = [...CORE_BOT_TEMPLATES, ...OPTIONAL_SOCIAL_TEMPLATES]

function normalizeBotRecord(raw, existing = null) {
  const now = new Date().toISOString()
  const tpl = raw?.templateId ? BOT_TEMPLATES.find((t) => t.id === raw.templateId) : null
  const base = existing || tpl || {}
  const id = existing?.id || cleanStr(raw?.id, 48) || `bot_${randomUUID().slice(0, 10)}`
  const handle = normalizeHandle(raw?.handle ?? base.handle ?? raw?.name, 'bot')
  const name = cleanStr(raw?.name ?? base.name ?? `@${handle}`, 48) || `@${handle}`
  const avatar = cleanStr(raw?.avatar ?? base.avatar ?? 'sparkles', 32) || 'sparkles'
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(raw?.accent ?? base.accent ?? ''))
    ? String(raw?.accent ?? base.accent)
    : '#18181B'
  const description = cleanStr(raw?.description ?? base.description ?? '', 240)
  const roleMarkdown = cleanMultiline(raw?.roleMarkdown ?? base.roleMarkdown ?? '', 8000)
  const enabled = raw?.enabled !== undefined ? Boolean(raw.enabled) : existing ? existing.enabled !== false : true
  const agentId = cleanStr(raw?.agentId ?? existing?.agentId ?? 'codex', 40) || 'codex'
  const modelId = raw?.modelId !== undefined ? cleanStr(raw.modelId, 80) : cleanStr(existing?.modelId ?? '', 80)
  const effort = raw?.effort !== undefined ? (raw.effort ? cleanStr(raw.effort, 32) : null) : existing?.effort ?? null
  const rawTarget = cleanStr(raw?.targetHostId ?? base.targetHostId ?? 'local', 64)
  const targetHostId = rawTarget || 'local'
  const permissionCeiling = normalizeGrant(raw?.permissionCeiling ?? base.permissionCeiling ?? 'confirm_writes')
  const requireApprovalForWrites =
    raw?.requireApprovalForWrites !== undefined
      ? Boolean(raw.requireApprovalForWrites)
      : existing
        ? existing.requireApprovalForWrites !== false
        : base.requireApprovalForWrites !== false

  const allowedPlatforms = Array.isArray(raw?.allowedPlatforms)
    ? [...new Set(raw.allowedPlatforms.map((p) => cleanStr(p, 24).toLowerCase()).filter(Boolean))].slice(0, 24)
    : Array.isArray(base.allowedPlatforms)
      ? [...base.allowedPlatforms]
      : []

  const accountBindings = {}
  const srcBindings =
    raw?.accountBindings && typeof raw.accountBindings === 'object' && !Array.isArray(raw.accountBindings)
      ? raw.accountBindings
      : existing?.accountBindings || {}
  for (const [k, v] of Object.entries(srcBindings)) {
    const pk = cleanStr(k, 24).toLowerCase()
    const pv = cleanStr(v, 64)
    if (pk && pv) accountBindings[pk] = pv
  }

  const rawRates = raw?.rateLimits && typeof raw.rateLimits === 'object' ? raw.rateLimits : existing?.rateLimits || base.rateLimits || {}
  const rateLimits = {
    maxActionsPerHour: Math.max(1, Math.min(200, Math.floor(Number(rawRates.maxActionsPerHour) || 20))),
    maxActionsPerDay: Math.max(1, Math.min(2000, Math.floor(Number(rawRates.maxActionsPerDay) || 100))),
    cooldownSec: Math.max(0, Math.min(3600, Math.floor(Number(rawRates.cooldownSec ?? 20) || 0))),
  }

  const rawBreaker = existing?.circuitBreaker || raw?.circuitBreaker || {}
  const circuitBreaker = {
    tripped: Boolean(rawBreaker.tripped),
    reason: rawBreaker.reason ? cleanStr(rawBreaker.reason, 200) : null,
    trippedAt: rawBreaker.trippedAt ? String(rawBreaker.trippedAt) : null,
  }

  const memory = Array.isArray(existing?.memory ?? raw?.memory)
    ? (existing?.memory ?? raw?.memory)
        .filter((m) => m && typeof m.text === 'string' && m.text.trim())
        .slice(0, MAX_MEMORY_PER_BOT)
        .map((m) => ({
          id: cleanStr(m.id, 48) || `mem_${randomUUID().slice(0, 8)}`,
          text: cleanStr(m.text, 400),
          category: VALID_MEM_CATEGORIES.has(m.category) ? m.category : 'fact',
          createdAt: String(m.createdAt || now),
        }))
    : []

  const workLedger = Array.isArray(existing?.workLedger ?? raw?.workLedger)
    ? (existing?.workLedger ?? raw?.workLedger).slice(0, MAX_LEDGER_PER_BOT)
    : []

  const rawStats = existing?.stats || raw?.stats || {}
  const stats = {
    totalRuns: Math.max(0, Number(rawStats.totalRuns) || 0),
    todayRuns: Math.max(0, Number(rawStats.todayRuns) || 0),
    hourRuns: Math.max(0, Number(rawStats.hourRuns) || 0),
    hourWindowStart: Number(rawStats.hourWindowStart) || 0,
    dayKey: typeof rawStats.dayKey === 'string' ? rawStats.dayKey : todayKey(),
    lastRunAt: rawStats.lastRunAt ? String(rawStats.lastRunAt) : null,
  }

  const mainSessionId = raw?.mainSessionId !== undefined
    ? (raw.mainSessionId ? cleanStr(raw.mainSessionId, 64) : null)
    : (existing?.mainSessionId ? cleanStr(existing.mainSessionId, 64) : null)
  const mainSessionHostId = raw?.mainSessionHostId !== undefined
    ? cleanStr(raw.mainSessionHostId, 64) || 'local'
    : cleanStr(existing?.mainSessionHostId ?? 'local', 64) || 'local'
  const contextRevision = Math.max(1, Number(existing?.contextRevision ?? raw?.contextRevision) || 1)
  const mainSessionContextRev = Math.max(0, Number(raw?.mainSessionContextRev ?? existing?.mainSessionContextRev) || 0)
  const processedEntryIds = Array.isArray(existing?.processedEntryIds ?? raw?.processedEntryIds)
    ? (existing?.processedEntryIds ?? raw?.processedEntryIds).map((x) => cleanStr(x, 80)).filter(Boolean).slice(-MAX_PROCESSED_ENTRIES)
    : []
  const lastNotice = existing?.lastNotice ?? raw?.lastNotice ?? null
  const routines = (Array.isArray(existing?.routines ?? raw?.routines) ? (existing?.routines ?? raw?.routines) : [])
    .filter((r) => r?.id && r.prompt && parseSchedule(r.schedule)).slice(0, MAX_ROUTINES)
  // Choosing an agent in the settings turns automatic choice off.
  const chosen = existing && ((raw?.agentId !== undefined && raw.agentId !== existing.agentId) || (raw?.modelId !== undefined && raw.modelId !== (existing.modelId ?? '')))
  const agentAuto = raw?.agentAuto !== undefined ? Boolean(raw.agentAuto) : existing?.agentAuto !== false && !chosen

  return {
    id,
    handle,
    name,
    avatar,
    accent,
    templateId: cleanStr(raw?.templateId ?? existing?.templateId ?? '', 32) || null,
    description,
    roleMarkdown,
    enabled,
    agentId,
    modelId,
    effort,
    targetHostId,
    permissionCeiling,
    requireApprovalForWrites,
    allowedPlatforms,
    accountBindings,
    rateLimits,
    circuitBreaker,
    memory,
    workLedger,
    stats,
    mainSessionId,
    mainSessionHostId,
    contextRevision,
    mainSessionContextRev,
    processedEntryIds,
    lastNotice,
    routines,
    agentAuto,
    needs: Array.isArray(existing?.needs ?? raw?.needs) ? (existing?.needs ?? raw?.needs) : [],
    createdAt: existing?.createdAt || raw?.createdAt || now,
    updatedAt: now,
  }
}

export class BotManager {
  constructor({
    homeDir,
    acpHost,
    peerMesh = null,
    workbenchManager = null,
    scheduler = null,
    localHostName = () => '本机',
    localPlatform = process.platform,
    localHeadless = false,
    autoSeedDefault = false,
    /** false: nothing starts by itself, neither timers nor queued work. */
    autonomous = true,
    sendMail = null,
    readQuotas = null,
    readSignIns = null,
    googleConnected = () => false,
    emitEvent = () => {},
    log = () => {},
  }) {
    this.dir = homeDir
    this.acpHost = acpHost
    this.peerMesh = peerMesh
    this.workbenchManager = workbenchManager
    this.scheduler = scheduler
    this.localHostName = typeof localHostName === 'function' ? localHostName : () => String(localHostName || '本机')
    this.localPlatform = localPlatform
    this.localHeadless = Boolean(localHeadless)
    this.autoSeedDefault = Boolean(autoSeedDefault)
    this.autonomous = Boolean(autonomous)
    /** (draft) => Promise. Sends exactly the mail the user approved. */
    this.sendMail = sendMail
    this.readQuotas = readQuotas
    /** (agentIds) => Promise<{ [agentId]: true | false | null }> */
    this.readSignIns = readSignIns
    this.signIns = {}
    this.googleConnected = googleConnected
    this.sending = new Set()
    this.emitEvent = typeof emitEvent === 'function' ? emitEvent : () => {}
    this.log = typeof log === 'function' ? log : () => {}

    this.bots = []
    this.drafts = []
    this.seededDefault = false
    /** sessionKey -> { botId, ledgerId: string | null, isMain: boolean, targetHostId: string } */
    this.activeSessionMap = new Map()
    this.saveChain = Promise.resolve()
    this.flushingHosts = new Set()
    this.disposed = false
  }

  get files() {
    return {
      lock: join(this.dir, '.bots.lock'),
      state: join(this.dir, 'bots.json'),
    }
  }

  _rebuildActiveSessionMap() {
    this.activeSessionMap.clear()
    let reconciled = false
    for (const bot of this.bots) {
      if (bot.mainSessionId) {
        const key = bot.mainSessionHostId && bot.mainSessionHostId !== 'local'
          ? `${bot.mainSessionHostId}:${bot.mainSessionId}`
          : bot.mainSessionId
        this.activeSessionMap.set(key, {
          botId: bot.id,
          ledgerId: null,
          isMain: true,
          targetHostId: bot.mainSessionHostId || 'local',
        })
      }
      for (const item of bot.workLedger || []) {
        if (!item?.sessionId) continue
        if (item.status !== 'running' && item.status !== 'waiting_approval') continue
        const isLocal = !item.targetHostId || item.targetHostId === 'local'
        if (isLocal && typeof this.acpHost?.store?.getSession === 'function') {
          const live = this.acpHost.store.getSession(item.sessionId)
          if (!live) {
            item.status = 'failed'
            item.error = '桌面端重启后原执行会话已不存在'
            item.summary = item.error
            item.finishedAt = new Date().toISOString()
            item.updatedAt = item.finishedAt
            reconciled = true
            continue
          }
          // Interrupted by an update: about to continue, not finished.
          if (!live.running && !live.resume) {
            const entries = Array.isArray(live.entries) ? live.entries : []
            const lastAssistant = [...entries].reverse().find((e) => e?.kind === 'assistant' && e.text)
            const lastError = [...entries].reverse().find((e) => e?.kind === 'error' && e.text)
            item.status = lastError || live.tone === 'failed' ? 'failed' : 'done'
            const cleanText = stripBotActionTags(lastAssistant?.text || lastError?.text || '')
            if (cleanText) item.summary = cleanStr(cleanText.replace(/\s+/g, ' '), 220)
            item.finishedAt = new Date().toISOString()
            item.updatedAt = item.finishedAt
            reconciled = true
            continue
          }
        }
        const key = isLocal ? item.sessionId : `${item.targetHostId}:${item.sessionId}`
        this.activeSessionMap.set(key, {
          botId: bot.id,
          ledgerId: item.id,
          isMain: false,
          targetHostId: item.targetHostId || 'local',
        })
      }
    }
    return reconciled
  }

  async init() {
    if (this.disposed) return this.getSnapshot()
    await ensureSecurePrivateDir(this.dir)
    const saved = await withFileTransaction(this.files.lock, () => readPrivateJsonStrict(this.files.state))
    if (saved && typeof saved === 'object') {
      const rawBots = Array.isArray(saved.bots) ? saved.bots : []
      this.bots = rawBots.slice(0, MAX_BOTS).map((b) => normalizeBotRecord(b, b))
      this.drafts = Array.isArray(saved.drafts) ? saved.drafts.slice(0, MAX_DRAFTS) : []
      this.seededDefault = Boolean(saved.seededDefault)
    } else {
      this.bots = []
      this.drafts = []
      this.seededDefault = false
    }

    let dirty = this._rebuildActiveSessionMap()

    // 开箱即用：首次启动自动创建一个「私人助理 (@assistant)」，用户删除后不会复活。
    if (this.autoSeedDefault && !this.seededDefault && this.bots.length === 0) {
      const preferredAgent = this._pickPreferredAgentId()
      const assistant = normalizeBotRecord({ templateId: 'assistant', agentId: preferredAgent })
      this.bots = [assistant]
      this.seededDefault = true
      dirty = true
    }

    if (dirty) {
      await this._persist()
    }
    if (this.scheduler) {
      await this.scheduler.migrateLegacyBotRoutines(this.bots).catch(() => {})
    }
    this._emitUpdated()
    if (this.autonomous && !this.scheduler) {
      this._routineTimer = setInterval(() => void this.runDueRoutines(), ROUTINE_CHECK_MS)
      this._routineTimer.unref?.()
    }
    return this.getSnapshot()
  }

  _pickPreferredAgentId() {
    try {
      const list = typeof this.acpHost?.listAgents === 'function' ? this.acpHost.listAgents() : []
      const installed = Array.isArray(list) ? list.find((a) => a?.installed) : null
      if (installed?.id) return String(installed.id)
    } catch {}
    return 'codex'
  }

  async _installedAgents() {
    if (typeof this.acpHost?.listAgents !== 'function') return []
    const catalog = await Promise.resolve(this.acpHost.listAgents()).catch(() => null)
    const list = Array.isArray(catalog) ? catalog : catalog?.agents ?? []
    return list.filter((a) => a?.installed).map((a) => String(a.id))
  }

  /** Looks again which agents have an account, so the user is told before a message fails. */
  async refreshSignIns() {
    if (!this.readSignIns) return
    const next = await Promise.resolve(this.readSignIns(await this._installedAgents())).catch(() => null)
    if (!next || JSON.stringify(next) === JSON.stringify(this.signIns)) return
    this.signIns = next
    this._emitUpdated()
  }

  /** The user never has to choose: see pickAgent. */
  async _agentFor(bot) {
    const fallback = bot.agentId || this._pickPreferredAgentId()
    if (bot.agentAuto === false || typeof this.acpHost?.listAgents !== 'function') return fallback
    await this.refreshSignIns()
    const installed = await this._installedAgents()
    if (!installed.length) return fallback
    const session = bot.mainSessionId ? this.acpHost.store?.getSession?.(bot.mainSessionId) : null
    const last = session?.entries?.at?.(-1)
    // Reading limits can be slow. A message never waits long for it.
    const quotas = this.readQuotas
      ? await Promise.race([
        Promise.resolve(this.readQuotas()).then((q) => q?.providers ?? [], () => []),
        new Promise((done) => { setTimeout(() => done([]), QUOTA_WAIT_MS).unref?.() }),
      ])
      : []
    return pickAgent({ installed, current: session?.agentId || '', preferred: bot.agentId, quotas, signIns: this.signIns, failed: last?.kind === 'error' ? session.agentId : '' }) || fallback
  }

  /** @returns whether this conversation belongs to an assistant */
  isAssistantSession(sessionId) {
    return this.activeSessionMap.has(String(sessionId))
  }

  /** An agent wrote a mail. The user sees it as a card and decides. */
  async addMailDraft(sessionId, { tool, input, to, cc, bcc, subject, body }) {
    const bot = this.bots.find((b) => b.id === this.activeSessionMap.get(String(sessionId))?.botId)
    if (!bot) return false
    await this.createDraft({
      botId: bot.id, sessionId, platform: 'gmail', actionType: 'email', content: body,
      title: tool === 'send_message' ? `发送：${subject || '（无主题）'}` : subject,
    }, { email: { to, cc, ...(bcc.length && { bcc }), subject }, mail: { tool, input } })
    return true
  }

  /** Show a sign-in card, and remember what to continue afterwards. */
  needGoogle(sessionId) {
    const bot = this.bots.find((b) => b.id === this.activeSessionMap.get(String(sessionId))?.botId)
    if (!bot || bot.needs?.length) return
    bot.needs = [{ kind: 'google', title: 'Gmail 和日历', sessionId: String(sessionId) }]
    void this._persist().catch(() => {})
    this._emitUpdated()
  }

  /** Signed in: finish what was asked before, without the user repeating it. */
  async onGoogleConnected() {
    for (const bot of this.bots) {
      const need = bot.needs?.find((n) => n.kind === 'google')
      if (!need) continue
      bot.needs = []
      if (need.sessionId === bot.mainSessionId && bot.enabled) {
        const session = this.acpHost.store?.getSession?.(need.sessionId)
        void this.acpHost.sendPrompt({ sessionId: need.sessionId, text: '我已登录 Google，请继续刚才的事。', permissionMode: session?.permissionMode })
          .catch((err) => this.log('bot-manager continue after sign-in failed', err?.message))
      }
    }
    await this._persist().catch(() => {})
    this._emitUpdated()
  }

  // ---- Routines

  async setRoutine(botId, { title, prompt, ...when } = {}) {
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    const schedule = parseSchedule(when)
    const [name, text] = [cleanStr(title, 40), cleanMultiline(prompt, 2000)]
    if (!schedule || !name || !text || nextRun(schedule) === null) throw Object.assign(new Error('定时的时间或内容无效'), { code: 'USAGE' })
    if (this.scheduler) {
      const routine = await this.scheduler.upsertBotRoutine(bot, { title: name, prompt: text, schedule })
      return this._routinesChanged(bot, routine)
    }
    const old = bot.routines.find((r) => r.title === name)
    if (!old && bot.routines.length >= MAX_ROUTINES) throw Object.assign(new Error(`最多 ${MAX_ROUTINES} 个定时`), { code: 'USAGE' })
    const routine = { id: old?.id ?? `rt_${randomUUID().slice(0, 8)}`, title: name, prompt: text, schedule, enabled: true, nextAt: nextRun(schedule), lastAt: old?.lastAt ?? null }
    bot.routines = [...bot.routines.filter((r) => r !== old), routine]
    return this._routinesChanged(bot, routine)
  }

  async toggleRoutine(botId, id, enabled) {
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('没有找到这个定时'), { code: 'NOT_FOUND' })
    if (this.scheduler) {
      const routine = await this.scheduler.toggleBotRoutine(bot.id, id, enabled)
      return this._routinesChanged(bot, routine)
    }
    const routine = bot?.routines.find((r) => r.id === id || r.title === id)
    if (!routine) throw Object.assign(new Error('没有找到这个定时'), { code: 'NOT_FOUND' })
    routine.enabled = Boolean(enabled)
    routine.nextAt = routine.enabled ? nextRun(routine.schedule) : null
    return this._routinesChanged(bot, routine)
  }

  async deleteRoutine(botId, id) {
    const bot = this.getBot(botId)
    if (!bot) return false
    if (this.scheduler) {
      const ok = await this.scheduler.deleteBotRoutine(bot.id, id)
      if (!ok) return false
      await this._routinesChanged(bot)
      return true
    }
    const before = bot?.routines.length ?? 0
    if (bot) bot.routines = bot.routines.filter((r) => r.id !== id)
    if (!bot || bot.routines.length === before) return false
    await this._routinesChanged(bot)
    return true
  }

  async _routinesChanged(bot, routine = null) {
    // The next message tells the agent about the new list.
    bot.contextRevision = (bot.contextRevision || 1) + 1
    bot.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()
    return routine
  }

  async runDueRoutines(now = Date.now()) {
    if (this.disposed) return
    for (const bot of this.bots) {
      for (const routine of bot.routines ?? []) {
        if (!routine.enabled || !routine.nextAt || routine.nextAt > now) continue
        const due = routine.nextAt
        // Saved before it runs: a crash must not send the same thing twice.
        routine.lastAt = now
        routine.nextAt = nextRun(routine.schedule, now)
        if (!routine.nextAt) routine.enabled = false
        await this._persist().catch(() => {})
        if (!bot.enabled || bot.circuitBreaker?.tripped || !stillUseful(due, now)) continue
        // In the main conversation, where the user looks and can answer.
        await this.sendChatMessage({ botId: bot.id, text: `[定时：${routine.title}] ${routine.prompt}`, routine: true, permissionCeiling: 'full' })
          .catch((err) => this.recordRoutineResult({ botId: bot.id, routineName: routine.title, status: 'error', error: err?.message }).catch(() => {}))
      }
    }
    this._emitUpdated()
  }

  dispose() {
    this.disposed = true
    clearInterval(this._routineTimer)
    this.activeSessionMap.clear()
  }

  _persist() {
    if (this.disposed) return Promise.resolve()
    const payload = redact({
      v: 2,
      seededDefault: this.seededDefault,
      bots: this.bots,
      drafts: this.drafts,
    })
    // Masking would change the mail that is sent. This file is private.
    payload.drafts = payload.drafts.map((d, i) => (this.drafts[i].mail ? this.drafts[i] : d))
    const text = `${JSON.stringify(payload, null, 2)}\n`
    const op = this.saveChain.then(async () => {
      await ensureSecurePrivateDir(this.dir)
      await withFileTransaction(this.files.lock, () => writeFileAtomic(this.files.state, text))
    })
    this.saveChain = op.catch((err) => {
      this.log('bot-manager persist failed', err?.message)
    })
    return op
  }

  _emitUpdated() {
    if (this.disposed) return
    try {
      this.emitEvent({ channel: 'bots:updated', ...this.getSnapshot() })
    } catch {}
  }

  listTemplates() {
    return BOT_TEMPLATES.filter((t) => !t.pluginId).map((t) => ({ ...t }))
  }

  getSnapshot() {
    const now = new Date()
    const curDay = todayKey(now)
    const nowMs = now.getTime()
    const bots = this.bots.map((b) => {
      const hourActive = nowMs - (b.stats?.hourWindowStart || 0) < 3600_000
      const todayRuns = b.stats?.dayKey === curDay ? b.stats.todayRuns : 0
      const hourRuns = hourActive ? b.stats.hourRuns : 0
      const queuedCount = (b.workLedger || []).filter((w) => w.status === 'queued').length
      const runningLedgerCount = (b.workLedger || []).filter((w) => w.status === 'running').length
      const mainLive = b.mainSessionId && typeof this.acpHost?.store?.getSession === 'function'
        ? this.acpHost.store.getSession(b.mainSessionId)
        : null
      const mainRunning = Boolean(mainLive?.running)
      const pendingDraftsCount = this.drafts.filter((d) => d.botId === b.id && d.status === 'pending').length
      const { processedEntryIds: _ignored, needs, ...publicBot } = b
      const routines = this.scheduler
        ? this.scheduler.listLegacyBotRoutines(b.id)
        : (b.routines || []).map((r) => ({ ...r, scheduleText: scheduleText(r.schedule) }))
      return {
        ...publicBot,
        routines,
        needs: this.googleConnected() ? [] : needs || [],
        stats: {
          ...b.stats,
          todayRuns,
          hourRuns,
          dayKey: curDay,
        },
        mainRunning,
        queuedCount,
        runningCount: runningLedgerCount + (mainRunning ? 1 : 0),
        pendingDraftsCount,
      }
    })
    return {
      bots,
      drafts: this.drafts.slice(0, MAX_DRAFTS).map(({ mail: _mail, ...d }) => d),
      templates: this.listTemplates(),
      pendingDraftCount: this.drafts.filter((d) => d.status === 'pending').length,
      signIns: this.signIns,
    }
  }

  getBot(idOrHandle) {
    const q = String(idOrHandle || '').trim()
    if (!q) return null
    const cleanHandle = q.replace(/^@+/, '').toLowerCase()
    return this.bots.find((b) => b.id === q || b.handle === cleanHandle) || null
  }

  async upsertBot(input = {}) {
    if (this.disposed) throw Object.assign(new Error('助理服务已关闭'), { code: 'DISPOSED' })
    const existing = input.id ? this.bots.find((b) => b.id === String(input.id)) : null
    if (!existing && this.bots.length >= MAX_BOTS) {
      throw Object.assign(new Error(`最多创建 ${MAX_BOTS} 个助理`), { code: 'USAGE' })
    }
    const next = normalizeBotRecord(input, existing)
    if (existing) {
      const ctxChanged =
        existing.roleMarkdown !== next.roleMarkdown ||
        existing.name !== next.name ||
        existing.permissionCeiling !== next.permissionCeiling ||
        JSON.stringify(existing.allowedPlatforms) !== JSON.stringify(next.allowedPlatforms)
      if (ctxChanged) next.contextRevision = (existing.contextRevision || 1) + 1
    }
    if (input && input.maxPermissionCeiling) {
      next.permissionCeiling = tighterGrant(next.permissionCeiling, input.maxPermissionCeiling)
    }
    if (this.bots.some((b) => b.id !== next.id && b.handle === next.handle)) {
      if (existing) {
        throw Object.assign(new Error(`@${next.handle} 已被其他助理占用，请更换代号`), { code: 'USAGE' })
      }
      next.handle = normalizeHandle(`${next.handle}-${randomUUID().slice(0, 4)}`, 'bot')
    }
    if (existing) {
      this.bots = this.bots.map((b) => (b.id === next.id ? next : b))
    } else {
      this.bots = [next, ...this.bots]
      if (next.templateId === 'assistant') this.seededDefault = true
    }
    await this._persist()
    this._emitUpdated()
    return next
  }

  async deleteBot(id) {
    const bot = this.getBot(id)
    if (!bot) return false
    this.bots = this.bots.filter((b) => b.id !== bot.id)
    this.drafts = this.drafts.filter((d) => d.botId !== bot.id || d.status !== 'pending')
    for (const [sid, meta] of [...this.activeSessionMap.entries()]) {
      if (meta.botId === bot.id) this.activeSessionMap.delete(sid)
    }
    if (this.scheduler) {
      for (const r of this.scheduler.listLegacyBotRoutines(bot.id)) {
        await this.scheduler.deleteJob(r.scheduleJobId).catch(() => {})
      }
    }
    await this._persist()
    this._emitUpdated()
    return true
  }

  async toggleBot(id, enabled) {
    const bot = this.getBot(id)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    bot.enabled = Boolean(enabled)
    bot.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()
    return bot
  }

  async resetCircuitBreaker(id) {
    const bot = this.getBot(id)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    bot.circuitBreaker = { tripped: false, reason: null, trippedAt: null }
    bot.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()
    return bot
  }

  async clearNotice(id) {
    const bot = this.getBot(id)
    if (!bot) return false
    bot.lastNotice = null
    bot.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()
    return true
  }

  async addMemory(botId, { text, category = 'fact' } = {}) {
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    const clean = cleanStr(text, 400)
    if (!clean) throw Object.assign(new Error('记忆内容不能为空'), { code: 'USAGE' })
    // Simple exact dedupe so LLM doesn't spam duplicate memory entries.
    const dup = (bot.memory || []).find((m) => m.text === clean)
    if (dup) return dup
    const entry = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      text: clean,
      category: VALID_MEM_CATEGORIES.has(category) ? category : 'fact',
      createdAt: new Date().toISOString(),
    }
    bot.memory = [entry, ...(bot.memory || [])].slice(0, MAX_MEMORY_PER_BOT)
    bot.contextRevision = (bot.contextRevision || 1) + 1
    bot.updatedAt = entry.createdAt
    await this._persist()
    this._emitUpdated()
    return entry
  }

  async deleteMemory(botId, memoryId) {
    const bot = this.getBot(botId)
    if (!bot) return false
    const before = (bot.memory || []).length
    bot.memory = (bot.memory || []).filter((m) => m.id !== String(memoryId || ''))
    if (bot.memory.length === before) return false
    bot.contextRevision = (bot.contextRevision || 1) + 1
    bot.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()
    return true
  }

  async createDraft({ botId, title, platform = '', actionType = 'publish', content, targetUrl = '', sessionId = null, metadata = null }, card = null) {
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    // A mail card carries what will really be sent. Only the Google tools can make one.
    if (!card && actionType === 'email') actionType = 'publish'
    const body = actionType === 'email' ? String(content ?? '').slice(0, 100_000) : cleanMultiline(content, 6000)
    if (!body && actionType !== 'email') throw Object.assign(new Error('草稿内容不能为空'), { code: 'USAGE' })
    const draft = {
      id: `drf_${randomUUID().slice(0, 10)}`,
      botId: bot.id,
      botHandle: bot.handle,
      botName: bot.name,
      title: cleanStr(title || `${bot.name} 待审批草稿`, 80),
      platform: cleanStr(platform, 24).toLowerCase(),
      actionType: VALID_DRAFT_ACTIONS.has(actionType) ? actionType : 'publish',
      content: body,
      targetUrl: cleanStr(targetUrl, 300),
      sessionId: sessionId ? cleanStr(sessionId, 64) : null,
      metadata: metadata && typeof metadata === 'object' ? redact(metadata) : null,
      ...card,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resolutionNote: null,
    }
    this.drafts = [draft, ...this.drafts].slice(0, MAX_DRAFTS)
    await this._persist()
    this._emitUpdated()
    return draft
  }

  async resolveDraft({ draftId, decision, editedContent = null, note = '' }) {
    const id = cleanStr(draftId, 64)
    const draft = this.drafts.find((d) => d.id === id)
    if (!draft) throw Object.assign(new Error('未找到该审批草稿或已被清理'), { code: 'NOT_FOUND' })
    if (draft.status !== 'pending') {
      throw Object.assign(new Error('该草稿已处理，无法重复审批'), { code: 'USAGE' })
    }
    const approve = decision === 'approve' || decision === 'allow' || decision === 'allow_once'
    if (editedContent !== null && editedContent !== undefined && String(editedContent).trim()) {
      draft.content = draft.actionType === 'email' ? String(editedContent).slice(0, 100_000) : cleanMultiline(editedContent, 6000)
    }
    if (approve && draft.actionType === 'email') {
      if (this.sending.has(id)) throw Object.assign(new Error('正在发送，请稍等'), { code: 'BUSY' })
      if (!this.sendMail) throw Object.assign(new Error('这台设备不能发送邮件'), { code: 'UNAVAILABLE' })
      this.sending.add(id)
      try {
        // Not sent means still pending: the user can fix it or try again.
        await this.sendMail(draft)
      } finally { this.sending.delete(id) }
    }
    draft.status = approve ? 'approved' : 'rejected'
    draft.resolvedAt = new Date().toISOString()
    draft.resolutionNote = cleanStr(note, 200) || null
    await this._persist()
    this._emitUpdated()
    return draft
  }

  _checkAndRecordRateLimit(bot) {
    const now = new Date()
    const nowMs = now.getTime()
    const curDay = todayKey(now)
    const st = bot.stats || { totalRuns: 0, todayRuns: 0, hourRuns: 0, hourWindowStart: 0, dayKey: curDay, lastRunAt: null }
    if (st.dayKey !== curDay) {
      st.dayKey = curDay
      st.todayRuns = 0
    }
    if (!st.hourWindowStart || nowMs - st.hourWindowStart >= 3600_000) {
      st.hourWindowStart = nowMs
      st.hourRuns = 0
    }
    const limits = bot.rateLimits || { maxActionsPerHour: 20, maxActionsPerDay: 100, cooldownSec: 20 }
    if (st.hourRuns >= limits.maxActionsPerHour) {
      throw Object.assign(
        new Error(`@${bot.handle} 已达到每小时执行上限（${limits.maxActionsPerHour} 次/小时），为防平台风控已自动限流`),
        { code: 'RATE_LIMITED' },
      )
    }
    if (st.todayRuns >= limits.maxActionsPerDay) {
      throw Object.assign(
        new Error(`@${bot.handle} 已达到今日执行上限（${limits.maxActionsPerDay} 次/天），请明日再试或调整护栏限额`),
        { code: 'RATE_LIMITED' },
      )
    }
    st.totalRuns += 1
    st.todayRuns += 1
    st.hourRuns += 1
    st.lastRunAt = now.toISOString()
    bot.stats = st
  }

  _resolveTarget(bot, requestedTargetHostId = null) {
    const raw = cleanStr(requestedTargetHostId || bot.targetHostId || 'local', 64) || 'local'
    if (raw === 'local') {
      return { kind: 'local', hostId: 'local', hostName: this.localHostName(), online: true }
    }
    const peers = this.peerMesh?.status?.()?.peers || []
    if (raw === 'auto') {
      if (this.localHeadless && bot.permissionCeiling !== 'readonly') {
        const residential = peers.find((p) => p.online && !p.revoked && !p.headless && (p.platform === 'darwin' || p.platform === 'win32'))
        if (residential) {
          return { kind: 'peer', hostId: residential.hostId, hostName: residential.name, online: true }
        }
      }
      return { kind: 'local', hostId: 'local', hostName: this.localHostName(), online: true }
    }
    const peer = peers.find((p) => p.hostId === raw && !p.revoked)
    if (!peer) {
      return { kind: 'peer', hostId: raw, hostName: raw, online: false, missing: true }
    }
    return { kind: 'peer', hostId: peer.hostId, hostName: peer.name, online: Boolean(peer.online) }
  }

  _buildBotPrompt(bot, userPrompt, { fromBotHandle = null, targetHostName = '', isMainChat = false, includeFullContext = true } = {}) {
    if (isMainChat && !includeFullContext) {
      return userPrompt
    }
    const parts = [
      `[个人 Agent 身份] 你当前以「${bot.name} (@${bot.handle})」的身份与用户持续协作。`,
    ]
    if (targetHostName) {
      parts.push(`[执行节点] ${targetHostName}`)
    }
    if (fromBotHandle) {
      parts.push(`[工单来源] 由助理 @${fromBotHandle} 交接转派，请专注完成本次工单并返回清晰交付摘要。`)
    }
    if (bot.roleMarkdown) {
      parts.push('', '=== 角色指令 (ROLE.md) ===', bot.roleMarkdown)
    }
    if (bot.allowedPlatforms?.length > 0) {
      parts.push('', `[平台授权范围] 仅允许操作以下平台：${bot.allowedPlatforms.join('、')}`)
    }
    const bindingEntries = Object.entries(bot.accountBindings || {})
    if (bindingEntries.length > 0) {
      parts.push(`[账号绑定] ${bindingEntries.map(([p, a]) => `${p}=${a}`).join('；')}`)
    }
    if (bot.memory?.length > 0) {
      parts.push('', '=== Bot 长期记忆 ===')
      for (const m of bot.memory.slice(0, 20)) {
        parts.push(`- [${m.category}] ${m.text}`)
      }
    }
    const siblings = this.bots.filter((b) => b.id !== bot.id && b.enabled)
    if (siblings.length > 0) {
      parts.push('', `=== 可协作助理 ===`)
      for (const s of siblings.slice(0, 8)) {
        parts.push(`- @${s.handle} (${s.name})：${s.description || '专职助理'}`)
      }
    }
    parts.push(
      '',
      '=== 自主动作协议（可选，仅在确实需要时附加在回复末尾，系统会自动隐藏标签并执行）===',
      '- 记住用户长期偏好/规则/事实：`<<<BOT_MEMORY:{"category":"style|rule|lead|fact","text":"简洁结论"}>>>`',
      `- 定时做一件事（现在是 ${new Date().toLocaleString('zh-CN', { hour12: false, weekday: 'short' })}）：\`<<<BOT_ROUTINE:{"title":"短名称","time":"08:00","days":[1,2,3,4,5],"prompt":"到点要做的事，写完整"}>>>\`。days 省略表示每天，0 是周日；只做一次用 "date":"YYYY-MM-DD"；隔几小时做一次用 "everyHours":2 代替 time。同名会覆盖，用来改时间。`,
      '- 停掉定时：`<<<BOT_ROUTINE_OFF:{"title":"短名称"}>>>`',
      ...((list) =>
        list.length ? [`- 已有定时：${list.map((r) => `${r.title}（${r.scheduleText || scheduleText(r.schedule)}${r.enabled ? '' : '，已停'}）`).join('；')}`] : []
      )(this.scheduler ? this.scheduler.listLegacyBotRoutines(bot.id) : (bot.routines || [])),
      '- 用户明确要求定时时直接设置。觉得某件事值得每天做，先用一句话问，用户同意后再设置。',
      '- 提交需要用户审批的公开发帖/评论/私信草稿：`<<<BOT_DRAFT:{"title":"标题","platform":"<platform>","actionType":"publish|comment|reply_dm|outreach","content":"完整正文"}>>>`',
      ...(siblings.length > 0
        ? ['- 将子任务委派给其他启用中的助理：`<<<BOT_HANDOFF:{"to":"handle","prompt":"具体任务说明"}>>>`']
        : []),
      '',
      '=== 交付要求 ===',
      '- 若任务产出调研报告、爆款选题表、内容草稿或线索台账，请优先保存为当前工作目录的文件（如 `.md` / `.html` / `.csv`），并在回复末尾明确列出相对文件名，便于用户在桌面端和手机端直接点开预览。',
      '- 如遇到平台风控（RISK_CONTROL）或登录失效，请立刻如实汇报，不要重复重试。',
      '',
      isMainChat ? '=== 用户消息 ===' : '=== 本次指令 ===',
      userPrompt,
    )
    return parts.join('\n')
  }

  /** 确保 Bot 拥有可复用的持久化主对话（仅在缺失或旧会话已删除时新建）。 */
  async ensureMainSession(botId, { agentId = null, modelId = null, effort = null, permissionMode = null } = {}) {
    if (this.disposed) throw Object.assign(new Error('助理服务已关闭'), { code: 'DISPOSED' })
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })

    const existingId = bot.mainSessionId
    if (existingId && bot.mainSessionHostId === 'local') {
      const stillExists =
        typeof this.acpHost?.store?.getSession === 'function'
          ? Boolean(this.acpHost.store.getSession(existingId))
          : true
      if (stillExists) {
        this.activeSessionMap.set(existingId, {
          botId: bot.id,
          ledgerId: null,
          isMain: true,
          targetHostId: 'local',
        })
        return { bot, sessionId: existingId, created: false }
      }
    }

    const effectiveGrant = tighterGrant(
      permissionMode || bot.permissionCeiling,
      bot.requireApprovalForWrites && bot.permissionCeiling === 'full' ? 'confirm_writes' : bot.permissionCeiling,
    )
    const effectiveAgent = agentId || bot.agentId || this._pickPreferredAgentId()
    const effectiveModel = modelId !== null ? modelId : bot.modelId || ''
    const effectiveEffort = effort !== null ? effort : bot.effort ?? null

    const session = this.acpHost.createSession({
      title: `${bot.name} (@${bot.handle})`,
      agentId: effectiveAgent,
      modelId: effectiveModel,
      effort: effectiveEffort,
      permissionMode: effectiveGrant,
    })

    bot.mainSessionId = session.id
    bot.mainSessionHostId = 'local'
    bot.mainSessionContextRev = 0
    bot.updatedAt = new Date().toISOString()
    this.activeSessionMap.set(session.id, {
      botId: bot.id,
      ledgerId: null,
      isMain: true,
      targetHostId: 'local',
    })
    await this._persist()
    this._emitUpdated()
    return { bot, sessionId: session.id, created: true }
  }

  /** 开启全新的主对话线程（保留全部长期记忆、角色与配置）。 */
  async resetMainChat(botId, opts = {}) {
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    if (bot.mainSessionId) {
      this.activeSessionMap.delete(bot.mainSessionId)
    }
    bot.mainSessionId = null
    bot.mainSessionContextRev = 0
    bot.lastNotice = null
    await this._persist()
    return this.ensureMainSession(bot.id, opts)
  }

  /** Grok 式主对话发送：连续上下文 + 自动按需刷新角色/记忆注入 + 跨机/后台自动转工单会话。 */
  async sendChatMessage({
    botId,
    text,
    attachments = [], attachmentIds, viaDeviceId, sourceDeviceId, sourceGrantEpoch,
    targetHostId = null,
    background = false,
    agentId = null,
    modelId = null,
    effort = null,
    permissionMode = null,
    permissionCeiling = 'confirm_writes',
    routine = false,
  }) {
    if (this.disposed) throw Object.assign(new Error('助理服务已关闭'), { code: 'DISPOSED' })
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    if (!bot.enabled) {
      throw Object.assign(new Error(`@${bot.handle} 当前已暂停，请先启用后再对话`), { code: 'USAGE' })
    }
    if (bot.circuitBreaker?.tripped) {
      throw Object.assign(
        new Error(`@${bot.handle} 因触发风控熔断已暂停（${bot.circuitBreaker.reason || '风控保护'}），请排查后手动解除熔断`),
        { code: 'RISK_CONTROL' },
      )
    }
    const cleanText = cleanMultiline(text, 6000)
    const safeAttachments = Array.isArray(attachments) ? attachments.slice(0, 6) : []
    if (!cleanText && safeAttachments.length === 0 && !attachmentIds?.length) throw Object.assign(new Error('消息内容不能为空'), { code: 'USAGE' })
    const effectiveText = cleanText || '请分析我附带的文件。'

    const explicitRemote = targetHostId && targetHostId !== 'local' && targetHostId !== 'auto'
    if (background || explicitRemote || targetHostId === 'auto') {
      if (safeAttachments.length || (attachmentIds?.length && (!targetHostId || targetHostId === 'auto' || (explicitRemote && viaDeviceId)))) {
        throw Object.assign(new Error('请明确选择执行设备，使用该设备收件箱中的附件。附件只支持直连或一次转发。'), { code: 'USAGE' })
      }
      return this.dispatchToBot({
        botId: bot.id,
        prompt: effectiveText,
        targetHostId: targetHostId || bot.targetHostId,
        source: 'chat', attachmentIds,
        attachmentSource: attachmentIds?.length && sourceDeviceId ? { sourceDeviceId, sourceGrantEpoch, viaDeviceId } : null,
        permissionCeiling: permissionMode ? tighterGrant(permissionCeiling, permissionMode) : permissionCeiling,
        agentId,
        modelId,
        effort,
      })
    }

    const effectiveGrant = tighterGrant(
      tighterGrant(permissionCeiling, permissionMode || bot.permissionCeiling),
      bot.requireApprovalForWrites && bot.permissionCeiling === 'full' ? 'confirm_writes' : bot.permissionCeiling,
    )
    const effectiveAgent = agentId || await this._agentFor(bot)
    const own = effectiveAgent === bot.agentId
    const effectiveModel = modelId !== null ? modelId : own ? bot.modelId || '' : ''
    const effectiveEffort = effort !== null ? effort : own ? bot.effort ?? null : null

    // Sync Bot's preferred model when user switches it right from the chat composer.
    if (agentId || modelId !== null || effort !== null) {
      // Older phones send the agent they already show with every message.
      if (bot.agentId !== effectiveAgent || (bot.modelId || '') !== effectiveModel) bot.agentAuto = false
      bot.agentId = effectiveAgent
      bot.modelId = effectiveModel
      bot.effort = effectiveEffort
    }

    if (!routine) this._checkAndRecordRateLimit(bot)
    const { sessionId } = await this.ensureMainSession(bot.id, {
      agentId: effectiveAgent,
      modelId: effectiveModel,
      effort: effectiveEffort,
      permissionMode: effectiveGrant,
    })

    const needsContext = (bot.mainSessionContextRev || 0) < (bot.contextRevision || 1)
    const fullPrompt = this._buildBotPrompt(bot, effectiveText, {
      targetHostName: this.localHostName(),
      isMainChat: true,
      includeFullContext: needsContext,
    })

    bot.mainSessionContextRev = bot.contextRevision || 1
    bot.updatedAt = new Date().toISOString()
    await this._persist()
    this._emitUpdated()

    await this.acpHost.sendPrompt({
      sessionId,
      text: fullPrompt,
      attachments: safeAttachments, attachmentIds, viaDeviceId, sourceDeviceId, sourceGrantEpoch,
      agentId: effectiveAgent,
      modelId: effectiveModel,
      effort: effectiveEffort,
      permissionMode: effectiveGrant,
    })

    return {
      ok: true,
      mode: 'main_chat',
      queued: false,
      botId: bot.id,
      botHandle: bot.handle,
      targetHostId: 'local',
      targetHostName: this.localHostName(),
      sessionId,
    }
  }

  /** 将定时任务执行结果直接写入绑定 Bot 的工作台账并通知主对话。 */
  async recordRoutineResult({ botId, routineName, summary, datasetId = null, status = 'done', error = null }) {
    const bot = this.getBot(botId)
    if (!bot) return null
    const nowIso = new Date().toISOString()
    const ledgerItem = {
      id: `job_${randomUUID().slice(0, 10)}`,
      kind: 'routine',
      status: status === 'error' ? 'failed' : 'done',
      prompt: `定时任务：${cleanStr(routineName || '未命名任务', 64)}`,
      summary: cleanStr(summary || (status === 'error' ? error || '定时任务执行失败' : '定时任务已完成'), 220),
      targetHostId: 'local',
      targetHostName: this.localHostName(),
      sessionId: null,
      fromBotHandle: null,
      permissionMode: 'readonly',
      artifacts: [],
      datasetId: datasetId || null,
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: nowIso,
      error: error ? cleanStr(error, 200) : null,
    }
    bot.workLedger = [ledgerItem, ...(bot.workLedger || [])].slice(0, MAX_LEDGER_PER_BOT)
    bot.lastNotice = {
      id: `nt_${randomUUID().slice(0, 8)}`,
      kind: status === 'error' ? 'error' : 'routine',
      title: `定时任务「${cleanStr(routineName, 40)}」${status === 'error' ? '异常' : '已完成'}`,
      summary: ledgerItem.summary,
      datasetId: datasetId || null,
      createdAt: nowIso,
    }
    bot.updatedAt = nowIso
    await this._persist()
    this._emitUpdated()
    return ledgerItem
  }

  async dispatchToBot({
    botId,
    prompt,
    targetHostId = null,
    fromBotHandle = null,
    chain = [],
    source = 'user', attachmentIds, attachmentSource = null,
    permissionCeiling = 'confirm_writes',
    agentId = null,
    modelId = null,
    effort = null,
  }) {
    if (this.disposed) throw Object.assign(new Error('助理服务已关闭'), { code: 'DISPOSED' })
    const bot = this.getBot(botId)
    if (!bot) throw Object.assign(new Error('未找到指定的助理'), { code: 'NOT_FOUND' })
    if (!bot.enabled) {
      throw Object.assign(new Error(`助理 @${bot.handle} 当前已暂停，请先启用后再派发任务`), { code: 'USAGE' })
    }
    if (bot.circuitBreaker?.tripped) {
      throw Object.assign(
        new Error(`@${bot.handle} 因触发风控熔断已暂停（${bot.circuitBreaker.reason || '风控保护'}），请排查后手动解除熔断`),
        { code: 'RISK_CONTROL' },
      )
    }
    const cleanPrompt = cleanMultiline(prompt, 6000)
    if (!cleanPrompt) throw Object.assign(new Error('指令内容不能为空'), { code: 'USAGE' })

    const safeChain = Array.isArray(chain) ? chain.map((h) => normalizeHandle(h)).filter(Boolean) : []
    if (safeChain.length >= MAX_HANDOFF_DEPTH || safeChain.includes(bot.handle)) {
      throw Object.assign(new Error(`工单交接链路超限或发生循环（@${bot.handle}）`), { code: 'USAGE' })
    }

    const effectiveGrant = tighterGrant(
      tighterGrant(permissionCeiling, bot.permissionCeiling),
      bot.requireApprovalForWrites && bot.permissionCeiling === 'full' ? 'confirm_writes' : bot.permissionCeiling,
    )
    const target = this._resolveTarget(bot, targetHostId)
    if (target.missing) {
      throw Object.assign(new Error(`目标执行节点 ${target.hostId} 未在已配对设备列表中`), { code: 'NOT_FOUND' })
    }
    if (attachmentIds != null && (!Array.isArray(attachmentIds) || attachmentIds.length > 6 ||
        attachmentIds.some((id) => typeof id !== 'string' || !/^ft_[a-f0-9-]{36}$/.test(id)))) {
      throw new Error('无效的任务附件')
    }
    // The phone uploaded to the destination through this host. Pin the same
    // identity for dispatch, and never replay it as the host after a restart.
    if (attachmentSource) {
      if (!target.online) throw new Error('目标离线。请在恢复连接后重试带附件的任务')
      this.acpHost.transfers.check(attachmentSource, true)
      if (target.kind === 'local') await this.acpHost.transfers.attachments(attachmentIds, attachmentSource)
    }

    this._checkAndRecordRateLimit(bot)

    const nowIso = new Date().toISOString()
    const ledgerItem = {
      id: `job_${randomUUID().slice(0, 10)}`,
      kind: fromBotHandle ? 'handoff' : source === 'routine' ? 'routine' : 'chat',
      status: target.online ? 'running' : 'queued',
      prompt: cleanPrompt,
      ...(attachmentIds?.length && !attachmentSource ? { attachmentIds } : {}),
      summary: target.online ? '已派发，执行中…' : `目标节点「${target.hostName}」当前离线，已进入待办队列，上线后自动执行`,
      targetHostId: target.hostId,
      targetHostName: target.hostName,
      sessionId: null,
      agentId: agentId || bot.agentId || this._pickPreferredAgentId(),
      modelId: modelId !== null ? modelId : bot.modelId || '',
      effort: agentId ? effort : effort ?? bot.effort ?? null,
      fromBotHandle: fromBotHandle ? normalizeHandle(fromBotHandle) : null,
      permissionMode: effectiveGrant,
      artifacts: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      error: null,
    }
    bot.workLedger = [ledgerItem, ...(bot.workLedger || [])].slice(0, MAX_LEDGER_PER_BOT)
    bot.updatedAt = nowIso

    if (!target.online) {
      await this._persist()
      this._emitUpdated()
      return {
        ok: true,
        queued: true,
        botId: bot.id,
        botHandle: bot.handle,
        ledger: ledgerItem,
        targetHostId: target.hostId,
        targetHostName: target.hostName,
        sessionId: null,
      }
    }

    return this._executeLedgerItem(bot, ledgerItem, attachmentSource, attachmentIds)
  }

  async _executeLedgerItem(bot, ledgerItem, attachmentSource = null, attachmentIds = ledgerItem.attachmentIds) {
    // Recheck the current ceiling, while preserving the engine chosen before a disconnect.
    const effectiveGrant = tighterGrant(ledgerItem.permissionMode || bot.permissionCeiling,
      bot.requireApprovalForWrites && bot.permissionCeiling === 'full' ? 'confirm_writes' : bot.permissionCeiling)
    const agentId = ledgerItem.agentId || bot.agentId || this._pickPreferredAgentId()
    const modelId = ledgerItem.modelId ?? bot.modelId ?? ''
    const effort = ledgerItem.effort === undefined ? bot.effort ?? null : ledgerItem.effort
    const title = `[${bot.name}] ${ledgerItem.prompt.slice(0, 26)}`
    const fullPrompt = this._buildBotPrompt(bot, ledgerItem.prompt, {
      fromBotHandle: ledgerItem.fromBotHandle,
      targetHostName: ledgerItem.targetHostName,
      isMainChat: false,
      includeFullContext: true,
    })
    try {
      if (ledgerItem.targetHostId === 'local') {
        const session = this.acpHost.createSession({
          title,
          agentId,
          modelId,
          effort,
          permissionMode: effectiveGrant,
        })
        ledgerItem.sessionId = session.id
        ledgerItem.status = 'running'
        ledgerItem.updatedAt = new Date().toISOString()
        this.activeSessionMap.set(session.id, {
          botId: bot.id,
          ledgerId: ledgerItem.id,
          isMain: false,
          targetHostId: 'local',
        })
        await this._persist()
        this._emitUpdated()
        await this.acpHost.sendPrompt({
          sessionId: session.id,
          text: fullPrompt, attachmentIds, ...attachmentSource,
          agentId,
          modelId,
          effort,
        })
        return {
          ok: true,
          queued: false,
          botId: bot.id,
          botHandle: bot.handle,
          ledger: ledgerItem,
          targetHostId: 'local',
          targetHostName: ledgerItem.targetHostName,
          sessionId: session.id,
        }
      }

      if (!this.peerMesh) {
        throw Object.assign(new Error('当前节点未启用跨机节点网格'), { code: 'UNAVAILABLE' })
      }
      const destination = this.peerMesh.status().peers.find((p) => p.hostId === ledgerItem.targetHostId && !p.revoked)
      if (!destination?.online) throw new Error('目标设备离线或配对已失效')
      if (attachmentSource) this.acpHost.transfers.check(attachmentSource, true)
      ledgerItem.permissionMode = tighterGrant(effectiveGrant, destination.grant || 'confirm_writes')
      const created = await this.peerMesh.callPeer(ledgerItem.targetHostId, 'acp.prompt', {
        expectedHostId: ledgerItem.targetHostId,
        clientRequestId: ledgerItem.id, attachmentIds,
        ...(attachmentSource && { viaDeviceId: attachmentSource.sourceDeviceId }),
        permissionCeiling: ledgerItem.permissionMode,
        text: fullPrompt,
        ...(agentId ? { agentId } : {}),
        ...(modelId ? { modelId } : {}),
        ...(effort ? { effort } : {}),
        permissionMode: ledgerItem.permissionMode,
      })
      const sid = created?.sessionId
      if (!sid) throw new Error('远端节点未能创建执行会话')
      ledgerItem.sessionId = sid
      ledgerItem.status = 'running'
      ledgerItem.updatedAt = new Date().toISOString()
      this.activeSessionMap.set(`${ledgerItem.targetHostId}:${sid}`, {
        botId: bot.id,
        ledgerId: ledgerItem.id,
        isMain: false,
        targetHostId: ledgerItem.targetHostId,
      })
      await this._persist()
      this._emitUpdated()
      if (created.running === false) {
        const detail = await this.peerMesh.callPeer(ledgerItem.targetHostId, 'acp.getSession', {
          expectedHostId: ledgerItem.targetHostId, sessionId: sid,
        }).catch(() => null)
        if (detail?.session) this.observeSessionEvent({ ...detail, channel: 'acp:session' }, ledgerItem.targetHostId)
      }
      return {
        ok: true,
        queued: false,
        botId: bot.id,
        botHandle: bot.handle,
        ledger: ledgerItem,
        targetHostId: ledgerItem.targetHostId,
        targetHostName: ledgerItem.targetHostName,
        sessionId: sid,
      }
    } catch (err) {
      ledgerItem.status = 'failed'
      ledgerItem.error = cleanStr(err?.message || String(err), 240)
      ledgerItem.summary = `执行失败：${ledgerItem.error}`
      ledgerItem.updatedAt = new Date().toISOString()
      ledgerItem.finishedAt = ledgerItem.updatedAt
      await this._persist().catch(() => {})
      this._emitUpdated()
      throw err
    }
  }

  async handoffToBot({ fromBotId, toBotHandle, prompt, targetHostId = null, chain = [], permissionCeiling = 'confirm_writes' }) {
    const fromBot = this.getBot(fromBotId)
    const toBot = this.getBot(toBotHandle)
    if (!toBot) throw Object.assign(new Error(`未找到目标助理 @${String(toBotHandle || '').replace(/^@/, '')}`), { code: 'NOT_FOUND' })
    const nextChain = [...(Array.isArray(chain) ? chain : [])]
    if (fromBot && !nextChain.includes(fromBot.handle)) nextChain.push(fromBot.handle)
    const effectiveCeiling = fromBot ? tighterGrant(permissionCeiling, fromBot.permissionCeiling) : permissionCeiling
    return this.dispatchToBot({
      botId: toBot.id,
      prompt,
      targetHostId,
      fromBotHandle: fromBot?.handle || null,
      chain: nextChain,
      source: 'handoff',
      permissionCeiling: effectiveCeiling,
    })
  }

  /** 当某台休眠的 Mac/Windows 节点重新上线时，自动派发其离线队列中的 Bot 任务。 */
  async flushOfflineQueue(hostId) {
    if (!this.autonomous) return 0
    if (this.disposed) return 0
    const id = cleanStr(hostId, 64)
    if (!id || id === 'local' || this.flushingHosts.has(id)) return 0
    this.flushingHosts.add(id)
    let dispatched = 0
    try {
      for (const bot of this.bots) {
        if (!bot.enabled || bot.circuitBreaker?.tripped) continue
        const queued = (bot.workLedger || []).filter((w) => w.status === 'queued' && w.targetHostId === id)
        for (const item of queued.reverse()) {
          const target = this._resolveTarget(bot, id)
          if (!target.online) break
          try {
            await this._executeLedgerItem(bot, item)
            dispatched += 1
          } catch (err) {
            this.log('bot-manager flushOfflineQueue item failed', err?.message)
          }
        }
      }
    } finally {
      this.flushingHosts.delete(id)
    }
    return dispatched
  }

  async _applyAutonomousActions(bot, entry, sessionId) {
    if (!entry?.id || !entry?.text) return []
    const eid = cleanStr(entry.id, 80)
    if (!eid) return []
    if (!Array.isArray(bot.processedEntryIds)) bot.processedEntryIds = []
    if (bot.processedEntryIds.includes(eid)) return []

    const actions = parseBotActionTags(entry.text)
    bot.processedEntryIds = [...bot.processedEntryIds, eid].slice(-MAX_PROCESSED_ENTRIES)
    if (actions.length === 0) return []

    const summaries = []
    for (const act of actions) {
      try {
        if (act.kind === 'MEMORY' && typeof act.payload.text === 'string' && act.payload.text.trim()) {
          await this.addMemory(bot.id, {
            text: act.payload.text,
            category: act.payload.category || 'fact',
          })
          summaries.push(`已自动记住：${cleanStr(act.payload.text, 36)}`)
        } else if (act.kind === 'DRAFT' && typeof act.payload.content === 'string' && act.payload.content.trim()) {
          const draft = await this.createDraft({
            botId: bot.id,
            title: act.payload.title || `${bot.name} 待审批草稿`,
            platform: act.payload.platform || '',
            actionType: act.payload.actionType || 'publish',
            content: act.payload.content,
            targetUrl: act.payload.targetUrl || '',
            sessionId,
          })
          summaries.push(`已提交草稿审批：${draft.title}`)
        } else if (act.kind === 'ROUTINE') {
          const routine = await this.setRoutine(bot.id, act.payload)
          summaries.push(`已设置定时：${routine.title}，${scheduleText(routine.schedule)}`)
        } else if (act.kind === 'ROUTINE_OFF' && act.payload.title) {
          const routine = await this.toggleRoutine(bot.id, String(act.payload.title), false)
          summaries.push(`已停掉定时：${routine.title}`)
        } else if (act.kind === 'HANDOFF' && act.payload.to && act.payload.prompt) {
          const targetHandle = normalizeHandle(act.payload.to)
          const res = await this.handoffToBot({
            fromBotId: bot.id,
            toBotHandle: targetHandle,
            prompt: String(act.payload.prompt),
            targetHostId: act.payload.targetHostId || null,
          })
          summaries.push(`已自动委派给 @${res.botHandle}`)
        }
      } catch (err) {
        this.log('bot-manager autonomous action failed', act.kind, err?.message)
      }
    }
    if (summaries.length > 0) {
      bot.lastNotice = {
        id: `nt_${randomUUID().slice(0, 8)}`,
        kind: 'action',
        title: `@${bot.handle} 已自动执行 ${summaries.length} 项动作`,
        summary: summaries.join(' · '),
        createdAt: new Date().toISOString(),
      }
      bot.updatedAt = bot.lastNotice.createdAt
      await this._persist().catch(() => {})
      this._emitUpdated()
    }
    return summaries
  }

  /** 观察本地或远端会话事件，自动更新 Bot 工作台账、执行自主动作标签、提取产出文件并触发风控熔断。 */
  observeSessionEvent(event, remoteHostId = null) {
    if (this.disposed || !event || typeof event !== 'object') return
    if (event.channel !== 'acp:session' && event.channel !== 'acp:session:digest') return
    const session = event.session
    const sid = String(event.sessionId || session?.id || '')
    if (!sid) return
    const key = remoteHostId ? `${remoteHostId}:${sid}` : sid
    const tracked = this.activeSessionMap.get(key)
    if (!tracked) return
    const bot = this.bots.find((b) => b.id === tracked.botId)
    if (!bot) {
      this.activeSessionMap.delete(key)
      return
    }

    const running = Boolean(event.running ?? session?.running)
    const entries = Array.isArray(session?.entries) ? session.entries : []
    const lastAssistant = [...entries].reverse().find((e) => e?.kind === 'assistant' && e.text)
    const lastError = [...entries].reverse().find((e) => e?.kind === 'error' && e.text)
    const pendingPerm = entries.some((e) => e?.kind === 'permission' && e.status === 'pending') ||
      (Array.isArray(session?.pending) && session.pending.length > 0)

    const rawAssistantText = lastAssistant?.text || ''
    const cleanAssistantText = stripBotActionTags(rawAssistantText)
    const combinedText = [cleanAssistantText, lastError?.text || ''].join('\n')

    if (/RISK_CONTROL|风控拦截|触发风控/i.test(combinedText) && !bot.circuitBreaker?.tripped) {
      bot.circuitBreaker = {
        tripped: true,
        reason: '检测到平台风控信号（RISK_CONTROL），已自动熔断暂停以保护账号',
        trippedAt: new Date().toISOString(),
      }
    }

    // Handle autonomous action tags once the assistant finishes its turn.
    if (!running && lastAssistant?.id && !lastAssistant.streaming) {
      void this._applyAutonomousActions(bot, lastAssistant, sid)
    }

    if (tracked.isMain) {
      // Main chat stays subscribed; just emit lightweight updated state on settle/change.
      if (!running) {
        bot.updatedAt = new Date().toISOString()
        void this._persist().catch(() => {})
        this._emitUpdated()
      }
      return
    }

    const item = (bot.workLedger || []).find((w) => w.id === tracked.ledgerId)
    if (!item) {
      this.activeSessionMap.delete(key)
      return
    }

    const summaryText = cleanAssistantText || session?.line || lastError?.text || item.summary
    const foundArtifacts = extractArtifactHints(combinedText)
    if (foundArtifacts.length > 0) {
      item.artifacts = [...new Set([...(item.artifacts || []), ...foundArtifacts])].slice(0, 12)
    }

    item.summary = cleanStr(String(summaryText || '').replace(/\s+/g, ' '), 220) || item.summary
    item.updatedAt = new Date().toISOString()

    if (pendingPerm) {
      item.status = 'waiting_approval'
    } else if (running) {
      item.status = 'running'
    } else {
      item.status = lastError || session?.tone === 'failed' ? 'failed' : 'done'
      if (lastError?.text) item.error = cleanStr(lastError.text, 220)
      item.finishedAt = item.updatedAt
      bot.lastNotice = {
        id: `nt_${randomUUID().slice(0, 8)}`,
        kind: item.status === 'failed' ? 'error' : 'job_done',
        title: `${item.targetHostName} 任务${item.status === 'failed' ? '失败' : '已完成'}`,
        summary: item.summary,
        sessionId: item.sessionId,
        targetHostId: item.targetHostId,
        artifacts: item.artifacts,
        createdAt: item.finishedAt,
      }
      this.activeSessionMap.delete(key)
    }

    void this._persist().catch(() => {})
    this._emitUpdated()
  }
}
