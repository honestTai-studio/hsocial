import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BotManager } from '../bridge/bot-manager.mjs'
import { MobileLink } from '../bridge/mobile-link.mjs'
import {
  describeTrigger,
  legacyScheduleToTrigger,
  nextTriggerTime,
  normalizeTrigger,
  parseCronExpr,
  previewTriggerRuns,
  zonedParts,
} from '../bridge/schedule-expr.mjs'
import { renderPromptTemplate, SCHEDULER_METHODS, SchedulerService, schedulerRpc } from '../bridge/scheduler-service.mjs'
import { AcpHost } from '../bridge/acp-host.mjs'

function makeMockAcpHost() {
  const sessions = new Map()
  const activeRuns = new Map()
  const prompts = []
  const cancelled = []
  return {
    sessions,
    activeRuns,
    prompts,
    cancelled,
    store: {
      getSession: (id) => sessions.get(id) ?? null,
    },
    listAgents: async () => ({
      agents: [
        { id: 'codex', name: 'Codex', installed: true },
        { id: 'claude-code', name: 'Claude Code', installed: true },
      ],
    }),
    createSession: (opts) => {
      const s = {
        id: `acp_s${sessions.size + 1}`,
        entries: [],
        usage: { totalTokens: 0 },
        ...opts,
      }
      sessions.set(s.id, s)
      return s
    },
    sendPrompt: async (p) => {
      prompts.push(p)
      activeRuns.set(p.sessionId, { id: `run_${prompts.length}` })
      return { ok: true }
    },
    cancelPrompt: (sid) => {
      cancelled.push(sid)
      activeRuns.delete(sid)
    },
    finishSession: (svc, sid, { text = '任务已完成，输出见 exports/report.md', error = null, tokens = 1234 } = {}) => {
      const s = sessions.get(sid)
      assert.ok(s)
      activeRuns.delete(sid)
      if (error) {
        s.entries.push({ id: `e_${s.entries.length + 1}`, kind: 'error', text: error })
      } else {
        s.entries.push({ id: `e_${s.entries.length + 1}`, kind: 'assistant', text })
      }
      s.usage = { totalTokens: tokens }
      svc.observeSessionEvent({ channel: 'acp:session', sessionId: sid, running: false, session: s })
    },
    askPermission: (svc, sid, cmd = 'rm -rf dist') => {
      const s = sessions.get(sid)
      assert.ok(s)
      s.entries.push({ id: `p_${s.entries.length + 1}`, kind: 'permission', command: cmd, status: 'pending' })
      svc.observeSessionEvent({ channel: 'acp:session', sessionId: sid, running: true, session: s })
    },
  }
}

