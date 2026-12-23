// 零依赖局域网 Bonjour / mDNS 服务广播（_hsocial._tcp.local）。
// - macOS：优先调用系统自带 /usr/bin/dns-sd 向 mDNSResponder 注册，自动处理网卡切换与休眠恢复。
// - Windows / Linux：使用纯 Node UDP 多播（224.0.0.251:5353）响应 PTR / SRV / TXT / A 查询。
// 任何防火墙或端口限制均静默降级，绝不影响直连 TCP 服务本身。
import { spawn } from 'node:child_process'
import dgram from 'node:dgram'
import { existsSync } from 'node:fs'

const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
const SERVICE_TYPE = '_hsocial._tcp.local'
const META_QUERY = '_services._dns-sd._udp.local'

function encodeDnsName(name) {
  const labels = String(name)
    .replace(/\.$/, '')
    .split('.')
    .filter(Boolean)
  const parts = []
  for (const label of labels) {
    const b = Buffer.from(label, 'utf8').subarray(0, 63)
    parts.push(Buffer.from([b.length]), b)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

function encodeTxt(entries) {
  const parts = []
  for (const e of entries) {
    const b = Buffer.from(String(e), 'utf8').subarray(0, 255)
    parts.push(Buffer.from([b.length]), b)
  }
  return parts.length > 0 ? Buffer.concat(parts) : Buffer.from([0])
}

function encodeRecord(name, type, cls, ttl, rdata) {
  const nameBuf = encodeDnsName(name)
  const head = Buffer.allocUnsafe(10)
  head.writeUInt16BE(type, 0)
  head.writeUInt16BE(cls, 2)
  head.writeUInt32BE(ttl, 4)
  head.writeUInt16BE(rdata.length, 8)
  return Buffer.concat([nameBuf, head, rdata])
}

function readDnsName(buf, offset, maxInlineEnd = buf.length) {
  if (offset < 0 || offset >= maxInlineEnd || maxInlineEnd > buf.length) return null
  const labels = []
  let pos = offset
  let jumped = false
  let endPos = offset
  let guard = 0
  let totalWireLen = 0
  const visitedOffsets = new Set()
  while (pos < buf.length && guard++ < 64) {
    const limit = jumped ? buf.length : maxInlineEnd
    if (pos >= limit) return null
    const len = buf[pos]
    if (len === 0) {
      if (totalWireLen + 1 > 255) return null
      if (!jumped) endPos = pos + 1
      return { name: labels.join('.').toLowerCase(), next: endPos }
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= limit) return null
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1]
      if (ptr >= buf.length || visitedOffsets.has(ptr)) return null
      visitedOffsets.add(ptr)
      if (!jumped) endPos = pos + 2
      jumped = true
      pos = ptr
      continue
    }
    // RFC 1035: upper two bits 01/10 are reserved/invalid; label length must be 1..63
    if ((len & 0xc0) !== 0 || len > 63) return null
    if (pos + 1 + len > limit) return null
    totalWireLen += 1 + len
    if (totalWireLen + 1 > 255) return null
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString('utf8'))
    pos += 1 + len
  }
  return null
}

function parseQuestions(msg) {
  if (msg.length < 12) return []
  const flags = msg.readUInt16BE(2)
  if ((flags & 0x8000) !== 0) return [] // only queries
  const qdcount = msg.readUInt16BE(4)
  let off = 12
  const out = []
  for (let i = 0; i < qdcount && off < msg.length; i++) {
    const parsed = readDnsName(msg, off)
    if (!parsed || parsed.next + 4 > msg.length) break
    const qtype = msg.readUInt16BE(parsed.next)
    const qclass = msg.readUInt16BE(parsed.next + 2)
    off = parsed.next + 4
    out.push({ name: parsed.name, type: qtype, unicast: (qclass & 0x8000) !== 0 })
  }
  return out
}

function ipv4ToBytes(ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) return null
  const out = Buffer.allocUnsafe(4)
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i])
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out[i] = n
  }
  return out
}

