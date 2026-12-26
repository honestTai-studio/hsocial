import assert from 'node:assert/strict'
import { test } from 'node:test'
import { digestSession } from '../bridge/mobile-link.mjs'
import { commandFits, islandItemFor, sortIslandItems, waitingCount } from '../src/lib/island-queue.ts'
import { attentionFromDigest, attentionFromEntries, attentionKind, collectNeeds, resolveScopeHost } from '../src/lib/session-attention.ts'
import { formatShortcut, detectShortcutPlatform } from '../src/lib/shortcut.ts'
import { runnableCommand } from '../src/lib/runnable-command.ts'
import { createUsageCache } from '../src/lib/usage-cache.ts'
import {
  PANEL_STANDARD_WIDTH,
  controlState,
  toggleTerminalSplit,
  railToolAvailability,
  snapPanelWidth,
  togglePanelWidth,
  wideWidthFor,
} from '../src/lib/panel-tools.ts'

function memoryStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _map: m,
  }
}

test('usage cache returns the last snapshot across remounts and cold starts', () => {
  const storage = memoryStorage()
  let now = 1_000
  const cache = createUsageCache(storage, () => now)
  assert.equal(cache.peek('quotas'), null)
  cache.put('quotas', { providers: [{ agentId: 'codex', windows: [] }], checkedAt: '2026-12-22T08:00:00Z' })

  // Same session (view unmounted and mounted again)
  assert.equal(cache.peek('quotas')?.value.providers[0].agentId, 'codex')

  // Cold start: a fresh cache instance reads the persisted copy
  now = 5_000
  const reopened = createUsageCache(storage, () => now)
  const hit = reopened.peek('quotas')
  assert.equal(hit?.value.checkedAt, '2026-12-22T08:00:00Z')
  assert.equal(hit?.savedAt, 1_000)
})

test('usage cache drops snapshots older than the max age and survives corrupt storage', () => {
  const storage = memoryStorage()
  let now = 0
  const cache = createUsageCache(storage, () => now, 60_000)
  cache.put('summary', { today: { totalTokens: 5 } })
  now = 61_000
  assert.equal(cache.peek('summary'), null)
  assert.equal(storage._map.size, 0, 'expired entry is removed from storage')

  storage.setItem('hsocial.usage-cache.v1.summary', '{not json')
  assert.equal(createUsageCache(storage, () => now).peek('summary'), null)

  const throwing = { getItem() { throw new Error('denied') }, setItem() { throw new Error('quota') }, removeItem() {} }
  const resilient = createUsageCache(throwing, () => now)
  resilient.put('summary', { ok: true })
  assert.deepEqual(resilient.peek('summary')?.value, { ok: true }, 'falls back to memory when storage fails')
})

test('shortcut labels follow the client platform', () => {
  assert.equal(formatShortcut('mod+b', 'mac'), '⌘B')
  assert.equal(formatShortcut('mod+b', 'other'), 'Ctrl+B')
  assert.equal(formatShortcut('mod+,', 'other'), 'Ctrl+,')
  assert.equal(formatShortcut('mod+`', 'mac'), '⌘`')
  assert.equal(formatShortcut('mod+alt+c', 'mac'), '⌥⌘C')
  assert.equal(formatShortcut('mod+shift+p', 'other'), 'Ctrl+Shift+P')
  assert.equal(detectShortcutPlatform({ platform: 'MacIntel', userAgent: '' }), 'mac')
  assert.equal(detectShortcutPlatform({ platform: 'Win32', userAgent: 'Windows NT 10.0' }), 'other')
  assert.equal(detectShortcutPlatform({ platform: 'Linux x86_64', userAgent: 'X11; Linux' }), 'other')
})

const zh = (z) => z

