import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/session-telemetry.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'esm',
})
const {
  computeSessionTelemetry,
  estimateTokens,
  formatCompactTokens,
  formatDurationCompact,
  inferContextWindow,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

test('Token estimation and compact formatting handle mixed CJK and code text cleanly', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('   '), 0)
  assert.ok(estimateTokens('优化桌面端工作台交互与实时速率展示') >= 10)
  assert.ok(estimateTokens('function computeSessionTelemetry(session) { return 42 }') >= 10)
  assert.equal(formatCompactTokens(0), '0')
  assert.equal(formatCompactTokens(842), '842')
  assert.equal(formatCompactTokens(1540), '1.54K')
  assert.equal(formatCompactTokens(28600), '28.6K')
  assert.equal(formatCompactTokens(1_420_000), '1.42M')
  assert.equal(formatDurationCompact(450), '450ms')
  assert.equal(formatDurationCompact(14600), '14.6s')
  assert.equal(formatDurationCompact(75000), '1m 15s')
  assert.equal(inferContextWindow('gemini-neon'), 1_000_000)
  assert.equal(inferContextWindow('claude-sonnet-4.6'), 200_000)
  assert.equal(inferContextWindow('gpt-5.3-codex'), 272_000)
  assert.equal(inferContextWindow('unknown-model'), 128_000)
})

test('computeSessionTelemetry calculates live speed, TTFT, per-entry metrics and context percentage', () => {
  const baseTime = 1_700_000_000_000
  const session = {
    id: 'sess-1',
    title: 'Telemetry test',
    agentId: 'antigravity',
    modelId: 'claude-sonnet-4.6',
    effort: 'high',
    permissionMode: 'confirm_writes',
    createdAt: new Date(baseTime).toISOString(),
    updatedAt: new Date(baseTime + 10_000).toISOString(),
    entries: [
      {
        id: 'u1',
        kind: 'user',
        text: '帮我检查一下工作区实时 Token 输出速度展示逻辑',
        at: new Date(baseTime).toISOString(),
      },
      {
        id: 'a1',
        kind: 'assistant',
        text: '已完成检查，下面是详细的实时 Token 速率与上下文占用实现方案。'.repeat(12),
        at: new Date(baseTime + 1_200).toISOString(),
        startedAt: baseTime + 1_200,
        durationMs: 4_000,
        streaming: false,
      },
      {
        id: 'u2',
        kind: 'user',
        text: '继续输出第二部分代码',
        at: new Date(baseTime + 10_000).toISOString(),
      },
      {
        id: 'a2',
        kind: 'assistant',
        text: 'const rate = tokens / seconds; // streaming chunk '.repeat(8),
        at: new Date(baseTime + 11_100).toISOString(),
        startedAt: baseTime + 11_100,
        streaming: true,
      },
    ],
  }

  const snap = computeSessionTelemetry(session, true, baseTime + 13_100)
  assert.ok(snap)
  assert.equal(snap.turnCount, 2)
  // No agent report: model-name fallback window and estimated occupancy, flagged as such.
  assert.equal(snap.contextWindow, 200_000)
  assert.equal(snap.contextReported, false)
  assert.ok(snap.totalTokens > 200)
  assert.ok(snap.live?.active)
  assert.equal(snap.live?.ttftMs, 1100)
  assert.equal(snap.live?.elapsedMs, 3100)
  // Speed is never invented from text length.
  assert.equal(snap.live?.tokPerSec, null)
  assert.equal(snap.avgTokPerSec, null)
  assert.equal(snap.byEntryId.get('a1')?.tokPerSec, null)
  assert.equal(snap.byEntryId.get('a1')?.reported, false)
  assert.equal(snap.byEntryId.get('a1')?.durationMs, 4_000)
})

test('computeSessionTelemetry shows exactly what the agent reported', () => {
  const t0 = 1_700_000_000_000
  const session = {
    id: 's', title: 't', agentId: 'codex', modelId: 'gpt-x', effort: null, permissionMode: 'full',
    createdAt: new Date(t0).toISOString(), updatedAt: new Date(t0).toISOString(),
    usage: { source: 'codex', contextUsed: 54_000, contextSize: 400_000, totalInputTokens: 90_000, totalOutputTokens: 6_000, cost: { amount: 0.42, currency: 'USD' } },
    entries: [
      { id: 'u', kind: 'user', text: 'hi', at: new Date(t0).toISOString() },
      {
        id: 'a', kind: 'assistant', text: 'done', at: new Date(t0 + 1000).toISOString(), startedAt: t0 + 1000, streaming: false,
        turnUsage: { inputTokens: 50_000, outputTokens: 1_200, cachedTokens: 30_000, durationMs: 20_000, genMs: 12_000, tokPerSec: 100 },
      },
    ],
  }
  const snap = computeSessionTelemetry(session, false, t0 + 9_999_999)
  assert.equal(snap.contextReported, true)
  assert.equal(snap.totalTokens, 54_000)
  assert.equal(snap.contextWindow, 400_000)
  assert.equal(snap.contextPct, 14)
  assert.equal(snap.tokensReported, true)
  assert.equal(snap.inputTokens, 90_000)
  assert.equal(snap.outputTokens, 6_000)
  assert.deepEqual(snap.cost, { amount: 0.42, currency: 'USD' })
  const m = snap.byEntryId.get('a')
  assert.equal(m.reported, true)
  assert.equal(m.tokens, 1_200)
  assert.equal(m.tokPerSec, 100)
  assert.equal(m.durationMs, 20_000)
  assert.equal(snap.avgTokPerSec, 100)
})

test('finished reply without recorded duration is not timed against the wall clock', () => {
  const t0 = 1_700_000_000_000
  const session = {
    id: 's', title: 't', agentId: 'codex', modelId: '', effort: null, permissionMode: 'full',
    createdAt: new Date(t0).toISOString(), updatedAt: new Date(t0).toISOString(),
    entries: [
      { id: 'u', kind: 'user', text: 'hi', at: new Date(t0).toISOString() },
      { id: 'a', kind: 'assistant', text: 'old reply', at: new Date(t0).toISOString(), startedAt: t0, streaming: false },
    ],
  }
  // Ten hours later the old reply must not read "600m".
  const snap = computeSessionTelemetry(session, false, t0 + 36_000_000)
  assert.equal(snap.byEntryId.get('a')?.durationMs, 0)
})