test('schedule-expr parses 5-field cron, aliases, timezones, leap day, and rejects invalid input', () => {
  const parsed = parseCronExpr('0 9 * * 1-5')
  assert.deepEqual(parsed.minutes.list, [0])
  assert.deepEqual(parsed.hours.list, [9])
  assert.deepEqual(parsed.dows.list, [1, 2, 3, 4, 5])
  assert.equal(parseCronExpr('@daily').expr, '0 0 * * *')
  assert.deepEqual(parseCronExpr('0 8 * * 7').dows.list, [0])

  for (const bad of ['', '* * * *', '60 * * * *', '* 25 * * *', '0 0 31 2 *', 'abc * * * *']) {
    assert.throws(() => normalizeTrigger({ kind: 'cron', expr: bad, timezone: 'Asia/Shanghai' }))
  }
  assert.throws(() => normalizeTrigger({ kind: 'cron', expr: '0 9 * * *', timezone: 'Mars/Phobos' }))

  // Timezone-aware check: 01:00 UTC == 09:00 Asia/Shanghai
  const fromUtc = Date.UTC(2027, 0, 4, 0, 30, 0) // Monday 2027-01-04 08:30 CST
  const trig = normalizeTrigger({ kind: 'cron', expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' })
  const next = nextTriggerTime(trig, fromUtc)
  assert.equal(next, Date.UTC(2027, 0, 4, 1, 0, 0))
  const parts = zonedParts(next, 'Asia/Shanghai')
  assert.deepEqual([parts.year, parts.month, parts.day, parts.hour, parts.minute], [2027, 1, 4, 9, 0])

  // Leap day search (2028 is leap year)
  const leap = nextTriggerTime({ kind: 'cron', expr: '0 0 29 2 *', timezone: 'UTC' }, Date.UTC(2027, 0, 1, 0, 0))
  assert.equal(leap, Date.UTC(2028, 1, 29, 0, 0))

  // Preview 5 runs strictly ascending
  const preview = previewTriggerRuns(trig, 5, fromUtc)
  assert.equal(preview.length, 5)
  for (let i = 1; i < preview.length; i++) assert.ok(preview[i].ts > preview[i - 1].ts)

  // Descriptions
  assert.equal(describeTrigger(trig, 'zh'), '工作日 09:00')
  assert.equal(describeTrigger(trig, 'en'), 'Weekdays 09:00')
})

test('schedule-expr handles interval activeWindow, one-shot, and legacy conversion', () => {
  const intervalTrig = normalizeTrigger({
    kind: 'interval',
    everyMinutes: 30,
    timezone: 'Asia/Shanghai',
    activeWindow: { start: '09:00', end: '22:00', days: [1, 2, 3, 4, 5] },
  })
  // Friday 21:50 CST (13:50 UTC) + 30m = 22:20 CST (outside window) -> jumps to Monday 09:00 CST (01:00 UTC)
  const friLate = Date.UTC(2027, 0, 8, 13, 50, 0) // 2027-01-08 is Friday
  const next = nextTriggerTime(intervalTrig, friLate)
  const p = zonedParts(next, 'Asia/Shanghai')
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute, p.dow], [2027, 1, 11, 9, 0, 1])

  const once = normalizeTrigger({ kind: 'once', runAt: '2027-05-01T10:00', timezone: 'Asia/Shanghai' })
  assert.equal(nextTriggerTime(once, Date.UTC(2027, 4, 1, 1, 0)), Date.UTC(2027, 4, 1, 2, 0))
  assert.equal(nextTriggerTime(once, Date.UTC(2027, 4, 1, 3, 0)), null)

  const fromLegacy = legacyScheduleToTrigger({ time: '08:30', days: [1, 2, 3, 4, 5] }, 'Asia/Shanghai')
  assert.deepEqual(fromLegacy, { kind: 'cron', expr: '30 8 * * 1,2,3,4,5', timezone: 'Asia/Shanghai' })
  assert.deepEqual(legacyScheduleToTrigger({ everyHours: 2 }, 'UTC'), { kind: 'interval', everyMinutes: 120, timezone: 'UTC' })
})

