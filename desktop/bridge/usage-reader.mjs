// 本地 Token 与用量直接统计器（零代理、只读解析本机全部智能体日志 + 实时台账）：
// - 直接扫描 Claude Code (~/.claude/projects/**/*.jsonl)、Codex (~/.codex/sessions/**/*.jsonl)、
//   Gemini CLI (~/.gemini/tmp/**/chats/session-*.json & ~/.gemini/sessions/**/*.jsonl)、
//   Kimi (~/.kimi/sessions/**/*.jsonl)、Qwen (~/.qwen/projects/**/*.jsonl)、
//   OpenCode (~/.local/share/opencode/storage/message/**/*.json)
//   以及工作台本地台账 (~/.hsocial/usage-ledger.jsonl，含 Antigravity 与全部 ACP 会话)；
// - 按文件 mtime + size 增量缓存，只提取数值字段（input/output/cache tokens、model、timestamp），
//   绝不读取或回传任何对话内容、密钥或凭证；
// - 汇总 1d / 7d / 30d 多维度切片、同比上一周期增量、全本机智能体分布、按模型明细、堆叠趋势与本地简析。
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const CACHE_TTL_MS = 15_000
const MAX_SCAN_FILES = 1500
const MAX_WALK_FILES = 20000
const MAX_FILE_BYTES = 24 * 1024 * 1024 // whole-file JSON cap; JSONL above this is streamed
const MAX_STREAM_BYTES = 2 * 1024 * 1024 * 1024 // long Codex sessions reach hundreds of MiB

function dayKey(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function emptyBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    requests: 0,
  }
}

function addToBucket(bucket, rec) {
  bucket.inputTokens += rec.inputTokens
  bucket.outputTokens += rec.outputTokens
  bucket.cacheReadTokens += rec.cacheReadTokens
  bucket.cacheWriteTokens += rec.cacheWriteTokens
  bucket.totalTokens += rec.totalTokens
  bucket.requests += rec.requests
}

function safeInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function safeProjectLabel(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean)
  const last = parts[parts.length - 1] || ''
  return last.replace(/^[-_.]+/, '').slice(0, 48)
}

function deriveClaudeProject(filePath) {
  const parent = basename(dirname(filePath))
  if (!parent || parent === 'projects') return ''
  const segs = parent.split(/[-_]+/).filter(Boolean)
  const generic = new Set(['users', 'home', 'documents', 'github', 'projects', 'code', 'workspace', 'dev', 'src', 'desktop'])
  for (let i = segs.length - 1; i >= 0; i--) {
    if (!generic.has(segs[i].toLowerCase())) return segs.slice(i).join('-').slice(0, 48)
  }
  return (segs[segs.length - 1] || parent).slice(0, 48)
}

function deriveFileMeta(filePath, sourceKind) {
  const stem = basename(filePath).replace(/\.(jsonl|json)$/i, '').slice(0, 64) || 'session'
  let project = ''
  if (sourceKind === 'claude') project = deriveClaudeProject(filePath)
  else if (sourceKind === 'gemini') {
    const parent = basename(dirname(filePath))
    project = parent === 'chats' ? basename(dirname(dirname(filePath))).slice(0, 32) : parent.slice(0, 32)
  } else if (sourceKind === 'qwen' || sourceKind === 'opencode') {
    project = basename(dirname(filePath)).slice(0, 32)
  }
  return { sessionKey: `${sourceKind}:${stem}`, project, sourceKind }
}

function rangeBounds(rangeKey, now) {
  const dayMs = 86_400_000
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const todayStartMs = startOfToday.getTime()
  if (rangeKey === '1d') return { startMs: todayStartMs, prevStartMs: todayStartMs - dayMs, prevEndMs: todayStartMs }
  if (rangeKey === '30d') {
    const startMs = todayStartMs - 29 * dayMs
    return { startMs, prevStartMs: startMs - 30 * dayMs, prevEndMs: startMs }
  }
  const startMs = todayStartMs - 6 * dayMs
  return { startMs, prevStartMs: startMs - 7 * dayMs, prevEndMs: startMs }
}

function parseTimestampMs(raw, fallbackMs) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackMs
}

/**
 * Keep the most recently modified files. `readdir` order is alphabetical, and
 * Codex stores sessions as YYYY/MM/DD, so a plain cap would drop today first.
 */
async function newestFiles(rootDir, opts = {}) {
  const limit = opts.maxFiles ?? MAX_SCAN_FILES
  const all = await collectFiles(rootDir, { ...opts, maxFiles: MAX_WALK_FILES })
  if (all.length <= limit) return all
  const withTime = await Promise.all(all.map(async (f) => {
    try { return { f, m: (await stat(f)).mtimeMs } } catch { return { f, m: 0 } }
  }))
  return withTime.sort((a, b) => b.m - a.m).slice(0, limit).map((x) => x.f)
}