test('right rail keeps every tool slot and explains unavailable ones per host', () => {
  const local = railToolAvailability({ hostId: 'local', canInspect: true }, zh)
  assert.deepEqual(Object.keys(local).sort(), ['browser', 'code', 'computer', 'preview', 'simulator', 'terminal'])
  assert.ok(Object.values(local).every((a) => a.available))

  const winLocal = railToolAvailability({ hostId: 'local', platform: 'win32', canInspect: true }, zh)
  assert.equal(winLocal.computer.available, false)
  assert.equal(winLocal.simulator.available, false)
  assert.equal(winLocal.browser.available, true)
  assert.equal(winLocal.terminal.available, true)

  const linux = railToolAvailability({ hostId: 'peer-1', hostName: 'build-server', headless: true, canInspect: true }, zh)
  assert.equal(linux.code.available, true)
  assert.equal(linux.preview.available, true)
  assert.equal(linux.terminal.available, true, 'a server has a terminal')
  assert.equal(railToolAvailability({ hostId: 'peer-1', headless: true, canInspect: false }, zh).terminal.available, false)
  assert.equal(railToolAvailability({ hostId: 'peer-3', canInspect: true }, zh).terminal.available, false, 'another computer uses Remote Desktop')
  for (const id of ['browser', 'computer', 'simulator']) {
    assert.equal(linux[id].available, false, id)
    assert.ok(linux[id].reason && linux[id].reason.length > 8, id)
  }
  assert.match(linux.browser.reason, /无头/)

  const readonly = railToolAvailability({ hostId: 'peer-2', hostName: 'office-pc', canInspect: false }, zh)
  assert.equal(readonly.code.available, false)
  assert.match(readonly.code.reason, /完全访问/)
})

test('side panel width has two presets; toggle flips and drag snaps near them', () => {
  const container = 1180
  const wide = wideWidthFor(container)
  assert.ok(wide > PANEL_STANDARD_WIDTH + 100 && wide <= 900)
  assert.ok(container - wide >= 360, 'chat keeps at least 360px')
  assert.equal(togglePanelWidth(PANEL_STANDARD_WIDTH, container), wide)
  assert.equal(togglePanelWidth(wide, container), PANEL_STANDARD_WIDTH)
  assert.equal(snapPanelWidth(PANEL_STANDARD_WIDTH + 25, container), PANEL_STANDARD_WIDTH)
  assert.equal(snapPanelWidth(wide - 30, container), wide)
  const free = Math.round((PANEL_STANDARD_WIDTH + wide) / 2)
  assert.equal(snapPanelWidth(free, container), free)
  assert.equal(snapPanelWidth(10, container), 320)
  // Narrow windows never squeeze the conversation below 360px.
  assert.ok(900 - wideWidthFor(900) >= 360)
})

test('"needs you" counts questions and approvals, and lets errors go once seen', () => {
  const ask = { kind: 'question', status: 'pending' }
  const approve = { kind: 'permission', status: 'pending', localOnly: true }
  assert.deepEqual(attentionFromEntries([ask, approve]), { pendingCount: 2, questionCount: 1, failed: false })
  assert.equal(attentionFromEntries([approve], true).pendingCount, 0, 'local-only approvals are not actionable remotely')
  assert.equal(attentionFromEntries([{ kind: 'error' }]).failed, true)
  assert.equal(attentionFromEntries([{ kind: 'error' }, { kind: 'user' }]).failed, false)

  const now = Date.parse('2026-12-22T10:00:00Z')
  const base = { key: 'local:a', online: true, running: false, updatedAt: '2026-12-22T09:00:00.000Z' }
  assert.equal(attentionKind({ ...base, pendingCount: 2, questionCount: 1 }, {}, now), 'question')
  assert.equal(attentionKind({ ...base, pendingCount: 1, running: true }, {}, now), 'approval')
  assert.equal(attentionKind({ ...base, pendingCount: 1, online: false }, {}, now), null)
  assert.equal(attentionKind(base, {}, now), null)
  const failed = { ...base, failed: true }
  assert.equal(attentionKind(failed, {}, now), 'error')
  assert.equal(attentionKind(failed, { 'local:a': base.updatedAt }, now), null)
  assert.equal(attentionKind({ ...failed, updatedAt: '2026-12-22T09:30:00.000Z' }, { 'local:a': base.updatedAt }, now), 'error', 'a new failure comes back')
  assert.equal(attentionKind({ ...failed, parentSessionId: 'p' }, {}, now), null)
  assert.equal(attentionKind({ ...failed, updatedAt: '2026-12-20T09:00:00.000Z' }, {}, now), null)
})

