// Live performance of the machine hsocial runs on: CPU use, memory, load, disk,
// OS memory breakdown, bridge V8 heap, event-loop lag and on-demand process footprint.
// Fast readings are cheap and sampled only when asked; process scans run asynchronously
// and only when detailed inspection is requested.
import { execFile, execFileSync } from 'node:child_process'
import { readFileSync, statfsSync } from 'node:fs'
import { arch, cpus, freemem, homedir, loadavg, platform, release, totalmem, uptime } from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const MB = 1024 * 1024
const clamp = (v) => Math.max(0, Math.min(100, Math.round(v)))
const round1 = (v) => Math.round(v * 10) / 10
const roundInt = (v) => Math.max(0, Math.round(v))

function cpuSample() {
  let idle = 0, total = 0
  for (const cpu of cpus() || []) {
    const t = cpu?.times
    if (!t) continue
    idle += t.idle || 0
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0)
  }
  return { idle, total, at: Date.now() }
}

// The percentage covers the time since the previous caller looked.
let lastCpu = cpuSample()
let lastPercent = null

function cpuPercent() {
  const now = cpuSample()
  const elapsed = now.at - lastCpu.at
  const dTotal = now.total - lastCpu.total
  if (elapsed >= 150 && dTotal > 0) {
    lastPercent = clamp(100 * (1 - (now.idle - lastCpu.idle) / dTotal))
    lastCpu = now
  }
  return lastPercent
}

/**
 * Parse macOS `vm_stat` output using Activity Monitor's memory accounting:
 *   App = Anonymous - Purgeable, Wired = wired down, Compressed = occupied by compressor,
 *   Used = App + Wired + Compressed, Cached = File-backed + Purgeable, Free = free + speculative.
 * Falls back to free + inactive + speculative when older/minimal outputs omit anonymous pages.
 */
export function parseDarwinVmStat(text, totalBytes = 0) {
  const raw = String(text || '')
  const page = Number(/page size of (\d+) bytes/.exec(raw)?.[1])
  if (!(page > 0)) return null
  const pages = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(raw)?.[1] || 0)
  const freePages = pages('Pages free')
  const inactivePages = pages('Pages inactive')
  const speculativePages = pages('Pages speculative')
  const wiredPages = pages('Pages wired down')
  const purgeablePages = pages('Pages purgeable')
  const fileBackedPages = pages('File-backed pages')
  const anonPages = pages('Anonymous pages')
  const compressedPages = pages('Pages occupied by compressor')

  const hasModernFields = anonPages > 0 || wiredPages > 0 || fileBackedPages > 0
  if (hasModernFields) {
    const appBytes = Math.max(0, (anonPages - purgeablePages) * page)
    const wiredBytes = wiredPages * page
    const compressedBytes = compressedPages * page
    const cachedBytes = (fileBackedPages + purgeablePages) * page
    const freeBytes = (freePages + speculativePages) * page
    const rawUsed = appBytes + wiredBytes + compressedBytes
    const usedBytes = totalBytes > 0 ? Math.min(totalBytes, rawUsed) : rawUsed
    const availableBytes = totalBytes > 0
      ? Math.max(0, totalBytes - usedBytes)
      : (freePages + inactivePages + speculativePages) * page
    return {
      availableBytes,
      usedBytes,
      breakdown: {
        appMB: roundInt(appBytes / MB),
        wiredMB: roundInt(wiredBytes / MB),
        compressedMB: roundInt(compressedBytes / MB),
        cachedMB: roundInt(cachedBytes / MB),
        freeMB: roundInt(freeBytes / MB),
      },
    }
  }

  const availableBytes = (freePages + inactivePages + speculativePages) * page
  if (!(availableBytes > 0)) return null
  const usedBytes = totalBytes > 0 ? Math.max(0, totalBytes - availableBytes) : 0
  return {
    availableBytes,
    usedBytes,
    breakdown: {
      appMB: roundInt(usedBytes / MB),
      wiredMB: null,
      compressedMB: null,
      cachedMB: roundInt((inactivePages * page) / MB),
      freeMB: roundInt(((freePages + speculativePages) * page) / MB),
    },
  }
}

function parseUnitMB(val, unit) {
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return null
  const u = String(unit || 'M').toUpperCase()
  if (u === 'G') return Math.round(n * 1024)
  if (u === 'K') return Math.round(n / 1024)
  if (u === 'B') return Math.round(n / MB)
  return Math.round(n)
}

