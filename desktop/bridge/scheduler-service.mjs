// Unified cross-platform SchedulerService for both hsocial Desktop (server.mjs)
// and 24/7 headless Linux nodes (daemon.mjs).
//
// Design invariants:
// - Host-local durable ownership: `~/.hsocial/schedules/schedules.json` + `runs/<jobId>.ndjson`
// - Strict atomic file writes (`withFileTransaction` + `writeFileAtomic` + `O_NOFOLLOW`, 0700/0600)
// - At-most-once crash-safe dispatch: advances `nextRunAt` and persists Running state BEFORE execution
// - Supports 3 executors: `agent_session`, `bot_task` (absorbs legacy bot-routines), `shell_command`
//   with optional zero-token conditional AI escalation (`escalate`)
// - Zero plaintext secret persistence (`redact()` on prompts/summaries/logs before write or broadcast)

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { redact } from '../../dist/core/log.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { artifactPaths } from './artifact-paths.mjs'
import { pickAgent } from './bot-routines.mjs'
import { classifyPreviewExtension } from './file-preview.mjs'
import { ensureSecurePrivateDir, readPrivateJsonStrict } from './mobile-link.mjs'
import {
  defaultTimeZone,
  describeTrigger,
  formatZonedTime,
  legacyScheduleToTrigger,
  nextTriggerTime,
  normalizeTimeZone,
  normalizeTrigger,
  previewTriggerRuns,
  zonedParts,
} from './schedule-expr.mjs'

const MAX_JOBS = 100
const MAX_RUNS_PER_JOB = 100
const WATCHDOG_MS = 30_000
const ON_TIME_GRACE_MS = 90_000
const MAX_SHELL_OUTPUT_BYTES = 16 * 1024
const QUOTA_WAIT_MS = 1500

const VALID_PERMS = new Set(['readonly', 'confirm_writes', 'full'])
const PERM_RANK = { readonly: 0, confirm_writes: 1, full: 2 }
const VALID_MISFIRE = new Set(['skip', 'catch_up_window', 'run_once'])
const VALID_OVERLAP = new Set(['skip', 'queue', 'cancel_previous'])
const VALID_NOTIFY = new Set(['attention', 'always', 'never'])
const VALID_SESSION_POLICIES = new Set(['isolated', 'reuse_dedicated', 'append_session'])
const SAFE_JOB_ID_RE = /^sch_[a-zA-Z0-9_-]{4,48}$/
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const TRANSIENT_ERROR_RE = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|RATE_LIMIT|429|502|503|504|timeout|超时|网络|限流/i
const NON_RETRYABLE_RE = /RISK_CONTROL|AUTH_EXPIRED|PERMISSION|FORBIDDEN|DENIED|CANCELLED|风控|登录过期|无权|已取消/i
const BARE_SECRET_RE = /\b(?:sk|pk|rk|ghp|gho|ghs|glpat|xox[abps]|hrk|npm|AKIA|AIza|ya29|eyJ)[-_.A-Za-z0-9]{12,}/g

function scrubText(raw) {
  return String(redact(String(raw ?? ''))).replace(BARE_SECRET_RE, '***')
}

function cleanStr(raw, max = 120) {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
}

function cleanMultiline(raw, max = 8000) {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
}

function normalizePerm(raw, fallback = 'readonly') {
  const s = String(raw || '').trim()
  return VALID_PERMS.has(s) ? s : fallback
}

export function tighterSchedulePermission(a, b) {
  const pa = normalizePerm(a, 'readonly')
  const pb = normalizePerm(b, 'readonly')
  return PERM_RANK[pa] <= PERM_RANK[pb] ? pa : pb
}

function clampInt(val, min, max, fallback) {
  const n = Math.floor(Number(val))
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function extractArtifacts(text) {
  if (typeof text !== 'string' || !text) return []
  const out = []
  const seen = new Set()
  for (const clean of artifactPaths(text)) {
    if (!classifyPreviewExtension(clean) || clean.includes('..')) continue
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
      if (out.length >= 10) break
    }
  }
  return out
}

function normalizeExecutor(raw, existing = null) {
  const src = raw && typeof raw === 'object' ? raw : existing
  if (!src || typeof src !== 'object') {
    throw Object.assign(new Error('缺少定时执行器配置 (executor)'), { code: 'USAGE' })
  }
  const kind = String(src.kind || '').trim()

  if (kind === 'agent_session') {
    const prompt = cleanMultiline(src.prompt, 8000)
    if (!prompt) throw Object.assign(new Error('智能体定时任务需要填写执行指令 (prompt)'), { code: 'USAGE' })
    const sessionPolicy = VALID_SESSION_POLICIES.has(src.sessionPolicy) ? src.sessionPolicy : 'isolated'
    const agentId = src.agentId ? cleanStr(src.agentId, 48) : null
    const agentAuto = src.agentAuto !== undefined ? Boolean(src.agentAuto) : !agentId
    const mcpServerIds = Array.isArray(src.mcpServerIds)
      ? [...new Set(src.mcpServerIds.map((x) => cleanStr(x, 64)).filter(Boolean))].slice(0, 64)
      : null
    const dedicatedSessionId = src.dedicatedSessionId !== undefined
      ? (src.dedicatedSessionId ? cleanStr(src.dedicatedSessionId, 64) : null)
      : (existing?.kind === 'agent_session' ? existing.dedicatedSessionId ?? null : null)
    return {
      kind: 'agent_session',
      prompt,
      projectId: src.projectId ? cleanStr(src.projectId, 64) : null,
      agentId,
      agentAuto,
      modelId: cleanStr(src.modelId ?? '', 120),
      effort: src.effort ? cleanStr(src.effort, 32) : null,
      ...(mcpServerIds !== null ? { mcpServerIds } : {}),
      sessionPolicy,
      dedicatedSessionId,
    }
  }

  if (kind === 'bot_task') {
    const botId = cleanStr(src.botId, 64)
    const prompt = cleanMultiline(src.prompt, 6000)
    if (!botId || !prompt) {
      throw Object.assign(new Error('助理定时任务需要指定 botId 与 prompt'), { code: 'USAGE' })
    }
    const delivery = src.delivery === 'main_chat' ? 'main_chat' : 'isolated_job'
    const legacyRoutineId = cleanStr(src.legacyRoutineId ?? existing?.legacyRoutineId ?? '', 64) || null
    return {
      kind: 'bot_task',
      botId,
      prompt,
      delivery,
      ...(legacyRoutineId ? { legacyRoutineId } : {}),
    }
  }

  if (kind === 'shell_command') {
    const command = cleanMultiline(src.command, 2000)
    if (!command) {
      throw Object.assign(new Error('Shell 定时任务需要填写要执行的命令 (command)'), { code: 'USAGE' })
    }
    let escalate = null
    if (src.escalate && typeof src.escalate === 'object' && src.escalate.enabled !== false) {
      const agentPrompt = cleanMultiline(src.escalate.agentPrompt, 4000)
      const matchRegex = cleanStr(src.escalate.matchRegex ?? '', 240)
      if (matchRegex) {
        try {
          new RegExp(matchRegex, 'i')
        } catch {
          throw Object.assign(new Error(`异常匹配正则表达式无效：${matchRegex}`), { code: 'USAGE' })
        }
      }
      if (agentPrompt) {
        escalate = {
          onNonZeroExit: src.escalate.onNonZeroExit !== false,
          ...(matchRegex ? { matchRegex } : {}),
          agentPrompt,
          agentId: src.escalate.agentId ? cleanStr(src.escalate.agentId, 48) : null,
          modelId: cleanStr(src.escalate.modelId ?? '', 120),
          effort: src.escalate.effort ? cleanStr(src.escalate.effort, 32) : null,
          permissionMode: tighterSchedulePermission(src.escalate.permissionMode || 'readonly', 'confirm_writes'),
        }
      }
    }
    return {
      kind: 'shell_command',
      command,
      projectId: src.projectId ? cleanStr(src.projectId, 64) : null,
      ...(escalate ? { escalate } : {}),
    }
  }

  throw Object.assign(new Error(`不支持的定时执行器类型：${kind || '(empty)'}`), { code: 'USAGE' })
}

