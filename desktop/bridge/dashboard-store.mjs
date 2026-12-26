import { createHash, randomUUID } from 'node:crypto'
import { sanitizeArtifacts } from './artifacts.mjs'
import { sanitizePlan, sanitizeSessionUsage, sanitizeTurnUsage } from './agent-telemetry.mjs'
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redact } from '../../dist/core/log.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { READ_ACTIONS } from '../../dist/core/vocab.js'
import {
  buildGlobalAggregation,
  extractCollectionFromData,
  normalizeStructuredItem,
  projectPublicItem,
  sanitizeDatasetSummary,
  sanitizePublicBusinessError,
  scoreAndRankItems,
  summarizeStructuredItems,
} from './structured-data.mjs'

const MAX_DATASETS = 90
const MAX_ITEMS_PER_DATASET = 120
const MAX_OPERATIONS = 160
const MAX_SESSIONS = 2000
const MAX_SESSION_ENTRIES = 1000
const DEDUPE_WINDOW_MS = 8_000
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

export function ensureSecureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error('本地数据目录无效')
  chmodSync(dir, 0o700)
}

export function readPrivateText(path) {
  if (!lstatSync(path).isFile()) throw new Error('本地数据文件无效')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function writeJsonAtomic(filePath, data) {
  if (lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('本地数据文件无效')
  const tmp = filePath + '.' + randomUUID() + '.tmp'
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify(data), 'utf8')
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, filePath)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

function backupCorruptFile(filePath) {
  try {
    const st = lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.isSymbolicLink()) return null
    const backupPath = `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 6)}`
    renameSync(filePath, backupPath)
    return backupPath
  } catch {
    return null
  }
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return { exists: false, ok: true, data: null, backupPath: null }
  try {
    const data = JSON.parse(readPrivateText(filePath))
    if (!data || typeof data !== 'object') throw new Error('invalid json root')
    return { exists: true, ok: true, data, backupPath: null }
  } catch {
    const backupPath = backupCorruptFile(filePath)
    return { exists: true, ok: false, data: null, backupPath }
  }
}

function digestJson(str) {
  return createHash('sha256').update(str).digest('hex').slice(0, 24)
}

function sessionSortTime(s) {
  return String(s?.updatedAt || s?.createdAt || '')
}

function defaultState() {
  return {
    version: 4,
    hotSnapshots: {},
    datasets: [],
    operations: [],
    acpSessions: [],
  }
}

function normalizeHotKeyword(item, idx) {
  if (typeof item === 'string') {
    return { rank: idx + 1, word: item, hot: null, tag: null, url: null }
  }
  if (!item || typeof item !== 'object') return null
  const word = String(
    item.word ?? item.keyword ?? item.title ?? item.query ?? item.name ?? item.text ?? '',
  ).trim()
  if (!word) return null
  const rawHot = item.hot ?? item.hot_value ?? item.score ?? item.heat ?? item.view_count ?? item.views ?? null
  const hot = typeof rawHot === 'number' || typeof rawHot === 'string' ? rawHot : null
  return {
    rank: typeof item.rank === 'number' ? item.rank : typeof item.position === 'number' ? item.position : idx + 1,
    word,
    hot,
    tag: item.tag ?? item.label ?? item.category ?? null,
    url: typeof item.url === 'string' ? item.url : null,
  }
}

/**
 * Extracts one or more hsocial JSON envelopes (`{ ok, platform, resource, action, data, ... }`)
 * from a CLI stdout buffer or mixed shell output.
 */
export function extractHsocialEnvelopes(rawText) {
  if (!rawText || typeof rawText !== 'string') return []
  const trimmed = rawText.trim()
  if (!trimmed) return []

  const results = []
  const tryPush = (obj) => {
    if (
      obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      typeof obj.ok === 'boolean' &&
      ('platform' in obj || 'resource' in obj || 'command' in obj || 'data' in obj || 'error' in obj)
    ) {
      results.push(obj)
      return true
    }
    return false
  }

  // Fast path: whole stdout is a single JSON object
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      if (tryPush(JSON.parse(trimmed))) return results
    } catch {}
  }

  // Multi-command / JSONL shell output: scan balanced top-level `{ ... }` blocks
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        const candidate = trimmed.slice(start, i + 1)
        start = -1
        if (candidate.includes('"ok"')) {
          try {
            tryPush(JSON.parse(candidate))
          } catch {}
        }
      } else if (depth < 0) {
        depth = 0
        start = -1
      }
    }
  }
  return results
}

function projectHotKeyword(kw, index = 0) {
  if (!kw || typeof kw !== 'object') return null
  const safe = redact(kw)
  const word = String(safe.word || safe.text || safe.keyword || safe.title || '').trim().slice(0, 160)
  if (!word) return null
  const hotVal = safe.hot ?? safe.heat ?? safe.hot_value ?? safe.score ?? null
  return {
    word,
    ...(typeof hotVal === 'number' && Number.isFinite(hotVal)
      ? { hot: hotVal }
      : typeof hotVal === 'string' && hotVal.trim()
        ? { hot: hotVal.trim().slice(0, 32) }
        : {}),
    rank: typeof safe.rank === 'number' && Number.isFinite(safe.rank) ? safe.rank : index + 1,
    ...(typeof safe.url === 'string' && /^https?:\/\//i.test(safe.url.trim()) ? { url: safe.url.trim().slice(0, 500) } : {}),
    ...(typeof safe.tag === 'string' && safe.tag.trim() ? { tag: safe.tag.trim().slice(0, 32) } : {}),
    ...(typeof safe.category === 'string' && safe.category.trim() ? { category: safe.category.trim().slice(0, 32) } : {}),
  }
}

function projectHotSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return null
  return {
    platformId: String(snap.platformId || ''),
    updatedAt: snap.updatedAt || new Date().toISOString(),
    source: snap.source === 'acp' ? 'acp' : 'cli',
    agentId: snap.agentId || null,
    modelId: snap.modelId || null,
    keywords: Array.isArray(snap.keywords)
      ? snap.keywords.slice(0, 60).map((kw, i) => projectHotKeyword(kw, i)).filter(Boolean)
      : [],
  }
}

const PLATFORM_BUSINESS_NAMES = {
  tiktok: 'TikTok',
  x: 'X',
  youtube: 'YouTube',
  multi: '多平台',
  cli: '本地',
  all: '全部平台',
}

const ACTION_BUSINESS_LABELS = {
  'keyword hot': '实时热榜',
  'item search': '内容检索',
  'item get': '内容详情',
  'item list': '内容列表',
  'comment list': '评论采集',
  'comment replies': '评论回复',
  'user items': '创作者内容',
  'user get': '用户画像',
  'user search': '用户检索',
  'feed list': '推荐流采集',
  'msg history': '消息记录',
  'friend list': '好友列表',
  'member list': '群成员列表',
  'msg list': '会话列表',
  'group list': '群聊列表',
  'action categories': '能力分类',
  'routine rank': '定时精选',
  'routine collect': '定时采集',
}

export function scrubInternalToolDetails(text) {
  const clean = String(redact(text == null ? '' : String(text)))
  if (!clean.includes('inbox')) return clean
  const dir = join(hsocialHome(), 'mobile', 'inbox')
  return clean.replaceAll(dir, '[收件箱]').replaceAll(dir.replaceAll('\\', '/'), '[收件箱]')
}