function buildResponse({ instanceName, hostTarget, port, hostId, ipv4s, platform = process.platform, arch = process.arch, ttl = 120 }) {
  const fullService = `${instanceName}.${SERVICE_TYPE}`
  const records = []
  // PTR _hsocial._tcp.local -> <instance>._hsocial._tcp.local
  records.push(encodeRecord(SERVICE_TYPE, 12, 0x0001, ttl, encodeDnsName(fullService)))
  // SRV <instance>._hsocial._tcp.local -> port + hostTarget
  const srvHead = Buffer.allocUnsafe(6)
  srvHead.writeUInt16BE(0, 0)
  srvHead.writeUInt16BE(0, 2)
  srvHead.writeUInt16BE(port, 4)
  records.push(encodeRecord(fullService, 33, 0x8001, ttl, Buffer.concat([srvHead, encodeDnsName(hostTarget)])))
  // TXT <instance>._hsocial._tcp.local -> id=<hostId>, v=1, p=<platform>, a=<arch>
  const txtEntries = [`id=${hostId}`, 'v=1']
  if (platform) txtEntries.push(`p=${String(platform).slice(0, 16)}`)
  if (arch) txtEntries.push(`a=${String(arch).slice(0, 16)}`)
  records.push(encodeRecord(fullService, 16, 0x8001, ttl, encodeTxt(txtEntries)))
  // A records for hostTarget
  for (const ip of ipv4s) {
    const bytes = ipv4ToBytes(ip)
    if (bytes) records.push(encodeRecord(hostTarget, 1, 0x8001, ttl, bytes))
  }
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2) // QR=1, AA=1
  header.writeUInt16BE(records.length, 6) // ANCOUNT
  return Buffer.concat([header, ...records])
}

function buildPtrQuery(serviceType = SERVICE_TYPE) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x0000, 2) // Standard query
  header.writeUInt16BE(1, 4) // QDCOUNT=1
  const qname = encodeDnsName(serviceType)
  const tail = Buffer.allocUnsafe(4)
  tail.writeUInt16BE(12, 0) // QTYPE = PTR
  tail.writeUInt16BE(0x0001, 2) // QCLASS = IN (multicast response)
  return Buffer.concat([header, qname, tail])
}

function decodeTxtRdata(buf, offset, rdlen) {
  if (offset + rdlen > buf.length) return null
  const out = {}
  let pos = offset
  const end = offset + rdlen
  while (pos < end) {
    const len = buf[pos++]
    if (pos + len > end) return null
    if (len === 0) continue
    const str = buf.subarray(pos, pos + len).toString('utf8')
    pos += len
    const eq = str.indexOf('=')
    if (eq > 0) {
      out[str.slice(0, eq)] = str.slice(eq + 1)
    }
  }
  return out
}

function isUsableDiscoveredIpv4(ip) {
  if (!ip) return false
  if (ip === '0.0.0.0' || ip.startsWith('0.') || ip.startsWith('127.') || ip.startsWith('169.254.')) return false
  if (/^198\.1[89]\./.test(ip)) return false
  return true
}

/** 解析 RFC 6762 mDNS 响应包，提取 `_hsocial._tcp.local` 的 PTR/SRV/TXT/A 记录。 */
export function parseMdnsResponse(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 12) return null
  const flags = msg.readUInt16BE(2)
  if ((flags & 0x8000) === 0) return null // response only
  const qdcount = msg.readUInt16BE(4)
  const ancount = msg.readUInt16BE(6)
  const nscount = msg.readUInt16BE(8)
  const arcount = msg.readUInt16BE(10)
  const totalRr = ancount + nscount + arcount
  if (totalRr === 0 || totalRr > 256) return null

  let off = 12
  for (let i = 0; i < qdcount && off < msg.length; i++) {
    const q = readDnsName(msg, off)
    if (!q || q.next + 4 > msg.length) return null
    off = q.next + 4
  }

  const ptrs = new Map() // fullServiceLower -> { name, ttl }
  const srvs = new Map() // fullServiceLower -> { port, target, ttl }
  const txts = new Map() // fullServiceLower -> { txt, ttl }
  const addrs = new Map() // hostLower -> Set<ip>

  for (let i = 0; i < totalRr; i++) {
    if (off >= msg.length) return null
    const rrName = readDnsName(msg, off, msg.length)
    if (!rrName || rrName.next + 10 > msg.length) return null
    const type = msg.readUInt16BE(rrName.next)
    const ttl = msg.readUInt32BE(rrName.next + 4)
    const rdlen = msg.readUInt16BE(rrName.next + 8)
    const rdataStart = rrName.next + 10
    const rdataEnd = rdataStart + rdlen
    if (rdataEnd > msg.length) return null
    off = rdataEnd

    if (type === 12 && rrName.name === SERVICE_TYPE) {
      const target = readDnsName(msg, rdataStart, rdataEnd)
      if (!target || target.next !== rdataEnd) return null
      if (target.name.endsWith(`.${SERVICE_TYPE}`)) {
        ptrs.set(target.name, { ttl })
      }
    } else if (type === 33 && rrName.name.endsWith(`.${SERVICE_TYPE}`)) {
      if (rdlen < 7) return null
      const port = msg.readUInt16BE(rdataStart + 4)
      const target = readDnsName(msg, rdataStart + 6, rdataEnd)
      if (!target || target.next !== rdataEnd) return null
      if (port >= 1 && port <= 65535) {
        srvs.set(rrName.name, { port, target: target.name, ttl })
      }
    } else if (type === 16 && rrName.name.endsWith(`.${SERVICE_TYPE}`)) {
      const txt = decodeTxtRdata(msg, rdataStart, rdlen)
      if (!txt) return null
      txts.set(rrName.name, { txt, ttl })
    } else if (type === 1 && rdlen === 4 && ttl > 0) {
      const ip = `${msg[rdataStart]}.${msg[rdataStart + 1]}.${msg[rdataStart + 2]}.${msg[rdataStart + 3]}`
      if (isUsableDiscoveredIpv4(ip)) {
        const set = addrs.get(rrName.name) || new Set()
        set.add(ip)
        addrs.set(rrName.name, set)
      }
    }
  }

  const instances = new Set([...ptrs.keys(), ...srvs.keys(), ...txts.keys()])
  if (instances.size === 0) return null
  const out = []
  for (const full of instances) {
    const label = full.slice(0, full.length - SERVICE_TYPE.length - 1)
    const ptr = ptrs.get(full)
    const srv = srvs.get(full)
    const txtEntry = txts.get(full)
    const txt = txtEntry?.txt || {}
    const hostId = typeof txt.id === 'string' && /^[a-z2-7]{26}$/.test(txt.id) ? txt.id : null
    const goodbye = (ptr && ptr.ttl === 0) || (srv && srv.ttl === 0) || (txtEntry && txtEntry.ttl === 0)
    const ips = srv ? [...(addrs.get(srv.target) || [])] : []
    out.push({
      instanceKey: full,
      name: label,
      hostId,
      port: srv?.port ?? null,
      target: srv?.target ?? null,
      ips,
      platform: typeof txt.p === 'string' ? txt.p.slice(0, 24) : '',
      arch: typeof txt.a === 'string' ? txt.a.slice(0, 24) : '',
      goodbye,
    })
  }
  return out
}