test('paired-device digests report questions and errors without mixing them into approvals', () => {
  const digest = digestSession({ id: 's', entries: [{ id: 'q', kind: 'question', status: 'pending', title: 'secret' }] }, true)
  assert.deepEqual(digest.pending, [])
  assert.equal(digest.tone, 'waiting')
  assert.ok(!JSON.stringify(digest).includes('secret'))
  assert.deepEqual(attentionFromDigest(digest), { pendingCount: 1, questionCount: 1, failed: false })
  assert.equal(attentionFromDigest(digestSession({ id: 's', entries: [{ kind: 'error', text: 'x' }] }, false)).failed, true)
  assert.deepEqual(attentionFromDigest({ pending: [{ id: 'p' }] }), { pendingCount: 1, questionCount: 0, failed: false }, 'older peers')
  assert.equal(resolveScopeHost('gone', ['peer-1']), 'local')
  assert.equal(resolveScopeHost('peer-1', ['peer-1']), 'peer-1')
})

test('split button brings the pinned terminal up, and only switches it off when it is visible', () => {
  const at = (open, split, terminalShown) => toggleTerminalSplit({ open, split, terminalShown })
  assert.deepEqual(at(true, false, false), { split: true, leaveTerminal: false })
  assert.deepEqual(at(true, true, false), { split: false, leaveTerminal: false })
  assert.deepEqual(at(false, true, false), { split: true, leaveTerminal: false }, 'closed panel: show it, do not unpin')
  assert.deepEqual(at(true, false, true), { split: true, leaveTerminal: true }, 'full-height terminal: move it down')
  assert.deepEqual(at(true, true, true), { split: true, leaveTerminal: true })
})

test('control bar only claims a takeover when the agent really used the tool', () => {
  assert.equal(controlState({ held: true, agentUsed: false, using: false }), 'own')
  assert.equal(controlState({ held: true, agentUsed: true, using: false }), 'taken')
  assert.equal(controlState({ held: false, agentUsed: true, using: true }), 'using')
  assert.equal(controlState({ held: false, agentUsed: true, using: false }), 'shared')
})

test('island offers approval only when the whole command is readable', () => {
  assert.equal(commandFits('npm run build:ui'), true)
  assert.equal(commandFits('a\nb\nc'), true)
  assert.equal(commandFits('a\nb\nc\nd'), false)
  assert.equal(commandFits('x'.repeat(150)), true)
  assert.equal(commandFits('x'.repeat(151)), false)
  assert.equal(commandFits('删'.repeat(76)), false, 'wide characters take two columns')
  for (const hidden of ['\u202e', '\u200b', '\u2028', '\x1b']) assert.equal(commandFits(`echo a${hidden}b`), false)
})