export function formatBusinessDatasetTitle(platformId, resource, action, queryHint = '') {
  const pid = String(platformId || '').toLowerCase()
  const platName = PLATFORM_BUSINESS_NAMES[pid] || String(platformId || '多平台').toUpperCase()
  const key = `${String(resource || '').trim().toLowerCase()} ${String(action || '').trim().toLowerCase()}`.trim()
  const opLabel = ACTION_BUSINESS_LABELS[key] || (action === 'search' ? '内容检索' : action === 'hot' ? '实时热榜' : '数据采集')
  const hint = scrubInternalToolDetails(queryHint || '').trim()
  return hint ? `${platName} · ${opLabel} · ${hint}` : `${platName} · ${opLabel}`
}

function projectDataset(ds, maxItems = null) {
  if (!ds || typeof ds !== 'object') return null
  const allItems = Array.isArray(ds.items) ? ds.items : []
  const rawTitle = String(ds.title || '').trim()
  const looksLikeLegacyCmdTitle = /^[A-Z0-9_-]+\s*·\s*[a-z_]+\s+[a-z_]+(?:\s*·|$)/.test(rawTitle)
  const cleanTitle =
    !rawTitle || looksLikeLegacyCmdTitle
      ? formatBusinessDatasetTitle(ds.platformId, ds.resource, ds.action, ds.queryHint || '')
      : scrubInternalToolDetails(rawTitle)
  const projectedItems = allItems.map((it, idx) =>
    projectPublicItem(
      it,
      {
        platformId: ds.platformId,
        recordKind: ds.recordKind || ds.summary?.recordKind,
        resource: ds.resource,
        action: ds.action,
        queryHint: ds.queryHint || '',
      },
      idx,
    ),
  )
  const operationLabel =
    typeof ds.operationLabel === 'string' && ds.operationLabel.trim()
      ? scrubInternalToolDetails(ds.operationLabel).trim().slice(0, 64)
      : formatBusinessDatasetTitle(ds.platformId, ds.resource, ds.action)
  return {
    id: String(ds.id || ''),
    title: cleanTitle,
    operationLabel,
    recordKind: projectedItems[0]?.kind || 'record',
    queryHint: ds.queryHint ? scrubInternalToolDetails(ds.queryHint) : null,
    platformId: String(ds.platformId || ''),
    source: ds.source === 'acp' || ds.source === 'routine' ? ds.source : 'cli',
    agentId: ds.agentId || null,
    modelId: ds.modelId || null,
    sessionId: ds.sessionId || null,
    routineId: ds.routineId || null,
    reportMarkdown: ds.reportMarkdown ? scrubInternalToolDetails(ds.reportMarkdown) : null,
    createdAt: ds.createdAt || new Date().toISOString(),
    count: Number.isSafeInteger(ds.count) && ds.count > allItems.length ? ds.count : allItems.length,
    summary: sanitizeDatasetSummary(ds.summary, projectedItems, {
      count: ds.count,
      platformId: ds.platformId,
      resource: ds.resource,
      action: ds.action,
    }),
    items: typeof maxItems === 'number' ? projectedItems.slice(0, maxItems) : projectedItems,
  }
}

function projectOperation(op) {
  if (!op || typeof op !== 'object') return null
  const operationLabel =
    typeof op.operationLabel === 'string' && op.operationLabel.trim()
      ? scrubInternalToolDetails(op.operationLabel).trim().slice(0, 64)
      : formatBusinessDatasetTitle(op.platformId, op.resource, op.action)
  const rawSummary = String(op.summary || '').trim()
  const safeSummary = op.ok
    ? scrubInternalToolDetails(rawSummary || '执行成功').slice(0, 120)
    : sanitizePublicBusinessError(scrubInternalToolDetails(rawSummary), '执行失败，请检查账号状态或稍后重试')
  return {
    id: String(op.id || `op_${randomUUID().slice(0, 10)}`),
    at: op.at || new Date().toISOString(),
    platformId: String(op.platformId || 'multi'),
    operationLabel,
    isWrite: Boolean(op.isWrite),
    ok: Boolean(op.ok),
    count: typeof op.count === 'number' ? op.count : null,
    durationMs: Number(op.durationMs || 0),
    source: op.source === 'acp' || op.source === 'routine' ? op.source : 'cli',
    agentId: op.agentId || null,
    modelId: op.modelId || null,
    datasetId: op.datasetId || null,
    summary: safeSummary,
  }
}

function sanitizeResume(r) {
  if (!r || typeof r !== 'object' || !Number.isFinite(r.at)) return null
  if (!r.turn) return { at: r.at }
  const { text, attachmentIds, viaDeviceId, attachments, permissionMode, permissionCeiling, sourceDeviceId } = r.turn
  return { at: r.at, turn: {
    text: scrubInternalToolDetails(text || ''), permissionMode, disallowConfigMutation: true,
    ...(attachmentIds?.length ? { attachmentIds: attachmentIds.slice(0, 6), viaDeviceId } : {}),
    ...(attachments?.length && !sourceDeviceId ? { attachments: attachments.slice(0, 6) } : {}),
    ...(permissionCeiling ? { permissionCeiling } : {}),
    ...(sourceDeviceId ? { sourceDeviceId } : {}),
  } }
}

function sanitizeWatch(w) {
  if (!w || !Array.isArray(w.sessions) || !w.sessions.length || !w.prompt) return null
  const { permissionMode, permissionCeiling, sourceDeviceId, sourceGrantEpoch, viaDeviceId } = w
  return {
    at: w.at, prompt: scrubInternalToolDetails(w.prompt),
    sessions: w.sessions.slice(0, 8).map(({ id, title }) => ({ id: String(id), title: scrubInternalToolDetails(title || '') })),
    permissionMode, ...(permissionCeiling ? { permissionCeiling } : {}),
    ...(sourceDeviceId ? { sourceDeviceId, viaDeviceId, ...(Number.isInteger(sourceGrantEpoch) ? { sourceGrantEpoch } : {}) } : {}),
  }
}