async function collectFiles(rootDir, { maxDepth = 4, ext = '.jsonl', maxFiles = MAX_SCAN_FILES } = {}, out = []) {
  if (out.length >= maxFiles) return out
  let entries
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (out.length >= maxFiles) break
    const full = join(rootDir, e.name)
    if (e.isDirectory()) {
      if (maxDepth > 0 && !e.name.startsWith('.')) {
        await collectFiles(full, { maxDepth: maxDepth - 1, ext, maxFiles }, out)
      }
    } else if (e.isFile() && e.name.endsWith(ext)) {
      out.push(full)
    }
  }
  return out
}

function parseClaudeLine(obj, fallbackMs) {
  const msg = obj?.message
  const usage = msg?.usage || obj?.usage
  if (!usage || typeof usage !== 'object') return null
  const model = String(msg?.model || obj?.model || 'claude').trim()
  if (!model || model === '<synthetic>') return null
  const inputTokens = safeInt(usage.input_tokens)
  const outputTokens = safeInt(usage.output_tokens)
  const cacheReadTokens = safeInt(usage.cache_read_input_tokens)
  const cacheWriteTokens = safeInt(usage.cache_creation_input_tokens)
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  if (totalTokens === 0) return null
  return {
    agentId: 'claude-code',
    model,
    // One API response is logged once per content block and again in resumed/forked
    // session files; count it once across all files.
    ...(msg?.id ? { dedupeKey: `claude:${obj.requestId || ''}:${msg.id}` } : {}),
    ts: parseTimestampMs(obj.timestamp || msg?.timestamp, fallbackMs),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    requests: 1,
  }
}

/**
 * Codex rollout lines. Stateful per file:
 * - `turn_context` carries the model used by the following token counts;
 * - `token_count` events can repeat with unchanged totals, so only a growth of
 *   `total_token_usage` produces a record;
 * - Codex `input_tokens` already includes `cached_input_tokens`, so the cached
 *   part is split out instead of being counted twice.
 */
function parseCodexLine(obj, fallbackMs, state = {}) {
  const payload = obj?.payload || obj
  if (obj?.type === 'turn_context' || payload?.type === 'turn_context') {
    if (typeof payload?.model === 'string' && payload.model.trim()) state.model = payload.model.trim()
    if (typeof payload?.cwd === 'string' && !state.project) state.project = safeProjectLabel(payload.cwd)
    return null
  }
  if (obj?.type === 'session_meta') {
    if (typeof payload?.model === 'string') state.model = payload.model
    if (typeof payload?.cwd === 'string') state.project = safeProjectLabel(payload.cwd)
    return null
  }
  const info = payload?.info
  let usage = null
  if (payload?.type === 'token_count' && info && typeof info === 'object') {
    const total = info.total_token_usage
    if (total && typeof total === 'object') {
      const t = safeInt(total.total_tokens) || safeInt(total.input_tokens) + safeInt(total.output_tokens)
      if (t <= (state.lastTotal || 0)) return null
      const prev = state.prevTotal
      state.lastTotal = t
      state.prevTotal = total
      usage = info.last_token_usage && typeof info.last_token_usage === 'object'
        ? info.last_token_usage
        : prev
          ? {
              input_tokens: safeInt(total.input_tokens) - safeInt(prev.input_tokens),
              cached_input_tokens: safeInt(total.cached_input_tokens) - safeInt(prev.cached_input_tokens),
              output_tokens: safeInt(total.output_tokens) - safeInt(prev.output_tokens),
            }
          : total
    } else {
      usage = info.last_token_usage
    }
  } else if (obj?.type === 'turn.completed' && obj.usage) {
    usage = obj.usage // `codex exec --json` output
  }
  if (!usage || typeof usage !== 'object') return null
  const rawInput = safeInt(usage.input_tokens ?? usage.prompt_tokens)
  const cacheReadTokens = Math.min(rawInput, safeInt(usage.cached_input_tokens))
  const inputTokens = rawInput - cacheReadTokens
  const outputTokens = safeInt(usage.output_tokens ?? usage.completion_tokens)
  const totalTokens = inputTokens + cacheReadTokens + outputTokens
  if (totalTokens === 0) return null
  const model = String(state.model || payload?.model || obj?.model || 'codex').trim()
  return {
    agentId: 'codex',
    model,
    ...(state.project ? { project: state.project } : {}),
    ts: parseTimestampMs(obj?.timestamp || payload?.timestamp, fallbackMs),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    totalTokens,
    requests: 1,
  }
}