/** Parse combined macOS `sysctl vm.swapusage kern.memorystatus_vm_pressure_level` output. */
export function parseDarwinSysctlMemory(text) {
  const raw = String(text || '')
  const totalM = /total\s*=\s*([\d.]+)\s*([KMGkmgB]?)/.exec(raw)
  const usedM = /used\s*=\s*([\d.]+)\s*([KMGkmgB]?)/.exec(raw)
  const pressureM = /kern\.memorystatus_vm_pressure_level\s*:\s*(\d+)/.exec(raw)
  const swapTotalMB = totalM ? parseUnitMB(totalM[1], totalM[2]) : null
  const swapUsedMB = usedM ? parseUnitMB(usedM[1], usedM[2]) : null
  let osPressure = null
  if (pressureM) {
    const code = Number(pressureM[1])
    if (code >= 4) osPressure = 'critical'
    else if (code >= 2) osPressure = 'warn'
    else if (code === 1) osPressure = 'normal'
  }
  return { swapTotalMB, swapUsedMB, osPressure }
}

/** Parse Linux `/proc/meminfo` text into used/available bytes, cache breakdown, and swap. */
export function parseLinuxMeminfo(text, fallbackTotalBytes = 0) {
  const raw = String(text || '')
  const kb = (key) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm').exec(raw)
    return m ? Number(m[1]) : null
  }
  const memTotalKb = kb('MemTotal')
  const memFreeKb = kb('MemFree')
  const memAvailKb = kb('MemAvailable')
  const buffersKb = kb('Buffers') ?? 0
  const cachedKb = kb('Cached') ?? 0
  const sreclaimableKb = kb('SReclaimable') ?? 0
  const swapTotalKb = kb('SwapTotal')
  const swapFreeKb = kb('SwapFree')

  const totalBytes = memTotalKb != null && memTotalKb > 0 ? memTotalKb * 1024 : fallbackTotalBytes
  const cachedBytes = (buffersKb + cachedKb + sreclaimableKb) * 1024
  const freeBytes = memFreeKb != null ? memFreeKb * 1024 : 0
  const availableBytes = memAvailKb != null && memAvailKb >= 0
    ? memAvailKb * 1024
    : (memFreeKb != null ? freeBytes + cachedBytes : 0)
  if (!(totalBytes > 0) || (memAvailKb == null && memFreeKb == null)) return null

  const usedBytes = Math.max(0, totalBytes - availableBytes)
  const swapTotalMB = swapTotalKb != null ? roundInt(swapTotalKb / 1024) : null
  const swapUsedMB = swapTotalKb != null && swapFreeKb != null
    ? roundInt(Math.max(0, swapTotalKb - swapFreeKb) / 1024)
    : null
  return {
    availableBytes,
    usedBytes,
    swapTotalMB,
    swapUsedMB,
    breakdown: {
      appMB: roundInt(usedBytes / MB),
      wiredMB: null,
      compressedMB: null,
      cachedMB: roundInt(cachedBytes / MB),
      freeMB: roundInt(freeBytes / MB),
    },
  }
}

/** Parse Linux `/proc/pressure/memory` PSI line (`some avg10=...`). */
export function parseLinuxPsiMemory(text) {
  const m = /^some\s+avg10=([\d.]+)/m.exec(String(text || ''))
  if (!m) return null
  const avg10 = Number(m[1])
  if (!Number.isFinite(avg10)) return null
  if (avg10 >= 20) return 'critical'
  if (avg10 >= 5) return 'warn'
  return 'normal'
}

export function deriveMemoryPressure({ memPercent, osPressure } = {}) {
  if (osPressure === 'critical') return 'critical'
  if (osPressure === 'warn') return memPercent != null && memPercent >= 95 ? 'critical' : 'warn'
  if (osPressure === 'normal') return memPercent != null && memPercent >= 92 ? 'warn' : 'normal'
  if (memPercent != null) {
    if (memPercent >= 90) return 'critical'
    if (memPercent >= 78) return 'warn'
  }
  return 'normal'
}

// macOS caches vm_stat (2s) and sysctl (4s) to keep polling ultra-cheap.
let darwinVmCache = { at: 0, parsed: null }
let darwinSysctlCache = { at: 0, parsed: { swapTotalMB: null, swapUsedMB: null, osPressure: null } }