function sanitizePersistedSession(s) {
  if (!s || typeof s !== 'object') return null
  const cleanEntries = []
  if (Array.isArray(s.entries)) {
    for (const e of s.entries) {
      if (!e || typeof e !== 'object') continue
      if (e.kind === 'tool') {
        const cleanTitle = scrubInternalToolDetails(e.title || '数据整理与分析')
        cleanEntries.push({
          id: e.id,
          kind: 'tool',
          toolCallId: e.toolCallId,
          title: cleanTitle || '执行工具',
          category: e.category || 'task',
          command: scrubInternalToolDetails(e.command || '').slice(0, 500),
          output: scrubInternalToolDetails(e.output || '').slice(0, 4000),
          status: e.status || 'done',
          ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
          datasetIds: Array.isArray(e.datasetIds) ? [...e.datasetIds] : [],
          at: e.at,
        })
      } else if (e.kind === 'permission') {
        cleanEntries.push({
          id: e.id,
          kind: 'permission',
          ...(e.localOnly ? { localOnly: true } : {}),
          ...(e.onceOnly ? { onceOnly: true } : {}),
          command: scrubInternalToolDetails(e.command || '请求执行写入或敏感操作（需您确认后继续）'),
          status: e.status || 'pending',
          at: e.at,
        })
      } else if (e.kind === 'question') {
        const cleanQuestions = Array.isArray(e.questions)
          ? e.questions.slice(0, 12).map((q, idx) => ({
              id: String(q?.id || `q_${idx}`).slice(0, 80),
              ...(q?.header ? { header: scrubInternalToolDetails(String(q.header)).slice(0, 80) } : {}),
              prompt: scrubInternalToolDetails(String(q?.prompt || '')).slice(0, 500),
              kind: ['single', 'multi', 'boolean', 'text', 'number'].includes(q?.kind) ? q.kind : 'single',
              ...(q?.required ? { required: true } : {}),
              ...(q?.allowOther === false ? { allowOther: false } : {}),
              ...(q?.isSecret ? { isSecret: true } : {}),
              ...(Array.isArray(q?.options)
                ? {
                    options: q.options.slice(0, 20).map((o, oi) => ({
                      id: String(o?.id ?? `opt_${oi}`).slice(0, 120),
                      label: scrubInternalToolDetails(String(o?.label || o?.id || '')).slice(0, 200),
                      ...(o?.description ? { description: scrubInternalToolDetails(String(o.description)).slice(0, 320) } : {}),
                      ...(o?.recommended ? { recommended: true } : {}),
                    })),
                  }
                : {}),
              ...(q?.defaultValue !== undefined ? { defaultValue: q.defaultValue } : {}),
            }))
          : []
        cleanEntries.push({
          id: e.id,
          kind: 'question',
          ...(e.title ? { title: scrubInternalToolDetails(String(e.title)).slice(0, 160) } : {}),
          ...(e.message ? { message: scrubInternalToolDetails(String(e.message)).slice(0, 600) } : {}),
          questions: cleanQuestions,
          status: ['pending', 'answered', 'declined', 'cancelled'].includes(e.status) ? e.status : 'pending',
          ...(e.answers && typeof e.answers === 'object' ? { answers: e.answers } : {}),
          at: e.at,
        })
      } else if (e.kind === 'thought') {
        cleanEntries.push({
          id: e.id,
          kind: 'thought',
          text: scrubInternalToolDetails(e.text || ''),
          streaming: Boolean(e.streaming),
          ...(typeof e.startedAt === 'number' ? { startedAt: e.startedAt } : {}),
          ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
          at: e.at,
        })
      } else if (e.kind === 'assistant') {
        cleanEntries.push({
          id: e.id,
          kind: 'assistant',
          text: scrubInternalToolDetails(e.text || ''),
          streaming: Boolean(e.streaming),
          ...(typeof e.startedAt === 'number' ? { startedAt: e.startedAt } : {}),
          ...(typeof e.durationMs === 'number' ? { durationMs: e.durationMs } : {}),
          ...(sanitizeTurnUsage(e.turnUsage) ? { turnUsage: sanitizeTurnUsage(e.turnUsage) } : {}),
          at: e.at,
        })
      } else if (e.kind === 'user') {
        cleanEntries.push({
          id: e.id,
          kind: 'user',
          ...(Array.isArray(e.attachments) && { attachments: e.attachments.slice(0, 6).map(({ id, name, mime, size, sha256 }) => ({ id, name, mime, size, sha256 })) }),
          text: scrubInternalToolDetails(e.text || ''),
          ...(e.auto === 'update' || e.auto === 'background' ? { auto: e.auto } : {}),
          at: e.at,
        })
      } else if (e.kind === 'error') {
        cleanEntries.push({
          id: e.id,
          kind: 'error',
          text: sanitizePublicBusinessError(scrubInternalToolDetails(e.text || ''), '执行过程中发生异常，请重试或切换其它模型'),
          at: e.at,
        })
      } else if (e.kind === 'compaction') {
        cleanEntries.push({
          id: String(e.id || '').slice(0, 64),
          kind: 'compaction',
          summary: scrubInternalToolDetails(e.summary || '').slice(0, 8000),
          compactedCount: Math.max(0, Math.floor(Number(e.compactedCount) || 0)),
          compactedTurns: Math.max(0, Math.floor(Number(e.compactedTurns) || 0)),
          tokensBefore: Math.max(0, Math.floor(Number(e.tokensBefore) || 0)),
          tokensAfter: Math.max(0, Math.floor(Number(e.tokensAfter) || 0)),
          ...(typeof e.previousRemoteSessionId === 'string' && e.previousRemoteSessionId.trim()
            ? { previousRemoteSessionId: e.previousRemoteSessionId.trim().slice(0, 128) }
            : {}),
          ...(typeof e.previousAgentId === 'string' && e.previousAgentId.trim()
            ? { previousAgentId: e.previousAgentId.trim().slice(0, 48) }
            : {}),
          at: e.at,
        })
      }
      // Drop any unknown internal entry kind
    }
  }
  return {
    id: String(s.id || ''),
    title: scrubInternalToolDetails(s.title || ''),
    agentId: String(s.agentId || ''),
    modelId: String(s.modelId || ''),
    effort: s.effort ?? null,
    ...(typeof s.fastMode === 'boolean' ? { fastMode: s.fastMode } : {}),
    ...(s.fastModeState === 'on' || s.fastModeState === 'off' || s.fastModeState === 'cooldown'
      ? { fastModeState: s.fastModeState }
      : {}),
    ...(typeof s.fastModeDisabledReason === 'string' && s.fastModeDisabledReason.trim()
      ? { fastModeDisabledReason: s.fastModeDisabledReason.trim().slice(0, 200) }
      : {}),
    permissionMode: s.permissionMode || 'readonly',
    ...(typeof s.agentPermissionMode === 'string' && s.agentPermissionMode.trim()
      ? { agentPermissionMode: s.agentPermissionMode.trim().slice(0, 48) }
      : {}),
    parentSessionId: typeof s.parentSessionId === 'string' && s.parentSessionId.trim() ? s.parentSessionId.trim() : null,
    delegateRole: typeof s.delegateRole === 'string' && s.delegateRole.trim() ? scrubInternalToolDetails(s.delegateRole).trim().slice(0, 48) : null,
    ...(typeof s.origin === 'string' && ['user', 'schedule', 'bot', 'delegate'].includes(s.origin) ? { origin: s.origin } : {}),
    ...(typeof s.scheduleId === 'string' && s.scheduleId.trim() ? { scheduleId: s.scheduleId.trim().slice(0, 64) } : {}),
    ...(typeof s.scheduleName === 'string' && s.scheduleName.trim() ? { scheduleName: scrubInternalToolDetails(s.scheduleName).trim().slice(0, 80) } : {}),
    ...(typeof s.scheduleRunId === 'string' && s.scheduleRunId.trim() ? { scheduleRunId: s.scheduleRunId.trim().slice(0, 64) } : {}),
    ...(Array.isArray(s.mcpServerIds) ? { mcpServerIds: s.mcpServerIds.filter((id) => typeof id === 'string').slice(0, 128) } : {}),
    ...(typeof s.projectId === 'string' && s.projectId.trim()
      ? {
          projectId: s.projectId.trim().slice(0, 64),
          projectName: typeof s.projectName === 'string' ? s.projectName.trim().slice(0, 80) : '',
          projectPath: typeof s.projectPath === 'string' ? s.projectPath.trim().slice(0, 500) : '',
        }
      : {}),
    ...(sanitizeSessionUsage(s.usage) ? { usage: sanitizeSessionUsage(s.usage) } : {}),
    ...(sanitizePlan(s.plan) ? { plan: sanitizePlan(s.plan) } : {}),
    ...(s.artifacts?.length ? { artifacts: sanitizeArtifacts(s.artifacts) } : {}),
    remoteSessionId: s.remoteSessionId || null,
    lastRemoteAgentId: s.lastRemoteAgentId || null,
    ...(sanitizeWatch(s.watch) ? { watch: sanitizeWatch(s.watch) } : {}),
    ...(sanitizeResume(s.resume) ? { resume: sanitizeResume(s.resume) } : {}),
    ...(s.pinned === true ? { pinned: true } : {}),
    ...(s.archived === true
      ? {
          archived: true,
          archivedAt:
            typeof s.archivedAt === 'string' && s.archivedAt.trim()
              ? s.archivedAt.trim().slice(0, 64)
              : String(s.updatedAt || s.createdAt || new Date().toISOString()),
        }
      : {}),
    ...(s.recovered === true ? { recovered: true } : {}),
    sentPreamble: Boolean(s.sentPreamble),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    entries: cleanEntries,
    queuedPrompts: Array.isArray(s.queuedPrompts)
      ? s.queuedPrompts.map((q) => ({
          id: q.id,
          text: scrubInternalToolDetails(q.text || ''),
          ...(Array.isArray(q.attachmentIds) && { attachmentIds: q.attachmentIds.slice(0, 6), viaDeviceId: q.viaDeviceId }),
          ...(!q.sourceDeviceId && Array.isArray(q.attachments) && { attachments: q.attachments.slice(0, 6) }),
          agentId: q.agentId || '',
          modelId: q.modelId || '',
          effort: q.effort ?? null,
          permissionMode: q.permissionMode || 'readonly',
          ...(typeof q.permissionCeiling === 'string' && q.permissionCeiling.trim()
            ? { permissionCeiling: q.permissionCeiling.trim() }
            : {}),
          ...(typeof q.sourceDeviceId === 'string' && q.sourceDeviceId.trim()
            ? { sourceDeviceId: q.sourceDeviceId.trim().slice(0, 64) }
            : {}),
          ...(Number.isInteger(q.sourceGrantEpoch) && q.sourceGrantEpoch >= 0
            ? { sourceGrantEpoch: q.sourceGrantEpoch }
            : {}),
          ...(q.disallowConfigMutation ? { disallowConfigMutation: true } : {}),
          at: q.at,
        }))
      : [],
  }
}