test('SchedulerService executes agent jobs with at-most-once ticks, template vars, session policies, approvals & persistence', async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-sched-'))
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const acpHost = makeMockAcpHost()
  const events = []
  const svc = new SchedulerService({
    homeDir,
    acpHost,
    autoStart: false,
    localHostName: () => 'DevMac',
    emitEvent: (e) => events.push(e),
  })
  await svc.init()
  t.after(() => svc.dispose())

  const job = await svc.saveJob({
    name: '每日代码巡检',
    trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'Asia/Shanghai' },
    executor: {
      kind: 'agent_session',
      prompt: '在 {{host.name}} 上做 {{schedule.name}} ({{date}})，上次：{{last_run.summary}}',
      agentId: 'codex',
      sessionPolicy: 'reuse_dedicated',
    },
    permissionMode: 'confirm_writes',
    policy: { notifyOn: 'always' },
  })
  assert.equal(job.permissionMode, 'confirm_writes')
  assert.ok(job.state.nextRunAt)

  // File permissions check on Unix
  if (process.platform !== 'win32') {
    const st = await stat(join(homeDir, 'schedules.json'))
    assert.equal(st.mode & 0o077, 0)
  }

  // Concurrent ticks at due time fire strictly ONCE
  const dueMs = Date.parse(job.state.nextRunAt)
  await Promise.all([svc.tick(dueMs + 1000), svc.tick(dueMs + 1000)])
  assert.equal(acpHost.prompts.length, 1)
  assert.match(acpHost.prompts[0].text, /DevMac/)
  assert.match(acpHost.prompts[0].text, /每日代码巡检/)
  const firstSid = acpHost.prompts[0].sessionId
  assert.equal(acpHost.sessions.get(firstSid).origin, 'schedule')
  assert.equal(acpHost.sessions.get(firstSid).scheduleId, job.id)

  // Approval waiting surfaces schedule:attention
  acpHost.askPermission(svc, firstSid, 'git push')
  assert.equal(svc.getJob(job.id).state.lastStatus, 'waiting_approval')
  assert.ok(events.some((e) => e.channel === 'schedule:attention' && e.kind === 'approval'))

  // Finish session -> records run ledger with artifacts & tokens
  acpHost.finishSession(svc, firstSid, { text: '全部通过，详见 exports/audit.md', tokens: 2048 })
  await svc.flush()
  const updated = svc.getJob(job.id)
  assert.equal(updated.state.lastStatus, 'succeeded')
  assert.equal(updated.state.succeededRuns, 1)
  const { runs } = await svc.listRuns(job.id)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].tokens, 2048)
  assert.deepEqual(runs[0].artifacts, ['exports/audit.md'])

  // Trigger a second time -> reuse_dedicated reuses same sessionId & injects last_run.summary
  await svc.triggerNow(job.id)
  assert.equal(acpHost.prompts.length, 2)
  assert.equal(acpHost.prompts[1].sessionId, firstSid)
  assert.match(acpHost.prompts[1].text, /exports\/audit\.md/)
  acpHost.finishSession(svc, firstSid, { text: '第二次完成', tokens: 500 })
  await svc.flush()

  // Persistence reload check
  const svc2 = new SchedulerService({ homeDir, acpHost, autoStart: false })
  await svc2.init()
  t.after(() => svc2.dispose())
  assert.equal(svc2.jobs.length, 1)
  assert.equal(svc2.jobs[0].state.succeededRuns, 2)
})

test('SchedulerService handles misfire policies, overlap policies, and circuit breaker', async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-sched-pol-'))
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const acpHost = makeMockAcpHost()
  const events = []
  const svc = new SchedulerService({ homeDir, acpHost, autoStart: false, emitEvent: (e) => events.push(e) })
  await svc.init()
  t.after(() => svc.dispose())

  // 1) Misfire catch_up_window: expired -> skipped
  const j1 = await svc.saveJob({
    name: '早报',
    trigger: { kind: 'cron', expr: '0 8 * * *', timezone: 'UTC' },
    executor: { kind: 'agent_session', prompt: 'briefing' },
    policy: { misfire: 'catch_up_window', catchUpWindowSec: 1800 },
  })
  const due1 = Date.parse(j1.state.nextRunAt)
  const res1 = await svc.tick(due1 + 3600_000) // 1 hour late > 30m window
  assert.equal(res1.dispatched, 0)
  assert.equal(res1.skipped, 1)
  assert.equal(svc.getJob(j1.id).state.lastStatus, 'skipped')

  // 2) Overlap skip vs cancel_previous
  const j2 = await svc.saveJob({
    name: '重叠测试',
    trigger: { kind: 'interval', everyMinutes: 10, timezone: 'UTC' },
    executor: { kind: 'agent_session', prompt: 'work' },
    policy: { overlap: 'skip', maxRetries: 0, circuitBreakerAfter: 2 },
  })
  await svc.triggerNow(j2.id)
  const overlapSkip = await svc.triggerNow(j2.id)
  assert.equal(overlapSkip.skipped, true)
  assert.equal(overlapSkip.reason, 'overlap_skip')

  // 3) Circuit breaker after 2 consecutive failures
  const sid1 = svc.getJob(j2.id).state.activeSessionId
  acpHost.finishSession(svc, sid1, { error: 'RISK_CONTROL blocked' })
  await svc.flush()
  assert.equal(svc.getJob(j2.id).state.consecutiveFailures, 1)
  assert.equal(svc.getJob(j2.id).state.circuitTripped, false)

  await svc.triggerNow(j2.id)
  const sid2 = svc.getJob(j2.id).state.activeSessionId
  acpHost.finishSession(svc, sid2, { error: 'RISK_CONTROL blocked again' })
  await svc.flush()
  assert.equal(svc.getJob(j2.id).state.circuitTripped, true)
  assert.equal(svc.getJob(j2.id).enabled, false)
  assert.ok(events.some((e) => e.channel === 'schedule:attention' && e.kind === 'circuit_breaker'))

  // Reset breaker recovers cleanly
  const recovered = await svc.resetBreaker(j2.id, { enable: true })
  assert.equal(recovered.enabled, true)
  assert.equal(recovered.state.circuitTripped, false)
  assert.equal(recovered.state.consecutiveFailures, 0)
})