function normalizePolicy(raw, executorKind, existing = null) {
  const base = existing || {}
  const src = raw && typeof raw === 'object' ? raw : {}
  const defaultTimeout = executorKind === 'shell_command' ? 120 : 600
  return {
    misfire: VALID_MISFIRE.has(src.misfire) ? src.misfire : (VALID_MISFIRE.has(base.misfire) ? base.misfire : 'catch_up_window'),
    catchUpWindowSec: clampInt(src.catchUpWindowSec ?? base.catchUpWindowSec, 60, 86_400, 3600),
    overlap: VALID_OVERLAP.has(src.overlap) ? src.overlap : (VALID_OVERLAP.has(base.overlap) ? base.overlap : 'skip'),
    timeoutSec: clampInt(src.timeoutSec ?? base.timeoutSec, 10, 3600, defaultTimeout),
    maxRetries: clampInt(src.maxRetries ?? base.maxRetries, 0, 3, 1),
    retryBackoffSec: clampInt(src.retryBackoffSec ?? base.retryBackoffSec, 10, 3600, 60),
    circuitBreakerAfter: clampInt(src.circuitBreakerAfter ?? base.circuitBreakerAfter, 1, 20, 5),
    notifyOn: VALID_NOTIFY.has(src.notifyOn) ? src.notifyOn : (VALID_NOTIFY.has(base.notifyOn) ? base.notifyOn : 'attention'),
  }
}

function defaultState(nextRunAt = null) {
  return {
    nextRunAt,
    lastRunAt: null,
    lastStatus: 'idle',
    lastSummary: null,
    lastError: null,
    lastSessionId: null,
    lastDurationMs: null,
    activeRunId: null,
    activeSessionId: null,
    queuedTrigger: false,
    consecutiveFailures: 0,
    circuitTripped: false,
    circuitReason: null,
    totalRuns: 0,
    succeededRuns: 0,
    failedRuns: 0,
  }
}

function normalizeState(raw, fallbackNextRunAt = null) {
  const base = defaultState(fallbackNextRunAt)
  if (!raw || typeof raw !== 'object') return base
  return {
    nextRunAt: typeof raw.nextRunAt === 'string' && Number.isFinite(Date.parse(raw.nextRunAt)) ? raw.nextRunAt : base.nextRunAt,
    lastRunAt: typeof raw.lastRunAt === 'string' && Number.isFinite(Date.parse(raw.lastRunAt)) ? raw.lastRunAt : null,
    lastStatus: typeof raw.lastStatus === 'string' ? raw.lastStatus : 'idle',
    lastSummary: raw.lastSummary ? cleanStr(raw.lastSummary, 280) : null,
    lastError: raw.lastError ? cleanStr(raw.lastError, 240) : null,
    lastSessionId: raw.lastSessionId ? cleanStr(raw.lastSessionId, 64) : null,
    lastDurationMs: Number.isFinite(Number(raw.lastDurationMs)) ? Math.max(0, Math.floor(Number(raw.lastDurationMs))) : null,
    activeRunId: raw.activeRunId ? cleanStr(raw.activeRunId, 64) : null,
    activeSessionId: raw.activeSessionId ? cleanStr(raw.activeSessionId, 64) : null,
    queuedTrigger: Boolean(raw.queuedTrigger),
    consecutiveFailures: Math.max(0, Math.floor(Number(raw.consecutiveFailures) || 0)),
    circuitTripped: Boolean(raw.circuitTripped),
    circuitReason: raw.circuitReason ? cleanStr(raw.circuitReason, 200) : null,
    totalRuns: Math.max(0, Math.floor(Number(raw.totalRuns) || 0)),
    succeededRuns: Math.max(0, Math.floor(Number(raw.succeededRuns) || 0)),
    failedRuns: Math.max(0, Math.floor(Number(raw.failedRuns) || 0)),
  }
}

function normalizeJob(raw, existing = null, { fallbackTz = defaultTimeZone(), nowMs = Date.now(), maxPermissionCeiling = null } = {}) {
  const nowIso = new Date(nowMs).toISOString()
  const rawId = existing?.id || cleanStr(raw?.id, 48)
  const id = SAFE_JOB_ID_RE.test(rawId) ? rawId : `sch_${randomUUID().replace(/-/g, '').slice(0, 10)}`
  const name = cleanStr(raw?.name ?? existing?.name, 64)
  if (!name) throw Object.assign(new Error('定时任务名称不能为空'), { code: 'USAGE' })
  const description = cleanStr(raw?.description ?? existing?.description ?? '', 240)
  const trigger = normalizeTrigger(raw?.trigger ?? existing?.trigger, fallbackTz)
  const executor = normalizeExecutor(raw?.executor ?? existing?.executor, existing?.executor ?? null)
  const defaultPerm = executor.kind === 'bot_task' ? 'confirm_writes' : 'readonly'
  let permissionMode = normalizePerm(raw?.permissionMode ?? existing?.permissionMode ?? defaultPerm, defaultPerm)
  if (maxPermissionCeiling) {
    permissionMode = tighterSchedulePermission(permissionMode, maxPermissionCeiling)
  }
  const policy = normalizePolicy(raw?.policy, executor.kind, existing?.policy)
  const enabled = raw?.enabled !== undefined ? Boolean(raw.enabled) : (existing ? existing.enabled !== false : true)
  const tags = Array.isArray(raw?.tags ?? existing?.tags)
    ? [...new Set((raw?.tags ?? existing?.tags).map((t) => cleanStr(t, 24)).filter(Boolean))].slice(0, 8)
    : []
  const origin = ['user', 'bot_tag', 'mcp', 'migrated'].includes(raw?.origin)
    ? raw.origin
    : (existing?.origin || 'user')

  const triggerChanged = !existing || JSON.stringify(existing.trigger) !== JSON.stringify(trigger)
  const existingState = existing ? normalizeState(existing.state) : defaultState(null)
  let nextRunAt = existingState.nextRunAt
  if (!enabled || existingState.circuitTripped) {
    nextRunAt = null
  } else if (triggerChanged || !nextRunAt) {
    const nextMs = nextTriggerTime(trigger, nowMs)
    nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null
  }

  return {
    id,
    name,
    description,
    enabled: Boolean(enabled && !existingState.circuitTripped && (nextRunAt !== null || trigger.kind !== 'once')),
    tags,
    origin,
    trigger,
    executor,
    permissionMode,
    policy,
    state: {
      ...existingState,
      nextRunAt,
    },
    createdAt: existing?.createdAt || raw?.createdAt || nowIso,
    updatedAt: nowIso,
  }
}

export function renderPromptTemplate(template, { job, hostName = '本机', nowMs = Date.now() } = {}) {
  if (typeof template !== 'string' || !template.includes('{{')) return String(template || '')
  const tz = normalizeTimeZone(job?.trigger?.timezone)
  const p = zonedParts(nowMs, tz)
  const pad = (n) => String(n).padStart(2, '0')
  const dateStr = `${p.year}-${pad(p.month)}-${pad(p.day)}`
  const datetimeStr = formatZonedTime(nowMs, tz)
  const vars = {
    date: dateStr,
    datetime: datetimeStr,
    weekday: WEEKDAYS_ZH[p.dow] || '',
    'schedule.name': String(job?.name || ''),
    'host.name': String(hostName || '本机'),
    'last_run.summary': String(job?.state?.lastSummary || '（尚无上次运行摘要）'),
  }
  return template.replace(/\{\{\s*([a-z0-9_.]+)\s*\}\}/gi, (full, key) => {
    const k = String(key).toLowerCase()
    return Object.hasOwn(vars, k) ? vars[k] : full
  })
}

async function readNdjsonPrivate(filePath) {
  try {
    const st = await lstat(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return []
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const text = await handle.readFile('utf8')
    const out = []
    for (const line of text.split('\n')) {
      const s = line.trim()
      if (!s) continue
      try {
        const parsed = JSON.parse(s)
        if (parsed && typeof parsed === 'object') out.push(parsed)
      } catch {}
    }
    return out
  } finally {
    await handle.close()
  }
}

function summarizeSessionUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const total = Number(usage.totalTokens)
  if (Number.isFinite(total) && total > 0) return Math.floor(total)
  const sum = (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0) + (Number(usage.cacheReadTokens) || 0)
  return Number.isFinite(sum) && sum > 0 ? Math.floor(sum) : 0
}