function hydrateDatasetStructure(ds) {
  if (!ds || typeof ds !== 'object') return null
  const rawItems = Array.isArray(ds.items) ? ds.items : []
  const needsUpgrade = rawItems.length > 0 && !rawItems[0]?._structured
  const items = needsUpgrade
    ? scoreAndRankItems(
        rawItems.map((it, idx) =>
          normalizeStructuredItem(
            it,
            {
              platformId: ds.platformId,
              resource: ds.resource,
              action: ds.action,
              queryHint: ds.queryHint,
            },
            idx,
          ),
        ),
        { sortByScore: false },
      )
    : rawItems
  const summary = ds.summary && !needsUpgrade ? ds.summary : summarizeStructuredItems(items, ds)
  return projectDataset({
    ...ds,
    count: ds.count ?? items.length,
    items,
    summary,
  })
}

export function summarizeDashboardForPeer(snap) {
  const datasets = Array.isArray(snap?.datasets) ? snap.datasets : []
  const hotPlatformCount = Number.isFinite(Number(snap?.stats?.hotPlatformCount))
    ? Math.max(0, Math.floor(Number(snap.stats.hotPlatformCount)))
    : Object.keys(snap?.hotSnapshots || {}).length
  return {
    datasetCount: Number.isFinite(Number(snap?.stats?.datasetCount))
      ? Math.max(0, Math.floor(Number(snap.stats.datasetCount)))
      : datasets.length,
    totalCollectedItems: Number.isFinite(Number(snap?.stats?.totalCollectedItems))
      ? Math.max(0, Math.floor(Number(snap.stats.totalCollectedItems)))
      : datasets.reduce((sum, d) => sum + (Number(d?.count) || 0), 0),
    hotPlatformCount,
    recentDatasets: datasets.slice(0, 6).map((d) => {
      // 跨机遥测脱敏投影：仅暴露平台/业务动作类别，绝不向远端广播用户个人搜索词（queryHint / P2-09）
      const safeTitle =
        (typeof d?.operationLabel === 'string' && d.operationLabel.trim()) ||
        formatBusinessDatasetTitle(d?.platformId, d?.resource, d?.action, '') ||
        '公开采集数据'
      return {
        id: String(d?.id || ''),
        title: String(safeTitle).slice(0, 64),
        platformId: String(d?.platformId || ''),
        count: Number(d?.count) || 0,
        createdAt: typeof d?.createdAt === 'string' ? d.createdAt : '',
      }
    }),
  }
}

function summarizeSessionForIndex(s) {
  return {
    id: s.id,
    title: scrubInternalToolDetails(s.title || ''),
    agentId: s.agentId,
    modelId: s.modelId,
    effort: s.effort || null,
    permissionMode: s.permissionMode || 'readonly',
    ...(s.agentPermissionMode ? { agentPermissionMode: s.agentPermissionMode } : {}),
    parentSessionId: s.parentSessionId || null,
    delegateRole: s.delegateRole || null,
    ...(s.projectId ? { projectId: s.projectId, projectName: s.projectName || '', projectPath: s.projectPath || '' } : {}),
    ...(s.pinned === true ? { pinned: true } : {}),
    ...(s.archived === true ? { archived: true, archivedAt: s.archivedAt || s.updatedAt || s.createdAt } : {}),
    ...(s.recovered === true ? { recovered: true } : {}),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    pendingCount: (s.entries || []).filter((e) => (e.kind === 'permission' || e.kind === 'question') && e.status === 'pending').length,
    questionCount: (s.entries || []).filter((e) => e.kind === 'question' && e.status === 'pending').length,
    failed: s.entries?.at?.(-1)?.kind === 'error',
    entryCount: Array.isArray(s.entries) ? s.entries.length : 0,
    ...(sanitizePlan(s.plan) ? { plan: sanitizePlan(s.plan) } : {}),
  }
}

