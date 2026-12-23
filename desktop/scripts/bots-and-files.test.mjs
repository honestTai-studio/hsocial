import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { BotManager } from '../bridge/bot-manager.mjs'
import { invalidatePreviewFileCache, listPreviewableFiles, readPreviewFilePayload } from '../bridge/file-preview.mjs'
import { MobileLink } from '../bridge/mobile-link.mjs'

function makeFakeHostId(ch = 'a') {
  return ch.repeat(26)
}

test('Renderer detects relative deliverables next to Chinese text and Markdown, excluding commands and external URLs', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/lib/file-preview-utils.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'browser',
  })
  const { extractPreviewableFilesFromText } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
  const text = '已生成exports/brief.pptx，见[文档](exports/复盘%20Q4.pdf) `./exports/brief.pptx` [网页](https://example.invalid/exports/b.pdf) `cat exports/a.md` [外部](../a.pdf)'
  assert.deepEqual(extractPreviewableFilesFromText(text), ['exports/brief.pptx', 'exports/复盘 Q4.pdf'])
  assert.deepEqual(extractPreviewableFilesFromText('See exports/brief.pptx. Ignore exports/tmp.pdf.bak'), ['exports/brief.pptx'])
})

test('BotManager: templates, ceiling clamp, memory injection, artifacts & RISK_CONTROL breaker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-bots-'))
  try {
    const prompts = []
    const createdSessions = []
    const fakeAcp = {
      createSession(opts) {
        const s = { id: `acp_test_${createdSessions.length + 1}`, ...opts }
        createdSessions.push(s)
        return s
      },
      async sendPrompt(opts) {
        prompts.push(opts)
        return { ok: true }
      },
    }

    const events = []
    const mgr = new BotManager({
      homeDir: dir,
      acpHost: fakeAcp,
      localHostName: () => 'Cloud-Linux',
      localPlatform: 'linux',
      localHeadless: true,
      emitEvent: (ev) => events.push(ev),
    })
    await mgr.init()

    // Custom readonly bot stays readonly even when caller passes maxPermissionCeiling='confirm_writes'
    const reviewer = await mgr.upsertBot({ handle: 'reviewer', name: '代码审查', permissionCeiling: 'readonly', maxPermissionCeiling: 'confirm_writes' })
    assert.equal(reviewer.handle, 'reviewer')
    assert.equal(reviewer.permissionCeiling, 'readonly')

    // Caller with maxPermissionCeiling='confirm_writes' cannot escalate a bot to 'full'
    const writer = await mgr.upsertBot({
      templateId: 'office',
      handle: 'writer',
      permissionCeiling: 'full',
      maxPermissionCeiling: 'confirm_writes',
    })
    assert.equal(writer.permissionCeiling, 'confirm_writes')

    // Add memory & dispatch locally
    const mem = await mgr.addMemory(writer.id, { text: '封面保持极简白底，禁止标题党', category: 'style' })
    assert.equal(mem.category, 'style')

    const runRes = await mgr.dispatchToBot({
      botId: writer.id,
      prompt: '写一篇小红书爆款图文并保存为 xhs-draft.md',
      targetHostId: 'local',
      permissionCeiling: 'confirm_writes',
    })
    assert.equal(runRes.ok, true)
    assert.equal(runRes.queued, false)
    assert.ok(runRes.sessionId)
    assert.equal(prompts.length, 1)
    assert.match(prompts[0].text, /封面保持极简白底/)
    assert.match(prompts[0].text, /ROLE\.md/)

    // Observe session completion + artifact extraction
    mgr.observeSessionEvent({
      channel: 'acp:session',
      sessionId: runRes.sessionId,
      running: false,
      session: {
        id: runRes.sessionId,
        entries: [
          { kind: 'assistant', text: '已生成报告并保存到 workspace/xhs-draft.md 和 leads.csv。演示文稿 `exports/内容复盘 Q4.pptx`。另附exports/slides.pptx，[幻灯片](exports/内容复盘%20Q4.pptx)。忽略 https://example.invalid/a.pdf 和 `../a.pdf`。' },
        ],
      },
    })
    const snapAfterDone = mgr.getSnapshot()
    const wAfter = snapAfterDone.bots.find((b) => b.id === writer.id)
    assert.equal(wAfter.workLedger[0].status, 'done')
    assert.deepEqual(wAfter.workLedger[0].artifacts, ['workspace/xhs-draft.md', 'leads.csv', 'exports/内容复盘 Q4.pptx', 'exports/slides.pptx'])
    assert.deepEqual(wAfter.lastNotice.artifacts, wAfter.workLedger[0].artifacts)

    // Trigger RISK_CONTROL circuit breaker
    const run2 = await mgr.dispatchToBot({
      botId: writer.id,
      prompt: '再次执行任务',
      targetHostId: 'local',
    })
    mgr.observeSessionEvent({
      channel: 'acp:session',
      sessionId: run2.sessionId,
      running: false,
      session: {
        id: run2.sessionId,
        entries: [{ kind: 'error', text: '小红书返回 RISK_CONTROL 触发风控拦截' }],
      },
    })
    await assert.rejects(
      () => mgr.dispatchToBot({ botId: writer.id, prompt: '继续执行', targetHostId: 'local' }),
      (err) => err?.code === 'RISK_CONTROL',
    )

    // Reset breaker restores dispatch
    await mgr.resetCircuitBreaker(writer.id)
    const run3 = await mgr.dispatchToBot({ botId: writer.id, prompt: '解除熔断后继续', targetHostId: 'local' })
    assert.equal(run3.ok, true)

    // Reload from disk verifies atomic persistence
    const mgr2 = new BotManager({ homeDir: dir, acpHost: fakeAcp })
    await mgr2.init()
    assert.equal(mgr2.getSnapshot().bots.length, 2)
    assert.equal(mgr2.getBot('writer').memory.length, 1)
    mgr.dispose()
    mgr2.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BotManager: offline peer queue auto-flush, handoff cycle guard, rate limits & draft approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-bots-mesh-'))
  try {
    const macHostId = makeFakeHostId('m')
    let macOnline = false
    const peerCalls = []
    const fakePeerMesh = {
      status() {
        return {
          peers: [
            { hostId: macHostId, name: 'My MacBook', platform: 'darwin', headless: false, online: macOnline, revoked: false },
          ],
        }
      },
      async callPeer(hostId, method, params) {
        peerCalls.push({ hostId, method, params })
        if (method === 'acp.prompt') return { sessionId: `mac_sess_${peerCalls.length}`, running: true }
        return { ok: true }
      },
    }
    const fakeAcp = {
      createSession(opts) {
        return { id: `local_${Math.random().toString(36).slice(2, 8)}`, ...opts }
      },
      async sendPrompt() {
        return { ok: true }
      },
    }

    const mgr = new BotManager({ homeDir: dir, acpHost: fakeAcp, peerMesh: fakePeerMesh })
    await mgr.init()

    const chief = await mgr.upsertBot({
      templateId: 'coder',
      handle: 'chief',
      rateLimits: { maxActionsPerHour: 2, maxActionsPerDay: 5, cooldownSec: 0 },
    })
    const growth = await mgr.upsertBot({ templateId: 'office', handle: 'growth' })

    // Target Mac while offline -> enters offline pending queue
    await assert.rejects(mgr.sendChatMessage({
      botId: chief.id, text: 'review', targetHostId: macHostId, attachments: [{ path: '/local/image.png' }],
    }), /附件/)
    const queued = await mgr.dispatchToBot({
      botId: chief.id,
      prompt: '在 Mac 上采集小红书最新评论',
      targetHostId: macHostId,
      agentId: 'claude',
      modelId: 'sonnet',
    })
    assert.equal(queued.queued, true)
    assert.equal(queued.ledger.status, 'queued')
    assert.equal(peerCalls.length, 0)

    // Mac comes online -> flushOfflineQueue auto-dispatches
    macOnline = true
    const flushed = await mgr.flushOfflineQueue(macHostId)
    assert.equal(flushed, 1)
    assert.equal(peerCalls[0].hostId, macHostId)
    assert.equal(peerCalls.length, 1)
    assert.equal(peerCalls[0].method, 'acp.prompt')
    assert.equal(peerCalls[0].params.expectedHostId, macHostId)
    assert.equal(peerCalls[0].params.clientRequestId, queued.ledger.id)
    assert.equal(peerCalls[0].params.agentId, 'claude')
    assert.equal(peerCalls[0].params.modelId, 'sonnet')

    // Handoff succeeds @chief -> @growth, and blocks cyclic handoff
    const ho = await mgr.handoffToBot({
      fromBotId: chief.id,
      toBotHandle: 'growth',
      prompt: '跟进筛选高意向线索',
      targetHostId: 'local',
    })
    assert.equal(ho.ok, true)
    assert.equal(ho.ledger.fromBotHandle, 'chief')

    await assert.rejects(
      () => mgr.handoffToBot({
        fromBotId: growth.id,
        toBotHandle: 'chief',
        prompt: '反向循环交接',
        chain: ['chief', 'growth'],
      }),
      /循环|超限/,
    )

    // Rate limit enforcement (chief maxActionsPerHour = 2; 1 already used above)
    await mgr.dispatchToBot({ botId: chief.id, prompt: '第 2 次任务', targetHostId: 'local' })
    await assert.rejects(
      () => mgr.dispatchToBot({ botId: chief.id, prompt: '第 3 次超限任务', targetHostId: 'local' }),
      (err) => err?.code === 'RATE_LIMITED',
    )

    // Draft approval workflow
    const draft = await mgr.createDraft({
      botId: growth.id,
      title: '小红书评论回复草稿',
      platform: 'xhs',
      actionType: 'comment',
      content: '感谢关注，私信发你详细清单～',
    })
    assert.equal(mgr.getSnapshot().pendingDraftCount, 1)
    const resolved = await mgr.resolveDraft({
      draftId: draft.id,
      decision: 'approve',
      editedContent: '感谢关注，已整理好完整清单发你！',
    })
    assert.equal(resolved.status, 'approved')
    assert.equal(resolved.content, '感谢关注，已整理好完整清单发你！')
    assert.equal(mgr.getSnapshot().pendingDraftCount, 0)
    await assert.rejects(() => mgr.resolveDraft({ draftId: draft.id, decision: 'reject' }), /无法重复审批/)

    mgr.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MobileLink: mobile.files.* sandbox & 8 MiB guard + mobile.peers.call ceiling enforcement', async () => {
  const prevHome = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-mobile-files-'))
  try {
    process.env.HSOCIAL_HOME = home
    invalidatePreviewFileCache()
    mkdirSync(join(home, 'workspace'), { recursive: true })
    mkdirSync(join(home, 'exports'), { recursive: true })
    writeFileSync(join(home, 'workspace', 'daily-brief.md'), '# 今日自媒体战报\n- 爆款选题 1\n', 'utf8')
    writeFileSync(join(home, 'workspace', 'AGENTS.md'), 'internal ignored', 'utf8')
    writeFileSync(join(home, 'exports', 'leads.csv'), '账号,意向\n小红薯A,A级\n', 'utf8')
    writeFileSync(join(home, 'workspace', 'huge.txt'), Buffer.alloc(9 * 1024 * 1024, 0x41))

    const peerHostId = makeFakeHostId('p')
    const forwardedCalls = []
    let allowPeerMesh = true

    const ml = new MobileLink({
      homeDir: join(home, 'mobile'),
      getEntitlements: () => ({ maxMobileDevices: 8, maxPeers: 8, allowPeerMesh }),
      listMeshPeers: async () => [
        { hostId: peerHostId, name: 'Office-Win', platform: 'win32', online: true, revoked: false, grant: 'full' },
      ],
      callMeshPeer: async (hostId, method, params) => {
        forwardedCalls.push({ hostId, method, params })
        return { ok: true, proxiedMethod: method, params }
      },
      dispatch: async (method, params) => {
        if (method === 'files.list') {
          const list = await listPreviewableFiles({ forceRefresh: Boolean(params.forceRefresh) })
          return { files: list.map(({ realPath, mtimeMs, ...pub }) => pub) }
        }
        if (method === 'files.read') {
          return readPreviewFilePayload(String(params.target || ''), { forceRefresh: Boolean(params.forceRefresh) })
        }
        return { ok: true, method, params }
      },
    })

    ml.devices = [
      { deviceId: 'ios_1', name: 'iPhone', model: 'iPhone', role: 'mobile', grant: 'confirm_writes', pairedAt: new Date().toISOString() },
      { deviceId: 'ios_ro', name: 'iPhone RO', model: 'iPhone', role: 'mobile', grant: 'readonly', pairedAt: new Date().toISOString() },
    ]
    const confirmMobilePeer = { role: 'mobile', grant: 'confirm_writes', deviceId: 'ios_1', stage: 'open' }
    const readonlyMobilePeer = { role: 'mobile', grant: 'readonly', deviceId: 'ios_ro', stage: 'open' }

    // 1. mobile.files.list ignores AGENTS.md & lists workspace + exports files
    const listRes = await ml.handleMethod(confirmMobilePeer, 'mobile.files.list', { forceRefresh: true })
    const names = listRes.files.map((f) => f.name)
    assert.ok(names.includes('daily-brief.md'))
    assert.ok(names.includes('leads.csv'))
    assert.ok(!names.includes('AGENTS.md'))

    // 2. mobile.files.read reads markdown cleanly, blocks path traversal, blocks >8 MiB
    const mdRes = await ml.handleMethod(confirmMobilePeer, 'mobile.files.read', { target: 'workspace/daily-brief.md' })
    assert.equal(mdRes.encoding, 'utf8')
    assert.match(mdRes.text, /今日自媒体战报/)

    await assert.rejects(
      () => ml.handleMethod(confirmMobilePeer, 'mobile.files.read', { target: '../secret.json' }),
      /不允许包含上级目录/,
    )
    await assert.rejects(
      () => ml.handleMethod(confirmMobilePeer, 'mobile.files.read', { target: 'workspace/huge.txt' }),
      (err) => err?.code === 'too_large',
    )

    // 3. mobile.peers.list & 1-hop mobile.peers.call
    const peersRes = await ml.handleMethod(confirmMobilePeer, 'mobile.peers.list', {})
    assert.equal(peersRes.allowPeerMesh, true)
    assert.equal(peersRes.peers.length, 1)
    assert.equal(peersRes.peers[0].hostId, peerHostId)

    // confirm_writes mobile can createSession on sibling peer, clamped to <= confirm_writes (cannot ask for full)
    const createRes = await ml.handleMethod(confirmMobilePeer, 'mobile.peers.call', {
      hostId: peerHostId,
      method: 'acp.createSession',
      params: { title: 'Test', permissionMode: 'full' },
    })
    assert.equal(createRes.params.permissionMode, 'confirm_writes')

    // readonly mobile can read files/sessions on sibling peer, MUST be blocked from writes & bot runs & allow_once!
    const roRead = await ml.handleMethod(readonlyMobilePeer, 'mobile.peers.call', {
      hostId: peerHostId,
      method: 'files.list',
      params: {},
    })
    assert.equal(roRead.ok, true)

    await assert.rejects(
      () => ml.handleMethod(readonlyMobilePeer, 'mobile.peers.call', {
        hostId: peerHostId,
        method: 'bots.run',
        params: { botId: 'b1', prompt: 'run' },
      }),
      (err) => err?.code === 'restricted',
    )
    await assert.rejects(
      () => ml.handleMethod(readonlyMobilePeer, 'mobile.peers.call', {
        hostId: peerHostId,
        method: 'acp.permission',
        params: { permissionId: 'p1', decision: 'allow_once' },
      }),
      (err) => err?.code === 'restricted',
    )
    // Non-allowlisted method rejected even for confirm_writes mobile
    await assert.rejects(
      () => ml.handleMethod(confirmMobilePeer, 'mobile.peers.call', {
        hostId: peerHostId,
        method: 'license.activate',
        params: {},
      }),
      (err) => err?.code === 'restricted',
    )

    // When tier disables allowPeerMesh, mobile.peers.call returns LICENSE_TIER_REQUIRED
    allowPeerMesh = false
    const deniedList = await ml.handleMethod(confirmMobilePeer, 'mobile.peers.list', {})
    assert.deepEqual(deniedList, { peers: [], allowPeerMesh: false })
    await assert.rejects(
      () => ml.handleMethod(confirmMobilePeer, 'mobile.peers.call', {
        hostId: peerHostId,
        method: 'mobile.sessions',
        params: {},
      }),
      (err) => err?.code === 'LICENSE_TIER_REQUIRED',
    )

    await ml.dispose()
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    invalidatePreviewFileCache()
    rmSync(home, { recursive: true, force: true })
  }
})

