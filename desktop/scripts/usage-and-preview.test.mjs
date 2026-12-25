import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyPreviewExtension, listPreviewableFiles, parsePptxBuffer, readPreviewFilePayload } from '../bridge/file-preview.mjs'
import { UsageReader } from '../bridge/usage-reader.mjs'
import { OAuthQuotaReader } from '../bridge/oauth-quota-reader.mjs'

/** Minimal valid STORE-mode ZIP builder for testing PPTX extraction with zero extra deps. */
function buildStoredZip(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8) // method = STORE
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    localParts.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 10) // method = STORE
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)

    offset += local.length + dataBuf.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

test('Registered project exports: isolate names, refuse links and return original slides only on request', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-exports-'))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = dir
  t.after(() => {
    if (previous == null) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const projects = ['one', 'two'].map((name) => ({ id: `prj_${name}`, path: join(dir, name), name }))
  const deck = buildStoredZip([{ name: 'ppt/slides/slide1.xml', content: '<a:p><a:r><a:t>Brief</a:t></a:r></a:p>' }])
  for (const p of projects) {
    mkdirSync(join(p.path, 'exports'), { recursive: true })
    writeFileSync(join(p.path, 'exports', 'brief.pptx'), p.name === 'one' ? deck : 'another file')
    writeFileSync(join(p.path, 'internal.md'), 'internal')
  }
  if (process.platform !== 'win32') {
    symlinkSync(projects[1].path, join(projects[0].path, 'exports', 'link'))
    symlinkSync(projects[0].path, join(dir, 'linked'))
    projects.push({ id: 'prj_linked', path: join(dir, 'linked'), name: 'linked' })
  }
  assert.equal((await listPreviewableFiles({ projects })).length, 2)
  const first = 'project-exports/prj_one/brief.pptx'
  assert.equal((await readPreviewFilePayload(first, { projects })).slides[0].title, 'Brief')
  const original = await readPreviewFilePayload(first, { projects, original: true })
  assert.deepEqual(Buffer.from(original.base64, 'base64'), deck)
  await assert.rejects(readPreviewFilePayload('brief.pptx', { projects }))
  await assert.rejects(readPreviewFilePayload(first, { projects: projects.slice(1) }))
  await assert.rejects(readPreviewFilePayload('project-exports/prj_one/../internal.md', { projects }))
})

test('UsageReader: parses Claude, Codex & local 0600 ledger logs directly without proxy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-usage-'))
  try {
    const claudeDir = join(dir, 'claude')
    const codexDir = join(dir, 'codex')
    const ledgerFile = join(dir, 'hsocial', 'usage-ledger.jsonl')
    mkdirSync(join(claudeDir, 'proj1'), { recursive: true })
    mkdirSync(join(codexDir, '2026'), { recursive: true })

    const nowIso = new Date().toISOString()
    // Includes 1 synthetic row (skipped), 1 duplicate streaming chunk (deduped), and 1 real row
    writeFileSync(
      join(claudeDir, 'proj1', 'session.jsonl'),
      [
        JSON.stringify({ timestamp: nowIso, message: { model: '<synthetic>', usage: { input_tokens: 999, output_tokens: 999 } } }),
        JSON.stringify({ requestId: 'r1', timestamp: nowIso, message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 500 } } }),
        JSON.stringify({ requestId: 'r1', timestamp: nowIso, message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 500 } } }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(codexDir, '2026', 'rollout.jsonl'),
      JSON.stringify({
        timestamp: nowIso,
        payload: {
          type: 'token_count',
          model: 'gpt-5.4',
          info: { last_token_usage: { input_tokens: 2000, output_tokens: 400, cached_input_tokens: 300 } },
        },
      }) + '\n',
      'utf8',
    )

    const reader = new UsageReader({ homeDir: dir, claudeDir, codexDir, ledgerFile })
    const recorded = await reader.recordEvent({
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      inputTokens: 800,
      outputTokens: 200,
    })
    assert.equal(recorded, true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(ledgerFile).mode & 0o777, 0o600)
    }

    const summary = await reader.getSummary({ forceRefresh: true })
    // Codex input_tokens (2000) already contains cached_input_tokens (300):
    // 1000 (claude) + 1700 (codex fresh) + 800 (ledger)
    assert.equal(summary.today.inputTokens, 3500)
    assert.equal(summary.today.outputTokens, 850)
    assert.equal(summary.today.cacheReadTokens, 800)
    // claude 1750 + codex 2400 + ledger 1000
    assert.equal(summary.today.totalTokens, 5150)
    assert.equal(summary.today.requests, 3)
    assert.equal(summary.byAgent.length, 3)
    assert.equal(summary.daily.length, 14)
    assert.equal(summary.sources.claudeFiles, 1)
    assert.equal(summary.sources.codexFiles, 1)
    assert.equal(summary.sources.ledgerRecords, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FilePreview: parses PPTX slides + speaker notes and classifies video extensions', async () => {
  assert.equal(classifyPreviewExtension('demo.pptx')?.kind, 'pptx')
  assert.equal(classifyPreviewExtension('clip.mp4')?.kind, 'video')
  assert.equal(classifyPreviewExtension('recording.webm')?.kind, 'video')
  assert.equal(classifyPreviewExtension('screen.mov')?.kind, 'video')

  const pptxBuf = buildStoredZip([
    {
      name: 'ppt/slides/slide2.xml',
      content: '<p:sld><a:p><a:r><a:t>Second Slide</a:t></a:r></a:p><a:p><a:r><a:t>Point B &amp; C</a:t></a:r></a:p></p:sld>',
    },
    {
      name: 'ppt/slides/slide1.xml',
      content: '<p:sld><a:p><a:r><a:t>Q1 Roadmap</a:t></a:r></a:p><a:p><a:r><a:t>Clean hsocial Core</a:t></a:r></a:p></p:sld>',
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      content: '<p:notes><a:p><a:r><a:t>Highlight open plugin architecture</a:t></a:r></a:p></p:notes>',
    },
  ])

  const parsed = await parsePptxBuffer(pptxBuf)
  assert.equal(parsed.totalSlides, 2)
  assert.equal(parsed.slides[0].index, 1)
  assert.equal(parsed.slides[0].title, 'Q1 Roadmap')
  assert.deepEqual(parsed.slides[0].bullets, ['Clean hsocial Core'])
  assert.equal(parsed.slides[0].notes, 'Highlight open plugin architecture')
  assert.equal(parsed.slides[1].index, 2)
  assert.equal(parsed.slides[1].title, 'Second Slide')
  assert.deepEqual(parsed.slides[1].bullets, ['Point B & C'])
})