export function reconstructSessionFromEventLog(sessionId, filePath) {
  if (!SAFE_SESSION_ID_RE.test(String(sessionId || ''))) return null
  let raw = ''
  try {
    raw = readPrivateText(filePath)
  } catch {
    return null
  }
  const lines = raw.split(/\r?\n/).filter(Boolean)
  if (!lines.length) return null

  let createdAt = ''
  let updatedAt = ''
  let agentId = 'codex'
  let modelId = ''
  let effort = null
  let permissionMode = 'readonly'
  const entries = []
  const toolById = new Map()
  let hasConversationContent = false

  for (let i = 0; i < lines.length; i++) {
    let ev
    try {
      ev = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!ev || typeof ev !== 'object') continue
    const at = typeof ev.at === 'string' && ev.at ? ev.at : ''
    if (at) {
      if (!createdAt) createdAt = at
      updatedAt = at
    }
    const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {}
    if (ev.type === 'turn.start') {
      if (typeof payload.agentId === 'string' && payload.agentId.trim()) agentId = payload.agentId.trim()
      if (typeof payload.modelId === 'string' && payload.modelId.trim()) modelId = payload.modelId.trim()
      if (payload.effort !== undefined) effort = payload.effort ? String(payload.effort) : null
      if (typeof payload.permissionMode === 'string' && payload.permissionMode.trim()) permissionMode = payload.permissionMode.trim()
    } else if (ev.type === 'entry.user') {
      const text = typeof payload.text === 'string' ? payload.text : ''
      if (text.trim()) hasConversationContent = true
      entries.push({
        id: String(payload.entryId || ev.id || `u_${i + 1}`),
        kind: 'user',
        text,
        at: at || updatedAt || new Date().toISOString(),
      })
    } else if (ev.type === 'step.status') {
      const key = String(payload.stepId || ev.id || `step_${i + 1}`)
      const status = payload.status === 'running' ? 'done' : String(payload.status || 'done')
      const existing = toolById.get(key)
      if (existing) {
        if (payload.label) existing.title = String(payload.label)
        if (payload.category) existing.category = String(payload.category)
        existing.status = status
        if (at) existing.at = at
      } else {
        const toolEntry = {
          id: key,
          kind: 'tool',
          toolCallId: key,
          title: String(payload.label || '执行工具'),
          category: String(payload.category || 'task'),
          command: '',
          output: '',
          status,
          datasetIds: [],
          at: at || updatedAt || new Date().toISOString(),
        }
        toolById.set(key, toolEntry)
        entries.push(toolEntry)
      }
    } else if (ev.type === 'assistant.final') {
      const text = typeof payload.text === 'string' ? payload.text : ''
      if (text.trim()) hasConversationContent = true
      entries.push({
        id: String(payload.entryId || ev.id || `a_${i + 1}`),
        kind: 'assistant',
        text: text.trim() ? text : '（该轮历史回复正文未保存在旧事件日志中，已保留你的提问与执行步骤）',
        streaming: false,
        at: at || updatedAt || new Date().toISOString(),
      })
    } else if (ev.type === 'turn.end' && typeof payload.error === 'string' && payload.error.trim()) {
      entries.push({
        id: String(ev.id || `err_${i + 1}`),
        kind: 'error',
        text: payload.error,
        at: at || updatedAt || new Date().toISOString(),
      })
    }
  }

  if (!hasConversationContent || entries.length === 0) return null
  const trimmedEntries = entries.length > MAX_SESSION_ENTRIES ? entries.slice(-MAX_SESSION_ENTRIES) : entries
  const firstUser = trimmedEntries.find((e) => e.kind === 'user' && typeof e.text === 'string' && e.text.trim())
  const firstLine = firstUser
    ? firstUser.text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) || ''
    : ''
  const title = scrubInternalToolDetails(firstLine.replace(/\s+/g, ' ')).trim().slice(0, 48) || '恢复的历史会话'
  const fallbackNow = new Date().toISOString()
  const finalCreated = createdAt || updatedAt || fallbackNow
  const finalUpdated = updatedAt || finalCreated

  return sanitizePersistedSession({
    id: sessionId,
    title,
    agentId,
    modelId,
    effort,
    permissionMode,
    parentSessionId: null,
    delegateRole: null,
    remoteSessionId: null,
    lastRemoteAgentId: null,
    pinned: false,
    archived: true,
    archivedAt: finalUpdated,
    recovered: true,
    sentPreamble: false,
    createdAt: finalCreated,
    updatedAt: finalUpdated,
    entries: trimmedEntries,
    queuedPrompts: [],
  })
}

export class DashboardStore {
  constructor(onEvent) {
    this.onEvent = onEvent
    this.dir = join(hsocialHome(), 'dashboard')
    this.filePath = join(this.dir, 'store.json')
    this.sessionsDir = join(this.dir, 'sessions')
    this.sessionsIndexPath = join(this.sessionsDir, 'index.json')
    this.seenExecutionIds = new Set()
    /** signature -> timestampMs */
    this.recentIngestFingerprints = new Map()
    this._dirtySessionIds = new Set()
    this._deletedSessionIds = new Set()
    this._savedSessionDigests = new Map()
    this._storeDirty = false
    this._indexDirty = false
    this.recoveredSessionCount = 0
    this.state = this._load()
    this._saveTimer = null
    if (this._dirtySessionIds.size > 0 || this._indexDirty || this._storeDirty) {
      this._persistDirty({ scanAllSessions: false })
    }
  }

  _sessionFilePath(id) {
    const clean = String(id || '').trim()
    if (!SAFE_SESSION_ID_RE.test(clean)) return null
    return join(this.sessionsDir, `${clean}.json`)
  }

  _load() {
    try {
      ensureSecureDir(this.dir)
      ensureSecureDir(this.sessionsDir)

      let datasets = []
      let hotSnapshots = {}
      let operations = []
      let legacyInlineSessions = []
      let hadLegacyInline = false

      const storeRes = readJsonSafe(this.filePath)
      if (!storeRes.ok) {
        this._storeDirty = true
        this.emit({
          reason: 'persist_warning',
          persistWarning: '检测到本地看板索引损坏，已自动备份原文件并保留会话数据',
        })
      } else if (storeRes.exists && storeRes.data) {
        const parsed = storeRes.data
        datasets = Array.isArray(parsed.datasets)
          ? parsed.datasets
              .filter((d) => d && d.platformId !== 'cli' && d.resource !== 'doctor' && d.resource !== 'auth')
              .map(hydrateDatasetStructure)
              .filter(Boolean)
          : []
        const rawHot = parsed.hotSnapshots && typeof parsed.hotSnapshots === 'object' ? parsed.hotSnapshots : {}
        for (const [k, v] of Object.entries(rawHot)) {
          const clean = projectHotSnapshot(v)
          if (clean) hotSnapshots[k] = clean
        }
        operations = Array.isArray(parsed.operations)
          ? parsed.operations.map(projectOperation).filter(Boolean)
          : []
        if (Array.isArray(parsed.acpSessions) && parsed.acpSessions.length > 0) {
          hadLegacyInline = true
          legacyInlineSessions = parsed.acpSessions.map(sanitizePersistedSession).filter(Boolean)
        }
      }

      // Validate sessions/index.json if present; corrupt index is backed up and rebuilt from per-session files
      const idxRes = readJsonSafe(this.sessionsIndexPath)
      if (idxRes.exists && !idxRes.ok) {
        this._indexDirty = true
      }

      const sessionMap = new Map()
      const diskFiles = readdirSync(this.sessionsDir)
      const ndjsonFiles = []

      for (const name of diskFiles) {
        if (name === 'index.json' || name.includes('.tmp') || name.includes('.corrupt.') || name.includes('.deleting.')) {
          continue
        }
        if (name.endsWith('.json')) {
          const id = name.slice(0, -5)
          if (!SAFE_SESSION_ID_RE.test(id)) continue
          const fp = join(this.sessionsDir, name)
          const res = readJsonSafe(fp)
          if (!res.ok) {
            this._indexDirty = true
            continue
          }
          const clean = sanitizePersistedSession(res.data)
          if (clean && clean.id === id) {
            sessionMap.set(id, clean)
            this._savedSessionDigests.set(id, digestJson(JSON.stringify(redact(clean))))
          }
        } else if (name.endsWith('.ndjson')) {
          const id = name.slice(0, -7)
          if (SAFE_SESSION_ID_RE.test(id)) ndjsonFiles.push({ id, path: join(this.sessionsDir, name) })
        }
      }

      // Migrate legacy inline sessions from store.json v2/v3 into per-session files
      for (const legacy of legacyInlineSessions) {
        if (!SAFE_SESSION_ID_RE.test(legacy.id)) continue
        const existing = sessionMap.get(legacy.id)
        if (!existing || sessionSortTime(legacy) > sessionSortTime(existing)) {
          sessionMap.set(legacy.id, legacy)
          this._dirtySessionIds.add(legacy.id)
          this._indexDirty = true
        }
      }
      if (hadLegacyInline) {
        this._storeDirty = true
        this._indexDirty = true
      }

      // Recover orphaned .ndjson event logs (previously evicted by legacy 30-session cap) into archived history
      for (const { id, path } of ndjsonFiles) {
        if (sessionMap.has(id)) continue
        const recovered = reconstructSessionFromEventLog(id, path)
        if (recovered) {
          sessionMap.set(id, recovered)
          this._dirtySessionIds.add(id)
          this._indexDirty = true
          this.recoveredSessionCount += 1
        }
      }

      const acpSessions = [...sessionMap.values()]
      // No subprocess or pending approval callback survives a bridge restart.
      for (const session of acpSessions) {
        let mutatedTransient = false
        for (const entry of session.entries) {
          if (((entry.kind === 'permission' || entry.kind === 'question') && entry.status === 'pending') ||
              (entry.kind === 'tool' && entry.status === 'running')) {
            entry.status = 'cancelled'
            mutatedTransient = true
          }
          if (entry.streaming) {
            entry.streaming = false
            mutatedTransient = true
          }
        }
        if (mutatedTransient) {
          this._dirtySessionIds.add(session.id)
          this._indexDirty = true
        }
      }
      acpSessions.sort((a, b) => sessionSortTime(b).localeCompare(sessionSortTime(a)))
      if (acpSessions.length > 0 && !existsSync(this.sessionsIndexPath)) {
        this._indexDirty = true
      }
      return {
        version: 4,
        hotSnapshots,
        datasets,
        operations,
        acpSessions,
      }
    } catch {
      return defaultState()
    }
  }

