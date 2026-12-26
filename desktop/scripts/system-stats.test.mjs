import assert from 'node:assert/strict'
import test from 'node:test'
import { MobileLink, collectSystemTelemetry, collectSystemTelemetryDetailed } from '../bridge/mobile-link.mjs'
import {
  deriveMemoryPressure,
  liveSystemStats,
  liveSystemStatsDetailed,
  normalizeAppGroupName,
  parseDarwinSysctlMemory,
  parseDarwinVmStat,
  parseLinuxMeminfo,
  parseLinuxPsiMemory,
  parseUnixPsOutput,
  parseWindowsTasklistCsv,
  sanitizeProcessName,
  summarizeProcesses,
} from '../bridge/system-stats.mjs'
import {
  appendStatsHistory,
  buildMemorySnapshotMarkdown,
  computeMetricStats,
  formatMemoryCompactPair,
  formatMemoryMB,
  memorySegmentsFromBreakdown,
  resolveMemoryTone,
} from '../src/lib/memory-format.ts'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('Live stats stay within bounds and get fresher on the next look', async () => {
  await sleep(220)
  const a = liveSystemStats()
  assert.ok(a.cpuCores >= 1)
  assert.ok(a.totalMemMB > 0 && a.freeMemMB >= 0 && a.memUsedMB >= 0)
  assert.ok(a.memUsedMB <= a.totalMemMB)
  assert.ok(a.cpuPercent == null || (a.cpuPercent >= 0 && a.cpuPercent <= 100))
  assert.ok(a.memPercent == null || (a.memPercent >= 0 && a.memPercent <= 100))
  assert.ok(['normal', 'warn', 'critical'].includes(a.memPressure))
  assert.ok(a.appMemory && a.appMemory.rssMB > 0 && a.appMemory.heapUsedMB > 0 && a.appMemory.bridgePid === process.pid)
  if (process.platform === 'win32') assert.equal(a.loadAvg, null)
  else assert.ok(a.loadAvg === null || (a.loadAvg.length === 3 && a.loadAvg.every((v) => v >= 0)))
  if (a.diskTotalMB != null) assert.ok(a.diskTotalMB >= a.diskFreeMB && a.diskPercent >= 0 && a.diskPercent <= 100)
  await sleep(260)
  const b = liveSystemStats()
  assert.equal(typeof b.cpuPercent, 'number', 'the second sample covers the time in between')
  assert.ok(b.cpuPercent >= 0 && b.cpuPercent <= 100)
  const t = collectSystemTelemetry(Date.now() - 5000)
  assert.equal(t.platform, process.platform)
  assert.ok(t.osLabel.length > 0 && t.appUptimeSec >= 5 && t.osUptimeSec >= 0)
  assert.equal(typeof t.cpuPercent, 'number')
})

test('Detailed live telemetry includes hsocial footprint, runtime counters, and local top processes', async () => {
  const detail = await liveSystemStatsDetailed({
    runtimeMetrics: {
      sessions: 12,
      activeRuns: 1,
      terminals: 2,
      browserPages: 1,
      mcpUpstreams: 3,
      connectedPeers: 1,
      connectedMobiles: 0,
      agentPids: [],
      terminalPids: [],
      browserPids: [],
      mcpPids: [],
    },
    includeTopProcesses: true,
  })
  assert.ok(detail.hsocialMemory)
  assert.ok(detail.hsocialMemory.totalRssMB > 0)
  assert.ok(detail.hsocialMemory.bridge.rssMB > 0)
  assert.equal(detail.runtime.sessions, 12)
  assert.equal(detail.runtime.activeRuns, 1)
  assert.equal(detail.runtime.terminals, 2)
  assert.equal(detail.runtime.mcpUpstreams, 3)
  assert.ok(Array.isArray(detail.topProcesses))
  for (const p of detail.topProcesses) {
    assert.ok(!p.name.includes('/') && !p.name.includes('\\'), 'process names must never leak file paths')
  }

  const full = await collectSystemTelemetryDetailed(Date.now() - 2000, { includeTopProcesses: false })
  assert.equal(full.topProcesses, undefined, 'topProcesses omitted when not requested')
  assert.ok(full.osUptimeSec >= 0 && full.appUptimeSec >= 2)
})