test('BotManager (personal agent): autoSeedDefault, persistent mainSession, autonomous action tags & restart reconcile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-bots-agent-'))
  try {
    const sessions = new Map()
    const prompts = []
    let counter = 0
    const fakeAcp = {
      store: {
        getSession(id) {
          return sessions.get(id) || null
        },
      },
      listAgents() {
        return [{ id: 'codex', installed: true }]
      },
      createSession(opts) {
        const s = { id: `main_${++counter}`, running: false, entries: [], ...opts }
        sessions.set(s.id, s)
        return s
      },
      async sendPrompt(opts) {
        prompts.push(opts)
        return { ok: true }
      },
    }

    const mgr = new BotManager({
      homeDir: dir,
      acpHost: fakeAcp,
      localHostName: () => 'My Mac',
      autoSeedDefault: true,
    })
    const initSnap = await mgr.init()
    assert.equal(initSnap.bots.length, 1)
    const assistant = initSnap.bots[0]
    assert.equal(assistant.handle, 'assistant')

    // Turn 1: creates persistent main session and injects full context header
    const t1 = await mgr.sendChatMessage({
      botId: assistant.id,
      text: '嗨，记住我小红书不喜欢夸张标题党',
    })
    assert.equal(t1.mode, 'main_chat')
    assert.ok(t1.sessionId)
    assert.match(prompts[0].text, /\[个人 Agent 身份\]/)
    assert.match(prompts[0].text, /<<<BOT_MEMORY:/)

    // Turn 2: reuses SAME mainSessionId and skips redundant context header
    const t2 = await mgr.sendChatMessage({
      botId: assistant.id,
      text: '那帮我起草一篇 AI 工具笔记',
    })
    assert.equal(t2.sessionId, t1.sessionId)
    assert.equal(prompts[1].text, '那帮我起草一篇 AI 工具笔记')

    // Simulate assistant finishing turn with autonomous MEMORY + DRAFT tags
    const replyEntry = {
      id: 'entry_reply_1',
      kind: 'assistant',
      streaming: false,
      text: [
        '好的，已帮你记下偏好并提交草稿：',
        '<<<BOT_MEMORY:{"category":"style","text":"小红书禁用夸张标题党"}>>>',
        '<<<BOT_DRAFT:{"title":"AI提效实战笔记","platform":"xhs","actionType":"publish","content":"克制真诚的正文内容"}>>>',
      ].join('\n'),
    }
    mgr.observeSessionEvent({
      channel: 'acp:session',
      sessionId: t1.sessionId,
      running: false,
      session: { id: t1.sessionId, running: false, entries: [replyEntry] },
    })
    // Emit same finished event twice to verify entry dedupe
    mgr.observeSessionEvent({
      channel: 'acp:session',
      sessionId: t1.sessionId,
      running: false,
      session: { id: t1.sessionId, running: false, entries: [replyEntry] },
    })
    // The notice is written last, after several saves to disk.
    for (let i = 0; i < 200 && !mgr.getBot(assistant.id).lastNotice; i++) await new Promise((r) => setTimeout(r, 10))

    const snap2 = mgr.getSnapshot()
    const a2 = snap2.bots.find((b) => b.id === assistant.id)
    assert.equal(a2.memory.length, 1)
    assert.equal(a2.memory[0].text, '小红书禁用夸张标题党')
    assert.equal(snap2.drafts.length, 1)
    assert.equal(snap2.drafts[0].title, 'AI提效实战笔记')
    assert.ok(a2.lastNotice?.title?.includes('已自动执行'))

    // Reset main chat creates a brand new session while preserving memory
    const resetRes = await mgr.resetMainChat(assistant.id)
    assert.notEqual(resetRes.sessionId, t1.sessionId)
    assert.equal(mgr.getBot(assistant.id).memory.length, 1)

    // Record routine result writes directly into ledger & notice
    const rtItem = await mgr.recordRoutineResult({
      botId: assistant.id,
      routineName: '每日 AI 热榜',
      summary: '入库 12 条高分热点',
      datasetId: 'ds_123',
    })
    assert.equal(rtItem.kind, 'routine')
    assert.equal(mgr.getBot(assistant.id).workLedger[0].datasetId, 'ds_123')

    // Simulated restart: a stale 'running' ledger item for a non-running session gets reconciled to 'done'
    const runBg = await mgr.dispatchToBot({ botId: assistant.id, prompt: '后台整理一份报告', targetHostId: 'local' })
    const bgSession = sessions.get(runBg.sessionId)
    bgSession.running = false
    bgSession.entries = [{ id: 'bg_1', kind: 'assistant', text: '报告整理完成' }]
    mgr.dispose()

    const mgrRestarted = new BotManager({ homeDir: dir, acpHost: fakeAcp, autoSeedDefault: true })
    await mgrRestarted.init()
    const reconciledJob = mgrRestarted.getBot(assistant.id).workLedger.find((w) => w.id === runBg.ledger.id)
    assert.equal(reconciledJob.status, 'done')
    assert.equal(reconciledJob.summary, '报告整理完成')

    // Deleting the default assistant must NOT resurrect it on next init
    await mgrRestarted.deleteBot(assistant.id)
    mgrRestarted.dispose()

    const mgrAfterDelete = new BotManager({ homeDir: dir, acpHost: fakeAcp, autoSeedDefault: true })
    await mgrAfterDelete.init()
    assert.equal(mgrAfterDelete.getSnapshot().bots.length, 0)
    mgrAfterDelete.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