export class SchedulerService {
  constructor({
    homeDir = join(hsocialHome(), 'schedules'),
    acpHost = null,
    botManager = null,
    workbenchManager = null,
    localHostName = () => '本机',
    localHeadless = false,
    readQuotas = null,
    readSignIns = null,
    autoStart = true,
    shellRunner = null,
    emitEvent = () => {},
    log = () => {},
  } = {}) {
    this.dir = homeDir
    this.runsDir = join(homeDir, 'runs')
    this.acpHost = acpHost
    this.botManager = botManager
    this.workbenchManager = workbenchManager
    this.localHostName = typeof localHostName === 'function' ? localHostName : () => String(localHostName || '本机')
    this.localHeadless = Boolean(localHeadless)
    this.readQuotas = readQuotas
    this.readSignIns = readSignIns
    this.autoStart = Boolean(autoStart)
    this.shellRunner = shellRunner
    this.emitEvent = typeof emitEvent === 'function' ? emitEvent : () => {}
    this.log = typeof log === 'function' ? log : () => {}

    this.settings = { maxConcurrent: 3, pausedAll: false }
    this.jobs = []
    this._revision = 0
    this._saveChain = Promise.resolve()
    this._pendingIo = new Set()
    this._pendingWork = new Set()
    this._timer = null
    this._tickInFlight = null
    this._disposed = false
    /** jobId -> { runId, sessionId, abortController, timeoutTimer, startedAtMs, attempt, source } */
    this._activeRuns = new Map()
    /** sessionId -> { jobId, runId } */
    this._sessionToRun = new Map()
    /** jobId -> retry setTimeout handle */
    this._retryTimers = new Map()
    /** FIFO waiting queue when global maxConcurrent reached */
    this._pendingPool = []
  }

  get files() {
    return {
      lock: join(this.dir, '.schedules.lock'),
      state: join(this.dir, 'schedules.json'),
    }
  }

  attachBotManager(botManager) {
    this.botManager = botManager || null
  }

  async init() {
    if (this._disposed) return this.getSnapshot()
    await ensureSecurePrivateDir(this.dir)
    await ensureSecurePrivateDir(this.runsDir)
    const saved = await withFileTransaction(this.files.lock, () => readPrivateJsonStrict(this.files.state))
    if (saved && typeof saved === 'object') {
      if (saved.settings && typeof saved.settings === 'object') {
        this.settings = {
          maxConcurrent: clampInt(saved.settings.maxConcurrent, 1, 10, 3),
          pausedAll: Boolean(saved.settings.pausedAll),
        }
      }
      const rawJobs = Array.isArray(saved.jobs) ? saved.jobs : []
      this.jobs = []
      for (const raw of rawJobs.slice(0, MAX_JOBS)) {
        try {
          const normalized = normalizeJob(raw, raw)
          this.jobs.push(normalized)
        } catch (err) {
          this.log('scheduler skip invalid saved job', raw?.id, err?.message)
        }
      }
    }

    const dirty = await this._reconcileOnStartup()
    if (dirty) await this._persist()
    this._emitUpdated()
    if (this.autoStart) {
      this._armTimer()
      // Run one deferred check right after startup to handle due/misfired jobs
      setTimeout(() => void this.tick().catch(() => {}), 800).unref?.()
    }
    return this.getSnapshot()
  }

  async _reconcileOnStartup() {
    let dirty = false
    const nowIso = new Date().toISOString()
    for (const job of this.jobs) {
      if (job.state.lastStatus === 'running' || job.state.lastStatus === 'waiting_approval' || job.state.activeRunId) {
        const sid = job.state.activeSessionId
        const liveSession = sid && typeof this.acpHost?.store?.getSession === 'function'
          ? this.acpHost.store.getSession(sid)
          : null
        if (liveSession && this.acpHost?.activeRuns?.has?.(sid)) {
          // Session is actively resuming
          this._sessionToRun.set(sid, { jobId: job.id, runId: job.state.activeRunId || `run_${randomUUID().slice(0, 8)}` })
          continue
        }
        const entries = Array.isArray(liveSession?.entries) ? liveSession.entries : []
        const lastAssistant = [...entries].reverse().find((e) => e?.kind === 'assistant' && e.text)
        const lastError = [...entries].reverse().find((e) => e?.kind === 'error' && e.text)
        const inferredStatus = liveSession ? (lastError ? 'failed' : lastAssistant ? 'succeeded' : 'failed') : 'failed'
        const summary = lastAssistant?.text
          ? cleanStr(String(redact(lastAssistant.text)).replace(/\s+/g, ' '), 240)
          : lastError?.text
            ? cleanStr(String(redact(lastError.text)), 240)
            : '节点重启，上次定时任务已中断'
        if (job.state.activeRunId) {
          await this._appendRun(job.id, {
            id: job.state.activeRunId,
            jobId: job.id,
            status: inferredStatus,
            source: 'recovered',
            startedAt: job.state.lastRunAt || nowIso,
            finishedAt: nowIso,
            durationMs: null,
            sessionId: sid || null,
            summary,
            error: inferredStatus === 'failed' ? summary : null,
          }).catch(() => {})
        }
        job.state.lastStatus = inferredStatus
        job.state.lastSummary = summary
        job.state.lastError = inferredStatus === 'failed' ? summary : null
        job.state.activeRunId = null
        job.state.activeSessionId = null
        job.state.queuedTrigger = false
        dirty = true
      }
      if (job.enabled && !job.state.circuitTripped && !job.state.nextRunAt) {
        const nextMs = nextTriggerTime(job.trigger, Date.now())
        job.state.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null
        if (job.state.nextRunAt === null && job.trigger.kind === 'once') {
          job.enabled = false
        }
        dirty = true
      }
    }
    return dirty
  }

  /** Idempotently migrate legacy `bot.routines[]` into unified `SchedulerService` jobs. */
  async migrateLegacyBotRoutines(bots = []) {
    if (!Array.isArray(bots) || bots.length === 0) return 0
    let migrated = 0
    const tz = defaultTimeZone()
    for (const bot of bots) {
      if (!bot?.id || !Array.isArray(bot.routines)) continue
      for (const r of bot.routines) {
        if (!r?.id || !r.prompt || !r.schedule) continue
        const jobId = `sch_bot_${cleanStr(r.id, 36).replace(/[^a-zA-Z0-9_-]/g, '_')}`
        if (this.jobs.some((j) => j.id === jobId)) continue
        const trigger = legacyScheduleToTrigger(r.schedule, tz)
        if (!trigger) continue
        try {
          const job = normalizeJob({
            id: jobId,
            name: cleanStr(r.title || `${bot.name} 定时`, 64),
            description: `来自助理 @${bot.handle} 的定时任务`,
            enabled: r.enabled !== false,
            origin: 'migrated',
            trigger,
            executor: {
              kind: 'bot_task',
              botId: bot.id,
              prompt: r.prompt,
              delivery: 'main_chat',
              legacyRoutineId: r.id,
            },
            permissionMode: bot.permissionCeiling || 'confirm_writes',
            policy: {
              misfire: 'catch_up_window',
              catchUpWindowSec: 6 * 3600,
              overlap: 'skip',
            },
          })
          if (r.lastAt) job.state.lastRunAt = new Date(r.lastAt).toISOString()
          if (r.nextAt && job.enabled) job.state.nextRunAt = new Date(r.nextAt).toISOString()
          this.jobs.push(job)
          migrated++
        } catch (err) {
          this.log('scheduler migrateLegacyBotRoutines skipped', r?.id, err?.message)
        }
      }
    }
    if (migrated > 0) {
      await this._persist()
      this._armTimer()
      this._emitUpdated()
    }
    return migrated
  }

  /** Helper for BotManager backward compatibility (<<<BOT_ROUTINE>>> & bots.routine.*). */
  async upsertBotRoutine(bot, { title, prompt, schedule }) {
    const trigger = legacyScheduleToTrigger(schedule, defaultTimeZone())
    if (!trigger) throw Object.assign(new Error('定时的时间格式无效'), { code: 'USAGE' })
    const cleanTitle = cleanStr(title, 60)
    const cleanPrompt = cleanMultiline(prompt, 6000)
    if (!cleanTitle || !cleanPrompt) throw Object.assign(new Error('定时名称或内容不能为空'), { code: 'USAGE' })
    const existing = this.jobs.find(
      (j) => j.executor.kind === 'bot_task' && j.executor.botId === bot.id && j.name === cleanTitle,
    )
    const saved = await this.saveJob({
      id: existing?.id,
      name: cleanTitle,
      description: `助理 @${bot.handle} 定时`,
      enabled: true,
      origin: 'bot_tag',
      trigger,
      executor: {
        kind: 'bot_task',
        botId: bot.id,
        prompt: cleanPrompt,
        delivery: 'main_chat',
        legacyRoutineId: existing?.executor?.legacyRoutineId || `rt_${randomUUID().slice(0, 8)}`,
      },
      permissionMode: bot.permissionCeiling || 'confirm_writes',
      policy: existing?.policy || { misfire: 'catch_up_window', catchUpWindowSec: 6 * 3600, overlap: 'skip' },
    })
    return this._jobToLegacyRoutineView(saved)
  }

