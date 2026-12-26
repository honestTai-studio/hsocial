import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { systemChromeCandidates } from '../../dist/browser/manager.js'
import {
  AcpHost,
  agentCapabilities,
  parseElicitationToQuestions,
  resolveClaudeAcpAdapter,
} from '../bridge/acp-host.mjs'
import { AccountAndRelayStore, splitRelayUrlAndKey } from '../bridge/account-store.mjs'
import { runCodexServer } from '../bridge/codex-app-server.mjs'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import {
  parseAgyUsageJson,
  parseClaudeQuotaResponse,
  parseCodexWhamUsage,
  parseKimiUsagePayload,
} from '../bridge/oauth-quota-reader.mjs'
import { WorkbenchManager, parseCodexTomlMcpServers } from '../bridge/workbench-manager.mjs'
import { WorkspaceTools } from '../bridge/workspace-tools.mjs'
import { extractPreviewableFilesFromText, resolveChatFileTarget } from '../src/lib/file-preview-utils.ts'
import { classifyUrl, extractLinksFromText, extractStandaloneExternalUrl, removeLinkFromText, splitTextWithLinks } from '../src/lib/link-utils.ts'
import { tokenizeInlineMarkdown } from '../src/lib/markdown-inline.ts'
import { formatQuotedPrompt, parseQuotedUserMessage } from '../src/lib/selection-quote.ts'

test('Chat file routing opens project source files in ProjectInspector and keeps dotfiles/configs out of bottom preview pills', () => {
  const prose = '已更新 `desktop/package.json`、`desktop/README.md` 与 `~/.claude/settings.json`，导出见 `exports/report.pptx`。'
  assert.deepEqual(extractPreviewableFilesFromText(prose), ['exports/report.pptx'])

  const proj = { id: 'prj_demo', path: '/Users/demo/hsocial' }
  assert.deepEqual(
    resolveChatFileTarget('/Users/demo/hsocial/desktop/src/components/AgentLiveDock.tsx', proj),
    { mode: 'project', projectId: 'prj_demo', relPath: 'desktop/src/components/AgentLiveDock.tsx' },
  )
  assert.deepEqual(
    resolveChatFileTarget('desktop/README.md', proj),
    { mode: 'preview', target: 'project-files/prj_demo/desktop/README.md' },
  )
  assert.deepEqual(
    resolveChatFileTarget('exports/report.pptx', proj),
    { mode: 'preview', target: 'project-exports/prj_demo/report.pptx' },
  )
  assert.deepEqual(
    resolveChatFileTarget('/Users/demo/hsocial/exports/slides.pdf', proj),
    { mode: 'preview', target: 'project-exports/prj_demo/slides.pdf' },
  )
})

test('Claude Code resolves bundled @agentclientprotocol/claude-agent-acp adapter and advertises ACP steering', () => {
  const adapter = resolveClaudeAcpAdapter()
  assert.ok(adapter, 'bundled @agentclientprotocol/claude-agent-acp adapter should resolve')
  assert.equal(adapter.source, 'bundled')
  assert.equal(existsSync(adapter.args[0]), true)

  const caps = agentCapabilities({ id: 'claude-code', installed: true, protocol: 'acp', efforts: ['low', 'high'] })
  assert.equal(caps.steering, 'supported')
  assert.equal(caps.reasoning, 'supported')
})

test('ACP elicitation schema (AskUserQuestion style) parses single/multi/custom pairs and maps user answers back cleanly', () => {
  const parsed = parseElicitationToQuestions({
    mode: 'form',
    message: '请选择改造方案',
    requestedSchema: {
      type: 'object',
      title: '交互偏好',
      properties: {
        question_0: {
          type: 'string',
          title: '布局风格',
          description: '左右两侧工具栏倾向哪种布局？',
          oneOf: [
            { const: 'hsocial', title: '(Recommended) 简洁风格', description: '左单栏 + 右细工具条' },
            { const: 'classic', title: '经典分栏', description: '底部终端' },
          ],
        },
        question_0_custom: { type: 'string', title: 'Other' },
        question_1: {
          type: 'array',
          title: '优先项',
          description: '想先做哪几项？',
          items: {
            anyOf: [
              { const: 'acp', title: 'Claude Code ACP' },
              { const: 'computer', title: '电脑+浏览器控制' },
            ],
          },
        },
        question_1_custom: { type: 'string', title: 'Other' },
      },
    },
  })

  assert.equal(parsed.questions.length, 2, 'paired *_custom fields should fold into allowOther instead of extra questions')
  assert.equal(parsed.questions[0].kind, 'single')
  assert.equal(parsed.questions[0].options[0].recommended, true)
  assert.equal(parsed.questions[0].options[0].label, '简洁风格')
  assert.equal(parsed.questions[1].kind, 'multi')

  const content = parsed.mapAnswersToContent({
    question_0: 'hsocial (带保活)',
    question_1: ['acp', 'computer', '外加交互选项卡'],
  })
  assert.deepEqual(content, {
    question_0: 'hsocial',
    question_0_custom: '带保活',
    question_1: ['acp', 'computer'],
    question_1_custom: '外加交互选项卡',
  })
})