test('UsageReader v0.7: scans all local agents (Gemini/OpenCode/Kimi/Ledger) with 1d/7d/30d slices & insights', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-usage-v07-'))
  try {
    const geminiDir = join(dir, 'gemini')
    const kimiDir = join(dir, 'kimi')
    const opencodeDir = join(dir, 'opencode')
    const ledgerFile = join(dir, 'hsocial', 'usage-ledger.jsonl')
    mkdirSync(join(geminiDir, 'p1', 'chats'), { recursive: true })
    mkdirSync(kimiDir, { recursive: true })
    mkdirSync(join(opencodeDir, 'ses1'), { recursive: true })

    const now = Date.now()
    const threeDaysAgo = new Date(now - 3 * 86_400_000).toISOString()
    const twentyDaysAgo = new Date(now - 20 * 86_400_000).toISOString()

    writeFileSync(
      join(geminiDir, 'p1', 'chats', 'session-001.json'),
      JSON.stringify({
        messages: [
          {
            timestamp: new Date(now).toISOString(),
            model: 'gemini-2.5-pro',
            tokens: { input: 1200, output: 300, cached: 600, total: 2100 },
          },
        ],
      }),
      'utf8',
    )

    writeFileSync(
      join(opencodeDir, 'ses1', 'msg_1.json'),
      JSON.stringify({
        modelID: 'qwen-3-coder',
        time: { created: Date.parse(threeDaysAgo) },
        tokens: { input: 900, output: 150, cache: { read: 450, write: 0 } },
      }),
      'utf8',
    )

    writeFileSync(
      join(kimiDir, 'run.jsonl'),
      JSON.stringify({
        timestamp: twentyDaysAgo,
        model: 'kimi-k2',
        usage: { prompt_tokens: 2500, completion_tokens: 500 },
      }) + '\n',
      'utf8',
    )

    const reader = new UsageReader({
      homeDir: dir,
      claudeDir: join(dir, 'claude'),
      codexDir: join(dir, 'codex'),
      geminiDir,
      kimiDir,
      opencodeDir,
      qwenDir: join(dir, 'qwen'),
      ledgerFile,
    })
    await reader.recordEvent({ agentId: 'antigravity', model: 'gemini-3.1-pro', inputTokens: 1600, outputTokens: 400 })

    const summary = await reader.getSummary({ forceRefresh: true })
    assert.ok(summary.ranges)
    assert.equal(summary.ranges['1d'].bucket.totalTokens, 4100)
    assert.equal(summary.ranges['1d'].byAgent.length, 2)
    assert.equal(summary.ranges['1d'].series.length, 8)
    assert.ok(summary.ranges['1d'].insights.length >= 1)

    assert.equal(summary.ranges['7d'].bucket.totalTokens, 5600)
    assert.equal(summary.ranges['7d'].byAgent.length, 3)
    assert.equal(summary.ranges['7d'].series.length, 7)

    assert.equal(summary.ranges['30d'].bucket.totalTokens, 8600)
    assert.equal(summary.ranges['30d'].byAgent.length, 4)
    assert.equal(summary.ranges['30d'].series.length, 10)
    assert.equal(summary.sources.geminiFiles, 1)
    assert.equal(summary.sources.opencodeFiles, 1)
    assert.equal(summary.sources.kimiFiles, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('UsageReader: Codex repeated token_count, turn_context model, Claude resume duplicates, estimated ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-usage-acc-'))
  try {
    const claudeDir = join(dir, 'claude')
    const codexDir = join(dir, 'codex')
    const ledgerFile = join(dir, 'ledger.jsonl')
    mkdirSync(join(claudeDir, 'p'), { recursive: true })
    mkdirSync(join(codexDir, '2026', '12', '22'), { recursive: true })
    const ts = new Date().toISOString()
    const claudeRow = JSON.stringify({ requestId: 'rq', timestamp: ts, message: { id: 'msg', model: 'claude-opus', usage: { input_tokens: 10, output_tokens: 5 } } })
    // The same response copied into a resumed session file must count once.
    writeFileSync(join(claudeDir, 'p', 'a.jsonl'), claudeRow + '\n')
    writeFileSync(join(claudeDir, 'p', 'b.jsonl'), claudeRow + '\n')
    const tc = (total, last) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } })
    writeFileSync(
      join(codexDir, '2026', '12', '22', 'rollout.jsonl'),
      [
        JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3' } }),
        tc({ input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 }, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 }),
        // Codex re-emits the same counters: must not double count.
        tc({ input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 }, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 }),
        tc({ input_tokens: 300, cached_input_tokens: 140, output_tokens: 30, total_tokens: 330 }, { input_tokens: 200, cached_input_tokens: 100, output_tokens: 20, total_tokens: 220 }),
      ].join('\n') + '\n',
    )
    const reader = new UsageReader({ homeDir: dir, claudeDir, codexDir, ledgerFile })
    await reader.recordEvent({ agentId: 'antigravity', model: 'g', inputTokens: 50, outputTokens: 50, estimated: true })
    const s = await reader.getSummary({ forceRefresh: true })
    const codex = s.byAgent.find((a) => a.agentId === 'codex')
    assert.equal(codex.requests, 2)
    assert.equal(codex.totalTokens, 330) // equals Codex's own cumulative total
    assert.equal(codex.cacheReadTokens, 140)
    assert.equal(codex.inputTokens, 160)
    assert.ok(s.byModel.some((m) => m.agentId === 'codex' && m.model === 'gpt-6.3'))
    const claude = s.byAgent.find((a) => a.agentId === 'claude-code')
    assert.equal(claude.requests, 1)
    assert.equal(claude.totalTokens, 15)
    const ag = s.ranges['1d'].byAgent.find((a) => a.agentId === 'antigravity')
    assert.equal(ag.estimatedTokens, 100)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('UsageReader: getSessions paginates, filters, sorts and strips full filesystem paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-usage-sessions-'))
  try {
    const claudeDir = join(dir, 'claude')
    const codexDir = join(dir, 'codex')
    const ledgerFile = join(dir, 'ledger.jsonl')
    mkdirSync(join(claudeDir, '-Users-alice-projects-alpha'), { recursive: true })
    mkdirSync(join(claudeDir, '-Users-alice-projects-beta'), { recursive: true })
    mkdirSync(join(codexDir, '2026', '12', '22'), { recursive: true })

    const now = Date.now()
    const ts1 = new Date(now - 10_000).toISOString()
    const ts2 = new Date(now - 20_000).toISOString()
    const ts3 = new Date(now - 30_000).toISOString()

    writeFileSync(
      join(claudeDir, '-Users-alice-projects-alpha', 's1.jsonl'),
      JSON.stringify({
        timestamp: ts1,
        requestId: 'r1',
        message: { id: 'm1', model: 'claude-sonnet-4', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000 } },
      }) + '\n',
      'utf8',
    )
    writeFileSync(
      join(claudeDir, '-Users-alice-projects-beta', 's2.jsonl'),
      JSON.stringify({
        timestamp: ts2,
        requestId: 'r2',
        message: { id: 'm2', model: 'claude-opus-4', usage: { input_tokens: 300, output_tokens: 200, cache_read_input_tokens: 100 } },
      }) + '\n',
      'utf8',
    )
    writeFileSync(
      join(codexDir, '2026', '12', '22', 'rollout-1.jsonl'),
      [
        JSON.stringify({ timestamp: ts3, type: 'turn_context', payload: { model: 'gpt-5.4', cwd: '/Users/secret-user/work/gamma-repo' } }),
        JSON.stringify({
          timestamp: ts3,
          type: 'event_msg',
          payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 1000, total_tokens: 6000 } } },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const reader = new UsageReader({ homeDir: dir, claudeDir, codexDir, ledgerFile })
    const summary = await reader.getSummary({ forceRefresh: true })
    assert.equal(summary.ranges['7d'].sessionCount, 3)

    // Page 1 (pageSize 2) sorted by totalTokens desc -> Codex 6000, Claude alpha 3500
    const p1 = await reader.getSessions({ range: '7d', sortBy: 'totalTokens', sortDir: 'desc', page: 1, pageSize: 2 })
    assert.equal(p1.total, 3)
    assert.equal(p1.totalPages, 2)
    assert.equal(p1.items.length, 2)
    assert.equal(p1.items[0].agentId, 'codex')
    assert.equal(p1.items[0].project, 'gamma-repo')
    assert.equal(p1.items[1].project, 'alpha')
    // Must NEVER leak full local paths
    assert.ok(!JSON.stringify(p1).includes('/Users/secret-user'))
    assert.ok(!JSON.stringify(p1).includes(dir))

    // Page 2 -> Claude beta 600
    const p2 = await reader.getSessions({ range: '7d', sortBy: 'totalTokens', sortDir: 'desc', page: 2, pageSize: 2 })
    assert.equal(p2.items.length, 1)
    assert.equal(p2.items[0].project, 'beta')

    // Search + agent filter
    const qRes = await reader.getSessions({ range: '7d', agentId: 'claude-code', query: 'opus', page: 1, pageSize: 10 })
    assert.equal(qRes.total, 1)
    assert.equal(qRes.items[0].model, 'claude-opus-4')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OAuthQuotaReader: invalidate clears cache and reports activeRelay host without leaking keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-quota-relay-'))
  try {
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://relay.example.test/v1',
          ANTHROPIC_AUTH_TOKEN: 'sk-super-secret-token-9999',
        },
      }),
      'utf8',
    )
    const reader = new OAuthQuotaReader({ homeDir: dir, fetchImpl: async () => new Response('{}', { status: 404 }) })
    reader._readClaudeKeychain = () => null
    const claude = await reader._readClaude()
    assert.equal(claude.status, 'relay_mode')
    assert.deepEqual(claude.activeRelay, { host: 'relay.example.test' })
    assert.ok(!JSON.stringify(claude).includes('sk-super-secret-token-9999'))

    reader.cache = { value: { providers: [] }, ts: Date.now() }
    reader.invalidate()
    assert.equal(reader.cache, null)

    // Codex with multiple [model_providers.*] tables must read base_url from active model_provider, not first table
    mkdirSync(join(dir, '.codex'), { recursive: true })
    writeFileSync(
      join(dir, '.codex', 'config.toml'),
      [
        'model_provider = "custom"',
        'model = "gpt-5.4"',
        '',
        '[model_providers.hrouter]',
        'base_url = "https://hrouter.net/v1"',
        '',
        '[model_providers.custom]',
        'name = "magpie"',
        'base_url = "https://magpie.example/v1"',
      ].join('\n'),
      'utf8',
    )
    const codex = await reader._readCodex(Date.now())
    assert.deepEqual(codex.activeRelay, { host: 'magpie.example' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OAuthQuotaReader: finds ~/.local/bin/agy even under minimal GUI PATH', async () => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-quota-agy-'))
  const prevPath = process.env.PATH
  const prevAgy = process.env.HSOCIAL_AGY_BIN
  try {
    const binDir = join(dir, '.local', 'bin')
    mkdirSync(binDir, { recursive: true })
    const fakeAgy = join(binDir, 'agy')
    writeFileSync(
      fakeAgy,
      '#!/bin/sh\nprintf \'%s\\n\' \'{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.75,"reset_time":"2026-12-25T10:00:00Z"}]}]}}}\'\n',
      { mode: 0o755 },
    )
    delete process.env.HSOCIAL_AGY_BIN
    process.env.PATH = '/usr/bin:/bin'
    const reader = new OAuthQuotaReader({ homeDir: dir })
    const agy = await reader._readAntigravity(Date.now())
    assert.equal(agy.status, 'ok')
    assert.equal(agy.windows.length, 1)
    assert.equal(agy.windows[0].remainingPercent, 75)
  } finally {
    process.env.PATH = prevPath
    if (prevAgy !== undefined) process.env.HSOCIAL_AGY_BIN = prevAgy
    rmSync(dir, { recursive: true, force: true })
  }
})