test('Computers, phones and this app read the same numbers without leaking local desktop process lists remotely', async (t) => {
  const link = new MobileLink({ dispatch: async () => ({}), subscribeEvents: () => () => {}, homeDir: '/tmp/hs-stats-none', lanHost: '127.0.0.1', lanPort: 0, advertiseLan: false })
  t.after(() => { try { link.dispose() } catch {} })
  const phone = { role: 'mobile', grant: 'full', deviceId: 'p', stage: 'open' }
  const peer = { role: 'peer', grant: 'confirm_writes', deviceId: 'q', stage: 'open' }
  for (const p of [phone, peer]) {
    await sleep(200)
    const s = await link.handleMethod(p, 'system.stats', {})
    assert.equal(s.platform, process.platform)
    assert.ok(s.totalMemMB > 0 && s.cpuPercent >= 0 && s.cpuPercent <= 100)
    const d = await link.handleMethod(p, 'system.stats', { detailed: true })
    assert.ok(d.hsocialMemory && d.hsocialMemory.totalRssMB > 0)
    assert.equal(d.topProcesses, undefined, 'remote peers never see unrelated local desktop apps')
  }
  await assert.rejects(link.handleMethod(phone, 'updater.install', {}), { code: 'restricted' }, 'other methods stay closed')
})

