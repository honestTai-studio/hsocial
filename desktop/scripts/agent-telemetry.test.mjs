import assert from 'node:assert/strict'
import test from 'node:test'
import {
  planFromAcp, planFromCodex, planFromCodexTodo, sanitizePlan, sanitizeSessionUsage, sanitizeTurnUsage,
  turnUsageFromAcpPromptResponse, turnUsageFromCodexExec, usageFromAcpUpdate, usageFromClaudeAssistant,
  usageFromClaudeResult, usageFromCodexTokenUsage,
} from '../bridge/agent-telemetry.mjs'

test('ACP usage_update, PromptResponse.usage and plan map to agent-reported fields', () => {
  assert.deepEqual(usageFromAcpUpdate({ sessionUpdate: 'usage_update', used: 53000, size: 200000, cost: { amount: 0.045, currency: 'USD' } }),
    { contextUsed: 53000, contextSize: 200000, cost: { amount: 0.045, currency: 'USD' } })
  assert.deepEqual(turnUsageFromAcpPromptResponse({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, thoughtTokens: 2, totalTokens: 15 } }),
    { inputTokens: 10, outputTokens: 5, cachedTokens: 3, reasoningTokens: 2, totalTokens: 15 })
  assert.equal(turnUsageFromAcpPromptResponse({ stopReason: 'end_turn' }), null)
  const plan = sanitizePlan(planFromAcp({ entries: [{ content: 'Read code', status: 'completed', priority: 'high' }, { content: 'Fix', status: 'in_progress' }, { content: '', status: 'pending' }] }))
  assert.deepEqual(plan.entries, [{ content: 'Read code', status: 'completed', priority: 'high' }, { content: 'Fix', status: 'in_progress' }])
})

test('Codex app-server tokenUsage / plan and exec usage / todo_list', () => {
  const u = usageFromCodexTokenUsage({ tokenUsage: {
    total: { inputTokens: 900, cachedInputTokens: 400, outputTokens: 90, reasoningOutputTokens: 20, totalTokens: 990 },
    last: { inputTokens: 300, cachedInputTokens: 200, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 330 },
    modelContextWindow: 272000,
  } })
  assert.deepEqual(u.session, { contextUsed: 330, contextSize: 272000, totalInputTokens: 900, totalOutputTokens: 90, totalCachedTokens: 400 })
  assert.deepEqual(u.turn, { inputTokens: 300, outputTokens: 30, cachedTokens: 200, reasoningTokens: 5, totalTokens: 330 })
  assert.deepEqual(sanitizePlan(planFromCodex({ explanation: 'why', plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'inProgress' }] })).entries,
    [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }])
  assert.deepEqual(turnUsageFromCodexExec({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 2, output_tokens: 1 } }),
    { inputTokens: 5, outputTokens: 1, cachedTokens: 2 })
  assert.deepEqual(sanitizePlan(planFromCodexTodo({ type: 'todo_list', items: [{ text: 'x', completed: true }, { text: 'y', completed: false }] })).entries,
    [{ content: 'x', status: 'completed' }, { content: 'y', status: 'pending' }])
})

test('Claude Code stream-json result and per-request context', () => {
  assert.deepEqual(usageFromClaudeAssistant({ message: { usage: { input_tokens: 3, cache_read_input_tokens: 40000, cache_creation_input_tokens: 500, output_tokens: 200 } } }), { contextUsed: 40703 })
  const r = usageFromClaudeResult({
    type: 'result', subtype: 'success', duration_api_ms: 8000, total_cost_usd: 0.1234,
    usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90, output_tokens: 800 },
    modelUsage: { 'claude-opus': { contextWindow: 200000 }, 'claude-haiku': { contextWindow: 200000 } },
  })
  assert.deepEqual(r.session, { contextSize: 200000, cost: { amount: 0.1234, currency: 'USD' } })
  assert.equal(r.turn.inputTokens, 1100)
  assert.equal(r.turn.outputTokens, 800)
  assert.equal(r.turn.apiMs, 8000)
  assert.equal(sanitizeTurnUsage({ ...r.turn }).tokPerSec, 100)
})

test('sanitizers drop junk and never invent a speed', () => {
  assert.equal(sanitizeTurnUsage({ outputTokens: -5, durationMs: 'x' }), null)
  assert.equal(sanitizeTurnUsage({ durationMs: 5000 }).tokPerSec, undefined)
  assert.equal(sanitizeTurnUsage({ outputTokens: 500, genMs: 100 }).tokPerSec, undefined) // window too short
  assert.equal(sanitizeSessionUsage({ updatedAt: 1 }), null)
  assert.deepEqual(sanitizeSessionUsage({ source: 'evil', contextUsed: 5, contextSize: 0 }), { contextUsed: 5 })
  assert.equal(sanitizePlan({ entries: [{ content: '\u0007  ', status: 'x' }] }), null)
})