test('Antigravity ask_question forms keep the real question and fold *_other into the free-text box', () => {
  const parsed = parseElicitationToQuestions({
    mode: 'form',
    message: 'The agent has a question.',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', title: '布局选单栏还是双栏？', oneOf: [{ const: '1', title: '单栏' }, { const: '2', title: '双栏' }] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 布局选单栏还是双栏？' },
      },
    },
  })
  assert.equal(parsed.questions.length, 1)
  assert.equal(parsed.questions[0].prompt, '布局选单栏还是双栏？')
  assert.equal(parsed.questions[0].allowOther, true)
  assert.equal(parsed.message, '')
  assert.deepEqual(parsed.mapAnswersToContent({ q1: '2' }), { q1: '2' })
  assert.deepEqual(parsed.mapAnswersToContent({ q1: '三栏' }), { q1_other: '三栏' })

  // An ordinary form field that merely ends in _other stays its own question.
  const plain = parseElicitationToQuestions({
    mode: 'form', message: '填写', requestedSchema: { type: 'object', properties: { name: { type: 'string' }, name_other: { type: 'string' } } },
  })
  assert.equal(plain.questions.length, 2)
})

test('AcpHost _promptUserQuestion & respondQuestion persist question entry and settle pending promises', async (t) => {
  const prev = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-q-'))
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  t.after(async () => {
    await host.dispose()
    store.saveNow()
    if (prev === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })

  const session = host.createSession({ agentId: 'claude-code', permissionMode: 'confirm_writes' })
  const pending = host._promptUserQuestion(session, {
    title: '选择执行顺序',
    questions: [
      {
        id: 'step',
        prompt: '先做哪一步？',
        kind: 'single',
        options: [
          { id: '1', label: '接入 ACP', recommended: true },
          { id: '2', label: '重构工具栏' },
        ],
      },
    ],
  })
  const [questionId] = host.pendingQuestions.keys()
  assert.ok(questionId)
  assert.equal(host.getSanitizedSession(session.id).entries.at(-1).kind, 'question')
  assert.equal(host.respondQuestion({ sessionId: 'wrong', questionId, action: 'accept', answers: { step: '1' } }).ok, false)
  assert.equal(host.respondQuestion({ sessionId: session.id, questionId, action: 'accept', answers: { step: '1' } }).ok, true)
  const result = await pending
  assert.equal(result.action, 'accept')
  assert.deepEqual(result.answers, { step: '1' })
  assert.equal(host.getSanitizedSession(session.id).entries.at(-1).status, 'answered')
})

test('Codex app-server forwards item/tool/requestUserInput to askUserInput callback', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
  })
  const sent = [], abortCallbacks = []
  child.stdin.on('data', (line) => sent.push(JSON.parse(line)))
  const send = (data) => child.stdout.write(JSON.stringify(data) + '\n')
  const done = runCodexServer(child, {
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    prompt: 'hi',
    abortCallbacks,
    onEvent() {},
    approve: async () => false,
    askUserInput: async (req) => {
      assert.equal(req.questions[0].id, 'layout')
      return { layout: { answers: ['hsocial'] } }
    },
  })
  t.after(() => abortCallbacks[0]?.())
  send({ id: 1, result: {} })
  send({
    id: 2,
    result: {
      thread: { id: 'th1' },
      cwd: process.cwd(),
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    },
  })
  send({ id: 3, result: { turn: { id: 'tu1' } } })
  send({
    id: 21,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'th1',
      turnId: 'tu1',
      questions: [{ id: 'layout', question: '布局？', options: [{ label: 'hsocial' }] }],
    },
  })
  await new Promise((r) => setTimeout(r, 20))
  const reply = sent.find((m) => m.id === 21)
  assert.deepEqual(reply?.result, { answers: { layout: { answers: ['hsocial'] } } })
  send({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'tu1', status: 'completed' } } })
  await done
})