test('needs list spans devices, and the island turns rows into cards in priority order', () => {
  const now = Date.parse('2026-12-22T10:00:00.000Z')
  const row = (id, o) => ({ id, title: id, agentId: 'codex', updatedAt: '2026-12-22T09:00:00.000Z', ...o })
  const needs = collectNeeds([
    { hostId: 'local', name: '本机', online: true, running: new Set(['r']), sessions: [row('e', { failed: true, updatedAt: '2026-12-22T09:30:00.000Z' }), row('r', {}), row('reply', {})] },
    { hostId: 'lin', name: 'build-server', online: true, running: new Set(), sessions: [row('q', { questionCount: 1, pendingCount: 1 })] },
    { hostId: 'off', name: 'old', online: false, running: new Set(), sessions: [row('x', { pendingCount: 1 })] },
  ], {}, { 'local:reply': '继续吗？' }, now)
  assert.deepEqual(needs.map((n) => [n.key, n.kind]), [['local:e', 'error'], ['local:reply', 'reply'], ['lin:q', 'question']])

  const opts = { agentName: 'Codex', hostLabel: 'build-server', inlineApprovals: true, reply: '继续吗？' }
  const question = (q, more = []) => [{ id: 'q1', kind: 'question', status: 'pending', questions: [q, ...more] }]
  const single = { id: 'f', prompt: '怎么处理？', kind: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }
  const card = (entries, need = needs[2]) => islandItemFor(need, entries, opts)
  assert.deepEqual(card(question(single)).choice, { questionId: 'q1', fieldId: 'f', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] })
  assert.equal(card(question(single, [single])).choice, undefined, 'several questions open the session')
  assert.equal(card(question({ ...single, kind: 'text' })).choice, undefined)
  const secret = card(question({ ...single, isSecret: true, prompt: '粘贴密钥' }))
  assert.equal(secret.choice, undefined)
  assert.equal(secret.prompt, '', 'nothing about a secret is shown over other apps')
  assert.equal(card([]), null, 'answered elsewhere meanwhile')

  const approve = (command, o = {}, hostId = 'local') =>
    islandItemFor({ ...needs[2], kind: 'approval', hostId }, [{ id: 'p', kind: 'permission', status: 'pending', command, ...o }], opts)
  assert.equal(approve('ls').inline, true)
  assert.equal(approve('x'.repeat(400)).inline, false)
  assert.equal(approve('ls', { localOnly: true }, 'lin'), null)
  assert.equal(islandItemFor({ ...needs[2], kind: 'approval' }, [{ id: 'p', kind: 'permission', status: 'pending', command: 'ls' }], { ...opts, inlineApprovals: false }).inline, false)

  const cards = sortIslandItems([card([{ id: 'e', kind: 'error', text: '## 额度用完\n详情' }], needs[0]), card(null, needs[1]), card(question(single))])
  assert.deepEqual(cards.map((c) => c.kind), ['question', 'reply', 'error'])
  assert.equal(cards[2].text, '额度用完')
  assert.equal(waitingCount([...cards, { ...cards[1], kind: 'done' }]), 3)

  const schedErr = { id: 'sched:1', sessionId: '', hostId: 'local', agentId: 'schedule', agentName: '定时任务', where: '探活 · 本机', kind: 'error', text: '连续失败已熔断', isSchedule: true, tab: 'schedules', scheduleKey: 'local:sch_1' }
  const schedDone = { id: 'sched:2', sessionId: '', hostId: 'local', agentId: 'schedule', agentName: '定时任务', where: '日报 · 本机', kind: 'done', text: '已完成', isSchedule: true, tab: 'schedules', scheduleKey: 'local:sch_2' }
  const ordered = sortIslandItems([schedDone, schedErr])
  assert.deepEqual(ordered.map((c) => c.id), ['sched:1', 'sched:2'])
  assert.equal(waitingCount(ordered), 1)
})

test('Only shell blocks of this system get a Run button, and pasted sessions run just what was typed', () => {
  assert.equal(runnableCommand('bash', 'npm test\n'), 'npm test')
  assert.equal(runnableCommand('console', '$ npm test\nok 3\n$ git status'), 'npm test\ngit status')
  assert.equal(runnableCommand('bash', 'echo "$HOME"\ncd /tmp'), 'echo "$HOME"\ncd /tmp')
  assert.equal(runnableCommand('console', '$ docker run \\\n  image\noutput'), null)
  for (const lang of ['', 'text', 'json', 'python', 'powershell']) assert.equal(runnableCommand(lang, 'ls'), null)
  assert.equal(runnableCommand('bash', '  \n'), null)
  assert.equal(runnableCommand('powershell', 'PS C:\\> dir\nfile.txt', true), 'dir')
  assert.equal(runnableCommand('bash', 'ls', true), null)
})