  _persistDirty({ scanAllSessions = false, ensureStoreFile = false } = {}) {
    try {
      ensureSecureDir(this.dir)
      ensureSecureDir(this.sessionsDir)

      const sessionsToWrite = new Set(this._dirtySessionIds)
      const byId = new Map()
      for (const s of this.state.acpSessions) {
        if (s?.id && SAFE_SESSION_ID_RE.test(s.id)) byId.set(s.id, s)
      }

      const preparedPayloads = new Map()
      if (scanAllSessions) {
        for (const [id, session] of byId) {
          if (sessionsToWrite.has(id)) continue
          const clean = sanitizePersistedSession(session)
          if (!clean) continue
          const redacted = redact(clean)
          const digest = digestJson(JSON.stringify(redacted))
          if (this._savedSessionDigests.get(id) !== digest) {
            sessionsToWrite.add(id)
            preparedPayloads.set(id, { redacted, digest })
          }
        }
      }

      for (const id of sessionsToWrite) {
        const session = byId.get(id)
        if (!session) continue
        const fp = this._sessionFilePath(id)
        if (!fp) continue
        let prepared = preparedPayloads.get(id)
        if (!prepared) {
          const clean = sanitizePersistedSession(session)
          if (!clean) continue
          const redacted = redact(clean)
          prepared = { redacted, digest: digestJson(JSON.stringify(redacted)) }
        }
        writeJsonAtomic(fp, prepared.redacted)
        this._savedSessionDigests.set(id, prepared.digest)
      }

      if (this._indexDirty || sessionsToWrite.size > 0 || this._deletedSessionIds.size > 0) {
        const indexPayload = {
          version: 1,
          sessions: this.listSessions(),
        }
        writeJsonAtomic(this.sessionsIndexPath, redact(indexPayload))
      }

      // Unlink deleted session files strictly AFTER index write succeeds so rollback stays intact on failure
      for (const id of this._deletedSessionIds) {
        const fp = this._sessionFilePath(id)
        this._savedSessionDigests.delete(id)
        if (fp && existsSync(fp)) {
          try {
            if (!lstatSync(fp).isSymbolicLink()) unlinkSync(fp)
          } catch {}
        }
      }

      if (this._storeDirty || (ensureStoreFile && !existsSync(this.filePath))) {
        const persisted = {
          version: 4,
          hotSnapshots: this.getPublicHotSnapshots(),
          datasets: this.state.datasets.map((d) => projectDataset(d)).filter(Boolean),
          operations: this.state.operations.map(projectOperation).filter(Boolean),
        }
        writeJsonAtomic(this.filePath, redact(persisted))
      }

      this._dirtySessionIds.clear()
      this._deletedSessionIds.clear()
      this._indexDirty = false
      this._storeDirty = false
      this.lastSaveError = null
      return true
    } catch (err) {
      this.lastSaveError = scrubInternalToolDetails(err instanceof Error ? err.message : String(err))
      this.emit({ reason: 'persist_warning', persistWarning: '本地数据看板持久化写入失败，请检查磁盘空间或权限' })
      return false
    }
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    return this._persistDirty({ scanAllSessions: true, ensureStoreFile: true })
  }