test('Upgraded Computer tool supports agent discovery, request_window, screenshot, click_at, key, scroll & full-mode autonomy', async (t) => {
  const prev = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-comp-'))
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  host.attachWorkbench({
    getProjectSync: (id) => (id === 'demo' ? { id: 'demo', name: 'Demo', path: home } : null),
    resolveProjectDir: async () => ({ dir: home }),
  })
  const tools = new WorkspaceTools(host)
  host.workspaceTools = tools
  const seen = []
  tools.computer.driver = async (req) => {
    seen.push(req)
    if (req.action === 'status') return { trusted: true, screenRecording: true }
    if (req.action === 'apps') return { apps: [{ pid: 99, name: 'WeChat', bundle: 'com.tencent.xinWeChat', launch: 1, active: true }] }
    if (req.action === 'windows') return { windows: [{ index: 0, title: 'Chat' }] }
    if (req.action === 'screenshot') return { image: 'ZmFrZQ==', width: 800, height: 600, title: 'Chat' }
    return { ok: true }
  }
  t.after(async () => {
    await tools.dispose()
    await host.dispose()
    store.saveNow()
    if (prev === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })

  // In confirm_writes mode, request_window prompts for user approval
  const confirmSess = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'confirm_writes' })
  host.activeRuns.set(confirmSess.id, { permissionMode: 'confirm_writes', abort() {} })
  const reqConfirm = host._handleCollabCall({
    tool: 'computer',
    args: { action: 'request_window', appName: 'wechat' },
    callerSessionId: confirmSess.id,
  })
  let permId
  for (let i = 0; i < 20 && !permId; i++) {
    await new Promise((r) => setTimeout(r, 5))
    permId = [...host.pendingPermissions.keys()][0]
  }
  assert.ok(permId, 'confirm_writes mode asks user confirmation before leasing a desktop window')
  host.respondPermission({ sessionId: confirmSess.id, permissionId: permId, decision: 'allow_once' })
  assert.equal((await reqConfirm).ok, true)
  host.activeRuns.delete(confirmSess.id)

  // In full permission mode, request_window binds seamlessly and operates smoothly in background
  const session = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'full' })
  host.activeRuns.set(session.id, { permissionMode: 'full', abort() {} })
  const agent = (action, props = {}) =>
    host._handleCollabCall({ tool: 'computer', args: { action, ...props }, callerSessionId: session.id })

  const appList = await agent('apps')
  assert.equal(appList.apps[0].name, 'WeChat')
  assert.equal(appList.screenRecording, true)

  const leased = await agent('request_window', { appName: 'wechat' })
  assert.equal(leased.ok, true)

  const shot = await agent('screenshot')
  assert.equal(shot.image, 'ZmFrZQ==')
  await agent('click_at', { x: 120, y: 240, clicks: 2 })
  await agent('key', { key: 'c', modifiers: ['cmd'] })
  await agent('scroll', { deltaY: 200 })
  assert.equal(seen.some((r) => r.action === 'click_at' && r.clicks === 2), true)
  assert.equal(seen.some((r) => r.action === 'key' && r.key === 'c'), true)
  assert.equal(seen.some((r) => r.action === 'scroll' && r.deltaY === 200), true)
})

test('Upgraded Browser agent supports extract, console, wait, screenshot, multi-tab and back/forward', { skip: !systemChromeCandidates().some(existsSync) }, async (t) => {
  const prev = process.env.HSOCIAL_HOME
  const home = mkdtempSync(join(tmpdir(), 'hsocial-br-'))
  process.env.HSOCIAL_HOME = home
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent() {} })
  host.attachWorkbench({
    getProjectSync: (id) => (id === 'demo' ? { id: 'demo', name: 'Demo', path: home } : null),
    resolveProjectDir: async () => ({ dir: home }),
  })
  const tools = new WorkspaceTools(host, [], { headlessOnly: true })
  host.workspaceTools = tools
  const http = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    if (req.url === '/page2') {
      res.end('<title>Page 2</title><main>Second page content</main>')
    } else {
      res.end('<title>Home</title><main>Hello hsocial Browser<a href="/page2">Next</a></main><script>console.warn("demo-warn")</script>')
    }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(async () => {
    http.closeAllConnections()
    http.close()
    await tools.dispose()
    await host.dispose()
    store.saveNow()
    if (prev === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })

  const session = host.createSession({ projectId: 'demo', agentId: 'codex', permissionMode: 'full' })
  host.activeRuns.set(session.id, { permissionMode: 'full', abort() {} })
  const agent = (action, props = {}) =>
    host._handleCollabCall({ tool: 'browser', args: { action, ...props }, callerSessionId: session.id })

  const baseUrl = `http://127.0.0.1:${http.address().port}`
  await agent('navigate', { url: `${baseUrl}/` })
  const ext = await agent('extract')
  assert.match(ext.text, /Hello hsocial Browser/)
  const shot = await agent('screenshot')
  assert.ok(shot.image && shot.image.length > 500)
  const tabsRes = await agent('newTab', { url: `${baseUrl}/page2` })
  assert.ok(tabsRes.tabs.length >= 2)
  await agent('wait', { text: 'Second page content', ms: 2000 })
  const ext2 = await agent('extract')
  assert.match(ext2.text, /Second page content/)
  await agent('close')
})

