// Agent-reported telemetry. Everything here comes from what the agent itself
// returns over its protocol (ACP, Codex app-server / exec JSON, Claude Code
// stream-json). Nothing is estimated: a field the agent did not report stays
// absent so the UI can tell "real" from "unknown".

const MAX_TOKENS = 1e10

function tok(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < MAX_TOKENS ? Math.round(n) : undefined
}

function ms(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 864e5 * 7 ? Math.round(value) : undefined
}

function compact(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) out[k] = v
  return out
}

function cleanCost(cost) {
  if (!cost || typeof cost !== 'object') return undefined
  const amount = typeof cost.amount === 'number' && Number.isFinite(cost.amount) && cost.amount >= 0 ? cost.amount : undefined
  if (amount === undefined) return undefined
  const currency = typeof cost.currency === 'string' && /^[A-Z]{3}$/.test(cost.currency) ? cost.currency : 'USD'
  return { amount: Math.round(amount * 1e6) / 1e6, currency }
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : ''
}

/** Per-turn token counts as reported by the agent. */
export function sanitizeTurnUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = compact({
    inputTokens: tok(raw.inputTokens),
    outputTokens: tok(raw.outputTokens),
    cachedTokens: tok(raw.cachedTokens),
    reasoningTokens: tok(raw.reasoningTokens),
    totalTokens: tok(raw.totalTokens),
    durationMs: ms(raw.durationMs),
    genMs: ms(raw.genMs),
    apiMs: ms(raw.apiMs),
    ttftMs: ms(raw.ttftMs),
    cost: cleanCost(raw.cost),
  })
  if (out.outputTokens !== undefined) {
    const window = out.apiMs || out.genMs
    if (window && window >= 250 && out.outputTokens > 0) out.tokPerSec = Math.round((out.outputTokens / window) * 10000) / 10
  }
  return Object.keys(out).length ? out : null
}

/** Session-level usage: current context occupancy and running totals. */
export function sanitizeSessionUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const contextUsed = tok(raw.contextUsed)
  const contextSize = tok(raw.contextSize)
  const out = compact({
    source: ['acp', 'codex', 'claude'].includes(raw.source) ? raw.source : undefined,
    contextUsed,
    contextSize: contextSize && contextSize > 0 ? contextSize : undefined,
    totalInputTokens: tok(raw.totalInputTokens),
    totalOutputTokens: tok(raw.totalOutputTokens),
    totalCachedTokens: tok(raw.totalCachedTokens),
    cost: cleanCost(raw.cost),
    lastTurn: sanitizeTurnUsage(raw.lastTurn) ?? undefined,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined,
  })
  return Object.keys(out).length > (out.updatedAt ? 1 : 0) ? out : null
}

const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed'])

function normalizePlanStatus(rawStatus, completedFlag) {
  if (typeof rawStatus === 'string') {
    const s = rawStatus.trim().toLowerCase().replace(/[\s-]+/g, '_')
    if (s === 'completed' || s === 'done' || s === 'complete' || s === 'finished' || s === 'skipped') return 'completed'
    if (s === 'in_progress' || s === 'inprogress' || s === 'running' || s === 'active' || s === 'working') return 'in_progress'
    if (s === 'pending' || s === 'todo' || s === 'queued' || s === 'not_started') return 'pending'
  }
  if (completedFlag === true) return 'completed'
  return 'pending'
}

/** The agent's own step list (ACP `plan`, Codex `turn/plan/updated`, exec `todo_list`, tool calls). */
export function sanitizePlan(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return null
  const entries = raw.entries
    .slice(0, 50)
    .map((e) => {
      const status = PLAN_STATUS.has(e?.status) ? e.status : normalizePlanStatus(e?.status, e?.completed)
      return {
        content: cleanText(e?.content, 300),
        status,
        ...(e?.priority === 'high' || e?.priority === 'low' ? { priority: e.priority } : {}),
      }
    })
    .filter((e) => e.content)
  if (!entries.length) return null
  const explanation = cleanText(raw.explanation, 600)
  return {
    entries,
    ...(explanation ? { explanation } : {}),
    ...(typeof raw.updatedAt === 'number' ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId.slice(0, 64) } : {}),
  }
}

// ---------------------------------------------------------------- parsers --

/** ACP `session/update` with sessionUpdate === 'usage_update'. */
export function usageFromAcpUpdate(update) {
  if (!update || typeof update !== 'object') return null
  return compact({ contextUsed: tok(update.used), contextSize: tok(update.size), cost: cleanCost(update.cost) })
}

/** ACP PromptResponse (`usage` is an unstable field some agents already send). */
export function turnUsageFromAcpPromptResponse(res) {
  const u = res && typeof res === 'object' ? res.usage : null
  if (!u || typeof u !== 'object') return null
  return compact({
    inputTokens: tok(u.inputTokens),
    outputTokens: tok(u.outputTokens),
    cachedTokens: tok(u.cachedReadTokens),
    reasoningTokens: tok(u.thoughtTokens),
    totalTokens: tok(u.totalTokens),
  })
}

/** ACP `plan` session update. */
export function planFromAcp(update) {
  if (!update || !Array.isArray(update.entries)) return null
  return { entries: update.entries.map((e) => ({ content: e?.content, status: e?.status, priority: e?.priority })) }
}

