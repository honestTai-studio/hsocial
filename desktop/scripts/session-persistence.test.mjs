import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { DashboardStore } from '../bridge/dashboard-store.mjs'
import { AcpHost } from '../bridge/acp-host.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/session-organize.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'esm',
})
const {
  getTimeBucket,
  matchesSessionQuery,
  buildSessionTree,
  sliceVisibleRoots,
  groupByTimeBucket,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)

function withTempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hsocial-session-persist-'))
  const prev = process.env.HSOCIAL_HOME
  process.env.HSOCIAL_HOME = dir
  t.after(() => {
    if (prev === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = prev
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return dir
}

test('Split per-session storage retains >30 sessions without eviction and keeps store.json slim', (t) => {
  const home = withTempHome(t)
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: () => {} })

  for (let i = 0; i < 45; i++) {
    const s = host.createSession({ title: `会话 #${i + 1}`, agentId: 'codex' })
    s.entries.push({ id: `u_${i}`, kind: 'user', text: `第 ${i + 1} 个任务`, at: new Date(Date.now() + i * 1000).toISOString() })
    store.upsertSession(s)
  }
  assert.equal(store.state.acpSessions.length, 45, '超过 30 条时不得截断会话')
  assert.equal(store.saveNow(), true)

  const sessionsDir = join(home, 'dashboard', 'sessions')
  const indexPath = join(sessionsDir, 'index.json')
  assert.ok(existsSync(indexPath), '应写入轻量会话索引 sessions/index.json')
  const storeRaw = JSON.parse(readFileSync(join(home, 'dashboard', 'store.json'), 'utf8'))
  assert.equal(storeRaw.version, 4)
  assert.equal(storeRaw.acpSessions, undefined, 'store.json v4 不应再内嵌巨量 acpSessions 正文')

  const perFiles = readdirSync(sessionsDir).filter((f) => f.endsWith('.json') && f !== 'index.json')
  assert.equal(perFiles.length, 45, '每个会话应单独落盘为 sessions/<id>.json')
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(sessionsDir, perFiles[0])).mode & 0o777, 0o600)
  }

  const reloaded = new DashboardStore(() => {})
  assert.equal(reloaded.state.acpSessions.length, 45, '重启重载后全部 45 个会话都必须完整保留')
  assert.equal(reloaded.listSessions().length, 45)
})

test('Migrates legacy v3 inline store.json and recovers orphaned .ndjson sessions into Archived without resurrecting deleted ones', (t) => {
  const home = withTempHome(t)
  const dashDir = join(home, 'dashboard')
  const sessionsDir = join(dashDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })

  // Legacy v3 store.json with one inline session
  writeFileSync(
    join(dashDir, 'store.json'),
    JSON.stringify({
      version: 3,
      hotSnapshots: {},
      datasets: [],
      operations: [],
      acpSessions: [
        {
          id: 'acp_legacy_01',
          title: '旧版内嵌会话',
          agentId: 'antigravity',
          modelId: 'gemini-neon',
          permissionMode: 'full',
          createdAt: '2026-12-24T08:00:00.000Z',
          updatedAt: '2026-12-24T08:05:00.000Z',
          entries: [{ id: 'u1', kind: 'user', text: '旧版消息', at: '2026-12-24T08:00:00.000Z' }],
          queuedPrompts: [],
        },
      ],
    }),
    { mode: 0o600 },
  )

  // Orphaned .ndjson file evicted by the legacy 30-session cap
  const ndjsonLines = [
    { seq: 1, id: 'ev_1', type: 'turn.start', at: '2026-12-22T10:00:00.000Z', payload: { turnId: 't1', agentId: 'claude-code', modelId: 'claude-opus', permissionMode: 'confirm_writes' } },
    { seq: 2, id: 'ev_2', type: 'entry.user', at: '2026-12-22T10:00:01.000Z', payload: { turnId: 't1', entryId: 'u_lost', text: '帮我排查 indie-site 部署脚本\n第二行详情' } },
    { seq: 3, id: 'ev_3', type: 'step.status', at: '2026-12-22T10:00:02.000Z', payload: { stepId: 'st_1', category: 'shell', label: '检查配置', status: 'running' } },
    { seq: 4, id: 'ev_4', type: 'step.status', at: '2026-12-22T10:00:05.000Z', payload: { stepId: 'st_1', category: 'shell', label: '检查配置', status: 'done' } },
    { seq: 5, id: 'ev_5', type: 'assistant.final', at: '2026-12-22T10:00:10.000Z', payload: { turnId: 't1', entryId: 'a_lost', text: '已定位到端口映射问题。' } },
    { seq: 6, id: 'ev_6', type: 'turn.end', at: '2026-12-22T10:00:10.500Z', payload: { turnId: 't1', status: 'completed' } },
  ]
  writeFileSync(
    join(sessionsDir, 'acp_evicted_99.ndjson'),
    `${ndjsonLines.map((l) => JSON.stringify(l)).join('\n')}\n`,
    { mode: 0o600 },
  )

  const store = new DashboardStore(() => {})
  assert.equal(store.recoveredSessionCount, 1)
  const legacy = store.getSession('acp_legacy_01')
  assert.ok(legacy, '旧版内嵌会话应自动迁移')
  assert.equal(legacy.archived, undefined)

  const recovered = store.getSession('acp_evicted_99')
  assert.ok(recovered, '被旧 30 条上限挤掉的 .ndjson 会话应自动找回')
  assert.equal(recovered.archived, true, '找回的历史会话应默认放入归档')
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.title, '帮我排查 indie-site 部署脚本')
  assert.equal(recovered.agentId, 'claude-code')
  assert.equal(recovered.entries.filter((e) => e.kind === 'tool').length, 1, '同一 stepId 的 running/done 应去重合并')
  assert.equal(recovered.entries.find((e) => e.kind === 'assistant')?.text, '已定位到端口映射问题。')

  // Deleting a recovered session removes both .json and .ndjson so it never resurrects
  const host = new AcpHost({ store, emitEvent: () => {} })
  assert.equal(host.deleteSession('acp_evicted_99'), true)
  assert.equal(existsSync(join(sessionsDir, 'acp_evicted_99.json')), false)
  assert.equal(existsSync(join(sessionsDir, 'acp_evicted_99.ndjson')), false)

  const afterReload = new DashboardStore(() => {})
  assert.equal(afterReload.getSession('acp_evicted_99'), null, '用户显式删除的会话不得再次复活')
  assert.ok(afterReload.getSession('acp_legacy_01'))
})

