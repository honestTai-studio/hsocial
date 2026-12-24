import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readSignIns } from '../bridge/agent-signin.mjs'
import { BotManager } from '../bridge/bot-manager.mjs'
import { nextRun, parseSchedule, pickAgent, scheduleText } from '../bridge/bot-routines.mjs'

test('schedules are read, described and computed in local time', () => {
  assert.deepEqual(parseSchedule({ time: '8:05', days: [5, 1, 1] }), { time: '08:05', days: [1, 5] })
  for (const bad of [null, {}, { time: '25:00' }, { time: '08:00', days: [9] }, { time: '08:00', date: '2027-02-31' }, { everyHours: 0 }]) assert.equal(parseSchedule(bad), null)
  assert.equal(scheduleText(parseSchedule({ time: '08:00' })), '每天 08:00')
  assert.equal(scheduleText(parseSchedule({ time: '18:00', days: [1, 2, 3, 4, 5] })), '工作日 18:00')
  assert.equal(scheduleText(parseSchedule({ time: '09:00', days: [0, 3] })), '每周三、周日 09:00')
  const from = new Date(2027, 0, 1, 9, 0).getTime() // a Friday
  assert.equal(nextRun({ time: '08:00' }, from), new Date(2027, 0, 2, 8, 0).getTime())
  assert.equal(nextRun({ time: '09:30' }, from), new Date(2027, 0, 1, 9, 30).getTime())
  assert.equal(nextRun({ time: '08:00', days: [5] }, from), new Date(2027, 0, 8, 8, 0).getTime())
  assert.equal(nextRun({ time: '08:00', date: '2026-12-31' }, from), null)
})

test('the agent is chosen for the user, and a failed or used-up one is avoided', () => {
  const installed = ['codex', 'claude-code', 'kimi']
  const quotas = [{ agentId: 'codex', windows: [{ remainingPercent: 1 }] }, { agentId: 'claude-code', windows: [{ remainingPercent: 80 }, { remainingPercent: 20 }] }]
  assert.equal(pickAgent({ installed, current: 'claude-code', preferred: 'codex', quotas }), 'claude-code')
  assert.equal(pickAgent({ installed, preferred: 'codex', quotas }), 'kimi')
  assert.equal(pickAgent({ installed, current: 'kimi', failed: 'kimi', quotas }), 'claude-code')
  assert.equal(pickAgent({ installed: ['codex'], failed: 'codex' }), 'codex')
  assert.equal(pickAgent({ installed: [] }), '')
  assert.equal(pickAgent({ installed, preferred: 'claude-code', signIns: { 'claude-code': false, codex: false, kimi: null } }), 'kimi')
})

async function setup(t, options = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-routines-'))
  const sessions = new Map()
  const prompts = []
  const acpHost = {
    store: { getSession: (id) => sessions.get(id) ?? null },
    listAgents: async () => ({ agents: [{ id: 'codex', installed: true }, { id: 'claude-code', installed: true }] }),
    createSession: (o) => { const s = { id: `s${sessions.size + 1}`, entries: [], ...o }; sessions.set(s.id, s); return s },
    sendPrompt: async (p) => { prompts.push(p); return { ok: true } },
  }
  const make = () => new BotManager({ homeDir, acpHost, autoSeedDefault: true, ...options })
  const mgr = make()
  await mgr.init()
  t.after(async () => { mgr.dispose(); await rm(homeDir, { recursive: true, force: true }) })
  return { mgr, make, prompts, sessions, bot: mgr.bots[0] }
}
const reply = (mgr, bot, id, text) => mgr._applyAutonomousActions(bot, { id, text }, bot.mainSessionId)

test('an agent without an account is not used, and the app is told', async (t) => {
  let signIns = { codex: false, 'claude-code': true }
  const { mgr, bot, sessions } = await setup(t, { readSignIns: async () => signIns })
  await mgr.sendChatMessage({ botId: bot.id, text: '你好' })
  assert.equal(sessions.get(mgr.bots[0].mainSessionId).agentId, 'claude-code')
  assert.deepEqual(mgr.getSnapshot().signIns, signIns)
  signIns = { codex: false, 'claude-code': false }
  await mgr.refreshSignIns()
  assert.deepEqual(mgr.getSnapshot().signIns, signIns)
})

test('accounts are found without reading anything out of them', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'hsocial-signin-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const read = (options) => readSignIns(['claude-code', 'codex', 'kimi'], { home, env: {}, ...options })
  assert.deepEqual(await read(), { 'claude-code': false, codex: false, kimi: false })
  assert.deepEqual(await read({ providers: async (id) => id === 'codex' }), { 'claude-code': false, codex: true, kimi: false })
  await mkdir(join(home, '.claude'))
  await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'example' } }))
  assert.deepEqual(await read(), { 'claude-code': true, codex: false, kimi: false })
})