  listLegacyBotRoutines(botId) {
    return this.jobs
      .filter((j) => j.executor.kind === 'bot_task' && j.executor.botId === botId)
      .map((j) => this._jobToLegacyRoutineView(j))
  }

  async toggleBotRoutine(botId, idOrTitle, enabled) {
    const job = this.jobs.find(
      (j) =>
        j.executor.kind === 'bot_task' &&
        j.executor.botId === botId &&
        (j.id === idOrTitle || j.executor.legacyRoutineId === idOrTitle || j.name === idOrTitle),
    )
    if (!job) throw Object.assign(new Error('没有找到这个定时'), { code: 'NOT_FOUND' })
    const updated = await this.toggleJob(job.id, enabled)
    return this._jobToLegacyRoutineView(updated)
  }

  async deleteBotRoutine(botId, idOrTitle) {
    const job = this.jobs.find(
      (j) =>
        j.executor.kind === 'bot_task' &&
        j.executor.botId === botId &&
        (j.id === idOrTitle || j.executor.legacyRoutineId === idOrTitle || j.name === idOrTitle),
    )
    if (!job) return false
    return this.deleteJob(job.id)
  }

  _jobToLegacyRoutineView(job) {
    return {
      id: job.executor?.legacyRoutineId || job.id,
      scheduleJobId: job.id,
      title: job.name,
      prompt: job.executor?.prompt || '',
      scheduleText: describeTrigger(job.trigger, 'zh'),
      enabled: job.enabled,
      nextAt: job.state.nextRunAt ? Date.parse(job.state.nextRunAt) : null,
      lastAt: job.state.lastRunAt ? Date.parse(job.state.lastRunAt) : null,
    }
  }

  getCounts() {
    const total = this.jobs.length
    const enabled = this.settings.pausedAll ? 0 : this.jobs.filter((j) => j.enabled && !j.state.circuitTripped).length
    const running = this._activeRuns.size
    const attention = this.jobs.filter(
      (j) => j.state.circuitTripped || j.state.lastStatus === 'waiting_approval' || j.state.lastStatus === 'failed',
    ).length
    return { total, enabled, running, attention }
  }

  getSnapshot() {
    const counts = this.getCounts()
    return {
      revision: this._revision,
      hostName: this.localHostName(),
      headless: this.localHeadless,
      timezone: defaultTimeZone(),
      settings: { ...this.settings },
      counts,
      jobs: this.jobs.map((j) => this._publicJob(j)),
    }
  }

  _publicJob(job) {
    return {
      ...job,
      scheduleText: describeTrigger(job.trigger, 'zh'),
      scheduleTextEn: describeTrigger(job.trigger, 'en'),
      running: this._activeRuns.has(job.id),
    }
  }

  getJob(id) {
    return this.jobs.find((j) => j.id === String(id || '').trim()) || null
  }

  async saveJob(input = {}, { maxPermissionCeiling = null, sourceSessionId = null } = {}) {
    if (this._disposed) throw Object.assign(new Error('定时服务已关闭'), { code: 'DISPOSED' })
    const existing = input.id ? this.getJob(input.id) : null
    if (existing) {
      this._assertPermissionCeiling(existing, maxPermissionCeiling)
    }
    if (!existing && this.jobs.length >= MAX_JOBS) {
      throw Object.assign(new Error(`最多创建 ${MAX_JOBS} 个定时任务`), { code: 'USAGE' })
    }
    if (input.executor?.kind === 'shell_command' && maxPermissionCeiling && maxPermissionCeiling !== 'full') {
      throw Object.assign(new Error('跨设备创建或修改 Shell 定时任务需要完全访问 (full) 授权'), { code: 'FORBIDDEN' })
    }
    const next = normalizeJob(input, existing, { maxPermissionCeiling })
    this._assertPermissionCeiling(next, maxPermissionCeiling)
    if (next.executor.kind === 'bot_task' && this.botManager && !this.botManager.getBot(next.executor.botId)) {
      throw Object.assign(new Error('未找到定时任务绑定的助理'), { code: 'NOT_FOUND' })
    }
    if (existing) {
      this.jobs = this.jobs.map((j) => (j.id === next.id ? next : j))
    } else {
      this.jobs = [next, ...this.jobs]
    }
    await this._persist()
    this._armTimer()
    const pub = this._publicJob(next)
    const srcSid = cleanStr(sourceSessionId ?? input?.sourceSessionId ?? '', 64)
    this._emitUpdated({
      action: existing ? 'updated' : 'created',
      job: pub,
      ...(srcSid ? { sourceSessionId: srcSid } : {}),
    })
    return pub
  }

  _assertPermissionCeiling(job, maxPermissionCeiling) {
    if (!maxPermissionCeiling) return
    if (job.executor?.kind === 'shell_command' && maxPermissionCeiling !== 'full') {
      throw Object.assign(new Error('操作 Shell 定时任务需要完全访问 (full) 授权'), { code: 'FORBIDDEN' })
    }
    if (PERM_RANK[job.permissionMode] > PERM_RANK[normalizePerm(maxPermissionCeiling)]) {
      throw Object.assign(new Error(`当前设备授权（${maxPermissionCeiling}）低于该任务权限（${job.permissionMode}）`), { code: 'FORBIDDEN' })
    }
  }

  async toggleJob(id, enabled, { maxPermissionCeiling = null } = {}) {
    const job = this.getJob(id)
    if (!job) throw Object.assign(new Error('未找到指定的定时任务'), { code: 'NOT_FOUND' })
    this._assertPermissionCeiling(job, maxPermissionCeiling)
    const wantOn = Boolean(enabled)
    if (wantOn && job.state.circuitTripped) {
      job.state.circuitTripped = false
      job.state.circuitReason = null
      job.state.consecutiveFailures = 0
    }
    job.enabled = wantOn
    job.state.nextRunAt = wantOn
      ? (() => {
          const nextMs = nextTriggerTime(job.trigger, Date.now())
          return nextMs !== null ? new Date(nextMs).toISOString() : null
        })()
      : null
    if (wantOn && job.state.nextRunAt === null && job.trigger.kind === 'once') {
      job.enabled = false
      throw Object.assign(new Error('该单次定时时间已过，请重新设置时间后再启用'), { code: 'USAGE' })
    }
    job.updatedAt = new Date().toISOString()
    await this._persist()
    this._armTimer()
    const pub = this._publicJob(job)
    this._emitUpdated({ action: 'toggled', job: pub })
    return pub
  }

  async resetBreaker(id, { enable = true, maxPermissionCeiling = null } = {}) {
    const job = this.getJob(id)
    if (!job) throw Object.assign(new Error('未找到指定的定时任务'), { code: 'NOT_FOUND' })
    this._assertPermissionCeiling(job, maxPermissionCeiling)
    job.state.circuitTripped = false
    job.state.circuitReason = null
    job.state.consecutiveFailures = 0
    if (enable) {
      job.enabled = true
      const nextMs = nextTriggerTime(job.trigger, Date.now())
      job.state.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null
    }
    job.updatedAt = new Date().toISOString()
    await this._persist()
    this._armTimer()
    const pub = this._publicJob(job)
    this._emitUpdated({ action: 'toggled', job: pub })
    return pub
  }

  async deleteJob(id, { maxPermissionCeiling = null } = {}) {
    const job = this.getJob(id)
    if (!job) return false
    this._assertPermissionCeiling(job, maxPermissionCeiling)
    await this.cancelRun(job.id).catch(() => {})
    this._clearRetry(job.id)
    this.jobs = this.jobs.filter((j) => j.id !== job.id)
    await this._persist()
    await unlink(this._runFilePath(job.id)).catch(() => {})
    this._armTimer()
    this._emitUpdated({ action: 'deleted', jobId: job.id })
    return true
  }

  async setSettings(partial = {}) {
    if (partial.maxConcurrent !== undefined) {
      this.settings.maxConcurrent = clampInt(partial.maxConcurrent, 1, 10, this.settings.maxConcurrent)
    }
    if (partial.pausedAll !== undefined) {
      this.settings.pausedAll = Boolean(partial.pausedAll)
    }
    await this._persist()
    this._armTimer()
    this._emitUpdated()
    return { settings: { ...this.settings } }
  }