test('Corrupt store.json or index.json is backed up instead of wiping persisted sessions', (t) => {
  const home = withTempHome(t)
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: () => {} })
  const safe = host.createSession({ title: '不能丢失的重要会话', agentId: 'codex' })
  store.saveNow()

  const dashDir = join(home, 'dashboard')
  const sessionsDir = join(dashDir, 'sessions')
  writeFileSync(join(dashDir, 'store.json'), '{broken json!!!', { mode: 0o600 })
  writeFileSync(join(sessionsDir, 'index.json'), '<<<corrupt', { mode: 0o600 })

  const warnings = []
  const recoveredStore = new DashboardStore((ev) => warnings.push(ev))
  assert.ok(recoveredStore.getSession(safe.id), 'store.json 与 index.json 损坏时单会话文件仍须完整保留')
  assert.ok(readdirSync(dashDir).some((f) => f.startsWith('store.json.corrupt.')), '损坏的 store.json 必须留下备份文件')
  assert.ok(readdirSync(sessionsDir).some((f) => f.startsWith('index.json.corrupt.')), '损坏的 index.json 必须留下备份文件')
  assert.ok(warnings.some((w) => w.reason === 'persist_warning'))
})

test('Pin, Archive, Restore, and Batch Archive preserve updatedAt and protect pinned/running/pending sessions', (t) => {
  withTempHome(t)
  const store = new DashboardStore(() => {})
  const host = new AcpHost({ store, emitEvent: () => {} })

  const baseMs = Date.now() - 10 * 86_400_000
  const mk = (title, daysAgo, extra = {}) => {
    const iso = new Date(Date.now() - daysAgo * 86_400_000).toISOString()
    const s = host.createSession({ title, agentId: 'codex' })
    s.createdAt = iso
    s.updatedAt = iso
    Object.assign(s, extra)
    store.upsertSession(s, { touchUpdatedAt: false })
    return s
  }

  const pinnedOld = mk('置顶旧会话', 8, { projectId: 'p1', projectName: 'proj1' })
  const runningOld = mk('运行中旧会话', 7, { projectId: 'p1', projectName: 'proj1' })
  const pendingOld = mk('待确认旧会话', 6, {
    projectId: 'p1',
    projectName: 'proj1',
    entries: [{ id: 'perm_1', kind: 'permission', command: 'rm', status: 'pending', at: new Date(baseMs).toISOString() }],
  })
  const idleOld1 = mk('空闲旧会话1', 5, { projectId: 'p1', projectName: 'proj1' })
  const idleOld2 = mk('空闲旧会话2', 4, { projectId: 'p1', projectName: 'proj1' })
  const idleNew1 = mk('近期会话1', 1, { projectId: 'p1', projectName: 'proj1' })
  const idleNew2 = mk('近期会话2', 0.2, { projectId: 'p1', projectName: 'proj1' })
  const botSess = mk('助理会话', 9)

  // Pinning & renaming must NOT falsely overwrite updatedAt
  const beforePinTs = pinnedOld.updatedAt
  host.updateSessionConfig({ sessionId: pinnedOld.id, pinned: true })
  assert.equal(pinnedOld.pinned, true)
  assert.equal(pinnedOld.updatedAt, beforePinTs, '置顶操作不得篡改 updatedAt')

  // Archiving a running session must be rejected
  host.activeRuns.set(runningOld.id, { turnId: 't_live', permissionMode: 'readonly' })
  assert.throws(() => host.updateSessionConfig({ sessionId: runningOld.id, archived: true }), /正在执行中/)

  // Archiving a normal session sets archived + archivedAt without altering updatedAt
  const beforeArchiveTs = idleOld1.updatedAt
  host.updateSessionConfig({ sessionId: idleOld1.id, archived: true })
  assert.equal(idleOld1.archived, true)
  assert.ok(idleOld1.archivedAt)
  assert.equal(idleOld1.updatedAt, beforeArchiveTs, '归档操作不得篡改 updatedAt')

  // Restoring unarchives cleanly
  host.updateSessionConfig({ sessionId: idleOld1.id, archived: false })
  assert.equal(idleOld1.archived, undefined)

  // Batch archive: keepRecentPerProject = 2 should archive idleOld1 & idleOld2 while protecting pinned, running, pending, bot
  const batch = host.archiveSessions({ keepRecentPerProject: 2, excludeIds: [botSess.id] })
  assert.deepEqual(new Set(batch.archivedIds), new Set([idleOld1.id, idleOld2.id]))
  assert.equal(pinnedOld.archived, undefined, '置顶会话受保护')
  assert.equal(runningOld.archived, undefined, '运行中会话受保护')
  assert.equal(pendingOld.archived, undefined, '待确认会话受保护')
  assert.equal(botSess.archived, undefined, '助理排除列表受保护')
  assert.equal(idleNew1.archived, undefined)
  assert.equal(idleNew2.archived, undefined)

  // Survives restart
  const reloaded = new DashboardStore(() => {})
  assert.equal(reloaded.getSession(pinnedOld.id)?.pinned, true)
  assert.equal(reloaded.getSession(idleOld1.id)?.archived, true)
  assert.equal(reloaded.getSession(idleNew1.id)?.archived, undefined)
})