/** Codex app-server `thread/tokenUsage/updated` params. */
export function usageFromCodexTokenUsage(params) {
  const tu = params?.tokenUsage
  if (!tu || typeof tu !== 'object') return null
  const last = tu.last || {}
  const total = tu.total || {}
  // Codex counts the whole prompt (incl. cached) as input of the latest request,
  // which is what currently occupies the window.
  const used = tok(last.totalTokens) ?? (tok(last.inputTokens) !== undefined ? (tok(last.inputTokens) || 0) + (tok(last.outputTokens) || 0) : undefined)
  return {
    session: compact({
      contextUsed: used,
      contextSize: tok(tu.modelContextWindow),
      totalInputTokens: tok(total.inputTokens),
      totalOutputTokens: tok(total.outputTokens),
      totalCachedTokens: tok(total.cachedInputTokens),
    }),
    turn: compact({
      inputTokens: tok(last.inputTokens),
      outputTokens: tok(last.outputTokens),
      cachedTokens: tok(last.cachedInputTokens),
      reasoningTokens: tok(last.reasoningOutputTokens),
      totalTokens: tok(last.totalTokens),
    }),
  }
}

/** Codex app-server `turn/plan/updated` params. */
export function planFromCodex(params) {
  if (!params || !Array.isArray(params.plan)) return null
  const map = { inProgress: 'in_progress', in_progress: 'in_progress', completed: 'completed', pending: 'pending' }
  return {
    explanation: params.explanation,
    entries: params.plan.map((p) => ({ content: p?.step, status: map[p?.status] || 'pending' })),
  }
}

/** Codex exec JSON `todo_list` item. */
export function planFromCodexTodo(item) {
  if (!item || !Array.isArray(item.items)) return null
  return { entries: item.items.map((t) => ({ content: t?.text, status: t?.completed ? 'completed' : 'pending' })) }
}

const PLAN_TOOL_RE = /(?:^|[\s:/._-])(todowrite|todo_write|write_todos|update_steps|update_plan|plan_write|set_plan|set_steps)$/i

/**
 * Extracts a structured plan from common agent step/todo tool calls
 * (Claude Code `TodoWrite`, Gemini/Antigravity `update_steps` / `write_todos`, Codex `update_plan`).
 */
export function planFromToolInput(toolName, rawInput) {
  let input = rawInput
  if (typeof input === 'string') {
    try { input = JSON.parse(input) } catch { return null }
  }
  if (!input || typeof input !== 'object') return null

  const name = String(toolName || '').trim()
  const rawList = Array.isArray(input.steps)
    ? input.steps
    : Array.isArray(input.todos)
      ? input.todos
      : Array.isArray(input.plan)
        ? input.plan
        : null

  if (!rawList || rawList.length === 0) return null
  // Require either a known plan tool name OR items that clearly carry step/status fields.
  const looksLikePlan = PLAN_TOOL_RE.test(name) || rawList.every(
    (item) => item && typeof item === 'object' && (
      typeof item.status === 'string' || typeof item.completed === 'boolean' || typeof item.done === 'boolean'
    ) && Boolean(item.content || item.title || item.step || item.text || item.subject),
  )
  if (!looksLikePlan) return null

  const entries = rawList
    .map((item) => {
      if (typeof item === 'string') return item.trim() ? { content: item, status: 'pending' } : null
      if (!item || typeof item !== 'object') return null
      const content = item.content ?? item.title ?? item.step ?? item.text ?? item.subject ?? item.activeForm
      if (typeof content !== 'string' || !content.trim()) return null
      return {
        content,
        status: normalizePlanStatus(item.status, item.completed ?? item.done),
        ...(item.priority === 'high' || item.priority === 'low' ? { priority: item.priority } : {}),
      }
    })
    .filter(Boolean)

  if (!entries.length) return null
  return {
    ...(typeof input.explanation === 'string' && input.explanation.trim() ? { explanation: input.explanation } : {}),
    entries,
  }
}

/** Codex exec JSON `turn.completed` event. */
export function turnUsageFromCodexExec(ev) {
  const u = ev?.usage
  if (!u || typeof u !== 'object') return null
  return compact({
    inputTokens: tok(u.input_tokens),
    outputTokens: tok(u.output_tokens),
    cachedTokens: tok(u.cached_input_tokens),
    reasoningTokens: tok(u.reasoning_output_tokens),
  })
}

function claudeContext(u) {
  if (!u || typeof u !== 'object') return undefined
  const parts = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens].map(tok)
  if (parts.every((p) => p === undefined)) return undefined
  return parts.reduce((a, b) => a + (b || 0), 0)
}

/** Claude Code stream-json `assistant` event: per-request usage = current window. */
export function usageFromClaudeAssistant(ev) {
  const used = claudeContext(ev?.message?.usage)
  return used === undefined ? null : { contextUsed: used }
}

/** Claude Code stream-json `result` event. */
export function usageFromClaudeResult(ev) {
  if (!ev || typeof ev !== 'object') return null
  const u = ev.usage || {}
  let contextSize
  if (ev.modelUsage && typeof ev.modelUsage === 'object') {
    for (const m of Object.values(ev.modelUsage)) {
      const w = tok(m?.contextWindow)
      if (w && (!contextSize || w > contextSize)) contextSize = w
    }
  }
  const cached = (tok(u.cache_read_input_tokens) || 0) + (tok(u.cache_creation_input_tokens) || 0)
  const input = tok(u.input_tokens)
  return {
    session: compact({
      contextSize,
      cost: typeof ev.total_cost_usd === 'number' ? cleanCost({ amount: ev.total_cost_usd, currency: 'USD' }) : undefined,
    }),
    turn: compact({
      inputTokens: input !== undefined ? input + cached : undefined,
      outputTokens: tok(u.output_tokens),
      cachedTokens: cached || undefined,
      apiMs: ms(ev.duration_api_ms),
      cost: typeof ev.total_cost_usd === 'number' ? cleanCost({ amount: ev.total_cost_usd, currency: 'USD' }) : undefined,
    }),
  }
}