function safeInstanceLabel(name, hostId) {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001f\u007f.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const base = cleaned || `hsocial-${hostId.slice(0, 6)}`
  return Buffer.from(base, 'utf8').subarray(0, 50).toString('utf8').replace(/\uFFFD+$/, '') || `hsocial-${hostId.slice(0, 6)}`
}

/**
 * 启动局域网 Bonjour/mDNS 广播，返回 `{ stop() }` 控制器。
 */
export function startLanAdvertiser({ hostId, hostName, port, getIpv4s, log = () => {} }) {
  const instanceName = safeInstanceLabel(hostName, hostId)

  // macOS：委托给系统自带的 dns-sd（与系统 mDNSResponder 原生协同）
  if (process.platform === 'darwin' && existsSync('/usr/bin/dns-sd')) {
    let child = null
    let stopped = false
    const onExit = () => {
      try {
        child?.kill('SIGTERM')
      } catch {}
    }
    try {
      child = spawn(
        '/usr/bin/dns-sd',
        ['-R', instanceName, '_hsocial._tcp', 'local', String(port), `id=${hostId}`, 'v=1', `p=${process.platform}`, `a=${process.arch}`],
        { stdio: 'ignore' },
      )
      child.unref?.()
      child.on('error', () => {})
      process.once('exit', onExit)
    } catch (error) {
      log('dns-sd advertise skipped', error?.message)
    }
    return {
      stop() {
        if (stopped) return
        stopped = true
        process.off('exit', onExit)
        try {
          child?.kill('SIGTERM')
        } catch {}
        child = null
      },
    }
  }

  // Windows / Linux：纯 Node RFC 6762 多播响应器
  const hostTarget = `hsocial-${hostId.slice(0, 12)}.local`
  const fullServiceLower = `${instanceName}.${SERVICE_TYPE}`.toLowerCase()
  const hostTargetLower = hostTarget.toLowerCase()
  let socket = null
  let stopped = false

  const sendPacket = (ttl, targetAddr = MDNS_ADDR, targetPort = MDNS_PORT) => {
    if (!socket || stopped) return
    const ipv4s = (typeof getIpv4s === 'function' ? getIpv4s() : []).slice(0, 6)
    if (ipv4s.length === 0) return
    const pkt = buildResponse({ instanceName, hostTarget, port, hostId, ipv4s, ttl })
    if (targetAddr === MDNS_ADDR && process.platform !== 'darwin') {
      // Windows / Linux 多网卡环境下显式切换多播出口网卡，避免只发往虚拟或默认路由网卡
      for (const ip of ipv4s) {
        try {
          socket.setMulticastInterface(ip)
          socket.send(pkt, targetPort, targetAddr)
        } catch {}
      }
      return
    }
    try {
      socket.send(pkt, targetPort, targetAddr)
    } catch {}
  }

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    socket.on('error', (error) => {
      log('mdns udp error', error?.message)
      try {
        socket?.close()
      } catch {}
      socket = null
    })
    socket.on('message', (msg, rinfo) => {
      const qs = parseQuestions(msg)
      if (qs.length === 0) return
      let matched = false
      let unicast = false
      for (const q of qs) {
        if (q.name === SERVICE_TYPE || q.name === META_QUERY || q.name === fullServiceLower || q.name === hostTargetLower) {
          matched = true
          if (q.unicast) unicast = true
        }
      }
      if (!matched) return
      if (unicast) sendPacket(120, rinfo.address, rinfo.port)
      sendPacket(120)
    })
    socket.bind(MDNS_PORT, () => {
      if (stopped || !socket) return
      try {
        const ipv4s = (typeof getIpv4s === 'function' ? getIpv4s() : []).slice(0, 6)
        let joined = false
        for (const ip of ipv4s) {
          try {
            socket.addMembership(MDNS_ADDR, ip)
            joined = true
          } catch {}
        }
        if (!joined) socket.addMembership(MDNS_ADDR)
        socket.setMulticastTTL(255)
        socket.setMulticastLoopback(true)
        sendPacket(120)
      } catch (error) {
        log('mdns multicast join skipped', error?.message)
      }
    })
    socket.unref?.()
  } catch (error) {
    log('mdns start skipped', error?.message)
    socket = null
  }

  return {
    stop() {
      if (stopped) return
      stopped = true
      if (socket) {
        try {
          sendPacket(0) // goodbye
        } catch {}
        try {
          socket.close()
        } catch {}
        socket = null
      }
    },
  }
}