test('Frontend session-organize helpers: date buckets, search, collapsible tree, and smart 5-item cap', () => {
  const now = new Date(2026, 11, 25, 22, 0, 0) // local 2026-12-25 22:00
  const isoAt = (daysAgo, hour = 12) => new Date(2026, 11, 25 - daysAgo, hour, 0, 0).toISOString()

  assert.equal(getTimeBucket(isoAt(0, 9), now), 'today')
  assert.equal(getTimeBucket(isoAt(1, 23), now), 'yesterday')
  assert.equal(getTimeBucket(isoAt(4, 10), now), 'week')
  assert.equal(getTimeBucket(isoAt(10, 10), now), 'older')

  const mkSummary = (id, daysAgo, extra = {}) => ({
    id,
    title: `Task ${id}`,
    agentId: 'antigravity',
    modelId: 'gemini-neon',
    effort: null,
    permissionMode: 'full',
    createdAt: isoAt(daysAgo),
    updatedAt: isoAt(daysAgo),
    entryCount: 4,
    ...extra,
  })

  assert.equal(matchesSessionQuery(mkSummary('a', 0, { title: '修复登录跳转', projectName: 'sub2api' }), 'sub2api 登录'), true)
  assert.equal(matchesSessionQuery(mkSummary('a', 0, { title: '修复登录跳转', projectName: 'sub2api' }), 'hsocial'), false)

  // Tree with parent + 2 children
  const list = [
    mkSummary('p1', 0),
    mkSummary('c1', 0, { parentSessionId: 'p1', delegateRole: 'iOS 开发' }),
    mkSummary('c2', 0, { parentSessionId: 'p1', delegateRole: '后端' }),
    mkSummary('p2', 0),
    mkSummary('p3', 1),
    mkSummary('p4', 1),
    mkSummary('p5', 2),
    mkSummary('p6', 3),
    mkSummary('p7', 8),
  ]
  const roots = buildSessionTree(list)
  assert.equal(roots.length, 7, '两个子会话应归拢到 p1 下，根列表为 7 条')
  assert.equal(roots[0].descendantCount, 2)

  // Collapsed cap=5 must still surface p7 if p7 is currently running
  const sliced = sliceVisibleRoots(roots, {
    limit: 5,
    expanded: false,
    runningIds: new Set(['p7']),
    selectedId: null,
  })
  assert.deepEqual(
    sliced.visible.map((n) => n.session.id),
    ['p1', 'p2', 'p3', 'p4', 'p5', 'p7'],
  )
  assert.equal(sliced.hiddenCount, 1)

  const buckets = groupByTimeBucket(roots, (n) => n.session.updatedAt, now)
  assert.deepEqual(
    buckets.map((b) => b.key),
    ['today', 'yesterday', 'week', 'older'],
  )
})