test('macOS vm_stat and sysctl parsers match Activity Monitor accounting', () => {
  const vmOut = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4278.
Pages active:                                 212356.
Pages inactive:                               208334.
Pages speculative:                              2803.
Pages wired down:                             264598.
Pages purgeable:                                3878.
File-backed pages:                            157522.
Anonymous pages:                              265971.
Pages occupied by compressor:                 315130.
`
  const totalBytes = 16 * 1024 * 1024 * 1024
  const parsed = parseDarwinVmStat(vmOut, totalBytes)
  assert.ok(parsed)
  assert.equal(parsed.breakdown.appMB, Math.round(((265971 - 3878) * 16384) / (1024 * 1024)))
  assert.equal(parsed.breakdown.wiredMB, Math.round((264598 * 16384) / (1024 * 1024)))
  assert.equal(parsed.breakdown.compressedMB, Math.round((315130 * 16384) / (1024 * 1024)))
  assert.equal(parsed.breakdown.cachedMB, Math.round(((157522 + 3878) * 16384) / (1024 * 1024)))
  assert.ok(parsed.usedBytes > 0 && parsed.usedBytes < totalBytes)
  assert.equal(parsed.usedBytes + parsed.availableBytes, totalBytes)

  // Minimal/older output fallback
  const fallback = parseDarwinVmStat(`(page size of 4096 bytes)\nPages free: 1024.\nPages inactive: 2048.\nPages speculative: 0.\n`, 1024 * 1024 * 1024)
  assert.ok(fallback && fallback.availableBytes === (1024 + 2048) * 4096)

  const sysctl = parseDarwinSysctlMemory(`vm.swapusage: total = 9216.00M  used = 7822.94M  free = 1393.06M  (encrypted)\nkern.memorystatus_vm_pressure_level: 2\n`)
  assert.equal(sysctl.swapTotalMB, 9216)
  assert.equal(sysctl.swapUsedMB, 7823)
  assert.equal(sysctl.osPressure, 'warn')
  assert.equal(deriveMemoryPressure({ memPercent: 60, osPressure: 'warn' }), 'warn')
  assert.equal(deriveMemoryPressure({ memPercent: 95, osPressure: 'warn' }), 'critical')
  assert.equal(deriveMemoryPressure({ memPercent: 92, osPressure: 'normal' }), 'warn')
})

test('Linux /proc/meminfo and PSI parsers compute used, cached, swap, and pressure', () => {
  const meminfo = `MemTotal:       16384000 kB
MemFree:         1024000 kB
MemAvailable:    6144000 kB
Buffers:          512000 kB
Cached:          4096000 kB
SReclaimable:     512000 kB
SwapTotal:       4096000 kB
SwapFree:        3072000 kB
`
  const parsed = parseLinuxMeminfo(meminfo)
  assert.ok(parsed)
  assert.equal(parsed.usedBytes, (16384000 - 6144000) * 1024)
  assert.equal(parsed.availableBytes, 6144000 * 1024)
  assert.equal(parsed.breakdown.cachedMB, Math.round((512000 + 4096000 + 512000) / 1024))
  assert.equal(parsed.swapTotalMB, 4000)
  assert.equal(parsed.swapUsedMB, 1000)

  assert.equal(parseLinuxPsiMemory('some avg10=0.40 avg60=0.20 avg300=0.10 total=100\n'), 'normal')
  assert.equal(parseLinuxPsiMemory('some avg10=8.50 avg60=3.10 avg300=1.00 total=100\n'), 'warn')
  assert.equal(parseLinuxPsiMemory('some avg10=25.00 avg60=10.00 avg300=2.00 total=100\n'), 'critical')
})

test('Unix ps and Windows tasklist parsers sanitize paths and aggregate hsocial process trees without double counting', () => {
  const psText = `
 5304     1  102400   5.0 /Applications/hsocial.app/Contents/MacOS/hsocial-desktop
 5315  5304  204800   8.5 /Applications/hsocial.app/Contents/Resources/runtime/node/node
 6001  5315  153600   4.0 /Users/secret-user/.local/bin/claude
 6002  6001   51200   1.0 /Users/secret-user/.local/bin/mcp-child
 7001  5315   20480   0.2 /bin/zsh
 8001     1  512000  12.0 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (Renderer)
 8002     1  256000   3.0 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (GPU)
 9001     1  409600   6.0 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent
`
  const procs = parseUnixPsOutput(psText)
  assert.equal(procs.length, 8)
  assert.equal(procs[2].name, 'claude')
  assert.ok(!procs[2].name.includes('secret-user'))
  assert.equal(sanitizeProcessName('C:\\Users\\alice\\AppData\\Local\\node.exe'), 'node.exe')
  assert.equal(normalizeAppGroupName('Google Chrome Helper (Renderer)'), 'Google Chrome')
  assert.equal(normalizeAppGroupName('com.apple.WebKit.WebContent'), 'WebKit WebContent')

  const { hsocialMemory, topProcesses } = summarizeProcesses(procs, {
    bridgePid: 5315,
    parentPid: 5304,
    agentPids: [6001],
    terminalPids: [7001],
    totalMemMB: 16384,
    includeTopProcesses: true,
  })
  assert.equal(hsocialMemory.desktop.rssMB, 100)
  assert.equal(hsocialMemory.bridge.rssMB, 200)
  assert.equal(hsocialMemory.agents.count, 2, 'includes agent and its child process')
  assert.equal(hsocialMemory.agents.rssMB, 200)
  assert.equal(hsocialMemory.terminals.rssMB, 20)
  assert.equal(hsocialMemory.totalRssMB, 520)
  assert.equal(hsocialMemory.processCount, 5)
  assert.equal(topProcesses[0].name, 'Google Chrome')
  assert.equal(topProcesses[0].count, 2)
  assert.equal(topProcesses[0].rssMB, 750)
  const hsocialTop = topProcesses.find((p) => p.isHsocial)
  assert.ok(hsocialTop && hsocialTop.rssMB === 520 && hsocialTop.count === 5)

  const winCsv = [
    '"hsocial-desktop.exe","1200","Console","1","102,400 K"',
    '"node.exe","2400","Console","1","204 800 Ko"',
    '"chrome.exe","3600","Console","1","512.000 K"',
  ].join('\r\n')
  const winProcs = parseWindowsTasklistCsv(winCsv)
  assert.equal(winProcs.length, 3)
  assert.equal(winProcs[0].rssMB, 100)
  assert.equal(winProcs[1].rssMB, 200)
  assert.equal(winProcs[2].rssMB, 500)
  const winSum = summarizeProcesses(winProcs, {
    bridgePid: 2400,
    parentPid: 1200,
    totalMemMB: 16384,
    includeTopProcesses: true,
  })
  assert.equal(winSum.hsocialMemory.desktop.rssMB, 100)
  assert.equal(winSum.hsocialMemory.bridge.rssMB, 200)
  assert.equal(winSum.hsocialMemory.totalRssMB, 300)
})

test('Memory formatting, ring buffer history, and Markdown diagnostic snapshot stay accurate', () => {
  assert.equal(formatMemoryMB(285.4), '285 MB')
  assert.equal(formatMemoryMB(48.6), '48.6 MB')
  assert.equal(formatMemoryMB(2048), '2.0 GB')
  assert.equal(formatMemoryCompactPair(12902, 16384), '12.6/16G')
  assert.equal(resolveMemoryTone(60, 'normal'), 'normal')
  assert.equal(resolveMemoryTone(78, null), 'warn')
  assert.equal(resolveMemoryTone(90, null), 'critical')
  assert.equal(resolveMemoryTone(40, 'critical'), 'critical')

  const segs = memorySegmentsFromBreakdown({ appMB: 4000, wiredMB: 3000, compressedMB: 2000, cachedMB: 1500, freeMB: 500 }, 9000)
  assert.deepEqual(segs.map((s) => s.id), ['app', 'wired', 'compressed', 'cached'])

  let hist = []
  hist = appendStatsHistory(hist, { sampledAt: 1000, memPercent: 60, memUsedMB: 9600, appMemory: { rssMB: 180 } }, 3)
  hist = appendStatsHistory(hist, { sampledAt: 3000, memPercent: 64, memUsedMB: 10200, appMemory: { rssMB: 200 } }, 3)
  hist = appendStatsHistory(hist, { sampledAt: 5000, memPercent: 68, memUsedMB: 10800, appMemory: { rssMB: 220 } }, 3)
  hist = appendStatsHistory(hist, { sampledAt: 7000, memPercent: 70, memUsedMB: 11200, appMemory: { rssMB: 210 } }, 3)
  assert.equal(hist.length, 3, 'ring buffer enforces maxLen')
  const metrics = computeMetricStats(hist.map((h) => h.memPercent))
  assert.deepEqual(metrics, { latest: 70, min: 64, max: 70, delta: 6 })

  const md = buildMemorySnapshotMarkdown(
    {
      osLabel: 'macOS 15.3',
      platform: 'darwin',
      arch: 'arm64',
      osRelease: '24.3.0',
      cpuModel: 'Apple M3',
      cpuCores: 10,
      cpuPercent: 18,
      totalMemMB: 16384,
      freeMemMB: 3277,
      memUsedMB: 13107,
      memPercent: 80,
      memPressure: 'warn',
      swapTotalMB: 8192,
      swapUsedMB: 2048,
      appMemory: { bridgePid: 10, parentPid: 1, rssMB: 220, heapUsedMB: 60, heapTotalMB: 96, externalMB: 10, arrayBuffersMB: 2 },
      hsocialMemory: {
        totalRssMB: 320,
        percentOfTotal: 2,
        processCount: 2,
        bridge: { count: 1, rssMB: 220, cpuPercent: 2, items: [] },
        desktop: { count: 1, rssMB: 100, cpuPercent: 1, items: [] },
        agents: { count: 0, rssMB: 0, cpuPercent: 0, items: [] },
        terminals: { count: 0, rssMB: 0, cpuPercent: 0, items: [] },
        browser: { count: 0, rssMB: 0, cpuPercent: 0, items: [] },
        mcp: { count: 0, rssMB: 0, cpuPercent: 0, items: [] },
      },
      runtime: { sessions: 8, activeRuns: 1, terminals: 1, browserPages: 0, mcpUpstreams: 2, connectedPeers: 0, connectedMobiles: 0, eventLoopLagMs: { p50Ms: 0.5, p95Ms: 1.8, maxMs: 4.2 } },
      osUptimeSec: 86400,
      appUptimeSec: 3600,
      sampledAt: Date.parse('2026-12-26T05:00:00Z'),
    },
    { hostLabel: '本机', isEn: false },
  )
  assert.match(md, /本机内存与性能快照/)
  assert.match(md, /Bridge V8/)
  assert.match(md, /hsocial 进程合计/)
  assert.match(md, /Loop p50 0.5ms/)
})