  async listRuns(jobId, { limit = 30 } = {}) {
    const job = this.getJob(jobId)
    if (!job) throw Object.assign(new Error('未找到指定的定时任务'), { code: 'NOT_FOUND' })
    const all = await readNdjsonPrivate(this._runFilePath(job.id))
    const max = clampInt(limit, 1, MAX_RUNS_PER_JOB, 30)
    return {
      jobId: job.id,
      runs: all.slice(-max).reverse(),
      total: all.length,
    }
  }

  preview(trigger, count = 5) {
    const normalized = normalizeTrigger(trigger)
    return {
      trigger: normalized,
      scheduleText: describeTrigger(normalized, 'zh'),
      scheduleTextEn: describeTrigger(normalized, 'en'),
      runs: previewTriggerRuns(normalized, count),
    }
  }

  /** Manually trigger a job immediately (bypasses pauseAll/enabled checks for testing). */
  async triggerNow(id, { maxPermissionCeiling = null } = {}) {
    const job = this.getJob(id)
    if (!job) throw Object.assign(new Error('未找到指定的定时任务'), { code: 'NOT_FOUND' })
    if (job.executor.kind === 'shell_command' && maxPermissionCeiling && maxPermissionCeiling !== 'full') {
      throw Object.assign(new Error('触发 Shell 定时任务需要完全访问 (full) 授权'), { code: 'FORBIDDEN' })
    }
    if (maxPermissionCeiling && PERM_RANK[job.permissionMode] > PERM_RANK[normalizePerm(maxPermissionCeiling)]) {
      throw Object.assign(new Error(`当前设备授权（${maxPermissionCeiling}）低于该任务权限（${job.permissionMode}）`), { code: 'FORBIDDEN' })
    }
    const res = await this._launchJob(job, { source: 'manual', scheduledFor: new Date().toISOString(), attempt: 1 })
    return res
  }

  async cancelRun(jobId, { maxPermissionCeiling = null } = {}) {
    const job = this.getJob(jobId)
    if (job) this._assertPermissionCeiling(job, maxPermissionCeiling)
    const active = this._activeRuns.get(String(jobId || ''))
    if (!active) return { ok: false, cancelled: false }
    clearTimeout(active.timeoutTimer)
    try {
      active.abortController?.abort()
    } catch {}
    if (active.sessionId && typeof this.acpHost?.cancelPrompt === 'function') {
      try {
        this.acpHost.cancelPrompt(active.sessionId)
      } catch {}
    }
    await this._finalizeRun(jobId, active.runId, {
      status: 'cancelled',
      summary: '运行已被手动停止',
      error: null,
    })
    return { ok: true, cancelled: true }
  }

  /** Check due schedules (serialized; safe to invoke concurrently or from unit tests). */
  async tick(nowMs = Date.now()) {
    if (this._disposed) return { dispatched: 0, skipped: 0 }
    if (this._tickInFlight) return this._tickInFlight
    const op = this._runTick(nowMs).finally(() => {
      if (this._tickInFlight === op) this._tickInFlight = null
      this._armTimer()
    })
    this._tickInFlight = op
    return op
  }

  async _runTick(nowMs) {
    if (this.settings.pausedAll || this._disposed) return { dispatched: 0, skipped: 0 }
    let dispatched = 0
    let skipped = 0
    const dueJobs = []

    for (const job of this.jobs) {
      if (!job.enabled || job.state.circuitTripped || !job.state.nextRunAt) continue
      const dueMs = Date.parse(job.state.nextRunAt)
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue

      const scheduledFor = job.state.nextRunAt
      const lateMs = nowMs - dueMs

      // Advance nextRunAt BEFORE running (at-most-once crash safety)
      const nextMs = nextTriggerTime(job.trigger, nowMs)
      job.state.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null
      if (job.trigger.kind === 'once' || job.state.nextRunAt === null) {
        job.enabled = false
      }
      job.updatedAt = new Date(nowMs).toISOString()

      // Evaluate misfire policy when delayed past grace window (e.g. laptop wake-up / server reboot)
      if (lateMs > ON_TIME_GRACE_MS) {
        const misfire = job.policy.misfire
        if (misfire === 'skip' || (misfire === 'catch_up_window' && lateMs > job.policy.catchUpWindowSec * 1000)) {
          skipped++
          job.state.lastStatus = 'skipped'
          job.state.lastSummary = misfire === 'skip'
            ? `已错过触发时间（延迟 ${Math.round(lateMs / 60_000)} 分钟），按策略跳过`
            : `超出 ${Math.round(job.policy.catchUpWindowSec / 60)} 分钟补跑窗口，已跳过`
          await this._appendRun(job.id, {
            id: `run_${randomUUID().slice(0, 10)}`,
            jobId: job.id,
            status: 'skipped',
            source: 'misfire',
            scheduledFor,
            startedAt: new Date(nowMs).toISOString(),
            finishedAt: new Date(nowMs).toISOString(),
            durationMs: 0,
            summary: job.state.lastSummary,
          }).catch(() => {})
          continue
        }
        dueJobs.push({ job, source: 'misfire', scheduledFor })
      } else {
        dueJobs.push({ job, source: 'schedule', scheduledFor })
      }
    }

    if (dueJobs.length > 0 || skipped > 0) {
      await this._persist().catch(() => {})
    }

    for (const item of dueJobs) {
      const res = await this._launchJob(item.job, {
        source: item.source,
        scheduledFor: item.scheduledFor,
        attempt: 1,
        nowMs,
      }).catch((err) => {
        this.log('scheduler launch error', item.job.id, err?.message)
        return { launched: false }
      })
      if (res?.launched) dispatched++
      else if (res?.skipped) skipped++
    }

    if (dispatched > 0 || skipped > 0) {
      this._emitUpdated()
    }
    return { dispatched, skipped }
  }

  async _launchJob(job, { source = 'schedule', scheduledFor = null, attempt = 1, nowMs = Date.now() } = {}) {
    if (this._disposed) return { launched: false }

    // Overlap control
    if (this._activeRuns.has(job.id)) {
      if (job.policy.overlap === 'skip') {
        const msg = '上一轮任务仍在运行中，按防重叠策略跳过本次触发'
        await this._appendRun(job.id, {
          id: `run_${randomUUID().slice(0, 10)}`,
          jobId: job.id,
          status: 'skipped',
          source,
          scheduledFor,
          startedAt: new Date(nowMs).toISOString(),
          finishedAt: new Date(nowMs).toISOString(),
          durationMs: 0,
          summary: msg,
        }).catch(() => {})
        job.state.lastSummary = msg
        await this._persist().catch(() => {})
        this._emitUpdated()
        return { launched: false, skipped: true, reason: 'overlap_skip' }
      }
      if (job.policy.overlap === 'queue') {
        job.state.queuedTrigger = true
        await this._persist().catch(() => {})
        this._emitUpdated()
        return { launched: false, queued: true, reason: 'overlap_queued' }
      }
      if (job.policy.overlap === 'cancel_previous') {
        await this.cancelRun(job.id).catch(() => {})
      }
    }

    // Global host concurrency pool
    if (this._activeRuns.size >= this.settings.maxConcurrent) {
      if (!this._pendingPool.some((p) => p.jobId === job.id)) {
        this._pendingPool.push({ jobId: job.id, source, scheduledFor, attempt })
      }
      return { launched: false, queued: true, reason: 'concurrency_pool' }
    }

    const runId = `run_${randomUUID().slice(0, 10)}`
    const startedAt = new Date(nowMs).toISOString()
    const abortController = new AbortController()
    const timeoutTimer = setTimeout(() => {
      void this._handleRunTimeout(job.id, runId)
    }, job.policy.timeoutSec * 1000)
    timeoutTimer.unref?.()

    const active = {
      runId,
      sessionId: null,
      abortController,
      timeoutTimer,
      startedAtMs: nowMs,
      startedAt,
      scheduledFor: scheduledFor || startedAt,
      attempt,
      source,
      escalated: false,
      shellOutputSummary: null,
    }
    this._activeRuns.set(job.id, active)

    job.state.lastRunAt = startedAt
    job.state.lastStatus = 'running'
    job.state.lastError = null
    job.state.activeRunId = runId
    job.state.activeSessionId = null
    job.state.totalRuns = (job.state.totalRuns || 0) + 1
    job.updatedAt = startedAt
    await this._persist().catch(() => {})
    this._emitUpdated()

    try {
      if (job.executor.kind === 'shell_command') {
        void this._trackWork(this._executeShellJob(job, active))
      } else if (job.executor.kind === 'bot_task') {
        await this._executeBotJob(job, active)
      } else {
        await this._executeAgentJob(job, active)
      }
      return { launched: true, runId, sessionId: active.sessionId }
    } catch (err) {
      const msg = cleanStr(redact(err?.message || String(err)), 240)
      await this._finalizeRun(job.id, runId, {
        status: 'failed',
        summary: `启动失败：${msg}`,
        error: msg,
      })
      return { launched: false, runId, error: msg }
    }
  }