function readDarwinMemory(now, totalBytes) {
  let vm = darwinVmCache.parsed
  if (now - darwinVmCache.at >= 2000 || !vm) {
    try {
      const out = execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 1500 })
      const parsed = parseDarwinVmStat(out, totalBytes)
      if (parsed) {
        darwinVmCache = { at: now, parsed }
        vm = parsed
      }
    } catch {}
  }
  let sysctl = darwinSysctlCache.parsed
  if (now - darwinSysctlCache.at >= 4000) {
    try {
      const out = execFileSync('/usr/sbin/sysctl', ['vm.swapusage', 'kern.memorystatus_vm_pressure_level'], {
        encoding: 'utf8',
        timeout: 1000,
      })
      sysctl = parseDarwinSysctlMemory(out)
      darwinSysctlCache = { at: now, parsed: sysctl }
    } catch {
      darwinSysctlCache = { at: now, parsed: sysctl }
    }
  }
  return { vm, sysctl }
}

function readMemorySnapshot(totalBytes) {
  const plat = platform()
  if (plat === 'darwin') {
    const { vm, sysctl } = readDarwinMemory(Date.now(), totalBytes)
    if (vm) {
      const usedBytes = Math.max(0, Math.min(totalBytes, vm.usedBytes))
      const availableBytes = Math.max(0, totalBytes - usedBytes)
      const memPercent = totalBytes > 0 ? clamp(100 * (usedBytes / totalBytes)) : null
      return {
        usedBytes,
        availableBytes,
        memPercent,
        memBreakdown: vm.breakdown,
        swapTotalMB: sysctl.swapTotalMB,
        swapUsedMB: sysctl.swapUsedMB,
        memPressure: deriveMemoryPressure({ memPercent, osPressure: sysctl.osPressure }),
      }
    }
  }
  if (plat === 'linux') {
    try {
      const text = readFileSync('/proc/meminfo', 'utf8')
      const parsed = parseLinuxMeminfo(text, totalBytes)
      if (parsed) {
        let osPressure = null
        try {
          osPressure = parseLinuxPsiMemory(readFileSync('/proc/pressure/memory', 'utf8'))
        } catch {}
        const usedBytes = Math.max(0, Math.min(totalBytes, parsed.usedBytes))
        const availableBytes = Math.max(0, totalBytes - usedBytes)
        const memPercent = totalBytes > 0 ? clamp(100 * (usedBytes / totalBytes)) : null
        return {
          usedBytes,
          availableBytes,
          memPercent,
          memBreakdown: parsed.breakdown,
          swapTotalMB: parsed.swapTotalMB,
          swapUsedMB: parsed.swapUsedMB,
          memPressure: deriveMemoryPressure({ memPercent, osPressure }),
        }
      }
    } catch {}
  }

  const freeBytes = freemem()
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const memPercent = totalBytes > 0 ? clamp(100 * (usedBytes / totalBytes)) : null
  return {
    usedBytes,
    availableBytes: freeBytes,
    memPercent,
    memBreakdown: {
      appMB: roundInt(usedBytes / MB),
      wiredMB: null,
      compressedMB: null,
      cachedMB: null,
      freeMB: roundInt(freeBytes / MB),
    },
    swapTotalMB: null,
    swapUsedMB: null,
    memPressure: deriveMemoryPressure({ memPercent }),
  }
}

function diskUsage() {
  try {
    const s = statfsSync(homedir())
    const total = Number(s.blocks) * Number(s.bsize), free = Number(s.bavail) * Number(s.bsize)
    if (!(total > 0)) return null
    return { diskTotalMB: Math.round(total / MB), diskFreeMB: Math.round(free / MB), diskPercent: clamp(100 * (1 - free / total)) }
  } catch {
    return null
  }
}

export function bridgeSelfMemory() {
  const mu = process.memoryUsage()
  return {
    bridgePid: process.pid,
    parentPid: Number.isInteger(process.ppid) && process.ppid > 1 ? process.ppid : null,
    rssMB: round1(mu.rss / MB),
    heapUsedMB: round1(mu.heapUsed / MB),
    heapTotalMB: round1(mu.heapTotal / MB),
    externalMB: round1(mu.external / MB),
    arrayBuffersMB: round1(mu.arrayBuffers / MB),
  }
}