test('OAuth quota parsers compute used/remaining percentages and reset countdowns across Antigravity, Kimi, Claude, and Codex', () => {
  const now = Date.parse('2026-12-22T08:00:00Z')

  const agy = parseAgyUsageJson(
    {
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'g-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-22T11:00:00Z' },
                { id: 'g-wk', window: 'weekly', remaining_fraction: 0.565, reset_time: '2026-12-27T12:00:00Z' },
              ],
            },
          ],
        },
      },
    },
    now,
  )
  assert.equal(agy.length, 2)
  assert.equal(agy[0].remainingPercent, 88)
  assert.equal(agy[0].usedPercent, 12)
  assert.equal(agy[0].resetInSeconds, 10800)

  const kimi = parseKimiUsagePayload(
    {
      usages: {
        limit_5h: { used_ratio: 0.35, reset_time: '2026-12-22T10:00:00Z' },
        limit_7d: { used_ratio: 0.12, reset_time: '2026-12-29T00:00:00Z' },
      },
    },
    now,
  )
  assert.equal(kimi.windows.length, 2)
  assert.equal(kimi.windows[0].usedPercent, 35)
  assert.equal(kimi.windows[0].remainingPercent, 65)
  assert.equal(kimi.windows[0].resetInSeconds, 7200)

  const claude = parseClaudeQuotaResponse(
    {
      five_hour: { utilization: 42.5, resets_at: '2026-12-22T12:00:00Z' },
      seven_day: { utilization: 18, resets_at: '2026-12-28T00:00:00Z' },
    },
    now,
  )
  assert.equal(claude.length, 2)
  assert.equal(claude[0].usedPercent, 42.5)
  assert.equal(claude[0].remainingPercent, 57.5)

  const codex = parseCodexWhamUsage(
    {
      plan_type: 'pro',
      rate_limit: {
        primary_window: { used_percent: 24, limit_window_seconds: 18000, reset_at: Math.floor(now / 1000) + 3600 },
        secondary_window: { used_percent: 61, limit_window_seconds: 604800, reset_at: Math.floor(now / 1000) + 86400 },
      },
    },
    now,
  )
  assert.equal(codex.planType, 'pro')
  assert.equal(codex.windows.length, 2)
  assert.equal(codex.windows[0].remainingPercent, 76)
  assert.equal(codex.windows[1].usedPercent, 61)
})

test('AccountAndRelayStore manages custom relays without leaking access keys and persists local update preferences', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-acc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const split = splitRelayUrlAndKey('https://relay.demo.example:8443/path#key=hrk_secret_token_123456')
  assert.equal(split.origin, 'https://relay.demo.example:8443')
  assert.equal(split.accessKey, 'hrk_secret_token_123456')

  const store = new AccountAndRelayStore({
    homeDir: dir,
    fetchImpl: async () => new Response('{"ok":true,"version":"0.5.0"}', { status: 200 }),
  })

  const saved = await store.saveRelay({
    name: 'HK VPS',
    url: 'https://hk.example.com#key=hrk_my_super_secret_9876',
    region: 'Hong Kong',
  })
  assert.equal(saved.url, 'https://hk.example.com')
  assert.equal(saved.hasAccessKey, true)
  assert.equal(JSON.stringify(saved).includes('hrk_my_super_secret_9876'), false, 'accessKey must NEVER appear in public DTO')

  const list = await store.listRelays({ enabled: true, relayUrl: 'https://hk.example.com', defaultRelayUrl: '', relayConnection: 'online' })
  assert.equal(list.activeMode, 'custom')
  assert.equal(list.defaultRelayUrl, '')
  assert.equal(list.relays[0].isActive, true)
  assert.equal(JSON.stringify(list).includes('hrk_my_super_secret_9876'), false)

  const target = await store.resolveRelayActivationTarget(saved.id)
  assert.equal(target, 'https://hk.example.com#key=hrk_my_super_secret_9876')

  const probe = await store.testRelay({ id: saved.id })
  assert.equal(probe.reachable, true)
  assert.equal(probe.version, '0.5.0')

  const defaultPrefs = await store.getUpdatePrefs()
  assert.equal(defaultPrefs.channel, 'stable')
  assert.equal(defaultPrefs.autoCheck, true)

  const prefs = await store.setUpdatePrefs({ channel: 'beta', autoCheck: false })
  assert.equal(prefs.channel, 'beta')
  assert.equal(prefs.autoCheck, false)
})