test('shell_command runs with 0 tokens on success and escalates to AI only on failure or regex match', async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-sched-shell-'))
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const acpHost = makeMockAcpHost()
  let nextResult = { exitCode: 0, stdout: 'OK 200', stderr: '', aborted: false }
  const svc = new SchedulerService({
    homeDir,
    acpHost,
    autoStart: false,
    shellRunner: async () => nextResult,
  })
  await svc.init()
  t.after(() => svc.dispose())

  const job = await svc.saveJob({
    name: 'API 健康巡检',
    trigger: { kind: 'interval', everyMinutes: 15, timezone: 'UTC' },
    executor: {
      kind: 'shell_command',
      command: 'curl -fsS https://example.com/health',
      escalate: {
        onNonZeroExit: true,
        matchRegex: 'DEGRADED',
        agentPrompt: '排查故障原因',
        agentId: 'claude-code',
        permissionMode: 'readonly',
      },
    },
    permissionMode: 'confirm_writes',
  })

  // Case 1: exit 0 & clean output -> 0 tokens, no AI session created
  await svc.triggerNow(job.id)
  await svc.flush()
  assert.equal(acpHost.prompts.length, 0)
  const r1 = (await svc.listRuns(job.id)).runs[0]
  assert.equal(r1.status, 'succeeded')
  assert.equal(r1.tokens, 0)
  assert.equal(r1.escalated, false)

  // Case 2: exit 1 -> wakes AI agent with redacted command output!
  nextResult = { exitCode: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway sk-secret1234567890abcdef', aborted: false }
  await svc.triggerNow(job.id)
  await svc.flush()
  assert.equal(acpHost.prompts.length, 1)
  assert.match(acpHost.prompts[0].text, /HTTP 502/)
  assert.doesNotMatch(acpHost.prompts[0].text, /sk-secret1234567890abcdef/)
  const diagSid = acpHost.prompts[0].sessionId
  acpHost.finishSession(svc, diagSid, { text: '上游超时，已记录诊断报告', tokens: 888 })
  await svc.flush()
  const r2 = (await svc.listRuns(job.id)).runs[0]
  assert.equal(r2.escalated, true)
  assert.equal(r2.sessionId, diagSid)
  assert.equal(r2.tokens, 888)
})

test('BotManager delegates routines cleanly to SchedulerService and auto-migrates legacy routines', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hsocial-sched-bot-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const acpHost = makeMockAcpHost()
  const scheduler = new SchedulerService({ homeDir: join(dir, 'schedules'), acpHost, autoStart: false })
  await scheduler.init()
  t.after(() => scheduler.dispose())

  const botMgr = new BotManager({
    homeDir: join(dir, 'bots'),
    acpHost,
    scheduler,
    autoSeedDefault: true,
    autonomous: true,
  })
  scheduler.attachBotManager(botMgr)
  await botMgr.init()
  t.after(() => botMgr.dispose())

  // BotManager must not spin up a duplicate interval when SchedulerService is attached
  assert.equal(botMgr._routineTimer, undefined)
  const bot = botMgr.bots[0]
  const rt = await botMgr.setRoutine(bot.id, { title: '晨报', time: '08:30', days: [1, 2, 3, 4, 5], prompt: '看未读邮件' })
  assert.equal(rt.title, '晨报')
  assert.equal(scheduler.jobs.length, 1)
  assert.equal(scheduler.jobs[0].executor.kind, 'bot_task')
  assert.equal(botMgr.getSnapshot().bots[0].routines.length, 1)

  // Toggling via legacy BotManager API updates SchedulerService directly
  await botMgr.toggleRoutine(bot.id, rt.id, false)
  assert.equal(scheduler.jobs[0].enabled, false)

  // Deleting via legacy BotManager API removes it from SchedulerService
  assert.equal(await botMgr.deleteRoutine(bot.id, rt.id), true)
  assert.equal(scheduler.jobs.length, 0)
})

