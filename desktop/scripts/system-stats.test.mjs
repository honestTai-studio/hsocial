import assert from 'node:assert/strict'
import test from 'node:test'
import { MobileLink, collectSystemTelemetry } from '../bridge/mobile-link.mjs'
import { liveSystemStats } from '../bridge/system-stats.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('Live stats stay within bounds and get fresher on the next look', async () => {
  await sleep(220)
  const a = liveSystemStats()
  assert.ok(a.cpuCores >= 1)
  assert.ok(a.totalMemMB > 0 && a.freeMemMB >= 0 && a.memUsedMB >= 0)
  assert.ok(a.memUsedMB <= a.totalMemMB)
  assert.ok(a.cpuPercent == null || (a.cpuPercent >= 0 && a.cpuPercent <= 100))
  assert.ok(a.memPercent == null || (a.memPercent >= 0 && a.memPercent <= 100))
  if (process.platform === 'win32') assert.equal(a.loadAvg, null)
  else assert.ok(a.loadAvg === null || (a.loadAvg.length === 3 && a.loadAvg.every((v) => v >= 0)))
  if (a.diskTotalMB != null) assert.ok(a.diskTotalMB >= a.diskFreeMB && a.diskPercent >= 0 && a.diskPercent <= 100)
  await sleep(260)
  const b = liveSystemStats()
  assert.equal(typeof b.cpuPercent, 'number', 'the second sample covers the time in between')
  assert.ok(b.cpuPercent >= 0 && b.cpuPercent <= 100)
  const t = collectSystemTelemetry(Date.now() - 5000)
  assert.equal(t.platform, process.platform)
  assert.ok(t.osLabel.length > 0 && t.appUptimeSec >= 5)
  assert.equal(typeof t.cpuPercent, 'number')
})

test('Computers, phones and this app read the same numbers', async (t) => {
  const link = new MobileLink({ dispatch: async () => ({}), subscribeEvents: () => () => {}, homeDir: '/tmp/hs-stats-none', lanHost: '127.0.0.1', lanPort: 0, advertiseLan: false })
  t.after(() => { try { link.dispose() } catch {} })
  const phone = { role: 'mobile', grant: 'full', deviceId: 'p', stage: 'open' }
  const peer = { role: 'peer', grant: 'confirm_writes', deviceId: 'q', stage: 'open' }
  for (const p of [phone, peer]) {
    await sleep(200)
    const s = await link.handleMethod(p, 'system.stats', {})
    assert.equal(s.platform, process.platform)
    assert.ok(s.totalMemMB > 0 && s.cpuPercent >= 0 && s.cpuPercent <= 100)
  }
  await assert.rejects(link.handleMethod(phone, 'updater.install', {}), { code: 'restricted' }, 'other methods stay closed')
})