function parseGenericJsonlLine(defaultAgentId) {
  return (obj, fallbackMs) => {
    const msg = obj?.message || obj?.payload || obj
    const usage = msg?.usage || msg?.tokens || obj?.usage || obj?.usageMetadata || msg?.usageMetadata
    if (!usage || typeof usage !== 'object') return null
    const inputTokens = safeInt(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount ?? usage.input)
    const outputTokens = safeInt(
      usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount ?? usage.output,
    )
    const cacheReadTokens = safeInt(
      usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? usage.cachedContentTokenCount ?? usage.cached,
    )
    const cacheWriteTokens = safeInt(usage.cache_creation_input_tokens ?? usage.cacheWrite)
    const totalTokens =
      safeInt(usage.total_tokens ?? usage.totalTokenCount ?? usage.total) ||
      inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    if (totalTokens === 0) return null
    const model = String(msg?.model || obj?.model || obj?.modelID || defaultAgentId).trim() || defaultAgentId
    return {
      agentId: defaultAgentId,
      model,
      ts: parseTimestampMs(obj?.timestamp || msg?.timestamp || obj?.time?.created, fallbackMs),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      requests: 1,
    }
  }
}

function parseGeminiSessionJson(rawObj, fallbackMs) {
  const out = []
  const messages = Array.isArray(rawObj?.messages) ? rawObj.messages : Array.isArray(rawObj) ? rawObj : []
  for (const m of messages) {
    const t = m?.tokens || m?.usage || m?.usageMetadata
    if (!t || typeof t !== 'object') continue
    const inputTokens = safeInt(t.input ?? t.inputTokens ?? t.promptTokenCount)
    const outputTokens = safeInt(t.output ?? t.outputTokens ?? t.candidatesTokenCount) + safeInt(t.thoughts)
    const cacheReadTokens = safeInt(t.cached ?? t.cachedContentTokenCount)
    const cacheWriteTokens = 0
    const totalTokens = safeInt(t.total ?? t.totalTokenCount) || inputTokens + outputTokens + cacheReadTokens
    if (totalTokens === 0) continue
    out.push({
      agentId: 'gemini',
      model: String(m?.model || rawObj?.model || 'gemini').trim() || 'gemini',
      ts: parseTimestampMs(m?.timestamp || rawObj?.lastUpdated || rawObj?.startTime, fallbackMs),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      requests: 1,
    })
  }
  return out
}

function parseOpenCodeMessageJson(rawObj, fallbackMs) {
  if (!rawObj || typeof rawObj !== 'object') return []
  const t = rawObj?.tokens
  if (!t || typeof t !== 'object') return []
  const inputTokens = safeInt(t.input)
  const outputTokens = safeInt(t.output) + safeInt(t.reasoning)
  const cacheReadTokens = safeInt(t.cache?.read)
  const cacheWriteTokens = safeInt(t.cache?.write)
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  if (totalTokens === 0) return []
  return [
    {
      agentId: 'opencode',
      model: String(rawObj.modelID || rawObj.model || 'opencode').trim() || 'opencode',
      ts: parseTimestampMs(rawObj.time?.completed || rawObj.time?.created, fallbackMs),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      requests: 1,
    },
  ]
}