test('WorkbenchManager Unified MCP Orchestrator discovers MCPs across Claude, Codex, Kimi, Antigravity and prevents duplicate injection', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'hsocial-mcp-home-'))
  const wbDir = join(fakeHome, '.hsocial', 'workbench')
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }))

  mkdirSync(join(fakeHome, '.codex'), { recursive: true })
  mkdirSync(join(fakeHome, '.kimi-code'), { recursive: true })
  mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true })

  writeFileSync(
    join(fakeHome, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: { SECRET_KEY: 'topsecret_val' } },
      },
    }),
  )
  writeFileSync(
    join(fakeHome, '.codex', 'config.toml'),
    `[mcp_servers.llm-wiki]\ncommand = "node"\nargs = ["/tmp/wiki.mjs"]\n\n[mcp_servers.llm-wiki.env]\nAPI_TOKEN = "hidden_tok"\n`,
  )
  writeFileSync(
    join(fakeHome, '.kimi-code', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'hrouter-canvas': { command: 'npx', args: ['-y', 'hrouter-canvas'] },
      },
    }),
  )
  writeFileSync(
    join(fakeHome, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        'hrouter-canvas': { command: 'node', args: ['/tmp/canvas.js'] },
        'anzhiyu-mcp': { command: 'python3', args: ['/tmp/anzhiyu.py'] },
      },
    }),
  )

  const tomlParsed = parseCodexTomlMcpServers(`[mcp_servers.demo]\ncommand = "node"\nargs = ["a.js", "b.js"]\n[mcp_servers.demo.env]\nFOO = "bar"\n`)
  assert.equal(tomlParsed.demo.command, 'node')
  assert.deepEqual(tomlParsed.demo.args, ['a.js', 'b.js'])
  assert.equal(tomlParsed.demo.env.FOO, 'bar')

  const mgr = new WorkbenchManager({ homeDir: wbDir })
  const discovered = await mgr.scanAgentMcps(fakeHome)
  assert.equal(discovered.length, 4)
  assert.equal(JSON.stringify(discovered).includes('topsecret_val'), false, 'discovered MCP DTO must never expose env secrets')
  assert.equal(JSON.stringify(discovered).includes('hidden_tok'), false)

  const canvas = discovered.find((d) => d.name === 'hrouter-canvas')
  assert.equal(canvas.sources.length, 2, 'hrouter-canvas from Kimi and Antigravity should aggregate into 1 card')

  const res = await mgr.importDiscoveredMcps({ names: 'all' })
  assert.equal(res.importedCount, 4)

  // Playwright came from claude-code: should NOT duplicate into claude-code, SHOULD inject into codex!
  const forClaude = mgr.resolveRuntimeMcpServers({ agentId: 'claude-code' })
  const forCodex = mgr.resolveRuntimeMcpServers({ agentId: 'codex' })
  assert.equal(forClaude.some((s) => s.displayName === 'playwright'), false)
  assert.equal(forCodex.some((s) => s.displayName === 'playwright'), true)
  assert.equal(forCodex.some((s) => s.displayName === 'llm-wiki'), false)
  assert.equal(forClaude.some((s) => s.displayName === 'llm-wiki'), true)
})

