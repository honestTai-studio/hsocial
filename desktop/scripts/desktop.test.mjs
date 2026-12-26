import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  lstatSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')
const SHIM_PATH = resolve(DESKTOP_ROOT, 'bridge/hsocial-shim.mjs')
const SERVER_PATH = resolve(DESKTOP_ROOT, 'bridge/server.mjs')

function assertPrivateFile(path) {
  const info = lstatSync(path)
  assert.ok(info.isFile() && !info.isSymbolicLink())
  if (process.platform === 'win32') {
    accessSync(path, constants.R_OK | constants.W_OK)
    assert.equal(info.mode & 0o600, 0o600)
  } else {
    assert.equal(info.mode & 0o777, 0o600)
  }
}

function assertBusinessSpool(record) {
  const envelope = JSON.parse(record.stdout)
  for (const item of [record, envelope]) {
    assert.ok(item.recordKind && item.operationLabel)
    assert.equal('resource' in item || 'action' in item, false)
  }
  assert.equal(record.recordKind, envelope.recordKind)
  assert.equal(record.operationLabel, envelope.operationLabel)
}

test('预览边界：CSV 空引号末行、转义引号、长度与总单元格上限，PDF 取整及极端长宽比', async () => {
  const { parseCsvSheet, pdfCanvasSize, MAX_SINGLE_CANVAS_PIXELS, MAX_CSV_TOTAL_CELLS, isPreviewableFileReference } =
    await import('../src/lib/file-preview-utils.ts')
  assert.deepEqual(parseCsvSheet('empty.csv', '\ufeffa\r""').rows, [['a'], ['']])
  assert.deepEqual(parseCsvSheet('empty.csv', '"x""y",\r\n""').rows, [['x"y', ''], ['']])
  assert.equal(parseCsvSheet('long.csv', 'a'.repeat(400)).truncated, false)
  const long = parseCsvSheet('long.csv', 'a'.repeat(401))
  assert.equal(long.truncated, true)
  assert.equal(long.rows[0][0], 'a'.repeat(400) + '…')
  const row = Array(48).fill('v').join(',')
  const capped = parseCsvSheet('wide.csv', `a\n${Array(500).fill(row).join('\n')}`)
  assert.equal(capped.rows.flat().length, MAX_CSV_TOTAL_CELLS)
  assert.equal(capped.truncated, true)
  assert.equal(isPreviewableFileReference('../outside.pdf'), false)
  assert.equal(isPreviewableFileReference('file://otherhost/report.pdf'), false)
  for (const [w, h] of [[612, 792], [595, 842], [1, 1e9], [1e9, 1], [1000, 1000]]) {
    const { pixelsWide, pixelsHigh } = pdfCanvasSize(w, h, 8)
    assert.ok(pixelsWide >= 1 && pixelsHigh >= 1)
    assert.ok(pixelsWide <= 8192 && pixelsHigh <= 8192)
    assert.ok(pixelsWide * pixelsHigh <= MAX_SINGLE_CANVAS_PIXELS)
  }
  assert.throws(() => pdfCanvasSize(0, 100, 1))
})