function parseLedgerLine(obj, fallbackMs) {
  if (!obj || typeof obj !== 'object') return null
  const inputTokens = safeInt(obj.inputTokens)
  const outputTokens = safeInt(obj.outputTokens)
  const cacheReadTokens = safeInt(obj.cacheReadTokens)
  const cacheWriteTokens = safeInt(obj.cacheWriteTokens)
  const totalTokens = safeInt(obj.totalTokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  if (totalTokens === 0) return null
  const ts = parseTimestampMs(obj.ts || obj.timestamp, fallbackMs)
  const agentId = String(obj.agentId || 'agent').trim() || 'agent'
  const model = String(obj.model || obj.agentId || 'unknown').trim() || 'unknown'
  const project = safeProjectLabel(obj.project)
  const sid = typeof obj.sessionId === 'string' && obj.sessionId.trim() ? `ledger:${obj.sessionId.trim().slice(0, 48)}` : `ledger:${dayKey(ts)}:${agentId}:${model}`
  return {
    agentId,
    model,
    sessionKey: sid,
    ...(project ? { project } : {}),
    sourceKind: 'ledger',
    ts,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    requests: Math.max(1, safeInt(obj.requests) || 1),
    ...(obj.estimated === true ? { estimated: true } : {}),
  }
}

function compactTok(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

function buildInsights(rangeKey, bucket, prevBucket, byAgent, byModel, series) {
  const insights = []
  const label = rangeKey === '1d' ? '今日' : rangeKey === '7d' ? '近 7 天' : '近 30 天'
  const enLabel = rangeKey === '1d' ? 'Today' : rangeKey === '7d' ? 'Last 7d' : 'Last 30d'

  if (bucket.totalTokens === 0) {
    return [
      {
        kind: 'info',
        title: `${label}尚无本地用量记录`,
        enTitle: `No local usage recorded for ${enLabel}`,
        detail: '在本机任一 AI 代理或工作台发起对话后，系统将自动聚合所有智能体 Token 与缓存命中分析。',
        enDetail: 'Start a session with any local agent to see multi-agent token and cache analytics.',
      },
    ]
  }

  // 1. Cache efficiency insight
  const denom = bucket.inputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens
  const cachePct = denom > 0 ? Math.round((bucket.cacheReadTokens / denom) * 1000) / 10 : 0
  if (bucket.cacheReadTokens > 0) {
    insights.push({
      kind: cachePct >= 45 ? 'success' : 'tip',
      title: `Prompt 缓存命中率 ${cachePct}%`,
      enTitle: `Prompt cache hit rate ${cachePct}%`,
      detail: `${label}累计命中缓存 ${compactTok(bucket.cacheReadTokens)} tokens，${
        cachePct >= 45 ? '上下文复用效率很高，有效节省重复输入开销。' : '建议在同一会话内连续追问或使用 /compact 提升复用率。'
      }`,
      enDetail: `Saved ${compactTok(bucket.cacheReadTokens)} tokens via cache reads in ${enLabel}.`,
    })
  }

  // 2. Dominant agent & diversity insight
  if (byAgent.length > 0) {
    const top1 = byAgent[0]
    const share1 = Math.round((top1.totalTokens / bucket.totalTokens) * 100)
    const top2 = byAgent[1]
    const share2 = top2 ? Math.round((top2.totalTokens / bucket.totalTokens) * 100) : 0
    insights.push({
      kind: 'info',
      title: `主力引擎：${top1.agentId}（${share1}%）`,
      enTitle: `Primary agent: ${top1.agentId} (${share1}%)`,
      detail: top2
        ? `${label}共活跃 ${byAgent.length} 个本机 Agent，${top1.agentId} (${share1}%) 与 ${top2.agentId} (${share2}%) 承担了主要推理负载。`
        : `${label}全部 ${bucket.requests} 次请求集中在 ${top1.agentId}；可按任务难度搭配轻量模型分流。`,
      enDetail: top2
        ? `${byAgent.length} local agents active; ${top1.agentId} (${share1}%) & ${top2.agentId} (${share2}%) lead usage.`
        : `All ${bucket.requests} requests ran on ${top1.agentId}.`,
    })
  }

  // 3. Peak window / period comparison insight
  const peak = [...series].sort((a, b) => b.totalTokens - a.totalTokens)[0]
  if (peak && peak.totalTokens > 0) {
    const deltaPct =
      prevBucket.totalTokens > 0
        ? Math.round(((bucket.totalTokens - prevBucket.totalTokens) / prevBucket.totalTokens) * 100)
        : null
    const deltaText =
      deltaPct === null
        ? '上一周期无基线数据'
        : deltaPct >= 0
          ? `较上一周期增长 +${deltaPct}%`
          : `较上一周期下降 ${deltaPct}%`
    const avgPerReq = bucket.requests > 0 ? Math.round(bucket.totalTokens / bucket.requests) : 0
    insights.push({
      kind: avgPerReq > 40_000 ? 'tip' : 'info',
      title: `峰值窗口 ${peak.label} · 单次均值 ${compactTok(avgPerReq)}`,
      enTitle: `Peak ${peak.label} · Avg ${compactTok(avgPerReq)}/req`,
      detail: `${peak.label} 消耗最高（${compactTok(peak.totalTokens)}），${deltaText}。${
        avgPerReq > 40_000
          ? '单次平均上下文偏大，长会话建议适时 /compact 保持响应速度。'
          : '单次平均上下文处于健康区间。'
      }`,
      enDetail: `Highest bucket at ${peak.label} (${compactTok(peak.totalTokens)}), avg ${compactTok(avgPerReq)} tokens/req.`,
    })
  }

  // 4. Top model highlight if space
  if (byModel.length > 0 && insights.length < 3) {
    const tm = byModel[0]
    insights.push({
      kind: 'info',
      title: `最高频模型：${tm.model}`,
      enTitle: `Top model: ${tm.model}`,
      detail: `消耗 ${compactTok(tm.totalTokens)} tokens（${tm.requests} 次请求），输入/输出比约 ${
        tm.outputTokens > 0 ? `${(tm.inputTokens / Math.max(1, tm.outputTokens)).toFixed(1)}:1` : '—'
      }。`,
      enDetail: `${compactTok(tm.totalTokens)} tokens across ${tm.requests} requests.`,
    })
  }

  return insights.slice(0, 3)
}

function buildRangeSnapshot(rangeKey, records, now) {
  const dayMs = 86_400_000
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const todayStartMs = startOfToday.getTime()
  const { startMs, prevStartMs, prevEndMs } = rangeBounds(rangeKey, now)

  const bucket = emptyBucket()
  const previousBucket = emptyBucket()
  const agentMap = new Map()
  const modelMap = new Map()
  const sessionIds = new Set()

  // Build contiguous series buckets
  const series = []
  if (rangeKey === '1d') {
    for (let h = 0; h < 24; h += 3) {
      const bStart = todayStartMs + h * 3_600_000
      series.push({
        key: `${String(h).padStart(2, '0')}:00`,
        label: `${String(h).padStart(2, '0')}h`,
        startMs: bStart,
        endMs: bStart + 3 * 3_600_000,
        ...emptyBucket(),
        byAgent: {},
      })
    }
  } else if (rangeKey === '7d') {
    for (let i = 6; i >= 0; i--) {
      const bStart = todayStartMs - i * dayMs
      const dk = dayKey(bStart)
      series.push({
        key: dk,
        label: i === 0 ? '今日' : dk.slice(5),
        startMs: bStart,
        endMs: bStart + dayMs,
        ...emptyBucket(),
        byAgent: {},
      })
    }
  } else {
    // 30d -> 10 x 3-day buckets for clean visual density while covering all 30 days
    for (let g = 0; g < 10; g++) {
      const bStart = startMs + g * 3 * dayMs
      const bEnd = bStart + 3 * dayMs
      const dk = dayKey(bStart)
      series.push({
        key: dk,
        label: dk.slice(5),
        startMs: bStart,
        endMs: bEnd,
        ...emptyBucket(),
        byAgent: {},
      })
    }
  }

  for (const rec of records) {
    if (rec.ts >= prevStartMs && rec.ts < prevEndMs) {
      addToBucket(previousBucket, rec)
      continue
    }
    if (rec.ts < startMs || rec.ts > now + 60_000) continue

    addToBucket(bucket, rec)
    if (rec.sessionKey) sessionIds.add(`${rec.agentId}:${rec.sessionKey}`)

    let aBucket = agentMap.get(rec.agentId)
    if (!aBucket) {
      aBucket = { agentId: rec.agentId, ...emptyBucket(), estimatedTokens: 0 }
      agentMap.set(rec.agentId, aBucket)
    }
    addToBucket(aBucket, rec)
    if (rec.estimated) aBucket.estimatedTokens += rec.totalTokens

    const mKey = `${rec.agentId}:${rec.model}`
    let mBucket = modelMap.get(mKey)
    if (!mBucket) {
      mBucket = { agentId: rec.agentId, model: rec.model, ...emptyBucket() }
      modelMap.set(mKey, mBucket)
    }
    addToBucket(mBucket, rec)

    for (const slot of series) {
      if (rec.ts >= slot.startMs && rec.ts < slot.endMs) {
        addToBucket(slot, rec)
        slot.byAgent[rec.agentId] = (slot.byAgent[rec.agentId] || 0) + rec.totalTokens
        break
      }
    }
  }

  const byAgent = [...agentMap.values()].sort((a, b) => b.totalTokens - a.totalTokens)
  const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 100)
  const cleanSeries = series.map(({ startMs: _s, endMs: _e, ...rest }) => rest)
  const insights = buildInsights(rangeKey, bucket, previousBucket, byAgent, byModel, cleanSeries)

  return {
    range: rangeKey,
    bucket,
    previousBucket,
    byAgent,
    byModel,
    series: cleanSeries,
    insights,
    sessionCount: sessionIds.size,
  }
}

export class UsageReader {
  constructor({
    homeDir = homedir(),
    ledgerFile = null,
    claudeDir = null,
    codexDir = null,
    geminiDir = null,
    kimiDir = null,
    qwenDir = null,
    opencodeDir = null,
  } = {}) {
    this.homeDir = homeDir
    this.claudeDir = claudeDir || join(homeDir, '.claude', 'projects')
    this.codexDir = codexDir || join(homeDir, '.codex', 'sessions')
    this.geminiTmpDir = geminiDir || join(homeDir, '.gemini', 'tmp')
    this.geminiSessionsDir = join(homeDir, '.gemini', 'sessions')
    this.kimiDir = kimiDir || join(homeDir, '.kimi', 'sessions')
    this.kimiCodeDir = join(homeDir, '.kimi-code', 'sessions')
    this.qwenDir = qwenDir || join(homeDir, '.qwen', 'projects')
    this.opencodeDir = opencodeDir || join(homeDir, '.local', 'share', 'opencode', 'storage', 'message')
    this.ledgerFile = ledgerFile || join(homeDir, '.hsocial', 'usage-ledger.jsonl')
    /** filePath -> { mtimeMs, size, records } */
    this.fileCache = new Map()
    this.lastSummary = null
    this.lastRecords = []
    this.lastSummaryAt = 0
  }

  /** 将 ACP 等外部智能体实时上报的 Token 用量追加到本地 0600 只读统计台账。 */
  async recordEvent({ agentId, model = '', inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, estimated = false, sessionId = '', project = '' }) {
    const rec = {
      ts: Date.now(),
      agentId: String(agentId || 'agent').slice(0, 48),
      model: String(model || agentId || 'unknown').slice(0, 80),
      inputTokens: safeInt(inputTokens),
      outputTokens: safeInt(outputTokens),
      cacheReadTokens: safeInt(cacheReadTokens),
      cacheWriteTokens: safeInt(cacheWriteTokens),
      ...(estimated ? { estimated: true } : {}),
      ...(sessionId ? { sessionId: String(sessionId).slice(0, 48) } : {}),
      ...(project ? { project: safeProjectLabel(project) } : {}),
    }
    const total = rec.inputTokens + rec.outputTokens + rec.cacheReadTokens + rec.cacheWriteTokens
    if (total <= 0) return false
    try {
      await mkdir(dirname(this.ledgerFile), { recursive: true, mode: 0o700 })
      await appendFile(this.ledgerFile, `${JSON.stringify({ ...rec, totalTokens: total })}\n`, { encoding: 'utf8', mode: 0o600 })
      this.lastSummaryAt = 0
      return true
    } catch {
      return false
    }
  }

  async _parseJsonlCached(filePath, parserFn, sourceKind = 'log') {
    let st
    try {
      st = await stat(filePath)
    } catch {
      this.fileCache.delete(filePath)
      return []
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_STREAM_BYTES) return []
    const cached = this.fileCache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.records
    }
    const meta = deriveFileMeta(filePath, sourceKind)
    const records = []
    const seenRequestIds = new Set()
    const state = {}
    const handle = (line) => {
      const trimmed = line.trim()
      if (!trimmed || trimmed[0] !== '{') return
      let obj
      try {
        obj = JSON.parse(trimmed)
      } catch {
        return
      }
      const dedupeId = obj?.message?.id && obj?.requestId ? `${obj.requestId}:${obj.message.id}` : null
      if (dedupeId) {
        if (seenRequestIds.has(dedupeId)) return
        seenRequestIds.add(dedupeId)
      }
      const parsed = parserFn(obj, st.mtimeMs, state)
      if (parsed) {
        records.push({
          ...parsed,
          sessionKey: parsed.sessionKey || meta.sessionKey,
          project: parsed.project || meta.project,
          sourceKind: parsed.sourceKind || meta.sourceKind,
        })
      }
    }
    try {
      if (st.size <= MAX_FILE_BYTES) {
        for (const line of (await readFile(filePath, 'utf8')).split('\n')) handle(line)
      } else {
        const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
        for await (const line of lines) handle(line)
      }
    } catch {
      return []
    }
    this.fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, records })
    return records
  }

  async _parseWholeJsonCached(filePath, parserFn, sourceKind = 'log') {
    let st
    try {
      st = await stat(filePath)
    } catch {
      this.fileCache.delete(filePath)
      return []
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) return []
    const cached = this.fileCache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.records
    }
    let raw = ''
    try {
      raw = await readFile(filePath, 'utf8')
    } catch {
      return []
    }
    const meta = deriveFileMeta(filePath, sourceKind)
    let records = []
    try {
      const obj = JSON.parse(raw)
      records = (parserFn(obj, st.mtimeMs) || []).map((parsed) => ({
        ...parsed,
        sessionKey: parsed.sessionKey || meta.sessionKey,
        project: parsed.project || meta.project,
        sourceKind: parsed.sourceKind || meta.sourceKind,
      }))
    } catch {
      records = []
    }
    this.fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, records })
    return records
  }

  async getSummary({ forceRefresh = false } = {}) {
    const now = Date.now()
    if (!forceRefresh && this.lastSummary && now - this.lastSummaryAt < CACHE_TTL_MS) {
      return this.lastSummary
    }

    const [
      claudeFiles,
      codexFiles,
      geminiJsonFiles,
      geminiJsonlFiles,
      kimiFiles,
      kimiCodeFiles,
      qwenFiles,
      opencodeFiles,
    ] = await Promise.all([
      newestFiles(this.claudeDir, { maxDepth: 4, ext: '.jsonl' }),
      newestFiles(this.codexDir, { maxDepth: 4, ext: '.jsonl' }),
      newestFiles(this.geminiTmpDir, { maxDepth: 4, ext: '.json', maxFiles: 300 }),
      newestFiles(this.geminiSessionsDir, { maxDepth: 4, ext: '.jsonl', maxFiles: 200 }),
      newestFiles(this.kimiDir, { maxDepth: 4, ext: '.jsonl', maxFiles: 200 }),
      newestFiles(this.kimiCodeDir, { maxDepth: 5, ext: '.jsonl', maxFiles: 200 }),
      newestFiles(this.qwenDir, { maxDepth: 4, ext: '.jsonl', maxFiles: 200 }),
      newestFiles(this.opencodeDir, { maxDepth: 4, ext: '.json', maxFiles: 400 }),
    ])

    const allRecords = []
    const pushAll = (recs) => {
      for (const r of recs) allRecords.push(r)
    }

    for (const f of claudeFiles) pushAll(await this._parseJsonlCached(f, parseClaudeLine, 'claude'))
    for (const f of codexFiles) pushAll(await this._parseJsonlCached(f, parseCodexLine, 'codex'))
    for (const f of geminiJsonFiles) {
      if (f.includes('/chats/') || f.includes('session')) {
        pushAll(await this._parseWholeJsonCached(f, parseGeminiSessionJson, 'gemini'))
      }
    }
    const geminiParser = parseGenericJsonlLine('gemini')
    for (const f of geminiJsonlFiles) pushAll(await this._parseJsonlCached(f, geminiParser, 'gemini'))
    const kimiParser = parseGenericJsonlLine('kimi')
    for (const f of kimiFiles) pushAll(await this._parseJsonlCached(f, kimiParser, 'kimi'))
    for (const f of kimiCodeFiles) pushAll(await this._parseJsonlCached(f, kimiParser, 'kimi'))
    const qwenParser = parseGenericJsonlLine('qwen')
    for (const f of qwenFiles) pushAll(await this._parseJsonlCached(f, qwenParser, 'qwen'))
    for (const f of opencodeFiles) pushAll(await this._parseWholeJsonCached(f, parseOpenCodeMessageJson, 'opencode'))

    const ledgerRecs = await this._parseJsonlCached(this.ledgerFile, parseLedgerLine, 'ledger')
    pushAll(ledgerRecs)
    // Same API response seen in several files (resume/fork): keep the first.
    const seenKeys = new Set()
    const unique = allRecords.filter((r) => {
      if (!r.dedupeKey) return true
      if (seenKeys.has(r.dedupeKey)) return false
      seenKeys.add(r.dedupeKey)
      return true
    })
    allRecords.length = 0
    for (const r of unique) allRecords.push(r)

    const todayStr = dayKey(now)
    const sevenDaysAgo = now - 7 * 86_400_000
    const thirtyDaysAgo = now - 30 * 86_400_000

    const today = emptyBucket()
    const last7d = emptyBucket()
    const last30d = emptyBucket()
    const allTime = emptyBucket()
    const agentMap = new Map()
    const modelMap = new Map()
    const dailyMap = new Map()
    const daily30Map = new Map()
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, totalTokens: 0, requests: 0 }))

    for (let i = 13; i >= 0; i--) {
      const k = dayKey(now - i * 86_400_000)
      dailyMap.set(k, { day: k, ...emptyBucket(), byAgent: {} })
    }
    for (let i = 29; i >= 0; i--) {
      const k = dayKey(now - i * 86_400_000)
      daily30Map.set(k, { day: k, ...emptyBucket(), byAgent: {} })
    }

    for (const rec of allRecords) {
      addToBucket(allTime, rec)
      const dKey = dayKey(rec.ts)
      if (dKey === todayStr) addToBucket(today, rec)
      if (rec.ts >= sevenDaysAgo) addToBucket(last7d, rec)
      if (rec.ts >= thirtyDaysAgo) {
        addToBucket(last30d, rec)
        const hr = new Date(rec.ts).getHours()
        if (hr >= 0 && hr < 24) {
          hourly[hr].totalTokens += rec.totalTokens
          hourly[hr].requests += rec.requests
        }
      }
      if (dailyMap.has(dKey)) {
        const dayEntry = dailyMap.get(dKey)
        addToBucket(dayEntry, rec)
        dayEntry.byAgent[rec.agentId] = (dayEntry.byAgent[rec.agentId] || 0) + rec.totalTokens
      }
      if (daily30Map.has(dKey)) {
        const dayEntry = daily30Map.get(dKey)
        addToBucket(dayEntry, rec)
        dayEntry.byAgent[rec.agentId] = (dayEntry.byAgent[rec.agentId] || 0) + rec.totalTokens
      }

      let aBucket = agentMap.get(rec.agentId)
      if (!aBucket) {
        aBucket = { agentId: rec.agentId, ...emptyBucket(), estimatedTokens: 0 }
        agentMap.set(rec.agentId, aBucket)
      }
      addToBucket(aBucket, rec)
      if (rec.estimated) aBucket.estimatedTokens += rec.totalTokens

      const mKey = `${rec.agentId}:${rec.model}`
      let mBucket = modelMap.get(mKey)
      if (!mBucket) {
        mBucket = { agentId: rec.agentId, model: rec.model, ...emptyBucket() }
        modelMap.set(mKey, mBucket)
      }
      addToBucket(mBucket, rec)
    }

    const ranges = {
      '1d': buildRangeSnapshot('1d', allRecords, now),
      '7d': buildRangeSnapshot('7d', allRecords, now),
      '30d': buildRangeSnapshot('30d', allRecords, now),
    }

    const summary = {
      today,
      last7d,
      last30d,
      allTime,
      byAgent: [...agentMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      byModel: [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 24),
      daily: [...dailyMap.values()],
      daily30: [...daily30Map.values()],
      hourly,
      ranges,
      sources: {
        claudeFiles: claudeFiles.length,
        codexFiles: codexFiles.length,
        geminiFiles: geminiJsonFiles.length + geminiJsonlFiles.length,
        kimiFiles: kimiFiles.length + kimiCodeFiles.length,
        qwenFiles: qwenFiles.length,
        opencodeFiles: opencodeFiles.length,
        ledgerRecords: ledgerRecs.length,
      },
      scannedAt: new Date(now).toISOString(),
    }
    this.lastSummary = summary
    this.lastRecords = allRecords
    this.lastSummaryAt = now
    return summary
  }

  /**
   * Paginated, server-filtered session usage ledger built from the in-memory
   * incremental scan cache. Never returns conversation contents or full paths.
   */
  async getSessions({
    range = '7d',
    agentId = '',
    day = '',
    query = '',
    sortBy = 'lastTs',
    sortDir = 'desc',
    page = 1,
    pageSize = 20,
    forceRefresh = false,
  } = {}) {
    const rangeKey = range === '1d' || range === '30d' ? range : '7d'
    const summary = await this.getSummary({ forceRefresh })
    const now = Date.parse(summary.scannedAt) || Date.now()
    const { startMs } = rangeBounds(rangeKey, now)
    const wantAgent = String(agentId || '').trim()
    const wantDay = String(day || '').trim()
    const wantHourBucket = /^\d{2}:00$/.test(wantDay) ? Number(wantDay.slice(0, 2)) : null
    const wantQuery = String(query || '').trim().toLowerCase()

    const bySession = new Map()
    for (const rec of this.lastRecords) {
      if (rec.ts < startMs || rec.ts > now + 60_000) continue
      if (wantAgent && rec.agentId !== wantAgent) continue
      const dKey = dayKey(rec.ts)
      if (wantDay) {
        if (wantHourBucket !== null) {
          const h = new Date(rec.ts).getHours()
          if (h < wantHourBucket || h >= wantHourBucket + 3) continue
        } else if (dKey !== wantDay) {
          continue
        }
      }

      const key = `${rec.agentId}:${rec.sessionKey || dKey}`
      let entry = bySession.get(key)
      if (!entry) {
        entry = {
          id: key,
          agentId: rec.agentId,
          project: rec.project || '',
          sourceKind: rec.sourceKind || 'log',
          firstTs: rec.ts,
          lastTs: rec.ts,
          day: dKey,
          modelTotals: new Map(),
          ...emptyBucket(),
        }
        bySession.set(key, entry)
      }
      addToBucket(entry, rec)
      if (rec.ts < entry.firstTs) entry.firstTs = rec.ts
      if (rec.ts >= entry.lastTs) {
        entry.lastTs = rec.ts
        entry.day = dKey
      }
      if (!entry.project && rec.project) entry.project = rec.project
      entry.modelTotals.set(rec.model, (entry.modelTotals.get(rec.model) || 0) + rec.totalTokens)
    }

    let list = []
    for (const entry of bySession.values()) {
      const sortedModels = [...entry.modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m)
      const model = sortedModels[0] || entry.agentId
      const models = sortedModels.slice(0, 4)
      const cacheDenom = entry.inputTokens + entry.cacheWriteTokens + entry.cacheReadTokens
      const cacheHitRate = cacheDenom > 0 ? Math.round((entry.cacheReadTokens / cacheDenom) * 1000) / 10 : 0
      const item = {
        sessionKey: entry.id,
        agentId: entry.agentId,
        model,
        models,
        project: entry.project,
        sourceKind: entry.sourceKind,
        startedAt: new Date(entry.firstTs).toISOString(),
        lastAt: new Date(entry.lastTs).toISOString(),
        _lastTs: entry.lastTs,
        day: entry.day,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        totalTokens: entry.totalTokens,
        requests: entry.requests,
        cacheHitRate,
      }
      if (wantQuery) {
        const hay = `${item.agentId} ${item.model} ${item.models.join(' ')} ${item.project} ${item.day} ${item.sourceKind}`.toLowerCase()
        if (!hay.includes(wantQuery)) continue
      }
      list.push(item)
    }

    const SORT_MAP = {
      lastAt: '_lastTs',
      lastTs: '_lastTs',
      totalTokens: 'totalTokens',
      requests: 'requests',
      inputTokens: 'inputTokens',
      outputTokens: 'outputTokens',
      cacheReadTokens: 'cacheReadTokens',
      cacheWriteTokens: 'cacheWriteTokens',
      cacheHitRate: 'cacheHitRate',
    }
    const key = SORT_MAP[sortBy] || '_lastTs'
    const dir = sortDir === 'asc' ? 1 : -1
    list.sort((a, b) => ((a[key] - b[key]) * dir) || (b._lastTs - a._lastTs))

    const size = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 20)))
    const total = list.length
    const totalPages = Math.max(1, Math.ceil(total / size))
    const safePage = Math.max(1, Math.min(totalPages, Math.floor(Number(page) || 1)))
    const offset = (safePage - 1) * size

    return {
      items: list.slice(offset, offset + size).map(({ _lastTs, ...row }) => row),
      total,
      page: safePage,
      pageSize: size,
      totalPages,
      scannedAt: summary.scannedAt,
    }
  }
}