test('Composer hyperlink utils classify local dev servers and web URLs accurately', () => {
  const txt = '打开 http://127.0.0.1:18630/ 看看，再参考 https://github.com/honestTai/hsocial。'
  const links = extractLinksFromText(txt)
  assert.equal(links.length, 2)
  assert.equal(links[0].isLocal, true)
  assert.equal(links[0].kind, 'localhost')
  assert.equal(links[0].host, '127.0.0.1:18630')
  assert.equal(links[1].isLocal, false)
  assert.equal(links[1].kind, 'github')

  const segs = splitTextWithLinks(txt)
  assert.equal(segs.filter((s) => s.kind === 'link').length, 2)
  assert.equal(removeLinkFromText(txt, links[0].raw).includes('127.0.0.1'), false)

  // Balanced parens, curly quotes, ellipsis, and placeholder rejection
  const wiki = classifyUrl('https://en.wikipedia.org/wiki/TypeScript_(language)).')
  assert.equal(wiki?.raw, 'https://en.wikipedia.org/wiki/TypeScript_(language)')
  assert.equal(wiki?.url, 'https://en.wikipedia.org/wiki/TypeScript_(language)')

  const quotedSegs = splitTextWithLinks('参考“https://x.com/Honestn1w/status/2136397356790903045”与 https://x.com/foo…')
  const quotedLinks = quotedSegs.filter((s) => s.kind === 'link').map((s) => s.link?.url)
  assert.deepEqual(quotedLinks, [
    'https://x.com/Honestn1w/status/2136397356790903045',
    'https://x.com/foo',
  ])
  assert.equal(classifyUrl('https://...'), null)
  assert.equal(classifyUrl('https://example'), null)
  assert.equal(extractStandaloneExternalUrl('https://x.com/Honestn1w/status/2136397356790903045'), 'https://x.com/Honestn1w/status/2136397356790903045')
  assert.equal(extractStandaloneExternalUrl('https://api.example.com/v1/{id}'), null)
  assert.equal(extractStandaloneExternalUrl('https://api.example.com/users/:id'), null)
  assert.equal(extractStandaloneExternalUrl('https://x.com/...'), null)
  assert.equal(extractStandaloneExternalUrl('curl https://x.com/foo'), null)
})

test('Inline Markdown tokenizer turns bare URLs, angle autolinks, www links, and standalone code URLs into clickable external links safely', () => {
  // Exact Chinese prose pattern: label + fullwidth colon + bare URL (with or without trailing CJK text)
  const tweetNodes = tokenizeInlineMarkdown('主推文链接：https://x.com/Honestn1w/status/2136397356790903045')
  assert.deepEqual(tweetNodes, [
    { kind: 'text', value: '主推文链接：' },
    {
      kind: 'autolink',
      display: 'https://x.com/Honestn1w/status/2136397356790903045',
      href: 'https://x.com/Honestn1w/status/2136397356790903045',
    },
  ])
  const cjkAttached = tokenizeInlineMarkdown('打开https://x.com/Honestn1w/status/2136397356790903045看看')
  assert.deepEqual(cjkAttached, [
    { kind: 'text', value: '打开' },
    {
      kind: 'autolink',
      display: 'https://x.com/Honestn1w/status/2136397356790903045',
      href: 'https://x.com/Honestn1w/status/2136397356790903045',
    },
    { kind: 'text', value: '看看' },
  ])

  // Surrounding parens + trailing punctuation + balanced Wikipedia parens
  const wikiNodes = tokenizeInlineMarkdown('详见 (https://en.wikipedia.org/wiki/TypeScript_(language)).')
  assert.deepEqual(wikiNodes, [
    { kind: 'text', value: '详见 (' },
    {
      kind: 'autolink',
      display: 'https://en.wikipedia.org/wiki/TypeScript_(language)',
      href: 'https://en.wikipedia.org/wiki/TypeScript_(language)',
    },
    { kind: 'text', value: ').' },
  ])

  // Angle-bracket autolink & www link
  const angleAndWww = tokenizeInlineMarkdown('见 <https://hsocial.app/docs> 或 www.github.com/honestTai/hsocial。')
  assert.deepEqual(angleAndWww, [
    { kind: 'text', value: '见 ' },
    { kind: 'autolink', display: 'https://hsocial.app/docs', href: 'https://hsocial.app/docs' },
    { kind: 'text', value: ' 或 ' },
    { kind: 'autolink', display: 'www.github.com/honestTai/hsocial', href: 'https://www.github.com/honestTai/hsocial' },
    { kind: 'text', value: '。' },
  ])

  // Underscores and tildes inside bare URLs must NOT trigger __bold__ or ~~strike~~
  const specialUrl = tokenizeInlineMarkdown('https://example.com/a__b__c/~~d~~?x=1&y=2')
  assert.deepEqual(specialUrl, [
    {
      kind: 'autolink',
      display: 'https://example.com/a__b__c/~~d~~?x=1&y=2',
      href: 'https://example.com/a__b__c/~~d~~?x=1&y=2',
    },
  ])

  // Emphasis wrapping bare URLs and zero-space bold boundaries
  const boldWrapped = tokenizeInlineMarkdown('**链接：https://x.com/foo**')
  assert.deepEqual(boldWrapped, [
    {
      kind: 'strong',
      children: [
        { kind: 'text', value: '链接：' },
        { kind: 'autolink', display: 'https://x.com/foo', href: 'https://x.com/foo' },
      ],
    },
  ])
  const tightBold = tokenizeInlineMarkdown('**看这里**https://x.com/foo**结束**')
  assert.deepEqual(tightBold, [
    { kind: 'strong', children: [{ kind: 'text', value: '看这里' }] },
    { kind: 'autolink', display: 'https://x.com/foo', href: 'https://x.com/foo' },
    { kind: 'strong', children: [{ kind: 'text', value: '结束' }] },
  ])

  // Backticked standalone URLs vs normal inline code / templates
  const codeNodes = tokenizeInlineMarkdown('`Honest` `https://x.com/Honestn1w/status/2136397356790903045` `https://api.example.com/{id}`')
  assert.deepEqual(codeNodes, [
    { kind: 'code', value: 'Honest' },
    { kind: 'text', value: ' ' },
    {
      kind: 'code',
      value: 'https://x.com/Honestn1w/status/2136397356790903045',
      externalUrl: 'https://x.com/Honestn1w/status/2136397356790903045',
    },
    { kind: 'text', value: ' ' },
    { kind: 'code', value: 'https://api.example.com/{id}' },
  ])

  // Markdown links keep balanced parens and NEVER nest autolinks inside link labels
  const mdLink = tokenizeInlineMarkdown('[https://x.com/foo](https://en.wikipedia.org/wiki/Rust_(programming_language))')
  assert.equal(mdLink.length, 1)
  assert.equal(mdLink[0].kind, 'link')
  if (mdLink[0].kind === 'link') {
    assert.equal(mdLink[0].href, 'https://en.wikipedia.org/wiki/Rust_(programming_language)')
    assert.equal(mdLink[0].isFile, false)
    assert.deepEqual(mdLink[0].children, [{ kind: 'text', value: 'https://x.com/foo' }])
  }
  const codeInLink = tokenizeInlineMarkdown('[`https://x.com/foo`](https://x.com/foo)')
  assert.equal(codeInLink[0].kind, 'link')
  if (codeInLink[0].kind === 'link') {
    assert.deepEqual(codeInLink[0].children, [{ kind: 'code', value: 'https://x.com/foo' }])
  }

  // Unsafe schemes, false-positive words, and file:// references
  const unsafe = tokenizeInlineMarkdown('javascript:alert(1) [x](javascript:alert(1)) www.1.2 foohttps://x.com https://...')
  assert.equal(unsafe.some((n) => n.kind === 'link' || n.kind === 'autolink'), false)

  const fileLink = tokenizeInlineMarkdown('[README](file:///Users/demo/README.md)')
  assert.equal(fileLink[0].kind, 'link')
  if (fileLink[0].kind === 'link') {
    assert.equal(fileLink[0].isFile, true)
    assert.equal(fileLink[0].href, 'file:///Users/demo/README.md')
  }
})