test('assistants made on a computer stay in the file but do nothing there', async (t) => {
  const { mgr } = await setup(t, { autoSeedDefault: false, autonomous: false })
  assert.equal(mgr.bots.length, 0)
  assert.equal(mgr._routineTimer, undefined)
})

test('saying it sets a routine, runs it once in the conversation, and saying it stops it', async (t) => {
  const { mgr, make, prompts, bot } = await setup(t)
  await mgr.sendChatMessage({ botId: bot.id, text: '每天早上八点看邮件' })
  await reply(mgr, bot, 'e1', '好 <<<BOT_ROUTINE:{"title":"早报","time":"08:00","prompt":"看未读邮件"}>>>')
  const [routine] = mgr.getSnapshot().bots[0].routines
  assert.deepEqual([routine.title, routine.scheduleText, routine.enabled], ['早报', '每天 08:00', true])

  await mgr.runDueRoutines(routine.nextAt - 1)
  assert.equal(prompts.length, 1)
  await Promise.all([mgr.runDueRoutines(routine.nextAt + 1000), mgr.runDueRoutines(routine.nextAt + 1000)])
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].text, /\[定时：早报\] 看未读邮件/)
  assert.equal(prompts[1].sessionId, prompts[0].sessionId)

  const again = make()
  await again.init()
  assert.ok(again.bots[0].routines[0].nextAt > routine.nextAt)
  again.dispose()

  await reply(mgr, bot, 'e2', '<<<BOT_ROUTINE:{"title":"早报","time":"09:30","prompt":"看未读邮件"}>>>')
  assert.deepEqual(bot.routines.map((r) => r.schedule.time), ['09:30'])
  await reply(mgr, bot, 'e3', '<<<BOT_ROUTINE_OFF:{"title":"早报"}>>>')
  assert.equal(bot.routines[0].enabled, false)
})

test('after a long sleep an old briefing is skipped, not sent late', async (t) => {
  const { mgr, prompts, bot } = await setup(t)
  const routine = await mgr.setRoutine(bot.id, { title: '早报', time: '08:00', prompt: 'x' })
  const due = routine.nextAt
  await mgr.runDueRoutines(due + 20 * 60 * 60_000)
  assert.equal(prompts.length, 0)
  assert.ok(bot.routines[0].nextAt > due)
})

test('a mail is sent only after approval, with the edited text, and never twice', async (t) => {
  const sent = []
  let error = new Error('Invalid address')
  const { mgr, bot } = await setup(t, { sendMail: async (d) => { await new Promise((r) => setTimeout(r, 5)); if (error) throw error; sent.push([d.mail.tool, d.content]) } })
  const { sessionId } = await mgr.sendChatMessage({ botId: bot.id, text: '回陈宇' })
  const mail = { tool: 'reply', input: { messageId: 'm1', body: '可以' }, to: ['chen@example.com'], cc: [], bcc: [], subject: '回复：报价', body: '可以' }
  assert.equal(await mgr.addMailDraft('someone-else', mail), false)
  assert.equal(await mgr.addMailDraft(sessionId, mail), true)
  const [draft] = mgr.getSnapshot().drafts
  assert.deepEqual([draft.actionType, draft.title, draft.email.to, draft.mail], ['email', '回复：报价', ['chen@example.com'], undefined])

  await assert.rejects(mgr.resolveDraft({ draftId: draft.id, decision: 'approve' }), /Invalid address/)
  assert.equal(mgr.drafts[0].status, 'pending')
  error = null
  const results = await Promise.allSettled([1, 2].map(() => mgr.resolveDraft({ draftId: draft.id, decision: 'approve', editedContent: '周四可以' })))
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(sent, [['reply', '周四可以']])
  assert.equal(mgr.drafts[0].status, 'approved')
})

test('an agent cannot fake a mail card through its text', async (t) => {
  const { mgr, bot } = await setup(t, { sendMail: () => assert.fail('sent') })
  await mgr.createDraft({ botId: bot.id, title: 'x', actionType: 'email', content: 'y' })
  assert.equal(mgr.drafts[0].actionType, 'publish')
  await mgr.resolveDraft({ draftId: mgr.drafts[0].id, decision: 'approve' })
})

test('signing in continues what was asked', async (t) => {
  let connected = false
  const { mgr, prompts, bot } = await setup(t, { googleConnected: () => connected })
  const { sessionId } = await mgr.sendChatMessage({ botId: bot.id, text: '看邮件' })
  mgr.needGoogle(sessionId)
  mgr.needGoogle(sessionId)
  assert.deepEqual(mgr.getSnapshot().bots[0].needs.map((n) => n.kind), ['google'])
  connected = true
  await mgr.onGoogleConnected()
  assert.equal(mgr.getSnapshot().bots[0].needs.length, 0)
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].text, /已登录/)
  await mgr.onGoogleConnected()
  assert.equal(prompts.length, 2)
})