test('Remote schedules RPC enforces readonly/confirm_writes/full grant boundaries via MobileLink', async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-sched-remote-'))
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const acpHost = makeMockAcpHost()
  const scheduler = new SchedulerService({ homeDir, acpHost, autoStart: false })
  await scheduler.init()
  t.after(() => scheduler.dispose())

  const hostId = 'a'.repeat(26)
  const makeLink = (grant) => {
    const link = new MobileLink({
      dispatch: (method, params) => schedulerRpc(scheduler, method, params),
      subscribeEvents: () => () => {},
    })
    link.identity = { hostId }
    const peer = { role: 'peer', grant, deviceId: 'dev1', stage: 'open' }
    link.devices = [{ role: 'peer', grant, deviceId: 'dev1', name: 'Mac' }]
    t.after(() => link.dispose())
    return (method, params = {}) => link.handleMethod(peer, method, { expectedHostId: hostId, ...params })
  }

  const ro = makeLink('readonly')
  const cw = makeLink('confirm_writes')
  const full = makeLink('full')

  // readonly can list & preview, cannot save/toggle/trigger/delete/setSettings
  const listRes = await ro('schedules.list')
  assert.deepEqual(listRes.jobs, [])
  await ro('schedules.preview', { trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' }, count: 2 })
  await assert.rejects(
    ro('schedules.save', { job: { name: 'x', trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' }, executor: { kind: 'agent_session', prompt: 'hi' } } }),
    { code: 'grant_required' },
  )

  // confirm_writes can create agent_session, but permissionMode is clamped down from 'full' -> 'confirm_writes'
  const created = await cw('schedules.save', {
    job: {
      name: '远端巡检',
      trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' },
      executor: { kind: 'agent_session', prompt: 'check' },
      permissionMode: 'full',
    },
  })
  assert.equal(created.job.permissionMode, 'confirm_writes')

  // confirm_writes CANNOT create shell_command or change host settings
  await assert.rejects(
    cw('schedules.save', {
      job: {
        name: 'bad shell',
        trigger: { kind: 'interval', everyMinutes: 10, timezone: 'UTC' },
        executor: { kind: 'shell_command', command: 'echo hi' },
      },
    }),
    { code: 'FORBIDDEN' },
  )
  await assert.rejects(cw('schedules.setSettings', { pausedAll: true }), { code: 'grant_required' })

  // full can create shell_command, and confirm_writes CANNOT save/cancel/toggle/trigger/delete that shell job!
  const shellJob = await full('schedules.save', {
    job: {
      name: '主机脚本',
      trigger: { kind: 'interval', everyMinutes: 30, timezone: 'UTC' },
      executor: { kind: 'shell_command', command: 'echo ok' },
      permissionMode: 'full',
    },
  })
  assert.equal(shellJob.job.executor.kind, 'shell_command')
  await assert.rejects(cw('schedules.save', { job: { id: shellJob.job.id, name: '改名绕过' } }), { code: 'FORBIDDEN' })
  await assert.rejects(cw('schedules.cancelRun', { id: shellJob.job.id }), { code: 'FORBIDDEN' })
  await assert.rejects(cw('schedules.trigger', { id: shellJob.job.id }), { code: 'FORBIDDEN' })
  await assert.rejects(cw('schedules.toggle', { id: shellJob.job.id, enabled: false }), { code: 'FORBIDDEN' })
  await assert.rejects(cw('schedules.delete', { id: shellJob.job.id }), { code: 'FORBIDDEN' })

  // P0-02: readonly never receives raw shell commands or agent prompts; confirm_writes never sees shell commands
  const roSnap = await ro('schedules.list')
  const roShell = roSnap.jobs.find((j) => j.id === shellJob.job.id)
  const roAgent = roSnap.jobs.find((j) => j.id === created.job.id)
  assert.equal(roShell.executor.command, undefined)
  assert.equal(roAgent.executor.prompt, undefined)
  const cwSnap = await cw('schedules.list')
  assert.equal(cwSnap.jobs.find((j) => j.id === shellJob.job.id).executor.command, undefined)
  assert.equal(cwSnap.jobs.find((j) => j.id === created.job.id).executor.prompt, 'check')

  await full('schedules.setSettings', { pausedAll: true })
  assert.equal(scheduler.settings.pausedAll, true)
})

test('workbench_agents.schedule creates directly via shorthands and emits live sync event while guarding elevated ops', async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-sched-mcp-'))
  t.after(() => rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))
  const acpHost = makeMockAcpHost()
  const emitted = []
  const scheduler = new SchedulerService({ homeDir, acpHost, autoStart: false, emitEvent: (e) => emitted.push(e) })
  await scheduler.init()
  t.after(() => scheduler.dispose())

  const approvals = []
  let decision = 'reject'
  const host = Object.create(AcpHost.prototype)
  host.scheduler = scheduler
  host.peerMesh = null
  const session = { id: 'acp_caller', projectId: null }
  const approve = async (label) => {
    approvals.push(label)
    if (decision !== 'allow_once') throw new Error('用户没有同意')
  }
  const live = (perm) => () => {
    if (perm === 'readonly') throw new Error('只读任务不能修改设置')
  }

  // 1) Read-only list works without prompting; create in readonly is rejected
  const emptyList = await host._scheduleTool({ action: 'list' }, session, { live: live('readonly'), approve, effectiveCallerPerm: 'readonly' })
  assert.deepEqual(emptyList.jobs, [])
  await assert.rejects(
    host._scheduleTool({ action: 'create', name: 'x', time: '09:00', prompt: 'hi' }, session, { live: live('readonly'), approve, effectiveCallerPerm: 'readonly' }),
    /只读任务/,
  )

  // 2) Direct creation in confirm_writes using concise shorthands (`time` + `days` + `prompt`) succeeds immediately with 0 approval prompts!
  const directRes = await host._scheduleTool(
    {
      action: 'create',
      name: '每日 PR 复盘',
      time: '09:00',
      days: [1, 2, 3, 4, 5],
      timezone: 'Asia/Shanghai',
      prompt: 'review PRs',
    },
    session,
    { live: live('confirm_writes'), approve, effectiveCallerPerm: 'confirm_writes' },
  )
  assert.equal(approvals.length, 0)
  assert.equal(directRes.job.origin, 'mcp')
  assert.equal(directRes.job.trigger.kind, 'cron')
  assert.equal(directRes.job.trigger.expr, '0 9 * * 1,2,3,4,5')
  assert.equal(scheduler.jobs.length, 1)
  // Emits schedules:updated with lastChange.action='created' so Desktop UI shows it immediately
  const createdEv = emitted.find((e) => e.channel === 'schedules:updated' && e.lastChange?.action === 'created')
  assert.ok(createdEv)
  assert.equal(createdEv.lastChange.job.id, directRes.job.id)

  // 3) Elevated shell_command in confirm_writes still prompts for confirmation (denied -> blocked)
  await assert.rejects(
    host._scheduleTool(
      {
        action: 'create',
        name: '高危脚本',
        every_minutes: 10,
        command: 'echo probe',
      },
      session,
      { live: live('confirm_writes'), approve, effectiveCallerPerm: 'confirm_writes' },
    ),
    /用户没有同意/,
  )
  assert.equal(approvals.length, 1)
  assert.equal(scheduler.jobs.length, 1)

  // 4) Full mode creates shell_command directly without extra prompt
  const fullShell = await host._scheduleTool(
    {
      action: 'create',
      name: '全权巡检',
      every_minutes: 15,
      command: 'echo ok',
      escalate_prompt: 'diagnose failure',
    },
    session,
    { live: live('full'), approve, effectiveCallerPerm: 'full' },
  )
  assert.equal(approvals.length, 1)
  assert.equal(fullShell.job.executor.kind, 'shell_command')
  assert.equal(fullShell.job.executor.escalate.agentPrompt, 'diagnose failure')
  assert.ok(SCHEDULER_METHODS.includes('schedules.list'))
  assert.match(renderPromptTemplate('{{schedule.name}} @ {{host.name}}', { job: directRes.job, hostName: 'Server' }), /每日 PR 复盘 @ Server/)
})