test('Selection-to-reply quote formatter and parser round-trip multiple quotes from AI replies and artifacts cleanly', () => {
  const prompt = formatQuotedPrompt(
    [
      { id: 'q1', text: '第一段 AI 生成结论', sourceLabel: 'AI 回复', sourceKind: 'assistant' },
      { id: 'q2', text: 'const x = 1\nconst y = 2', sourceLabel: 'UsageView.tsx', sourceKind: 'code', sourcePath: 'desktop/src/views/UsageView.tsx' },
    ],
    '请帮我把这两处合并优化',
  )
  const parsed = parseQuotedUserMessage(prompt)
  assert.equal(parsed.quotes.length, 2)
  assert.equal(parsed.quotes[0].sourceLabel, 'AI 回复')
  assert.equal(parsed.quotes[0].text, '第一段 AI 生成结论')
  assert.equal(parsed.quotes[1].sourceLabel, 'UsageView.tsx (desktop/src/views/UsageView.tsx)')
  assert.equal(parsed.quotes[1].text, 'const x = 1\nconst y = 2')
  assert.equal(parsed.body, '请帮我把这两处合并优化')
})

test('TurnPromptSequencer accepts Claude-ACP-style concurrent follow-up promptly without hanging composer', async () => {
  const { TurnPromptSequencer } = await import('../bridge/acp-host.mjs')

  // 1. Both predecessor and follow-up stay pending (like claude-agent-acp in-band steer)
  let resolveFirst
  let resolveSecond
  const firstProm = new Promise((r) => { resolveFirst = r })
  const secondProm = new Promise((r) => { resolveSecond = r })
  const seq = new TurnPromptSequencer(firstProm, { acceptTimeoutMs: 30 })

  const startedAt = Date.now()
  const outcome = await seq.enqueueFollowUp(() => secondProm)
  assert.equal(outcome, 'accepted')
  assert.ok(Date.now() - startedAt < 500, 'follow-up must resolve promptly instead of blocking until predecessor ends')

  let completionDone = false
  const completion = seq.awaitCompletion().then((res) => {
    completionDone = true
    return res
  })
  resolveFirst({ stopReason: 'end_turn', turn: 1 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(completionDone, false, 'awaitCompletion must still wait for the accepted follow-up prompt')

  resolveSecond({ stopReason: 'end_turn', turn: 2 })
  const finalRes = await completion
  assert.equal(finalRes.turn, 2)

  // 2. Prompt protocol refusal still defers immediately without waiting for timeout
  const pendingFirst = new Promise(() => {})
  const seq2 = new TurnPromptSequencer(pendingFirst, { acceptTimeoutMs: 500 })
  const deferredOutcome = await seq2.enqueueFollowUp(() =>
    Promise.reject(new Error('The running prompt is waiting for a permission or question answer')),
  )
  assert.equal(deferredOutcome, 'deferred')

  // 3. Abort wakes up both pre-dispatch and in-flight dispatches immediately
  const seq3 = new TurnPromptSequencer(pendingFirst, { acceptTimeoutMs: 5000 })
  const preAbortedProm = seq3.enqueueFollowUp(() => new Promise(() => {}))
  seq3.abort()
  assert.equal(await preAbortedProm, 'aborted')

  const seq4 = new TurnPromptSequencer(pendingFirst, { acceptTimeoutMs: 5000 })
  const inFlightAbortedProm = seq4.enqueueFollowUp(() => new Promise(() => {}))
  await new Promise((r) => setTimeout(r, 10))
  seq4.abort()
  assert.equal(await inFlightAbortedProm, 'aborted')
})

test('ACP tool_call_update refines Preparing file command/path and streams terminal_output_delta live', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const tempRoot = mkdtempSync(join(tmpdir(), 'hsocial-acp-tool-stream-'))
  const prevHome = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = tempRoot
  try {
    const { DashboardStore } = await import('../bridge/dashboard-store.mjs')
    const { AcpHost, sanitizeSessionForClient } = await import('../bridge/acp-host.mjs')
    const store = new DashboardStore(() => {})
    const host = new AcpHost({ store, emitEvent: () => {} })
    const sess = host.createSession({ title: '流式工具测试', agentId: 'claude-code' })

    // 1. Write tool: Preparing file… -> refined Write /tmp/hs-design/template.html
    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_write_1',
      title: 'Preparing file…',
      kind: 'edit',
      rawInput: {},
      status: 'in_progress',
    })
    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_write_1',
      title: 'Write /tmp/hs-design/template.html',
      kind: 'edit',
      locations: [{ path: '/tmp/hs-design/template.html' }],
      rawInput: { file_path: '/tmp/hs-design/template.html' },
    })
    const sanitized1 = sanitizeSessionForClient(sess)
    const writeEntry = sanitized1.entries.find((e) => e.toolCallId === 'tc_write_1')
    assert.equal(writeEntry.title, 'Write /tmp/hs-design/template.html')
    assert.equal(writeEntry.command, 'write /tmp/hs-design/template.html')
    assert.equal(writeEntry.category, 'edit')

    // 2. Bash tool: Terminal -> npm test + streaming terminal_output_delta + final replace
    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_bash_1',
      title: 'Terminal',
      kind: 'execute',
      rawInput: {},
      status: 'in_progress',
    })
    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_bash_1',
      title: 'npm test',
      kind: 'execute',
      rawInput: { command: 'npm test' },
    })
    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_bash_1',
      _meta: { terminal_output_delta: { terminal_id: 'tc_bash_1', data: 'line 1\n' } },
    })
    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_bash_1',
      _meta: { terminal_output_delta: { terminal_id: 'tc_bash_1', data: 'line 2\n' } },
    })
    const mid = sanitizeSessionForClient(sess).entries.find((e) => e.toolCallId === 'tc_bash_1')
    assert.equal(mid.title, 'npm test')
    assert.equal(mid.command, 'npm test')
    assert.equal(mid.category, 'shell')
    assert.equal(mid.output, 'line 1\nline 2\n')
    assert.equal(mid.status, 'running')

    host._handleAcpSessionUpdate(sess, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_bash_1',
      status: 'completed',
      _meta: { terminal_output: { terminal_id: 'tc_bash_1', data: 'line 1\nline 2\nDONE' } },
    })
    const done = sanitizeSessionForClient(sess).entries.find((e) => e.toolCallId === 'tc_bash_1')
    assert.equal(done.output, 'line 1\nline 2\nDONE')
    assert.equal(done.status, 'done')
    await host.dispose()
  } finally {
    if (prevHome === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