export function liveSystemStats() {
  const list = cpus() || []
  const total = totalmem()
  const mem = readMemorySnapshot(total)
  let loadAvg = null
  try {
    const l = loadavg()
    if (platform() !== 'win32' && Array.isArray(l) && l.some((v) => v > 0)) loadAvg = l.map((v) => Math.round(v * 100) / 100)
  } catch {}
  return {
    cpuModel: String(list[0]?.model || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 64),
    cpuCores: list.length || null,
    cpuPercent: cpuPercent(),
    totalMemMB: Math.round(total / MB),
    freeMemMB: Math.round(mem.availableBytes / MB),
    memUsedMB: Math.round(mem.usedBytes / MB),
    memPercent: mem.memPercent,
    memBreakdown: mem.memBreakdown,
    swapTotalMB: mem.swapTotalMB,
    swapUsedMB: mem.swapUsedMB,
    memPressure: mem.memPressure,
    appMemory: bridgeSelfMemory(),
    loadAvg,
    ...diskUsage(),
    sampledAt: Date.now(),
  }
}

export function staticSystemInfo() {
  return {
    osLabel: '',
    platform: platform(),
    arch: arch(),
    osRelease: String(release()).slice(0, 48),
    osUptimeSec: Math.max(0, Math.floor(uptime())),
  }
}

// --- Lazy Event Loop Delay Monitor (zero background cost when idle) ---
const EVENT_LOOP_RESOLUTION_MS = 10
let loopHistogram = null
let loopIdleTimer = null

function touchEventLoopMonitor() {
  if (!loopHistogram) {
    try {
      loopHistogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS })
      loopHistogram.enable()
    } catch {
      return null
    }
  }
  if (loopIdleTimer) clearTimeout(loopIdleTimer)
  loopIdleTimer = setTimeout(() => {
    try { loopHistogram?.disable() } catch {}
    loopHistogram = null
    loopIdleTimer = null
  }, 30_000)
  loopIdleTimer.unref?.()

  if (!loopHistogram || loopHistogram.count === 0) return null
  // Node's monitorEventLoopDelay includes the resolution interval in recorded samples;
  // subtracting resolution yields the true event-loop scheduling lag.
  const toLagMs = (ns) =>
    Number.isFinite(ns) && ns >= 0 ? Math.max(0, round1(ns / 1e6 - EVENT_LOOP_RESOLUTION_MS)) : 0
  const snap = {
    p50Ms: toLagMs(loopHistogram.percentile(50)),
    p95Ms: toLagMs(loopHistogram.percentile(95)),
    maxMs: toLagMs(loopHistogram.max),
  }
  loopHistogram.reset()
  return snap
}

// --- Sanitized Cross-Platform Process Scanning (on-demand only) ---

/** Extract executable basename only; never leaks directories, user home paths, or CLI args. */
export function sanitizeProcessName(rawComm) {
  const cleaned = String(rawComm || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  if (!cleaned) return 'unknown'
  const lastSlash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  const base = (lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : cleaned).trim()
  return (base || 'unknown').slice(0, 48)
}

/** Normalize multi-process helper names for readable Top Processes aggregation. */
export function normalizeAppGroupName(name) {
  const n = sanitizeProcessName(name)
  if (/^com\.apple\.WebKit\.WebContent$/i.test(n)) return 'WebKit WebContent'
  if (/^com\.apple\.WebKit\.GPU$/i.test(n)) return 'WebKit GPU'
  if (/^com\.apple\.WebKit\.Networking$/i.test(n)) return 'WebKit Networking'
  const helper = /^(.+?)\s+Helper(?:\s*\([^)]*\))?$/i.exec(n)
  if (helper && helper[1].trim().length >= 2) return helper[1].trim().slice(0, 40)
  return n.slice(0, 40)
}

/** Parse macOS / Linux `ps -eo pid=,ppid=,rss=,pcpu=,comm=` output. */
export function parseUnixPsOutput(text) {
  const out = []
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const ppid = Number(m[2])
    const rssKb = Number(m[3])
    const cpuPercent = Number(m[4])
    const rawComm = m[5].trim()
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(rssKb)) continue
    out.push({
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      rssMB: round1(rssKb / 1024),
      cpuPercent: Number.isFinite(cpuPercent) ? round1(cpuPercent) : 0,
      rawComm,
      name: sanitizeProcessName(rawComm),
    })
  }
  return out
}

/** Parse Windows `tasklist /FO CSV /NH` output across locales (`"123,456 K"`, `"123 456 Ko"`). */
export function parseWindowsTasklistCsv(text) {
  const out = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('"')) continue
    // Split CSV fields wrapped in quotes
    const cols = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"'
          i += 1
        } else {
          inQuotes = !inQuotes
        }
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur)
        cur = ''
      } else {
        cur += ch
      }
    }
    cols.push(cur)
    if (cols.length < 5) continue
    const rawComm = cols[0].trim()
    const pid = Number(cols[1].trim())
    const memDigits = cols[4].replace(/[^0-9]/g, '')
    const rssKb = Number(memDigits)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(rssKb)) continue
    out.push({
      pid,
      ppid: 0,
      rssMB: round1(rssKb / 1024),
      cpuPercent: 0,
      rawComm,
      name: sanitizeProcessName(rawComm),
    })
  }
  return out
}

