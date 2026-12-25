import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { AcpHost, buildSessionContextHandoff, sanitizeSessionForClient } from '../bridge/acp-host.mjs'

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

test('computeSessionTelemetry isolates post-compaction window and builds 6-category breakdown including Skills & MCP', () => {
  const t0 = 1_700_000_000_000
  const session = {
    id: 'acp_ctx1',
    title: 'Breakdown test',
    agentId: 'claude-code',
    modelId: 'claude-opus-4',
    effort: 'high',
    fastMode: true,
    fastModeState: 'on',
    remoteSessionId: 'cli-sess-123',
    permissionMode: 'full',
    createdAt: new Date(t0).toISOString(),
    updatedAt: new Date(t0 + 5000).toISOString(),
    usage: { source: 'acp', contextUsed: 60_000, contextSize: 200_000, totalInputTokens: 80_000, totalOutputTokens: 4_000 },
    contextMeta: {
      preambleTokens: 2500,
      instructionsTokens: 600,
      memoryCount: 2,
      memoryTokens: 400,
      skills: { totalCount: 5, indexTokens: 1200, names: ['hsocial', 'chrome-devtools'] },
      mcps: [
        { name: 'workbench_agents', toolCount: 16, schemaTokens: 3040 },
        { name: 'hsocial-chrome', toolCount: 22, schemaTokens: 4070 },
      ],
    },
    entries: [
      // Pre-compaction history (must stay excluded from active turnCount)
      { id: 'old_u', kind: 'user', text: '旧问题 '.repeat(500), at: new Date(t0).toISOString() },
      { id: 'old_a', kind: 'assistant', text: '旧回复 '.repeat(500), at: new Date(t0 + 500).toISOString(), streaming: false },
      {
        id: 'cmp_1',
        kind: 'compaction',
        summary: '压缩摘要：保留旧目标与结论',
        compactedCount: 2,
        compactedTurns: 1,
        tokensBefore: 120_000,
        tokensAfter: 8_000,
        previousRemoteSessionId: 'old-cli-id-999',
        at: new Date(t0 + 1000).toISOString(),
      },
      // Active window after compaction
      { id: 'u_new', kind: 'user', text: '帮我分析上下文构成', at: new Date(t0 + 2000).toISOString() },
      {
        id: 't_skill',
        kind: 'tool',
        toolCallId: 'tc_skill',
        title: 'read_file .agents/skills/hsocial/SKILL.md',
        command: 'read_file /repo/.agents/skills/hsocial/SKILL.md',
        output: '技能正文内容 '.repeat(200),
        status: 'done',
        at: new Date(t0 + 2500).toISOString(),
      },
      {
        id: 't_code',
        kind: 'tool',
        toolCallId: 'tc_code',
        title: 'read_file desktop/src/App.tsx',
        command: 'read_file desktop/src/App.tsx',
        output: 'const x = 1;\n'.repeat(300),
        status: 'done',
        at: new Date(t0 + 3000).toISOString(),
      },
      { id: 'a_new', kind: 'assistant', text: '分析完成', at: new Date(t0 + 4000).toISOString(), streaming: false },
    ],
  }

  const snap = computeSessionTelemetry(session, false, t0 + 5000)
  assert.equal(snap.turnCount, 1)
  assert.equal(snap.compactedEntriesCount, 2)
  const byId = Object.fromEntries(snap.breakdown.map((c) => [c.id, c]))
  assert.equal(byId.rules.tokens, 3500)
  assert.ok(byId.skills.tokens > 1200)
  assert.ok(byId.skills.items.some((i) => i.label.includes('hsocial')))
  assert.equal(byId.mcp.tokens, 7110)
  assert.ok(byId.messages.tokens > 0)
  assert.ok(byId.tools.tokens > 0)
  assert.ok(byId.cli.tokens > 0)
  // Breakdown categories sum cleanly to the agent-reported contextUsed
  const sum = snap.breakdown.reduce((acc, c) => acc + c.tokens, 0)
  assert.equal(sum, 60_000)
})

test('compactSession preserves full archived history, resets CLI context, and handoff starts from compaction boundary', () => {
  const sessions = new Map()
  const store = {
    getSession: (id) => sessions.get(id) || null,
    upsertSession: (s) => sessions.set(s.id, s),
  }
  const host = new AcpHost({
    store,
    emitEvent: () => {},
  })
  host.workbenchManager = {
    instructions: '总是用中文回复',
    skills: [{ name: 'hsocial', description: '统一社媒 CLI', enabled: true, path: '/Users/secret/private/SKILL.md' }],
    customPlugins: [],
    isPluginEnabled: () => false,
  }

  const s = host.createSession({ title: 'Compact test', agentId: 'claude-code', modelId: 'claude-opus-4', fastMode: true })
  s.remoteSessionId = 'cli-uuid-before'
  s.lastRemoteAgentId = 'claude-code'
  s.usage = { source: 'acp', contextUsed: 95_000, contextSize: 200_000 }
  for (let i = 1; i <= 4; i++) {
    s.entries.push({ id: `u_${i}`, kind: 'user', text: `第 ${i} 轮需求：执行步骤 ${i}`, at: new Date().toISOString() })
    s.entries.push({ id: `a_${i}`, kind: 'assistant', text: `第 ${i} 轮完成结论`, at: new Date().toISOString() })
  }

  const res = host.compactSession(s.id)
  assert.equal(res.compacted, true)
  assert.equal(res.removedCount, 4)
  // All 8 original entries + 1 compaction boundary entry are preserved (zero history lost!)
  assert.equal(res.session.entries.length, 9)
  const cmp = res.session.entries[4]
  assert.equal(cmp.kind, 'compaction')
  assert.equal(cmp.previousRemoteSessionId, 'cli-uuid-before')
  assert.equal(cmp.tokensBefore, 95_000)
  assert.equal(res.session.remoteSessionId, null)
  assert.equal(res.session.usage, undefined)

  // Model handoff includes compaction summary + post-boundary turns, NEVER the pre-compaction raw turn 1
  const handoff = buildSessionContextHandoff(res.session.entries, null)
  assert.match(handoff, /已压缩前序上下文摘要/)
  assert.match(handoff, /第 3 轮需求/)
  assert.ok(!handoff.includes('[历史用户输入]:\n第 1 轮需求'))

  // Client enrichment exposes dual IDs, fastMode, and path-free contextMeta
  s.remoteSessionId = 'cli-uuid-after'
  const clean = host.enrichSessionForClient(s)
  assert.equal(clean.remoteSessionId, 'cli-uuid-after')
  assert.equal(clean.fastMode, true)
  assert.equal(clean.contextMeta.skills.totalCount, 1)
  assert.ok(!JSON.stringify(clean).includes('/Users/secret/private'))
  assert.equal(sanitizeSessionForClient(s).entries[4].kind, 'compaction')
})