  async _pickAgentForSchedule(preferredId = null, auto = false) {
    if (!this.acpHost || typeof this.acpHost.listAgents !== 'function') {
      return preferredId || 'codex'
    }
    const catalog = await Promise.resolve(this.acpHost.listAgents()).catch(() => null)
    const list = Array.isArray(catalog) ? catalog : catalog?.agents ?? []
    const installed = list.filter((a) => a?.installed).map((a) => String(a.id))
    if (!installed.length) return preferredId || 'codex'
    if (!auto && preferredId && installed.includes(preferredId)) return preferredId
    const signIns = this.readSignIns
      ? await Promise.resolve(this.readSignIns(installed)).catch(() => ({}))
      : {}
    const quotas = this.readQuotas
      ? await Promise.race([
          Promise.resolve(this.readQuotas()).then((q) => q?.providers ?? [], () => []),
          new Promise((done) => { setTimeout(() => done([]), QUOTA_WAIT_MS).unref?.() }),
        ])
      : []
    return pickAgent({ installed, preferred: preferredId || '', quotas, signIns }) || preferredId || installed[0]
  }

  async _executeAgentJob(job, active, override = null) {
    if (!this.acpHost) throw new Error('当前节点未初始化智能体宿主 (AcpHost)')
    const ex = override || job.executor
    const hostName = this.localHostName()
    const rendered = renderPromptTemplate(ex.prompt, { job, hostName, nowMs: active.startedAtMs })
    const agentId = await this._pickAgentForSchedule(ex.agentId, ex.agentAuto === true || !ex.agentId)
    const modelId = ex.modelId || ''
    const effort = ex.effort ?? null
    const perm = override?.permissionMode
      ? tighterSchedulePermission(override.permissionMode, job.permissionMode)
      : job.permissionMode

    let session = null
    const policy = ex.sessionPolicy || 'isolated'
    if ((policy === 'reuse_dedicated' || policy === 'append_session') && ex.dedicatedSessionId) {
      session = this.acpHost.store?.getSession?.(ex.dedicatedSessionId) || null
    }
    if (!session) {
      const titlePrefix = active.escalated ? '[定时诊断]' : '[定时]'
      session = this.acpHost.createSession({
        title: `${titlePrefix} ${job.name}`.slice(0, 64),
        projectId: ex.projectId || null,
        agentId,
        modelId,
        effort,
        permissionMode: perm,
        mcpServerIds: Array.isArray(ex.mcpServerIds) ? ex.mcpServerIds : null,
        origin: 'schedule',
        scheduleId: job.id,
        scheduleName: job.name,
        scheduleRunId: active.runId,
      })
      if (!override && policy === 'reuse_dedicated') {
        job.executor.dedicatedSessionId = session.id
      }
    }

    active.sessionId = session.id
    job.state.activeSessionId = session.id
    job.state.lastSessionId = session.id
    this._sessionToRun.set(session.id, { jobId: job.id, runId: active.runId })
    await this._persist().catch(() => {})
    this._emitUpdated()

    await this.acpHost.sendPrompt({
      sessionId: session.id,
      text: rendered,
      agentId,
      modelId,
      effort,
      permissionMode: perm,
      permissionCeiling: perm,
    })

    // In synchronous mock hosts (unit tests) where sendPrompt settles immediately without emitting acp:session:
    if (this.acpHost.activeRuns && !this.acpHost.activeRuns.has(session.id)) {
      const latest = this.acpHost.store?.getSession?.(session.id) || session
      this._settleFromSession(job.id, active.runId, latest)
    }
  }

  async _executeBotJob(job, active) {
    if (!this.botManager) throw new Error('当前节点未初始化个人助理服务 (BotManager)')
    const ex = job.executor
    const rendered = renderPromptTemplate(ex.prompt, { job, hostName: this.localHostName(), nowMs: active.startedAtMs })
    let res
    if (ex.delivery === 'main_chat') {
      res = await this.botManager.sendChatMessage({
        botId: ex.botId,
        text: `[定时：${job.name}] ${rendered}`,
        routine: true,
        permissionCeiling: job.permissionMode,
      })
    } else {
      res = await this.botManager.dispatchToBot({
        botId: ex.botId,
        prompt: `[定时：${job.name}] ${rendered}`,
        source: 'routine',
        permissionCeiling: job.permissionMode,
      })
    }
    const sid = res?.sessionId || null
    if (sid) {
      active.sessionId = sid
      job.state.activeSessionId = sid
      job.state.lastSessionId = sid
      this._sessionToRun.set(sid, { jobId: job.id, runId: active.runId })
      await this._persist().catch(() => {})
      this._emitUpdated()
      if (this.acpHost?.activeRuns && !this.acpHost.activeRuns.has(sid)) {
        const latest = this.acpHost.store?.getSession?.(sid)
        if (latest) this._settleFromSession(job.id, active.runId, latest)
        else await this._finalizeRun(job.id, active.runId, { status: 'succeeded', summary: `已派发至助理执行` })
      }
    } else {
      await this._finalizeRun(job.id, active.runId, {
        status: 'succeeded',
        summary: res?.queued ? '目标节点离线，已加入助理待办队列' : '已派发至助理执行',
      })
    }
  }

  async _resolveShellCwd(projectId) {
    if (projectId && this.workbenchManager?.resolveProjectDir) {
      const resolved = await this.workbenchManager.resolveProjectDir(projectId).catch(() => null)
      if (resolved?.dir) return resolved.dir
      throw new Error('定时任务绑定的项目目录不可用')
    }
    return this.dir
  }