/**
 * Compute deduplicated hsocial process footprint and (when local) top machine memory consumers.
 * Never returns raw command paths or CLI arguments.
 */
export function summarizeProcesses(
  procList,
  {
    bridgePid = process.pid,
    parentPid = process.ppid,
    bridgeFallbackRssMB = 0,
    agentPids = [],
    terminalPids = [],
    browserPids = [],
    mcpPids = [],
    totalMemMB = 0,
    includeTopProcesses = false,
  } = {},
) {
  const byPid = new Map()
  const childrenByPpid = new Map()
  for (const p of procList || []) {
    byPid.set(p.pid, p)
    if (p.ppid > 0) {
      let arr = childrenByPpid.get(p.ppid)
      if (!arr) childrenByPpid.set(p.ppid, (arr = []))
      arr.push(p.pid)
    }
  }

  const collectTree = (roots, exclude) => {
    const out = new Set()
    const stack = (roots || []).filter((id) => Number.isInteger(id) && id > 1)
    while (stack.length > 0) {
      const pid = stack.pop()
      if (out.has(pid) || exclude.has(pid)) continue
      if (byPid.has(pid)) out.add(pid)
      const kids = childrenByPpid.get(pid)
      if (kids) {
        for (const kid of kids) {
          if (!out.has(kid) && !exclude.has(kid)) stack.push(kid)
        }
      }
    }
    return out
  }

  const claimed = new Set()
  const claim = (pids) => {
    const kept = new Set()
    for (const pid of pids) {
      if (!claimed.has(pid)) {
        claimed.add(pid)
        kept.add(pid)
      }
    }
    return kept
  }

  const bridgeSet = claim(byPid.has(bridgePid) ? [bridgePid] : [])
  const agentSet = claim(collectTree(agentPids, claimed))
  const terminalSet = claim(collectTree(terminalPids, claimed))
  const browserSet = claim(collectTree(browserPids, claimed))
  const mcpSet = claim(collectTree(mcpPids, claimed))

  // Desktop Tauri shell + direct WebView helpers (when bridge is spawned by hsocial desktop)
  const desktopCandidates = []
  const parentProc = Number.isInteger(parentPid) && parentPid > 1 ? byPid.get(parentPid) : null
  if (parentProc && /hsocial|tauri/i.test(parentProc.rawComm || parentProc.name)) {
    desktopCandidates.push(parentPid)
    const directKids = childrenByPpid.get(parentPid) || []
    for (const kidPid of directKids) {
      if (claimed.has(kidPid)) continue
      const kp = byPid.get(kidPid)
      if (kp && /webkit|webview|msedgewebview2|hsocial/i.test(kp.rawComm || kp.name)) {
        desktopCandidates.push(kidPid)
      }
    }
  }
  const desktopSet = claim(desktopCandidates)

  const bucketSummary = (set, fallbackRss = 0) => {
    let rssMB = 0
    let cpuPercent = 0
    const items = []
    for (const pid of set) {
      const p = byPid.get(pid)
      if (!p) continue
      rssMB += p.rssMB
      cpuPercent += p.cpuPercent
      items.push({ pid: p.pid, name: p.name, rssMB: round1(p.rssMB), cpuPercent: round1(p.cpuPercent) })
    }
    items.sort((a, b) => b.rssMB - a.rssMB)
    const finalRss = set.size > 0 ? round1(rssMB) : round1(fallbackRss)
    return {
      count: set.size > 0 ? set.size : (fallbackRss > 0 ? 1 : 0),
      rssMB: finalRss,
      cpuPercent: round1(cpuPercent),
      items: items.slice(0, 8),
    }
  }

  const bridge = bucketSummary(bridgeSet, bridgeFallbackRssMB)
  const desktop = bucketSummary(desktopSet)
  const agents = bucketSummary(agentSet)
  const terminals = bucketSummary(terminalSet)
  const browser = bucketSummary(browserSet)
  const mcp = bucketSummary(mcpSet)

  const totalRssMB = round1(bridge.rssMB + desktop.rssMB + agents.rssMB + terminals.rssMB + browser.rssMB + mcp.rssMB)
  const processCount = bridge.count + desktop.count + agents.count + terminals.count + browser.count + mcp.count
  const percentOfTotal = totalMemMB > 0 ? round1(Math.min(100, (totalRssMB / totalMemMB) * 100)) : null

  let topProcesses
  if (includeTopProcesses && procList && procList.length > 0) {
    const groups = new Map()
    const addGroup = (key, name, rssMB, cpuPercent, isHsocial) => {
      let g = groups.get(key)
      if (!g) {
        g = { name, count: 0, rssMB: 0, cpuPercent: 0, isHsocial }
        groups.set(key, g)
      }
      g.count += 1
      g.rssMB += rssMB
      g.cpuPercent += cpuPercent
    }
    for (const p of procList) {
      if (claimed.has(p.pid)) {
        addGroup('__hsocial__', 'hsocial', p.rssMB, p.cpuPercent, true)
      } else {
        const gName = normalizeAppGroupName(p.name)
        addGroup(`app:${gName.toLowerCase()}`, gName, p.rssMB, p.cpuPercent, false)
      }
    }
    topProcesses = [...groups.values()]
      .filter((g) => g.rssMB >= 1)
      .map((g) => ({
        name: g.name,
        count: g.count,
        rssMB: round1(g.rssMB),
        cpuPercent: round1(g.cpuPercent),
        isHsocial: g.isHsocial,
      }))
      .sort((a, b) => b.rssMB - a.rssMB)
      .slice(0, 6)
  }

  return {
    hsocialMemory: {
      totalRssMB,
      percentOfTotal,
      processCount,
      bridge,
      desktop,
      agents,
      terminals,
      browser,
      mcp,
    },
    ...(topProcesses ? { topProcesses } : {}),
  }
}

