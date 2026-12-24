// Live performance of the machine hsocial runs on: CPU use, memory, load and disk.
// Values are cheap to take and only sampled when asked (devices page, phone status).
import { execFileSync } from 'node:child_process'
import { readFileSync, statfsSync } from 'node:fs'
import { arch, cpus, freemem, homedir, loadavg, platform, release, totalmem, uptime } from 'node:os'

const MB = 1024 * 1024
const clamp = (v) => Math.max(0, Math.min(100, Math.round(v)))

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

// macOS counts only completely empty pages as free; pages it can reclaim still count as available.
let darwinMemory = { at: 0, bytes: 0 }
function darwinAvailableBytes(now) {
  if (now - darwinMemory.at < 2000) return darwinMemory.bytes
  try {
    const out = execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 1500 })
    const page = Number(/page size of (\d+) bytes/.exec(out)?.[1])
    const pages = (name) => Number(new RegExp('^' + name + ':\\s+(\\d+)', 'm').exec(out)?.[1] || 0)
    const bytes = (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative')) * page
    if (page > 0 && bytes > 0) {
      darwinMemory = { at: now, bytes }
      return bytes
    }
  } catch {}
  return 0
}

/** Memory the system can still hand out: MemAvailable on Linux, reclaimable pages on macOS, free memory elsewhere. */
function availableMemBytes() {
  if (platform() === 'darwin') {
    const bytes = darwinAvailableBytes(Date.now())
    if (bytes > 0) return bytes
  }
  if (platform() === 'linux') {
    try {
      const text = readFileSync('/proc/meminfo', 'utf8')
      const kb = Number(/^MemAvailable:\s+(\d+)\s+kB/m.exec(text)?.[1])
      if (Number.isFinite(kb) && kb > 0) return kb * 1024
    } catch {}
  }
  return freemem()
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

export function liveSystemStats() {
  const list = cpus() || []
  const total = totalmem(), free = availableMemBytes()
  const used = Math.max(0, total - free)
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
    freeMemMB: Math.round(free / MB),
    memUsedMB: Math.round(used / MB),
    memPercent: total > 0 ? clamp(100 * (used / total)) : null,
    loadAvg,
    ...diskUsage(),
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