test('预览路径：缓存期间新增同名工作区文件，规范路径不回退到嵌套目录', async () => {
  const { readPreviewFilePayload, invalidatePreviewFileCache } = await import('../bridge/file-preview.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-preview-test-'))
  const previous = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = dir
  try {
    mkdirSync(join(dir, 'exports'))
    mkdirSync(join(dir, 'workspace', 'exports'), { recursive: true })
    mkdirSync(join(dir, 'workspace', 'home-exports'))
    writeFileSync(join(dir, 'exports', 'same.md'), 'home')
    writeFileSync(join(dir, 'workspace', 'home-exports', 'missing.md'), 'nested')
    assert.equal((await readPreviewFilePayload('exports/same.md')).text, 'home')
    await assert.rejects(readPreviewFilePayload('./exports/same.md'))
    writeFileSync(join(dir, 'workspace', 'exports', 'same.md'), 'workspace')
    const result = await readPreviewFilePayload('exports/same.md')
    assert.equal(result.text, 'workspace')
    assert.deepEqual(result.file.ambiguousCandidates, ['workspace/exports/same.md', 'home-exports/same.md'])
    await assert.rejects(readPreviewFilePayload('home-exports/missing.md'))
    assert.equal((await readPreviewFilePayload('./home-exports/missing.md')).text, 'nested')
  } finally {
    invalidatePreviewFileCache()
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('跨 Agent 切换会话时自动生成脱敏历史上下文接力摘要', async () => {
  const { buildSessionContextHandoff } = await import('../bridge/acp-host.mjs')
  const handoff = buildSessionContextHandoff(
    [
      {
        id: 'u_1',
        kind: 'user',
        text: '请帮我检查当前仓库的测试状态并输出巡检摘要',
        at: '2026-12-16T04:00:00Z',
      },
      {
        id: 't_1',
        kind: 'tool',
        command: 'hsocial browser status',
        status: 'done',
        output: '{"ok":true,"data":{"ready":true}}',
        datasetIds: ['ds_test_1'],
        at: '2026-12-16T04:00:01Z',
      },
      {
        id: 'err_1',
        kind: 'error',
        text: 'Authentication required: Your current subscription does not have access to Kimi Code right now.',
        at: '2026-12-16T04:00:02Z',
      },
    ],
    {
      getDataset: (id) => (id === 'ds_test_1' ? { title: 'Browser · status', count: 1 } : null),
    },
  )
  assert.ok(handoff.includes('<hsocial_session_history>'), '应包含会话上下文包裹标签')
  assert.ok(handoff.includes('检查当前仓库的测试状态'), '应保留用户原始任务指令')
  assert.ok(handoff.includes('Browser · status (1 条)'), '应保留已执行命令与数据集摘要')
  assert.ok(handoff.includes('Authentication required'), '应保留前序代理异常中断说明以便新代理接手')
})

test('多轮对话核心语义：upsertSession 引用一致性、TurnPromptSequencer 实时引导与跨轮次流式边界隔离', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'hsocial-multiturn-test-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempRoot
  try {
    const { DashboardStore } = await import('../bridge/dashboard-store.mjs')
    const { AcpHost, TurnPromptSequencer } = await import('../bridge/acp-host.mjs')

    const store = new DashboardStore(() => {})
    const host = new AcpHost({ store, emitEvent: () => {} })

    // 1. Canonical session identity across multi-turn upserts (prevents Turn 2+ stale-closure loss)
    const s1 = host.createSession({ title: '多轮会话测试', agentId: 'antigravity' })
    s1.entries.push({ id: 'u1', kind: 'user', text: '第一轮', at: new Date().toISOString() })
    store.upsertSession(s1)
    const s2 = store.getSession(s1.id)
    assert.equal(s1, s2, '多轮 upsertSession 必须保持内存同一会话对象引用，禁止浅拷贝断链')

    // 2. Contiguous streaming boundary tracking (AGENT_MESSAGE_BOUNDARIES)
    host._resetTurnStreamBoundaries(s1.id)
    host._appendStreamingEntry(s1, 'assistant', '第一段回复，')
    host._appendStreamingEntry(s1, 'thought', '中间交错思考片段')
    host._appendStreamingEntry(s1, 'assistant', '同一轮后半段不碎片化。')
    const turn1Replies = s1.entries.filter((e) => e.kind === 'assistant')
    assert.equal(turn1Replies.length, 1, '同一轮内交错 thought 不得切碎 assistant 回复')
    assert.equal(turn1Replies[0].text, '第一段回复，同一轮后半段不碎片化。')

    // Turn 2 must NOT merge into Turn 1's assistant entry
    host._resetTurnStreamBoundaries(s1.id)
    s1.entries.push({ id: 'u2', kind: 'user', text: '第二轮跟进', at: new Date().toISOString() })
    host._appendStreamingEntry(s1, 'assistant', '第二轮独立回复')
    const allReplies = s1.entries.filter((e) => e.kind === 'assistant')
    assert.equal(allReplies.length, 2, '第二轮回复必须生成独立条目且完整落盘')
    store.upsertSession(s1)
    assert.equal(store.getSession(s1.id).entries.filter((e) => e.kind === 'assistant').length, 2)

    // 3. Clean-room TurnPromptSequencer live follow-up steering
    let resolveFirst
    const firstProm = new Promise((r) => {
      resolveFirst = r
    })
    const sequencer = new TurnPromptSequencer(firstProm)
    const steerProm = sequencer.enqueueFollowUp(() => {
      resolveFirst({ stopReason: 'end_turn' })
      return Promise.resolve({ stopReason: 'end_turn', steeredDone: true })
    })
    assert.equal(await steerProm, 'accepted')
    const settled = await sequencer.awaitCompletion()
    assert.equal(settled.steeredDone, true)
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('前端构建产物新鲜度与入口完整性检查', () => {
  const indexHtmlPath = join(DESKTOP_ROOT, 'dist/index.html')
  assert.ok(existsSync(indexHtmlPath), 'dist/index.html 必须存在（请先执行 npm run build:ui）')
  const html = readFileSync(indexHtmlPath, 'utf8')
  const jsRel = html.match(/src="\/(assets\/[^"]+\.js)"/)?.[1]
  const cssRel = html.match(/href="\/(assets\/[^"]+\.css)"/)?.[1]
  assert.ok(jsRel, 'dist/index.html 需包含编译后的 JS 资源引用')
  assert.ok(cssRel, 'dist/index.html 需包含编译后的 CSS 资源引用')

  const jsPath = join(DESKTOP_ROOT, 'dist', jsRel)
  const cssPath = join(DESKTOP_ROOT, 'dist', cssRel)
  assert.ok(existsSync(jsPath), `缺少构建文件 ${jsPath}`)
  assert.ok(existsSync(cssPath), `缺少构建文件 ${cssPath}`)

  const distAssets = readdirSync(join(DESKTOP_ROOT, 'dist/assets'))
  assert.ok(!distAssets.some((f) => f.endsWith('.map')), '交付前端产物严禁包含 .map 源码映射文件')

  const bundleMtime = Math.max(statSync(jsPath).mtimeMs, statSync(cssPath).mtimeMs)
  const srcFiles = readdirSync(join(DESKTOP_ROOT, 'src'), { recursive: true })
  for (const rel of srcFiles) {
    const p = join(DESKTOP_ROOT, 'src', String(rel))
    const st = statSync(p)
    if (st.isFile()) {
      assert.ok(st.mtimeMs <= bundleMtime + 50, `源码 src/${rel} 晚于构建产物，需重新执行 build:ui`)
    }
  }
})

test('hsocial-shim 只读模式硬件级写拦截与 0600 脱敏落盘', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'hsocial-shim-test-'))
  try {
    const sessDir = join(tempRoot, 'spool_sess_1')
    mkdirSync(sessDir, { recursive: true, mode: 0o700 })
    chmodSync(sessDir, 0o700)
    writeFileSync(
      join(sessDir, 'context.json'),
      JSON.stringify({
        sessionId: 'acp_test_1',
        agentId: 'codex',
        modelId: 'gpt-6.3-astra',
        permissionMode: 'readonly',
      }),
      { mode: 0o600 },
    )

    // 1. Write command must be intercepted immediately in readonly mode
    const blocked = spawnSync(
      process.execPath,
      [SHIM_PATH, 'demo', 'comment', 'add', '7123456', 'hello'],
      {
        env: {
          ...process.env,
          HSOCIAL_HOME: tempRoot,
          HSOCIAL_ACP_SESSION_DIR: sessDir,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(blocked.status, 1, '只读模式下写入命令必须返回非 0 退出码')
    const blockedJson = JSON.parse(blocked.stdout.trim())
    assert.equal(blockedJson.ok, false)
    assert.equal(blockedJson.error?.code, 'READONLY_MODE')

    // Verify spool file was written with 0600 mode
    const spoolFiles = readdirSync(sessDir).filter((f) => f.startsWith('out_') && f.endsWith('.json'))
    assert.equal(spoolFiles.length, 1)
    const spoolFile = join(sessDir, spoolFiles[0])
    assertPrivateFile(spoolFile)
    assertBusinessSpool(JSON.parse(readFileSync(spoolFile, 'utf8')))

    // 2. Read-only command (auth list) passes through cleanly and writes valid JSON to spool
    const allowed = spawnSync(process.execPath, [SHIM_PATH, 'auth', 'list'], {
      env: {
        ...process.env,
        HSOCIAL_HOME: tempRoot,
        HSOCIAL_ACP_SESSION_DIR: sessDir,
      },
      encoding: 'utf8',
    })
    assert.equal(allowed.status, 0, `只读命令应正常放行: ${allowed.stderr}`)
    const outEnvelope = JSON.parse(allowed.stdout.trim())
    assert.equal(outEnvelope.ok, true)

    const afterSpoolFiles = readdirSync(sessDir)
      .filter((f) => f.startsWith('out_') && f.endsWith('.json'))
      .sort()
    assert.equal(afterSpoolFiles.length, 2)
    const secondRecord = JSON.parse(readFileSync(join(sessDir, afterSpoolFiles[1]), 'utf8'))
    assert.equal(secondRecord.isWrite, false)
    assertBusinessSpool(secondRecord)
    assert.doesNotThrow(() => JSON.parse(secondRecord.stdout), '落盘 stdout 必须是合法 JSON')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('DashboardStore 数据摄取、系统诊断过滤与热榜/数据集持久化', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-store-test-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempHome
  try {
    const { DashboardStore, extractHsocialEnvelopes } = await import('../bridge/dashboard-store.mjs')
    const events = []
    const store = new DashboardStore((ev) => events.push(ev))

    // 1. Mixed shell output envelope extraction
    const mixed = 'Noise line\n{"ok":true,"platform":"demo","command":"keyword hot","data":[{"rank":1,"word":"AI 趋势","hot":998100}]}\nDone'
    const extracted = extractHsocialEnvelopes(mixed)
    assert.equal(extracted.length, 1)
    assert.equal(extracted[0].platform, 'demo')

    // 2. Diagnostic `doctor` output must NOT pollute content datasets, only operations
    const doctorOut = JSON.stringify({
      ok: true,
      platform: 'cli',
      command: 'doctor status',
      data: [{ name: 'node', ok: true, message: 'v24' }],
    })
    const doctorDs = store.ingestCliOutput(doctorOut, {
      cliCommand: 'hsocial doctor',
      platformId: 'cli',
      resource: 'doctor',
      action: 'status',
    })
    assert.equal(doctorDs.length, 0, 'doctor 诊断输出不应写入内容数据仓')
    assert.equal(store.getSnapshot().datasets.length, 0)
    assert.equal(store.getSnapshot().operations.length, 1)

    // 3. `keyword hot` updates hotSnapshots
    store.ingestCliOutput(mixed, {
      cliCommand: 'hsocial demo keyword hot',
      source: 'acp',
      agentId: 'antigravity',
      modelId: 'gemini-4-carbon',
    })
    const snap1 = store.getSnapshot()
    assert.equal(snap1.hotSnapshots.demo?.keywords.length, 1)
    assert.equal(snap1.hotSnapshots.demo?.keywords[0].word, 'AI 趋势')

    // 4. `item search` creates structured dataset & deduplicates repeats
    const fiftyItems = Array.from({ length: 50 }, (_, i) => ({
      id: `item_${i + 1}`,
      title: `AI Agent 实操教程 #${i + 1}`,
      author: { id: `u_${i}`, name: `作者${(i % 5) + 1}` },
      stats: { likes: (i + 1) * 10, comments: i + 2, collects: (i + 1) * 4 },
    }))
    const searchOut = JSON.stringify({
      ok: true,
      platform: 'demo',
      endpoint: 'web',
      resource: 'item',
      action: 'search',
      account: 'default',
      data: fiftyItems,
      page: null,
      error: null,
    })
    const dsIds = store.ingestCliOutput(searchOut, {
      executionId: 'exec_test_1',
      cliCommand: 'hsocial demo item search "AI Agent" --limit 50',
      source: 'acp',
      agentId: 'codex',
      modelId: 'gpt-6.3-astra',
      sessionId: 'acp_sess_99',
    })
    assert.equal(dsIds.length, 1)

    const dupByExec = store.ingestCliOutput(searchOut, {
      executionId: 'exec_test_1',
      cliCommand: 'hsocial demo item search "AI Agent" --limit 50',
      source: 'acp',
      sessionId: 'acp_sess_99',
    })
    assert.equal(dupByExec.length, 0, '相同 executionId 严禁重复入库')

    const dupByFingerprint = store.ingestCliOutput(searchOut, {
      cliCommand: 'hsocial demo item search "AI Agent" --limit 50',
      source: 'acp',
      sessionId: 'acp_sess_99',
    })
    assert.equal(dupByFingerprint.length, 0, '短窗口内重复 stdout 嗅探严禁重复入库')

    const echoEnv = JSON.stringify({
      ok: true,
      platform: 'demo',
      resource: 'item',
      action: 'search',
      _board_synced: true,
      data: fiftyItems.slice(0, 5),
    })
    assert.equal(store.ingestCliOutput(echoEnv, { source: 'acp', sessionId: 'acp_sess_99' }).length, 0)

    const snap2 = store.getSnapshot()
    assert.equal(snap2.datasets.length, 1)
    assert.equal(snap2.datasets[0].count, 50)
    assert.equal(snap2.datasets[0].items.length, 36, '快照预览固定切片 36 条以保障 IPC 轻量')
    assert.equal(snap2.datasets[0].sessionId, 'acp_sess_99')
    assert.ok(snap2.datasets[0].summary?.maxScore > 0, '必须自动生成结构化统计与综合打分')
    assert.equal(snap2.aggregation?.uniqueItemCount, 50, '必须构建去重结构化总汇总')

    const fullDs = store.getDataset(dsIds[0])
    assert.equal(fullDs?.items.length, 50, 'getDataset 必须返回完整 50 条记录供看板与 CSV 导出')
    store.saveNow()

    const storeFile = join(tempHome, 'dashboard', 'store.json')
    assert.ok(existsSync(storeFile))
    assertPrivateFile(storeFile)
    assert.ok(events.length >= 3)
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function withTestBridge(run, preload = '') {
  const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-server-test-'))
  const port = 28620 + Math.floor(Math.random() * 1000)
  const preloads = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
  const serverProc = spawn(process.execPath, [...preloads, SERVER_PATH, '--http', '--port', String(port)], {
    cwd: DESKTOP_ROOT,
    env: { ...process.env, HSOCIAL_HOME: tempHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const baseUrl = `http://127.0.0.1:${port}`
    let healthy = false
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/api/health`)
        if (r.ok) {
          healthy = true
          break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 120))
    }
    assert.ok(healthy, 'Bridge HTTP 服务应在超时前就绪')

    async function callRpc(method, params = {}) {
      const res = await fetch(`${baseUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
      })
      const json = await res.json()
      assert.equal(json.ok, true, `RPC ${method} 调用失败: ${JSON.stringify(json.error)}`)
      return json.data
    }

    await run(callRpc, tempHome)
  } finally {
    if (serverProc.exitCode === null) {
      await new Promise((resolveExit) => {
        const killTimer = setTimeout(() => {
          try {
            serverProc.kill('SIGKILL')
          } catch {}
          resolveExit()
        }, 1500)
        serverProc.once('exit', () => {
          clearTimeout(killTimer)
          resolveExit()
        })
        try {
          serverProc.kill('SIGTERM')
        } catch {
          clearTimeout(killTimer)
          resolveExit()
        }
      })
    }
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('反馈预览可在智能体目录加载前调用，版本来自运行包，关闭环境选项后立即移除', async () => {
  await withTestBridge(async (callRpc) => {
    const draft = { title: '反馈入口', description: '复现 /Users/demo/project', appVersion: 'invalid' }
    const preview = await callRpc('diagnostics.previewIssue', draft)
    const catalog = await callRpc('meta.catalog')
    assert.ok(preview.body.includes(`v${catalog.version}`))
    assert.ok(preview.body.includes('<HOME>/project'))
    assert.equal(new URL(preview.webUrl).searchParams.get('title'), '[Bug] 反馈入口')
    const updated = await callRpc('diagnostics.previewIssue', { ...draft, includeEnv: false })
    assert.ok(!updated.body.includes('hsocial 版本'))
  })
})

test('Bridge HTTP Server JSON-RPC 核心接口与 ACP 会话生命周期端到端联通', async () => {
  await withTestBridge(async (callRpc, home) => {
    // 1. Open-source core exposes 0 built-in platforms until plugins are installed
    const catalog = await callRpc('meta.catalog')
    assert.ok(Array.isArray(catalog.platforms))
    assert.equal(catalog.platforms.length, 0)

    // 2. ACP agents catalog with real per-model efforts
    const acpCatalog = await callRpc('acp.agents')
    assert.ok(Array.isArray(acpCatalog.agents) && acpCatalog.agents.length >= 6)
    const codexAgent = acpCatalog.agents.find((a) => a.id === 'codex')
    const agyAgent = acpCatalog.agents.find((a) => a.id === 'antigravity')
    assert.ok(codexAgent && Array.isArray(codexAgent.models) && codexAgent.models.length > 0)
    assert.ok(agyAgent && Array.isArray(agyAgent.models) && agyAgent.models.length > 0)
    assert.ok(
      codexAgent.models.every((m) => Array.isArray(m.efforts)),
      '每个模型都必须携带基于 ACP / 协议探测的真实 efforts 数组',
    )

    // 3. Local update prefs & custom relays (no cloud account / official relay)
    const prefs = await callRpc('updater.getPrefs')
    assert.equal(prefs.channel, 'stable')
    const updatedPrefs = await callRpc('updater.setPrefs', { channel: 'beta', autoCheck: false })
    assert.equal(updatedPrefs.channel, 'beta')
    assert.equal(updatedPrefs.autoCheck, false)

    const relays = await callRpc('relay.list')
    assert.equal(relays.defaultRelayUrl, '')

    // 4. ACP session create -> rename/switch model -> get -> delete
    const created = await callRpc('acp.createSession', {
      title: '测试会话',
      agentId: 'codex',
      modelId: 'gpt-6.3-astra',
      effort: 'high',
      permissionMode: 'readonly',
    })
    assert.ok(created.session?.id)

    const updated = await callRpc('acp.updateSession', {
      sessionId: created.session.id,
      title: '重命名后的会话',
      agentId: 'antigravity',
      modelId: 'gemini-4-carbon',
      effort: 'xhigh',
    })
    assert.equal(updated.session.title, '重命名后的会话')
    assert.equal(updated.session.agentId, 'antigravity')
    assert.equal(updated.session.modelId, 'gemini-4-carbon')

    const listed = await callRpc('acp.sessions')
    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0].title, '重命名后的会话')

    const brokenLog = join(home, 'dashboard', 'sessions', created.session.id + '.ndjson')
    mkdirSync(brokenLog, { recursive: true })
    await assert.rejects(callRpc('acp.deleteSession', { sessionId: created.session.id }), /EVENT_LOG_DELETE_FAILED/)
    assert.equal((await callRpc('acp.getSession', { sessionId: created.session.id })).session.id, created.session.id)
    rmSync(brokenLog, { recursive: true })
    const deleted = await callRpc('acp.deleteSession', { sessionId: created.session.id })
    assert.equal(deleted.ok, true)

    const afterDelete = await callRpc('acp.sessions')
    assert.equal(afterDelete.sessions.length, 0)

    // 5. browser.status clean structure verification
    const chromeDirectStatus = await callRpc('browser.status')
    assert.equal(chromeDirectStatus.collectionMode, 'headless_http_background')
    assert.equal(typeof chromeDirectStatus.desktopChromeReady, 'boolean')
  })
})

test('文档预览 RPC 解析路径、稀疏表、空行与序列化预算', async () => {
  await withTestBridge(async (callRpc, tempHome) => {
    const { deflateRawSync } = await import('node:zlib')
    function buildStoredOrDeflatedZip(fileEntries) {
      const localParts = []
      const centralParts = []
      let offset = 0
      for (const entry of fileEntries) {
        const nameBuf = Buffer.from(entry.name, 'utf8')
        const rawBuf = Buffer.from(entry.content, 'utf8')
        const compBuf = deflateRawSync(rawBuf)
        const localHdr = Buffer.alloc(30)
        localHdr.writeUInt32LE(0x04034b50, 0)
        localHdr.writeUInt16LE(20, 4)
        localHdr.writeUInt16LE(0, 6)
        localHdr.writeUInt16LE(8, 8)
        localHdr.writeUInt32LE(0, 14)
        localHdr.writeUInt32LE(compBuf.length, 18)
        localHdr.writeUInt32LE(rawBuf.length, 22)
        localHdr.writeUInt16LE(nameBuf.length, 26)
        localHdr.writeUInt16LE(0, 28)
        localParts.push(localHdr, nameBuf, compBuf)

        const cdHdr = Buffer.alloc(46)
        cdHdr.writeUInt32LE(0x02014b50, 0)
        cdHdr.writeUInt16LE(20, 4)
        cdHdr.writeUInt16LE(20, 6)
        cdHdr.writeUInt16LE(0, 8)
        cdHdr.writeUInt16LE(8, 10)
        cdHdr.writeUInt32LE(0, 16)
        cdHdr.writeUInt32LE(compBuf.length, 20)
        cdHdr.writeUInt32LE(rawBuf.length, 24)
        cdHdr.writeUInt16LE(nameBuf.length, 28)
        cdHdr.writeUInt32LE(offset, 42)
        centralParts.push(cdHdr, nameBuf)
        offset += localHdr.length + nameBuf.length + compBuf.length
      }
      const cdBuf = Buffer.concat(centralParts)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0)
      eocd.writeUInt16LE(fileEntries.length, 8)
      eocd.writeUInt16LE(fileEntries.length, 10)
      eocd.writeUInt32LE(cdBuf.length, 12)
      eocd.writeUInt32LE(offset, 16)
      return Buffer.concat([...localParts, cdBuf, eocd])
    }

    const wsExportsDir = join(tempHome, 'workspace', 'exports')
    mkdirSync(wsExportsDir, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(wsExportsDir, 'hot-trends-dashboard-2026-12-16.html'),
      '<!doctype html><html><body><h1>Hot Trends</h1></body></html>',
      'utf8',
    )

    const simpleXlsx = buildStoredOrDeflatedZip([
      {
        name: 'xl/workbook.xml',
        content: '<workbook><sheets><sheet name="邮箱名单" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<worksheet><sheetData>' +
          '<row r="1"><c r="A1" t="inlineStr"><is><t>邮箱</t></is></c></row>' +
          '<row r="2"><c r="A2" t="inlineStr"><is><t>123456@example.com</t></is></c></row>' +
          '</sheetData></worksheet>',
      },
    ])
    writeFileSync(join(wsExportsDir, 'members.xlsx'), simpleXlsx)

    const listedFiles = await callRpc('files.list')
    assert.ok(listedFiles.files.some((f) => f.name === 'hot-trends-dashboard-2026-12-16.html' && f.kind === 'html'))
    assert.ok(listedFiles.files.some((f) => f.name === 'members.xlsx' && f.kind === 'xlsx'))

    const htmlPayload = await callRpc('files.read', { target: 'hot-trends-dashboard-2026-12-16.html' })
    assert.equal(htmlPayload.file.kind, 'html')
    assert.equal(htmlPayload.encoding, 'utf8')
    assert.match(htmlPayload.text, /Hot Trends/)

    const xlsxPayload = await callRpc('files.read', { target: 'members.xlsx' })
    assert.equal(xlsxPayload.file.kind, 'xlsx')
    assert.equal(xlsxPayload.encoding, 'xlsx')
    assert.equal(xlsxPayload.sheets[0].name, '邮箱名单')
    assert.deepEqual(xlsxPayload.sheets[0].rows[0], ['邮箱'])
    assert.deepEqual(xlsxPayload.sheets[0].rows[1], ['123456@example.com'])

    // Must block reading auth directory or path traversal
    mkdirSync(join(tempHome, 'auth'), { recursive: true, mode: 0o700 })
    writeFileSync(join(tempHome, 'auth', 'secret.json'), '{"token":"secret"}', 'utf8')
    await assert.rejects(() => callRpc('files.read', { target: '../auth/secret.json' }))
    await assert.rejects(() => callRpc('files.read', { target: 'secret.json' }))

    // H6 regression: directory-qualified target must NEVER silently fall back to a same-named file in another folder
    await assert.rejects(() =>
      callRpc('files.read', { target: 'archive/hot-trends-dashboard-2026-12-16.html' }),
    )

    const sparseAndEmptyZip = buildStoredOrDeflatedZip([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook><sheets><sheet name="空首表" sheetId="1" r:id="rId1"/><sheet name="稀疏表" sheetId="2" r:id="rId2"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
      },
      { name: 'xl/worksheets/sheet1.xml', content: '<worksheet><sheetData/></worksheet>' },
      {
        name: 'xl/worksheets/sheet2.xml',
        content:
          '<worksheet><sheetData>' +
          '<row r="1"/>' +
          '<row r="2"><c r="A2" t="inlineStr"><is><t>第二行标题</t></is></c></row>' +
          '<row r="5"><c r="A5" t="inlineStr"><is><t>第五行真实数据</t></is></c></row>' +
          '</sheetData></worksheet>',
      },
    ])
    writeFileSync(join(wsExportsDir, 'sparse-sheets.xlsx'), sparseAndEmptyZip)
    const sparseRes = await callRpc('files.read', { target: 'exports/sparse-sheets.xlsx', forceRefresh: true })
    assert.equal(sparseRes.sheets.length, 2)
    assert.equal(sparseRes.sheets[0].name, '空首表')
    assert.equal(sparseRes.sheets[0].totalRows, 0)
    assert.equal(sparseRes.sheets[1].name, '稀疏表')
    assert.deepEqual(sparseRes.sheets[1].rowNumbers, [2, 5])
    assert.deepEqual(sparseRes.sheets[1].rows[1], ['第五行真实数据'])

    const sharedZip = buildStoredOrDeflatedZip([
      { name: 'xl/sharedStrings.xml', content: '<sst><si/><si><t>正确</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', content: '<sheetData><row/><row><c t="s"/><c t="s"><v>1</v></c></row></sheetData>' },
    ])
    const sharedRes = await callRpc('files.parseXlsxBase64', { base64: sharedZip.toString('base64') })
    assert.deepEqual(sharedRes.sheets[0].rowNumbers, [2])
    assert.deepEqual(sharedRes.sheets[0].rows, [['', '正确']])
    const sparseBudgetZip = buildStoredOrDeflatedZip([
      { name: 'xl/worksheets/sheet1.xml', content: '<sheetData>' +
        Array.from({ length: 501 }, (_, i) => `<row><c r="AV${i + 1}"><v>1</v></c></row>`).join('') + '</sheetData>' },
    ])
    const sparseBudget = await callRpc('files.parseXlsxBase64', { base64: sparseBudgetZip.toString('base64') })
    assert.equal(sparseBudget.truncated, true)
    assert.equal(sparseBudget.sheets[0].rows.flat().length, 24000)

    const cellPayload = 'X'.repeat(130)
    const bigRowCells = []
    for (let c = 0; c < 64; c++) {
      bigRowCells.push(`<c t="inlineStr"><is><t>${cellPayload}</t></is></c>`)
    }
    const bigRowXml = bigRowCells.join('')
    const bigRows = []
    for (let r = 1; r <= 2000; r++) {
      bigRows.push(`<row r="${r}">${bigRowXml}</row>`)
    }
    const hugeXlsxZip = buildStoredOrDeflatedZip([
      { name: 'xl/workbook.xml', content: '<workbook><sheets><sheet name="Huge" sheetId="1" r:id="rId1"/></sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
      { name: 'xl/worksheets/sheet1.xml', content: `<worksheet><sheetData>${bigRows.join('')}</sheetData></worksheet>` },
    ])
    assert.ok(hugeXlsxZip.length < 10 * 1024 * 1024, 'compressed huge XLSX is well under 10 MiB')
    writeFileSync(join(wsExportsDir, 'huge-17mb-json.xlsx'), hugeXlsxZip)

    const hugeRes = await callRpc('files.read', { target: 'exports/huge-17mb-json.xlsx' })
    assert.equal(hugeRes.truncated, true)
    const serializedHugeBytes = Buffer.byteLength(JSON.stringify(hugeRes), 'utf8')
    assert.ok(serializedHugeBytes < 8 * 1024 * 1024, `expected < 8 MiB frame, got ${serializedHugeBytes}`)

    const postHugePing = await callRpc('meta.catalog')
    assert.ok(Array.isArray(postHugePing.platforms))

    const homeExportsDir = join(tempHome, 'exports')
    mkdirSync(homeExportsDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(wsExportsDir, 'dual.html'), '<h1>WORKSPACE_VERSION</h1>', 'utf8')
    writeFileSync(join(homeExportsDir, 'dual.html'), '<h1>HOME_EXPORTS_VERSION</h1>', 'utf8')

    const dotWsDual = await callRpc('files.read', { target: './exports/dual.html', forceRefresh: true })
    assert.equal(dotWsDual.file.relPath, 'workspace/exports/dual.html')
    assert.equal(dotWsDual.text, '<h1>WORKSPACE_VERSION</h1>')
    assert.equal(dotWsDual.file.ambiguousCandidates, undefined)

    const relDual = await callRpc('files.read', { target: 'exports/dual.html' })
    assert.equal(relDual.file.relPath, 'workspace/exports/dual.html')
    assert.deepEqual(relDual.file.ambiguousCandidates, [
      'workspace/exports/dual.html',
      'home-exports/dual.html',
    ])
    const homeExactDual = await callRpc('files.read', { target: 'home-exports/dual.html' })
    assert.equal(homeExactDual.text, '<h1>HOME_EXPORTS_VERSION</h1>')

    const { isPreviewableFileReference, extractPreviewableFilesFromText, parseCsvSheet } = await import(
      '../src/lib/file-preview-utils.ts'
    )
    assert.equal(isPreviewableFileReference('report.pdf'), true)
    assert.equal(isPreviewableFileReference('report 1.pdf'), true)
    assert.equal(isPreviewableFileReference('C:\\work\\report.pdf'), true)
    assert.equal(isPreviewableFileReference('数据/report.xlsx'), true)
    assert.equal(isPreviewableFileReference('exports/report.json'), true)
    assert.equal(isPreviewableFileReference('report.txt'), true)
    assert.equal(isPreviewableFileReference('file:///tmp/report.unknown'), false)
    assert.equal(isPreviewableFileReference('hsocial demo export out.xlsx'), false)
    assert.deepEqual(
      extractPreviewableFilesFromText('已生成 `数据/热榜 2026.html` 和 [PDF](file:///Users/a/report%201.pdf)，忽略 `file:///tmp/bad.unknown`'),
      ['数据/热榜 2026.html', 'file:///Users/a/report%201.pdf'],
    )

    const wide50NoNl = Array.from({ length: 50 }, (_, i) => `c${i}`).join(',')
    const parsedWide1 = parseCsvSheet('wide1.csv', wide50NoNl)
    assert.equal(parsedWide1.totalRows, 1)
    assert.equal(parsedWide1.totalCols, 48)
    assert.equal(parsedWide1.truncated, true)

    const widePlusNormalNoNl = `${wide50NoNl}\na1,b1`
    const parsedWide2 = parseCsvSheet('wide2.csv', widePlusNormalNoNl)
    assert.equal(parsedWide2.totalRows, 2)
    assert.deepEqual(parsedWide2.rows[1], ['a1', 'b1'])
    assert.equal(parsedWide2.truncated, true)

    const longCellCsv = `col1\n${'A'.repeat(405)}`
    const parsedLongCell = parseCsvSheet('long.csv', longCellCsv)
    assert.equal(parsedLongCell.truncated, true)
  })
})

test('生产前端分包契约：vendor chunk 不得反向引用入口或业务 chunk（防止 TDZ 白屏）', () => {
  const viteCfg = readFileSync(join(DESKTOP_ROOT, 'vite.config.ts'), 'utf8')
  assert.match(viteCfg, /commonjsHelpers/, 'vite.config.ts 必须将 commonjsHelpers 归入 vendor chunk')
  assert.doesNotMatch(viteCfg, /return\s+['"]app['"]/, 'manualChunks 不得兜底返回 app 导致虚拟模块回流入口 chunk')

  const distAssetsDir = join(DESKTOP_ROOT, 'dist', 'assets')
  if (existsSync(distAssetsDir)) {
    const jsFiles = readdirSync(distAssetsDir).filter((f) => f.endsWith('.js') && !f.includes('worker'))
    const vendorChunks = jsFiles.filter((f) => f.startsWith('vendor'))
    assert.ok(vendorChunks.length >= 1, '已构建的 dist/assets 中应存在 vendor chunk')
    for (const file of vendorChunks) {
      const code = readFileSync(join(distAssetsDir, file), 'utf8')
      const imports = [...code.matchAll(/\bfrom\s*["']\.\/([^"']+\.js)["']/g)].map((m) => m[1])
      for (const target of imports) {
        assert.ok(
          target.startsWith('vendor'),
          `生产包 ${file} 不得反向导入非 vendor chunk (${target})，否则会触发 TDZ 白屏`,
        )
      }
    }
  }
})

test('MobileLink collectLanIpv4s：过滤 Fake-IP/虚拟网卡，优先中英文物理网卡并保留 Tailscale 备选', async () => {
  const { collectLanIpv4s } = await import('../bridge/mobile-link.mjs')
  const v4 = (address, internal = false) => ({ address, family: 'IPv4', internal })

  const ips = collectLanIpv4s({
    'Loopback Pseudo-Interface 1': [v4('127.0.0.1', true)],
    '本地连接': [v4('198.18.0.1')],
    'Clash Meta': [v4('198.19.0.1'), v4('10.0.0.2')],
    'Mihomo': [v4('198.18.0.2')],
    'sing-tun': [v4('172.19.0.1')],
    'Wintun Userspace Tunnel': [v4('172.20.0.1')],
    'VMware Network Adapter VMnet8': [v4('192.168.152.1')],
    'VirtualBox Host-Only Network': [v4('192.168.56.1')],
    'vEthernet (WSL (Hyper-V firewall))': [v4('172.24.16.1')],
    'TAP-Windows Adapter V9': [v4('10.8.0.6')],
    'OpenVPN Data Channel': [v4('10.9.0.2')],
    'ZeroTier One': [v4('10.147.20.5')],
    docker0: [v4('172.17.0.1')],
    'USB Adapter': [v4('169.254.12.34'), v4('0.0.0.0')],
    Tailscale: [v4('100.88.1.5')],
    '以太网': [v4('192.168.5.10')],
    WLAN: [v4('192.168.5.61')],
    enp3s0: [v4('10.0.1.9')],
  })

  assert.deepEqual(ips, ['192.168.5.10', '192.168.5.61', '10.0.1.9', '100.88.1.5'])

  const cnWifiFirst = collectLanIpv4s({
    '无线网络连接': [v4('192.168.3.88')],
    'VMware Network Adapter VMnet1': [v4('192.168.100.1')],
    'vEthernet (Default Switch)': [v4('172.30.16.1')],
    'singbox': [v4('198.18.0.9')],
  })
  assert.deepEqual(cnWifiFirst, ['192.168.3.88'])

  const fallbackOnly = collectLanIpv4s({
    Tailscale: [v4('100.64.0.9')],
    'VMware Network Adapter VMnet8': [v4('192.168.152.1')],
    Clash: [v4('198.18.0.1')],
  })
  assert.deepEqual(fallbackOnly, ['100.64.0.9', '192.168.152.1'])
})

test('MobileLink acceptLanSocket：记录连接与握手阶段调试日志且不泄露密钥', async (t) => {
  const net = await import('node:net')
  const { MobileLink } = await import('../bridge/mobile-link.mjs')
  const { decodePairingLink, encodeLanFrame } = await import('../bridge/mobile-noise.mjs')

  const temp = mkdtempSync(join(tmpdir(), 'hsocial-mobile-lan-log-'))
  const logs = []
  const link = new MobileLink({
    dispatch: async () => ({}),
    subscribeEvents: () => () => {},
    homeDir: temp,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseLan: false,
    log: (...args) => logs.push(args),
  })
  t.after(() => {
    link.dispose()
    rmSync(temp, { recursive: true, force: true })
  })

  await link.init()
  const status = await link.setEnabled({ enabled: true, relayUrl: '' })
  assert.equal(status.lanListening, true)
  assert.ok(status.lanPort > 0)
  assert.deepEqual(status.lanAddresses, [`127.0.0.1:${status.lanPort}`])

  const pairing = link.createPairing()
  const decoded = decodePairingLink(pairing.link)
  assert.deepEqual(decoded.addresses, [`127.0.0.1:${status.lanPort}`])

  await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: status.lanPort }, () => {
      sock.write(encodeLanFrame(Buffer.from('invalid-noise-msg1')))
    })
    sock.once('close', () => resolve())
    sock.once('error', reject)
  })
  await new Promise((r) => setTimeout(r, 30))

  const messages = logs.map((entry) => entry[0])
  assert.ok(messages.includes('mobile lan connected'))
  assert.ok(messages.includes('mobile lan handshake failed'))
  assert.ok(messages.includes('mobile lan closed'))

  const serialized = JSON.stringify(logs)
  assert.ok(serialized.includes('127.0.0.1'))
  assert.equal(serialized.includes(pairing.link), false)
  assert.equal(serialized.includes('psk'), false)
})

test('macOS 灵动岛透明窗口回归防线：#root 透明化与原生无白边配置完整', () => {
  const html = readFileSync(join(DESKTOP_ROOT, 'index.html'), 'utf8')
  const css = readFileSync(join(DESKTOP_ROOT, 'src/index.css'), 'utf8')
  const hud = readFileSync(join(DESKTOP_ROOT, 'src/components/DynamicIslandHud.tsx'), 'utf8')
  const rust = readFileSync(join(DESKTOP_ROOT, 'src-tauri/src/island.rs'), 'utf8')

  // 首帧脚本在样式渲染前标记 hs-island，避免 #root 的浅灰底闪白或露白边
  assert.match(html, /window=island[\s\S]*hs-island/)
  assert.match(css, /html\.hs-island,\s*html\.hs-island body,\s*html\.hs-island #root\s*\{[\s\S]*background:\s*transparent\s*!important/)
  assert.match(css, /html\.hs-island[\s\S]*color-scheme:\s*dark/)
  assert.match(hud, /getElementById\('root'\)[\s\S]*transparent/)

  // Rust 原生窗口构建器与 AppKit 配置确保零阴影、纯无边框、全透明底色与固定画布防闪屏
  assert.match(rust, /\.transparent\(true\)/)
  assert.match(rust, /\.background_color\(tauri::window::Color\(0,\s*0,\s*0,\s*0\)\)/)
  assert.match(rust, /\.background_throttling\(tauri::utils::config::BackgroundThrottlingPolicy::Disabled\)/)
  assert.match(rust, /\.minimizable\(false\)/)
  assert.match(rust, /setOpaque:\s*false/)
  assert.match(rust, /clearColor/)
  assert.match(rust, /invalidateShadow/)

  // 行业标准固定画布 + 动态点击穿透架构：展开/收起只更新 hit_rect 与 setIgnoresMouseEvents，不再 resize NSWindow
  assert.match(rust, /setIgnoresMouseEvents:\s*true/)
  assert.match(rust, /fn sync_mouse_passthrough/)
  assert.match(rust, /fn compute_hit_rect/)
  assert.match(hud, /HOVER_OPEN_MS/)
  assert.match(hud, /HOVER_CLOSE_MS/)
  assert.match(hud, /mountedBody/)
  assert.match(hud, /NotchEar/)
})

test('hsocial:// 一键导入供应商回归防线：三端协议注册、单实例接管、禁止运行期插件广播原始 URL', () => {
  const conf = JSON.parse(readFileSync(join(DESKTOP_ROOT, 'src-tauri/tauri.conf.json'), 'utf8'))
  const cargo = readFileSync(join(DESKTOP_ROOT, 'src-tauri/Cargo.toml'), 'utf8')
  const libRs = readFileSync(join(DESKTOP_ROOT, 'src-tauri/src/lib.rs'), 'utf8')
  const dlRs = readFileSync(join(DESKTOP_ROOT, 'src-tauri/src/deeplink.rs'), 'utf8')
  const serverJs = readFileSync(join(DESKTOP_ROOT, 'bridge/server.mjs'), 'utf8')

  // Build-time bundle registration keeps hsocial scheme only (never hijacks ccswitch/hrouter)
  assert.deepEqual(conf.plugins?.['deep-link']?.desktop?.schemes, ['hsocial'])
  // Runtime tauri-plugin-deep-link MUST NOT be linked, preventing deep-link://new-url raw URL broadcasts to WebViews
  assert.doesNotMatch(cargo, /tauri-plugin-deep-link/)
  assert.doesNotMatch(libRs, /tauri_plugin_deep_link/)
  assert.match(cargo, /tauri-plugin-single-instance\s*=/)
  assert.match(libRs, /tauri_plugin_single_instance::init/)
  assert.match(libRs, /deeplink::drain_pending_deeplinks/)
  assert.match(libRs, /deeplink::ack_deeplink_notice/)
  assert.match(libRs, /RunEvent::Opened/)
  assert.match(dlRs, /providers\.stageDeepLink/)
  assert.match(dlRs, /sanitize_url_for_log/)
  assert.doesNotMatch(dlRs, /emit\w*\([^)]*deep-link:\/\/new-url/)
  // Structured deep-link error codes must survive server.mjs PUBLIC_ERROR_CODES serialization
  for (const code of ['PROBE_NO_MODELS', 'PROBE_UNREACHABLE', 'PROBE_AUTH_FAILED', 'COMMIT_IN_PROGRESS', 'ACTIVE_CARD_SAVE_ONLY', 'CROSS_ORIGIN_CONFIRM_REQUIRED']) {
    assert.ok(serverJs.includes(`'${code}'`), `PUBLIC_ERROR_CODES missing ${code}`)
  }
})