let procScanCache = { at: 0, list: null }
let procScanInflight = null

async function scanProcessTable() {
  const now = Date.now()
  if (procScanCache.list && now - procScanCache.at < 1800) {
    return procScanCache.list
  }
  if (procScanInflight) return procScanInflight
  procScanInflight = (async () => {
    try {
      let list = []
      if (platform() === 'win32') {
        const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
          encoding: 'utf8',
          timeout: 2500,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        })
        list = parseWindowsTasklistCsv(stdout)
      } else {
        const psBin = platform() === 'darwin' ? '/bin/ps' : 'ps'
        const { stdout } = await execFileAsync(psBin, ['-eo', 'pid=,ppid=,rss=,pcpu=,comm='], {
          encoding: 'utf8',
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
        })
        list = parseUnixPsOutput(stdout)
      }
      procScanCache = { at: Date.now(), list }
      return list
    } catch {
      return procScanCache.list || []
    } finally {
      procScanInflight = null
    }
  })()
  return procScanInflight
}

/**
 * Detailed on-demand performance snapshot: OS memory breakdown + Bridge V8 heap +
 * lazy event-loop lag + async cross-platform process footprint + runtime counters.
 */
export async function liveSystemStatsDetailed({ runtimeMetrics = null, includeTopProcesses = false } = {}) {
  const base = liveSystemStats()
  const eventLoopLag = touchEventLoopMonitor()
  const rm = typeof runtimeMetrics === 'function' ? (runtimeMetrics() || {}) : (runtimeMetrics || {})
  const procList = await scanProcessTable()
  const { hsocialMemory, topProcesses } = summarizeProcesses(procList, {
    bridgePid: process.pid,
    parentPid: process.ppid,
    bridgeFallbackRssMB: base.appMemory?.rssMB ?? 0,
    agentPids: rm.agentPids || [],
    terminalPids: rm.terminalPids || [],
    browserPids: rm.browserPids || [],
    mcpPids: rm.mcpPids || [],
    totalMemMB: base.totalMemMB,
    includeTopProcesses,
  })
  return {
    ...base,
    hsocialMemory,
    ...(topProcesses ? { topProcesses } : {}),
    runtime: {
      sessions: Number(rm.sessions || 0),
      activeRuns: Number(rm.activeRuns || 0),
      terminals: Number(rm.terminals || 0),
      browserPages: Number(rm.browserPages || 0),
      mcpUpstreams: Number(rm.mcpUpstreams || 0),
      connectedPeers: Number(rm.connectedPeers || 0),
      connectedMobiles: Number(rm.connectedMobiles || 0),
      eventLoopLagMs: eventLoopLag,
    },
  }
}