  async _runShellCommand({ command, cwd, signal, timeoutMs }) {
    if (typeof this.shellRunner === 'function') {
      return this.shellRunner({ command, cwd, signal, timeoutMs })
    }
    return new Promise((resolveRun) => {
      const isWin = process.platform === 'win32'
      const bin = isWin ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh'
      const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command]
      const cleanEnv = { ...process.env }
      for (const k of Object.keys(cleanEnv)) {
        if (/^HSOCIAL_(?:COLLAB|MCP|RELAY|ADMIN)_/i.test(k)) delete cleanEnv[k]
      }
      const child = spawn(bin, args, {
        cwd,
        env: cleanEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const appendCap = (cur, chunk) => {
        const next = cur + chunk.toString('utf8')
        return next.length > MAX_SHELL_OUTPUT_BYTES ? next.slice(-MAX_SHELL_OUTPUT_BYTES) : next
      }
      child.stdout?.on('data', (c) => { stdout = appendCap(stdout, c) })
      child.stderr?.on('data', (c) => { stderr = appendCap(stderr, c) })
      const finish = (res) => {
        if (settled) return
        settled = true
        signal?.removeEventListener?.('abort', onAbort)
        resolveRun(res)
      }
      const onAbort = () => {
        try { child.kill('SIGTERM') } catch {}
        setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 1500).unref?.()
        finish({ exitCode: -1, stdout, stderr, aborted: true })
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      child.on('error', (err) => finish({ exitCode: 1, stdout, stderr: err.message, aborted: false }))
      child.on('close', (code) => finish({ exitCode: typeof code === 'number' ? code : 1, stdout, stderr, aborted: false }))
    })
  }

  async _executeShellJob(job, active) {
    try {
      const cwd = await this._resolveShellCwd(job.executor.projectId)
      const res = await this._runShellCommand({
        command: job.executor.command,
        cwd,
        signal: active.abortController.signal,
        timeoutMs: job.policy.timeoutSec * 1000,
      })
      if (this._activeRuns.get(job.id)?.runId !== active.runId) return
      if (res.aborted) return

      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
      const safeOut = scrubText(combined || '').trim()
      const outSummary = cleanStr(safeOut.replace(/\s+/g, ' '), 240)
      const esc = job.executor.escalate
      let shouldEscalate = false
      if (esc) {
        if (esc.onNonZeroExit && res.exitCode !== 0) shouldEscalate = true
        if (!shouldEscalate && esc.matchRegex) {
          try {
            if (new RegExp(esc.matchRegex, 'i').test(safeOut)) shouldEscalate = true
          } catch {}
        }
      }

      if (shouldEscalate && esc && this.acpHost) {
        active.escalated = true
        active.shellOutputSummary = outSummary
        const snippet = safeOut.slice(-4000) || '(无输出)'
        const diagPrompt = [
          `[定时巡检异常触发 · 任务「${job.name}」]`,
          `命令：\`${job.executor.command}\``,
          `退出码：${res.exitCode}`,
          '',
          '=== 命令输出（已脱敏）===',
          '```',
          snippet,
          '```',
          '',
          '=== 请执行诊断与处理指令 ===',
          esc.agentPrompt,
        ].join('\n')
        await this._executeAgentJob(job, active, {
          kind: 'agent_session',
          prompt: diagPrompt,
          projectId: job.executor.projectId,
          agentId: esc.agentId,
          agentAuto: !esc.agentId,
          modelId: esc.modelId || '',
          effort: esc.effort ?? null,
          sessionPolicy: 'isolated',
          permissionMode: esc.permissionMode || 'readonly',
        })
        return
      }

      if (res.exitCode === 0) {
        await this._finalizeRun(job.id, active.runId, {
          status: 'succeeded',
          exitCode: 0,
          tokens: 0,
          escalated: false,
          summary: outSummary || '命令执行成功（退出码 0，零 Token 消耗）',
        })
      } else {
        await this._finalizeRun(job.id, active.runId, {
          status: 'failed',
          exitCode: res.exitCode,
          tokens: 0,
          escalated: false,
          summary: outSummary || `命令执行失败（退出码 ${res.exitCode}）`,
          error: `Shell exit ${res.exitCode}${outSummary ? `: ${outSummary}` : ''}`,
        })
      }
    } catch (err) {
      const msg = cleanStr(redact(err?.message || String(err)), 240)
      await this._finalizeRun(job.id, active.runId, {
        status: 'failed',
        summary: `Shell 执行异常：${msg}`,
        error: msg,
      })
    }
  }

  /** Observe local AcpHost session events to track approvals and finalize runs. */
  observeSessionEvent(event) {
    if (this._disposed || !event || typeof event !== 'object') return
    if (event.channel !== 'acp:session') return
    const session = event.session
    const sid = String(event.sessionId || session?.id || '')
    if (!sid) return
    const tracked = this._sessionToRun.get(sid)
    if (!tracked) return
    const job = this.getJob(tracked.jobId)
    const active = this._activeRuns.get(tracked.jobId)
    if (!job || !active || active.runId !== tracked.runId) {
      this._sessionToRun.delete(sid)
      return
    }

    const running = Boolean(event.running ?? session?.running)
    const entries = Array.isArray(session?.entries) ? session.entries : []
    const waitingApproval = entries.some((e) => (e?.kind === 'permission' || e?.kind === 'question') && e.status === 'pending')
    if (running && waitingApproval && job.state.lastStatus !== 'waiting_approval') {
      job.state.lastStatus = 'waiting_approval'
      job.updatedAt = new Date().toISOString()
      void this._persist().catch(() => {})
      this._emitUpdated()
      this.emitEvent({
        channel: 'schedule:attention',
        kind: 'approval',
        jobId: job.id,
        jobName: job.name,
        runId: active.runId,
        sessionId: sid,
      })
      return
    }
    if (running && !waitingApproval && job.state.lastStatus === 'waiting_approval') {
      job.state.lastStatus = 'running'
      this._emitUpdated()
      return
    }
    if (!running) {
      this._settleFromSession(tracked.jobId, tracked.runId, session)
    }
  }

  _settleFromSession(jobId, runId, session) {
    const entries = Array.isArray(session?.entries) ? session.entries : []
    const lastAssistant = [...entries].reverse().find((e) => e?.kind === 'assistant' && e.text)
    const lastError = [...entries].reverse().find((e) => e?.kind === 'error' && e.text)
    const failed = Boolean(lastError && (!lastAssistant || entries.indexOf(lastError) > entries.indexOf(lastAssistant)))
    const rawText = String(redact(failed ? (lastError?.text || '') : (lastAssistant?.text || '')))
    const summary = cleanStr(rawText.replace(/\s+/g, ' '), 240) || (failed ? '智能体执行出错' : '已完成')
    const artifacts = extractArtifacts(rawText)
    const tokens = summarizeSessionUsageTokens(session?.usage)
    void this._trackWork(this._finalizeRun(jobId, runId, {
      status: failed ? 'failed' : 'succeeded',
      summary,
      error: failed ? summary : null,
      artifacts,
      tokens,
    }))
  }

  async _handleRunTimeout(jobId, runId) {
    const active = this._activeRuns.get(jobId)
    if (!active || active.runId !== runId) return
    try {
      active.abortController?.abort()
    } catch {}
    if (active.sessionId && typeof this.acpHost?.cancelPrompt === 'function') {
      try {
        this.acpHost.cancelPrompt(active.sessionId)
      } catch {}
    }
    const job = this.getJob(jobId)
    const sec = job?.policy?.timeoutSec ?? 600
    await this._finalizeRun(jobId, runId, {
      status: 'timed_out',
      summary: `执行超时（超过 ${sec} 秒已自动终止）`,
      error: `Execution timed out after ${sec}s`,
    })
  }

  async _finalizeRun(jobId, runId, outcome = {}) {
    const active = this._activeRuns.get(jobId)
    if (!active || active.runId !== runId) return
    clearTimeout(active.timeoutTimer)
    this._activeRuns.delete(jobId)
    if (active.sessionId) this._sessionToRun.delete(active.sessionId)

    const job = this.getJob(jobId)
    const finishedAtMs = Date.now()
    const finishedAt = new Date(finishedAtMs).toISOString()
    const durationMs = Math.max(0, finishedAtMs - active.startedAtMs)
    const status = outcome.status || 'succeeded'
    const summary = cleanStr(scrubText(outcome.summary || ''), 280) || null
    const error = outcome.error ? cleanStr(scrubText(outcome.error), 240) : null

    const record = {
      id: runId,
      jobId,
      status,
      source: active.source,
      attempt: active.attempt,
      scheduledFor: active.scheduledFor,
      startedAt: active.startedAt,
      finishedAt,
      durationMs,
      sessionId: active.sessionId || null,
      ...(job?.executor?.projectId ? { projectId: job.executor.projectId } : {}),
      escalated: Boolean(active.escalated || outcome.escalated),
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(Number.isFinite(outcome.tokens) ? { tokens: outcome.tokens } : {}),
      ...(Array.isArray(outcome.artifacts) && outcome.artifacts.length ? { artifacts: outcome.artifacts } : {}),
      summary,
      ...(error ? { error } : {}),
    }

    await this._appendRun(jobId, record).catch(() => {})

    if (job) {
      job.state.lastStatus = status
      job.state.lastSummary = summary
      job.state.lastError = error
      job.state.lastDurationMs = durationMs
      job.state.activeRunId = null
      job.state.activeSessionId = null
      job.updatedAt = finishedAt

      let scheduledRetry = false
      if (status === 'succeeded') {
        job.state.consecutiveFailures = 0
        job.state.succeededRuns = (job.state.succeededRuns || 0) + 1
      } else if (status === 'failed' || status === 'timed_out') {
        job.state.failedRuns = (job.state.failedRuns || 0) + 1
        const canRetry =
          active.attempt <= job.policy.maxRetries &&
          !NON_RETRYABLE_RE.test(error || summary || '') &&
          (status === 'timed_out' || TRANSIENT_ERROR_RE.test(error || summary || ''))
        if (canRetry && !this._disposed) {
          scheduledRetry = true
          const delayMs = job.policy.retryBackoffSec * Math.pow(2, active.attempt - 1) * 1000
          this._clearRetry(job.id)
          const t = setTimeout(() => {
            this._retryTimers.delete(job.id)
            const fresh = this.getJob(job.id)
            if (fresh && fresh.enabled && !fresh.state.circuitTripped) {
              void this._launchJob(fresh, { source: 'retry', scheduledFor: active.scheduledFor, attempt: active.attempt + 1 }).catch(() => {})
            }
          }, delayMs)
          t.unref?.()
          this._retryTimers.set(job.id, t)
        } else {
          job.state.consecutiveFailures = (job.state.consecutiveFailures || 0) + 1
          if (job.state.consecutiveFailures >= job.policy.circuitBreakerAfter) {
            job.state.circuitTripped = true
            job.state.circuitReason = `连续失败 ${job.state.consecutiveFailures} 次，已自动熔断暂停${error ? `：${error}` : ''}`
            job.enabled = false
            job.state.nextRunAt = null
            this.emitEvent({
              channel: 'schedule:attention',
              kind: 'circuit_breaker',
              jobId: job.id,
              jobName: job.name,
              runId,
              sessionId: active.sessionId || null,
              reason: job.state.circuitReason,
            })
          }
        }
      }

      const hadQueued = Boolean(job.state.queuedTrigger)
      job.state.queuedTrigger = false
      await this._persist().catch(() => {})
      this._emitUpdated()

      const shouldNotify =
        job.policy.notifyOn === 'always' ||
        (job.policy.notifyOn === 'attention' && (status === 'failed' || status === 'timed_out' || record.escalated || (record.artifacts?.length ?? 0) > 0))
      if (shouldNotify && !scheduledRetry) {
        this.emitEvent({
          channel: 'schedule:runFinished',
          jobId: job.id,
          jobName: job.name,
          run: record,
        })
      }

      if (hadQueued && !scheduledRetry && job.enabled && !job.state.circuitTripped && !this.settings.pausedAll) {
        void this._launchJob(job, { source: 'queued', scheduledFor: finishedAt, attempt: 1 }).catch(() => {})
      }
    }

    this._drainPendingPool()
  }

  _drainPendingPool() {
    while (this._pendingPool.length > 0 && this._activeRuns.size < this.settings.maxConcurrent) {
      const next = this._pendingPool.shift()
      const job = this.getJob(next.jobId)
      if (!job || (!job.enabled && next.source !== 'manual') || job.state.circuitTripped) continue
      void this._launchJob(job, { source: next.source, scheduledFor: next.scheduledFor, attempt: next.attempt }).catch(() => {})
    }
  }

  _clearRetry(jobId) {
    const t = this._retryTimers.get(jobId)
    if (t) {
      clearTimeout(t)
      this._retryTimers.delete(jobId)
    }
  }

  _armTimer() {
    clearTimeout(this._timer)
    this._timer = null
    if (this._disposed || !this.autoStart || this.settings.pausedAll) return
    let soonest = Infinity
    for (const job of this.jobs) {
      if (!job.enabled || job.state.circuitTripped || !job.state.nextRunAt) continue
      const ms = Date.parse(job.state.nextRunAt)
      if (Number.isFinite(ms) && ms < soonest) soonest = ms
    }
    const waitMs = Number.isFinite(soonest)
      ? Math.max(250, Math.min(WATCHDOG_MS, soonest - Date.now()))
      : WATCHDOG_MS
    this._timer = setTimeout(() => {
      void this.tick().catch(() => {})
    }, waitMs)
    this._timer.unref?.()
  }

  _runFilePath(jobId) {
    const safe = SAFE_JOB_ID_RE.test(jobId) ? jobId : `sch_${randomUUID().slice(0, 8)}`
    return join(this.runsDir, `${safe}.ndjson`)
  }

  _trackIo(promise) {
    this._pendingIo.add(promise)
    const done = () => this._pendingIo.delete(promise)
    promise.then(done, done)
    return promise
  }

  _trackWork(promise) {
    this._pendingWork.add(promise)
    const done = () => this._pendingWork.delete(promise)
    promise.then(done, done)
    return promise
  }

  async flush() {
    for (let i = 0; i < 4; i++) {
      const batch = [...this._pendingWork, ...this._pendingIo, this._saveChain]
      if (batch.length === 0) break
      await Promise.allSettled(batch)
      if (this._pendingWork.size === 0 && this._pendingIo.size === 0) break
    }
  }

  _appendRun(jobId, record) {
    if (this._disposed) return Promise.resolve()
    const filePath = this._runFilePath(jobId)
    const lockPath = join(this.runsDir, `.${jobId}.lock`)
    const op = withFileTransaction(lockPath, async () => {
      if (this._disposed) return
      await ensureSecurePrivateDir(this.runsDir)
      const existing = await readNdjsonPrivate(filePath)
      const cleanRecord = {
        ...redact(record),
        ...(Number.isFinite(record?.tokens) ? { tokens: Math.max(0, Math.floor(record.tokens)) } : {}),
      }
      const idx = existing.findIndex((r) => r.id === cleanRecord.id)
      if (idx >= 0) existing[idx] = cleanRecord
      else existing.push(cleanRecord)
      const trimmed = existing.slice(-MAX_RUNS_PER_JOB)
      const text = `${trimmed.map((r) => JSON.stringify(r)).join('\n')}\n`
      if (this._disposed) return
      await writeFileAtomic(filePath, text)
    })
    return this._trackIo(op)
  }

  _persist() {
    if (this._disposed) return Promise.resolve()
    const payload = redact({
      v: 1,
      settings: this.settings,
      jobs: this.jobs,
    })
    const text = `${JSON.stringify(payload, null, 2)}\n`
    const op = this._saveChain.then(async () => {
      if (this._disposed) return
      await ensureSecurePrivateDir(this.dir)
      await withFileTransaction(this.files.lock, () => writeFileAtomic(this.files.state, text))
    })
    this._saveChain = op.catch((err) => {
      this.log('scheduler persist failed', err?.message)
    })
    this._trackIo(this._saveChain)
    return op
  }

  _emitUpdated(lastChange = null) {
    if (this._disposed) return
    try {
      this._revision += 1
      const snap = this.getSnapshot()
      this.emitEvent({
        channel: 'schedules:updated',
        ...snap,
        ...(lastChange ? { lastChange } : {}),
      })
      // Legacy peer-mesh compatibility channel
      this.emitEvent({ channel: 'routines:updated', routineCount: snap.counts.total, enabledRoutineCount: snap.counts.enabled })
    } catch {}
  }

  dispose() {
    this._disposed = true
    clearTimeout(this._timer)
    this._timer = null
    for (const t of this._retryTimers.values()) clearTimeout(t)
    this._retryTimers.clear()
    for (const active of this._activeRuns.values()) {
      clearTimeout(active.timeoutTimer)
      try { active.abortController?.abort() } catch {}
    }
    this._activeRuns.clear()
    this._sessionToRun.clear()
    this._pendingPool = []
    return this.flush()
  }
}

const RPC = {
  'schedules.list': (s) => s.getSnapshot(),
  'schedules.save': (s, p) => s.saveJob(p?.job && typeof p.job === 'object' ? p.job : p, { maxPermissionCeiling: p?.maxPermissionCeiling || null, sourceSessionId: p?.sourceSessionId || null }).then((job) => ({ job })),
  'schedules.toggle': (s, p) => s.toggleJob(String(p?.id || ''), Boolean(p?.enabled), { maxPermissionCeiling: p?.maxPermissionCeiling || null }).then((job) => ({ job })),
  'schedules.delete': (s, p) => s.deleteJob(String(p?.id || ''), { maxPermissionCeiling: p?.maxPermissionCeiling || null }).then((ok) => ({ ok })),
  'schedules.trigger': (s, p) => s.triggerNow(String(p?.id || ''), { maxPermissionCeiling: p?.maxPermissionCeiling || null }),
  'schedules.cancelRun': (s, p) => s.cancelRun(String(p?.id || ''), { maxPermissionCeiling: p?.maxPermissionCeiling || null }),
  'schedules.resetBreaker': (s, p) => s.resetBreaker(String(p?.id || ''), { enable: p?.enable !== false, maxPermissionCeiling: p?.maxPermissionCeiling || null }).then((job) => ({ job })),
  'schedules.runs': (s, p) => s.listRuns(String(p?.id || p?.jobId || ''), { limit: p?.limit }),
  'schedules.preview': (s, p) => s.preview(p?.trigger, p?.count),
  'schedules.setSettings': (s, p) => s.setSettings(p || {}),
}

export const SCHEDULER_METHODS = Object.keys(RPC)
export const schedulerRpc = (service, method, params = {}) => {
  if (!service) throw Object.assign(new Error('当前节点未启用定时服务'), { code: 'UNAVAILABLE' })
  if (!Object.hasOwn(RPC, method)) throw Object.assign(new Error(`未知定时方法：${method}`), { code: 'USAGE' })
  return RPC[method](service, params || {})
}