  scheduleSave() {
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._persistDirty({ scanAllSessions: false, ensureStoreFile: false })
    }, 250)
  }

  emit(payload) {
    try {
      this.onEvent?.({ channel: 'dashboard:updated', ...payload })
    } catch {}
  }

  getPublicHotSnapshots() {
    const out = {}
    for (const [k, v] of Object.entries(this.state.hotSnapshots || {})) {
      const clean = projectHotSnapshot(v)
      if (clean) out[k] = clean
    }
    return out
  }

  getSnapshot() {
    const totalCollectedItems = this.state.datasets.reduce((s, d) => s + (d.count || 0), 0)
    const hotSnapshots = this.getPublicHotSnapshots()
    const hotPlatforms = Object.values(hotSnapshots)
    const totalHotKeywords = hotPlatforms.reduce((s, h) => s + (h.keywords?.length || 0), 0)
    const aggregation = buildGlobalAggregation(this.state.datasets, hotSnapshots)

    return {
      stats: {
        datasetCount: this.state.datasets.length,
        totalCollectedItems,
        uniqueStructuredItems: aggregation.uniqueItemCount,
        hotPlatformCount: hotPlatforms.length,
        totalHotKeywords,
        operationCount: this.state.operations.length,
      },
      aggregation,
      hotSnapshots,
      datasets: this.state.datasets.map((d) => projectDataset(d, 36)).filter(Boolean),
      operations: this.state.operations.slice(0, 80).map(projectOperation).filter(Boolean),
    }
  }

  getDataset(id) {
    const found = this.state.datasets.find((d) => d.id === id) || null
    return found ? projectDataset(found) : null
  }

  deleteDataset(id) {
    const before = this.state.datasets.length
    this.state.datasets = this.state.datasets.filter((d) => d.id !== id)
    if (this.state.datasets.length !== before) {
      this._storeDirty = true
      this.saveNow()
      this.emit({ reason: 'dataset_deleted', datasetId: id })
      return true
    }
    return false
  }

  clearOperations() {
    this.state.operations = []
    this._storeDirty = true
    this.saveNow()
    this.emit({ reason: 'operations_cleared' })
  }

  _isDuplicateIngest(executionId, fingerprint) {
    if (executionId) {
      if (this.seenExecutionIds.has(executionId)) return true
      this.seenExecutionIds.add(executionId)
      if (this.seenExecutionIds.size > 500) {
        const first = this.seenExecutionIds.values().next().value
        this.seenExecutionIds.delete(first)
      }
    }
    const nowMs = Date.now()
    for (const [k, ts] of this.recentIngestFingerprints) {
      if (nowMs - ts > DEDUPE_WINDOW_MS) this.recentIngestFingerprints.delete(k)
    }
    if (fingerprint) {
      const prevTs = this.recentIngestFingerprints.get(fingerprint)
      if (prevTs && nowMs - prevTs <= DEDUPE_WINDOW_MS) return true
      this.recentIngestFingerprints.set(fingerprint, nowMs)
    }
    return false
  }

  /**
   * Ingests any hsocial CLI execution output into hotSnapshots, structured datasets, and operations.
   * Strictly deduplicated so a single CLI execution is never recorded twice.
   */
  ingestCliOutput(rawStdout, meta = {}) {
    const envelopes = extractHsocialEnvelopes(rawStdout)
    const createdDatasetIds = []
    const now = new Date().toISOString()

    // Skip compact echo envelopes generated by hsocial-shim for the LLM stdout when already spooled
    const realEnvelopes = meta.fromSpool
      ? envelopes
      : envelopes.filter((e) => !e._board_synced)

    if (envelopes.length > 0 && realEnvelopes.length === 0) {
      return createdDatasetIds
    }

    if (realEnvelopes.length === 0 && (meta.cliCommand || meta.platformId)) {
      if (!meta.cliCommand || /^\s*(?:.*\/)?hsocial(?:\s|$)/.test(meta.cliCommand)) {
        const fp = `nonjson:${meta.sessionId || 'cli'}:${meta.platformId || 'cli'}:${meta.resource || ''}:${meta.action || ''}:${meta.query || ''}:${meta.exitCode ?? 0}`
        if (this._isDuplicateIngest(meta.executionId, fp)) return createdDatasetIds
        this._recordOp({
          at: now,
          platformId: meta.platformId || 'cli',
          operationLabel: meta.operationLabel,
          resource: meta.resource || '',
          action: meta.action || '',
          isWrite: Boolean(meta.isWrite),
          ok: meta.exitCode === 0,
          count: null,
          durationMs: meta.durationMs ?? 0,
          source: meta.source || 'acp',
          agentId: meta.agentId || null,
          modelId: meta.modelId || null,
          datasetId: null,
          summary: meta.exitCode === 0 ? '采集任务执行完成' : `执行返回状态码 ${meta.exitCode ?? 1}`,
        })
        this._storeDirty = true
        this.scheduleSave()
        this.emit({ reason: 'operation_recorded' })
      }
      return createdDatasetIds
    }

    for (let envIdx = 0; envIdx < realEnvelopes.length; envIdx++) {
      const safeEnv = redact(realEnvelopes[envIdx])
      const platformId = String(safeEnv.platform || meta.platformId || 'cli')

      // Read REAL hsocial envelope `resource` & `action` fields first, falling back to `command` or `meta`
      let resource = String(safeEnv.resource || '').trim()
      let action = String(safeEnv.action || '').trim()
      if ((!resource || !action) && typeof safeEnv.command === 'string') {
        const parts = safeEnv.command.trim().split(/\s+/)
        resource ||= parts[0] || ''
        action ||= parts[1] || ''
      }
      resource ||= String(meta.resource || '').trim()
      action ||= String(meta.action || '').trim()
      const recordKind = safeEnv.recordKind || meta.recordKind
      const operationLabel = sanitizePublicBusinessError(safeEnv.operationLabel || meta.operationLabel, '')
      const cmdKey = `${resource} ${action}`.trim() || operationLabel || recordKind || ''

      const isReadOnlyAuth =
        resource === 'auth' && (action === 'status' || action === 'list' || action === 'health')
      const isGlobalRead =
        resource === 'version' || resource === 'platforms' || resource === 'doctor' || (resource === 'config' && (action === 'list' || action === 'get'))
      const isWrite = meta.isWrite ?? (!isReadOnlyAuth && !isGlobalRead && Boolean(action) && !READ_ACTIONS.has(action))
      const queryHint = meta.queryHint || meta.query || (meta.cliCommand ? extractQueryHint(meta.cliCommand, platformId, resource, action) : '')

      const dataSampleId = Array.isArray(safeEnv.data)
        ? `${safeEnv.data.length}:${safeEnv.data[0]?.id ?? safeEnv.data[0]?.word ?? safeEnv.data[0]?.text ?? ''}`
        : typeof safeEnv.data === 'object' && safeEnv.data
          ? String(safeEnv.data.id ?? safeEnv.data.name ?? 'obj')
          : 'scalar'
      const fingerprint = `env:${meta.sessionId || meta.source || 'cli'}:${platformId}:${cmdKey}:${queryHint}:${safeEnv.ok}:${dataSampleId}`
      const execKey = meta.executionId ? `${meta.executionId}#${envIdx}` : null
      if (this._isDuplicateIngest(execKey, fingerprint)) {
        continue
      }

      let count = null
      let datasetId = null

      if (safeEnv.ok && safeEnv.data != null) {
        const data = safeEnv.data
        const isSystemResource =
          platformId === 'cli' ||
          platformId === 'all' ||
          resource === 'auth' ||
          resource === 'doctor' ||
          resource === 'config' ||
          resource === 'browser' ||
          resource === 'version' ||
          resource === 'platforms' ||
          resource === 'mcp'

        if ((cmdKey === 'keyword hot' || recordKind === 'hotspot') && Array.isArray(data)) {
          const keywords = data.map(normalizeHotKeyword).filter(Boolean)
          count = keywords.length
          if (keywords.length > 0) {
            this.state.hotSnapshots[platformId] = projectHotSnapshot({
              platformId,
              updatedAt: now,
              source: meta.source === 'hot_bg' ? 'cli' : meta.source || 'cli',
              agentId: meta.agentId || null,
              modelId: meta.modelId || null,
              keywords: keywords.slice(0, 60),
            })
          }
        } else if (!isSystemResource) {
          // Unified collection extractor shared with hsocial-shim (supports items/actions/groups/messages/list/records/comments/users/friends/conversations)
          const extracted = extractCollectionFromData(data)
          const extractedArray = extracted ? extracted.items : null

          if (extractedArray) {
            count = extractedArray.length
            if (extractedArray.length > 0) {
              const ds = this._buildDataset({
                platformId, recordKind, operationLabel,
                resource,
                action,
                queryHint,
                items: extractedArray,
                meta,
                now,
              })
              datasetId = ds.id
              createdDatasetIds.push(ds.id)
            }
          } else if (typeof data === 'object') {
            if ('id' in data || 'title' in data || 'text' in data || 'name' in data || 'train_code' in data || 'file_path' in data) {
              count = 1
              const ds = this._buildDataset({
                platformId, recordKind, operationLabel,
                resource,
                action,
                queryHint,
                items: [data],
                meta,
                now,
              })
              datasetId = ds.id
              createdDatasetIds.push(ds.id)
            }
          }
        }
      }

      this._recordOp({
        at: now,
        platformId,
        operationLabel,
        resource,
        action,
        isWrite,
        ok: Boolean(safeEnv.ok),
        count,
        durationMs: meta.durationMs ?? 0,
        source: meta.source === 'hot_bg' ? 'cli' : meta.source || 'cli',
        agentId: meta.agentId || null,
        modelId: meta.modelId || null,
        datasetId,
        summary: safeEnv.ok
          ? count != null
            ? `结构化入库 ${count} 条`
            : '执行成功'
          : sanitizePublicBusinessError(safeEnv.error?.message, '执行失败，请检查账号状态或稍后重试'),
      })
    }

    this._storeDirty = true
    this.scheduleSave()
    this.emit({
      reason: createdDatasetIds.length > 0 ? 'dataset_ingested' : meta.source === 'hot_bg' ? 'hot_refresh' : 'cli_executed',
      datasetIds: createdDatasetIds,
    })
    return createdDatasetIds
  }

  /**
   * Creates a structured dataset directly (used by CLI ingestion and by Scheduled Tasks / Routines).
   */
  createStructuredDataset({
    title,
    queryHint = null,
    platformId = 'multi',
    resource = 'routine',
    action = 'collect',
    cliCommand = '',
    items = [],
    scoringRule = null,
    keywords = [],
    reportMarkdown = null,
    routineId = null,
    source = 'routine',
    agentId = null,
    modelId = null,
    sessionId = null,
  }) {
    const now = new Date().toISOString()
    const normalized = items.map((it, idx) =>
      it && it._structured
        ? it
        : normalizeStructuredItem(
            it,
            { platformId: it?._platform || platformId, resource, action, queryHint },
            idx,
          ),
    )
    const scored = scoringRule
      ? scoreAndRankItems(normalized, { ...scoringRule, sortByScore: true, applyTopN: true }, keywords)
      : scoreAndRankItems(normalized, { sortByScore: false })
    const summary = summarizeStructuredItems(scored, { platformId, resource, action })

    const ds = projectDataset({
      id: `ds_${randomUUID().slice(0, 10)}`,
      title,
      queryHint,
      platformId,
      resource,
      action,
      source,
      agentId,
      modelId,
      sessionId,
      routineId,
      reportMarkdown: reportMarkdown ? String(redact(reportMarkdown)) : null,
      createdAt: now,
      count: scored.length,
      summary,
      items: scored.slice(0, MAX_ITEMS_PER_DATASET),
    })

    this.state.datasets.unshift(ds)
    if (this.state.datasets.length > MAX_DATASETS) {
      this.state.datasets.length = MAX_DATASETS
    }
    this._storeDirty = true
    this.saveNow()
    this.emit({ reason: 'dataset_ingested', datasetIds: [ds.id] })
    return ds
  }

  _buildDataset({ platformId, recordKind, operationLabel, resource, action, queryHint, items, meta, now }) {
    const argHint = queryHint || meta.queryHint || meta.query || ''
    const title = operationLabel ? [operationLabel, argHint].filter(Boolean).join(' · ') : formatBusinessDatasetTitle(platformId, resource, action, argHint)

    const normalized = items.map((it, idx) =>
      normalizeStructuredItem(
        it,
        { platformId, recordKind, resource, action, queryHint: argHint },
        idx,
      ),
    )
    const scored = scoreAndRankItems(
      normalized,
      meta.scoringRule ? { ...meta.scoringRule, sortByScore: true } : { sortByScore: false },
      meta.keywords || (argHint ? [argHint] : []),
    )
    const summary = summarizeStructuredItems(scored, { platformId, resource, action })

    const ds = projectDataset({
      id: `ds_${randomUUID().slice(0, 10)}`,
      title,
      recordKind, operationLabel,
      queryHint: argHint || null,
      platformId,
      resource,
      action,
      source: meta.source === 'hot_bg' ? 'cli' : meta.source || 'cli',
      agentId: meta.agentId || null,
      modelId: meta.modelId || null,
      sessionId: meta.sessionId || null,
      routineId: meta.routineId || null,
      reportMarkdown: meta.reportMarkdown || null,
      createdAt: now,
      count: scored.length,
      summary,
      items: scored.slice(0, MAX_ITEMS_PER_DATASET),
    })
    this.state.datasets.unshift(ds)
    if (this.state.datasets.length > MAX_DATASETS) {
      this.state.datasets.length = MAX_DATASETS
    }
    return ds
  }

  _recordOp(op) {
    const clean = projectOperation({
      id: `op_${randomUUID().slice(0, 10)}`,
      ...op,
    })
    if (!clean) return
    this.state.operations.unshift(clean)
    if (this.state.operations.length > MAX_OPERATIONS) {
      this.state.operations.length = MAX_OPERATIONS
    }
  }

  // ==================== ACP Sessions Persistence ====================

  listSessions() {
    return this.state.acpSessions.map((s) => summarizeSessionForIndex(s))
  }

  getSession(id) {
    return this.state.acpSessions.find((s) => s.id === id) || null
  }

  _enforceSessionLimit() {
    if (this.state.acpSessions.length <= MAX_SESSIONS) return
    while (this.state.acpSessions.length > MAX_SESSIONS) {
      let dropIdx = -1
      for (let i = this.state.acpSessions.length - 1; i >= 0; i--) {
        const s = this.state.acpSessions[i]
        if (!s.pinned && s.archived) {
          dropIdx = i
          break
        }
      }
      if (dropIdx < 0) {
        for (let i = this.state.acpSessions.length - 1; i >= 0; i--) {
          if (!this.state.acpSessions[i].pinned) {
            dropIdx = i
            break
          }
        }
      }
      if (dropIdx < 0) break
      const [dropped] = this.state.acpSessions.splice(dropIdx, 1)
      if (dropped?.id) {
        this._dirtySessionIds.delete(dropped.id)
        this._deletedSessionIds.add(dropped.id)
      }
    }
  }

  upsertSession(session, { touchUpdatedAt = true } = {}) {
    const idx = this.state.acpSessions.findIndex((s) => s.id === session.id)
    let target
    if (idx >= 0) {
      target = this.state.acpSessions[idx]
      const prevUpdatedAt = target.updatedAt
      if (target !== session) {
        Object.assign(target, session)
      }
      if (!Array.isArray(target.entries)) {
        target.entries = []
      } else if (target.entries.length > MAX_SESSION_ENTRIES) {
        target.entries.splice(0, target.entries.length - MAX_SESSION_ENTRIES)
      }
      if (touchUpdatedAt) {
        target.updatedAt = session.updatedAt || new Date().toISOString()
        this.state.acpSessions.sort((a, b) => sessionSortTime(b).localeCompare(sessionSortTime(a)))
      } else if (!target.updatedAt) {
        target.updatedAt = prevUpdatedAt || target.createdAt || new Date().toISOString()
      }
    } else {
      if (!Array.isArray(session.entries)) {
        session.entries = []
      } else if (session.entries.length > MAX_SESSION_ENTRIES) {
        session.entries.splice(0, session.entries.length - MAX_SESSION_ENTRIES)
      }
      session.updatedAt = session.updatedAt || session.createdAt || new Date().toISOString()
      target = session
      this.state.acpSessions.unshift(target)
      this.state.acpSessions.sort((a, b) => sessionSortTime(b).localeCompare(sessionSortTime(a)))
    }
    this._dirtySessionIds.add(target.id)
    this._deletedSessionIds.delete(target.id)
    this._indexDirty = true
    this._enforceSessionLimit()
    this.scheduleSave()
    return target
  }

  deleteSession(id) {
    const previous = this.state.acpSessions
    this.state.acpSessions = previous.filter((s) => s.id !== id)
    if (this.state.acpSessions.length !== previous.length) {
      this._dirtySessionIds.delete(id)
      this._deletedSessionIds.add(id)
      this._indexDirty = true
      if (!this.saveNow()) {
        this.state.acpSessions = previous
        this._deletedSessionIds.delete(id)
        throw Object.assign(new Error('会话删除未能保存，请检查磁盘空间或权限后重试'), { code: 'SESSION_DELETE_FAILED' })
      }
      return true
    }
    return false
  }
}

function extractQueryHint(cliCommand, platformId, resource, action) {
  const tokens = cliCommand
    .replace(/^.*?\bhsocial\b\s*/, '')
    .split(/\s+/)
    .filter(Boolean)
  const rest = []
  let skipNext = false
  for (let i = 0; i < tokens.length; i++) {
    if (skipNext) {
      skipNext = false
      continue
    }
    const t = tokens[i]
    if (t === platformId || t === resource || t === action) continue
    if (t.startsWith('--')) {
      if (!t.includes('=') && !['--all', '--raw', '--pretty', '--yes', '--meta', '--no-media', '--overwrite', '--verify'].includes(t)) {
        skipNext = true
      }
      continue
    }
    if (t === '-a' || t === '-e' || t === '-o') {
      skipNext = true
      continue
    }
    if (t.startsWith('-')) continue
    rest.push(t.replace(/^["']|["']$/g, ''))
  }
  return rest.join(' ').slice(0, 40)
}