/**
 * 局域网 mDNS 主动浏览器：自动发现同一 Wi-Fi / 局域网内正在广播的 `_hsocial._tcp.local` 电脑与 Linux 节点。
 * 任何防火墙或端口限制均静默降级，绝不影响主进程。
 */
export function startLanBrowser({ getLocalHostId, onChange = () => {}, log = () => {}, ttlMs = 95_000, pollIntervalMs = 25_000 } = {}) {
  const discovered = new Map() // hostId -> { hostId, name, platform, arch, addresses, lastSeenAt }
  const byInstance = new Map() // instanceKey -> partial record (for multi-packet responses)
  let socket = null
  let pollTimer = null
  let sweepTimer = null
  let stopped = false

  const list = () => {
    const selfId = typeof getLocalHostId === 'function' ? getLocalHostId() : null
    const now = Date.now()
    const out = []
    for (const item of discovered.values()) {
      if (selfId && item.hostId === selfId) continue
      if (now - item.lastSeenAt > ttlMs) continue
      out.push({
        hostId: item.hostId,
        name: item.name,
        platform: item.platform || 'unknown',
        arch: item.arch || '',
        addresses: [...item.addresses],
        lastSeenAt: item.lastSeenAt,
      })
    }
    out.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.name.localeCompare(b.name))
    return out
  }

  const emitChange = () => {
    if (stopped) return
    try {
      onChange(list())
    } catch {}
  }

  const sendQuery = () => {
    if (!socket || stopped) return
    try {
      socket.send(buildPtrQuery(SERVICE_TYPE), MDNS_PORT, MDNS_ADDR)
    } catch {}
  }

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    socket.on('error', (error) => {
      log('mdns browser udp error', error?.message)
      try {
        socket?.close()
      } catch {}
      socket = null
    })
    socket.on('message', (msg, rinfo) => {
      const items = parseMdnsResponse(msg)
      if (!items || items.length === 0) return
      const selfId = typeof getLocalHostId === 'function' ? getLocalHostId() : null
      let changed = false
      const now = Date.now()
      for (const item of items) {
        const prev = byInstance.get(item.instanceKey) || {
          name: item.name,
          hostId: null,
          port: null,
          ipSeenAt: new Map(),
          platform: '',
          arch: '',
          lastSeenAt: now,
        }
        if (item.goodbye) {
          const dropId = item.hostId || prev.hostId
          byInstance.delete(item.instanceKey)
          if (dropId && discovered.delete(dropId)) changed = true
          continue
        }
        prev.lastSeenAt = now
        if (item.hostId) prev.hostId = item.hostId
        if (item.port) prev.port = item.port
        if (item.name) prev.name = item.name
        if (item.platform) prev.platform = item.platform
        if (item.arch) prev.arch = item.arch
        if (item.ips.length > 0) {
          // Authoritative A records replace stale addresses while refreshing observed timestamps (P2-06)
          const fresh = new Map()
          for (const ip of item.ips) fresh.set(ip, now)
          for (const [oldIp, seenAt] of prev.ipSeenAt.entries()) {
            if (!fresh.has(oldIp) && now - seenAt <= ttlMs) fresh.set(oldIp, seenAt)
          }
          prev.ipSeenAt = fresh
        } else if (prev.ipSeenAt.size === 0 && rinfo?.address && isUsableDiscoveredIpv4(rinfo.address)) {
          prev.ipSeenAt.set(rinfo.address, now)
        }
        for (const [oldIp, seenAt] of [...prev.ipSeenAt.entries()]) {
          if (now - seenAt > ttlMs) prev.ipSeenAt.delete(oldIp)
        }
        if (!byInstance.has(item.instanceKey) && byInstance.size >= 128) {
          const oldestKey = [...byInstance.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0]?.[0]
          if (oldestKey) byInstance.delete(oldestKey)
        }
        byInstance.set(item.instanceKey, prev)

        if (!prev.hostId || !prev.port || (selfId && prev.hostId === selfId)) continue
        const orderedIps = [...prev.ipSeenAt.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 6)
          .map(([ip]) => ip)
        const addresses = orderedIps.map((ip) => `${ip}:${prev.port}`)
        if (addresses.length === 0) continue
        const existing = discovered.get(prev.hostId)
        if (!existing && discovered.size >= 64) {
          const oldestId = [...discovered.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0]?.[0]
          if (oldestId) discovered.delete(oldestId)
        }
        const nextRec = {
          hostId: prev.hostId,
          name: prev.name || prev.hostId,
          platform: prev.platform || existing?.platform || 'unknown',
          arch: prev.arch || existing?.arch || '',
          addresses,
          lastSeenAt: now,
        }
        const sigChanged =
          !existing ||
          existing.name !== nextRec.name ||
          existing.platform !== nextRec.platform ||
          existing.addresses.join(',') !== nextRec.addresses.join(',')
        discovered.set(prev.hostId, nextRec)
        if (sigChanged) changed = true
      }
      if (changed) emitChange()
    })
    socket.bind(MDNS_PORT, () => {
      if (stopped || !socket) return
      try {
        socket.addMembership(MDNS_ADDR)
        socket.setMulticastTTL(255)
        socket.setMulticastLoopback(true)
        sendQuery()
      } catch (error) {
        log('mdns browser multicast join skipped', error?.message)
      }
    })
    socket.unref?.()
    pollTimer = setInterval(sendQuery, pollIntervalMs)
    pollTimer.unref?.()
    sweepTimer = setInterval(() => {
      const now = Date.now()
      let changed = false
      const liveAddressesByHost = new Map()
      for (const [key, item] of [...byInstance.entries()]) {
        for (const [ip, seenAt] of [...item.ipSeenAt.entries()]) {
          if (now - seenAt > ttlMs) item.ipSeenAt.delete(ip)
        }
        if (now - item.lastSeenAt > ttlMs || item.ipSeenAt.size === 0) {
          byInstance.delete(key)
          continue
        }
        if (item.hostId && item.port) {
          const ordered = [...item.ipSeenAt.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 6)
            .map(([ip]) => `${ip}:${item.port}`)
          const prevAddrs = liveAddressesByHost.get(item.hostId) || []
          liveAddressesByHost.set(item.hostId, [...new Set([...prevAddrs, ...ordered])].slice(0, 6))
        }
      }
      for (const [id, item] of [...discovered.entries()]) {
        const freshAddrs = liveAddressesByHost.get(id) || []
        if (now - item.lastSeenAt > ttlMs || freshAddrs.length === 0) {
          discovered.delete(id)
          changed = true
        } else if (item.addresses.join(',') !== freshAddrs.join(',')) {
          discovered.set(id, { ...item, addresses: freshAddrs })
          changed = true
        }
      }
      if (changed) emitChange()
    }, 15_000)
    sweepTimer.unref?.()
  } catch (error) {
    log('mdns browser start skipped', error?.message)
    socket = null
  }

  return {
    scanNow() {
      sendQuery()
      return list()
    },
    list,
    stop() {
      if (stopped) return
      stopped = true
      clearInterval(pollTimer)
      clearInterval(sweepTimer)
      pollTimer = null
      sweepTimer = null
      if (socket) {
        try {
          socket.close()
        } catch {}
        socket = null
      }
      discovered.clear()
      byInstance.clear()
    },
  }
}
