import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { hsocialHome } from '../../dist/core/paths.js'
import { readPrivateText, scrubInternalToolDetails } from './dashboard-store.mjs'
import { publicText, sanitizePublicBusinessError } from './structured-data.mjs'

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const MAX_EVENTS_PER_SESSION = 600
const COMPACT_TRIGGER = 720
const MAX_EVENT_BYTES = 16 * 1024
const LOCK_STALE_MS = 10_000
const LOCK_MAX_ATTEMPTS = 500
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))

function briefWaitMs(ms) {
  try {
    Atomics.wait(SLEEP_ARR, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      // bounded spin fallback
    }
  }
}

function ensureSecureDir(dir) {
  if (existsSync(dir)) {
    if (lstatSync(dir).isSymbolicLink()) {
      throw new Error('拒绝使用符号链接作为事件日志目录')
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  try {
    chmodSync(dir, 0o700)
  } catch {}
}

function assertSafeFile(filePath) {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error('拒绝读取或写入符号链接会话事件日志')
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return
    throw err
  }
}

function eventText(value) {
  return typeof value === 'string' ? publicText(scrubInternalToolDetails(value)) : ''
}

const EVENT_PAYLOAD_ALLOWLIST = {
  'turn.start': ['turnId', 'agentId', 'modelId', 'effort', 'permissionMode'],
  'turn.end': ['turnId', 'status', 'queuedRemaining', 'error'],
  'entry.user': ['turnId', 'entryId', 'text'],
  'step.status': ['stepId', 'category', 'label', 'status', 'datasetCount', 'worker', 'idx'],
  'permission.request': ['permissionId', 'summary', 'status'],
  'permission.resolve': ['permissionId', 'status'],
  'assistant.delta': ['turnId', 'entryId', 'text'],
  'assistant.final': ['turnId', 'entryId', 'text'],
  'queue.updated': ['count', 'items'],
}

const EVENT_NUMBERS = new Set(['queuedRemaining', 'count', 'datasetCount', 'idx'])

export function projectPublicEventPayload(type, rawPayload) {
  if (!Object.hasOwn(EVENT_PAYLOAD_ALLOWLIST, type) || !rawPayload || typeof rawPayload !== 'object') return {}
  const out = {}
  for (const key of EVENT_PAYLOAD_ALLOWLIST[type]) {
    const value = rawPayload[key]
    if (EVENT_NUMBERS.has(key)) {
      if (Number.isSafeInteger(value) && value >= 0) out[key] = value
    } else if (key === 'items') {
      if (!Array.isArray(value)) continue
      out.items = value.slice(0, 30).filter((q) => typeof q?.id === 'string' && typeof q.text === 'string').map((q) => ({
        id: eventText(q.id), text: eventText(q.text).slice(0, 500),
        ...(typeof q.permissionMode === 'string' ? { permissionMode: eventText(q.permissionMode) } : {}),
        ...(typeof q.at === 'string' ? { at: eventText(q.at) } : {}),
      }))
    } else if (typeof value === 'string') {
      out[key] = key === 'error' ? sanitizePublicBusinessError(value) : eventText(value)
    }
  }
  if (rawPayload.truncated === true) out.truncated = true
  return out
}

export function projectPublicEventRecord(rec) {
  if (!rec || !Number.isSafeInteger(rec.seq) || rec.seq < 1) return null
  const type = eventText(rec.type) || 'unknown'
  return {
    seq: rec.seq,
    id: eventText(rec.id),
    type,
    at: eventText(rec.at),
    payload: projectPublicEventPayload(type, rec.payload),
  }
}

function capPayloadBytes(record, maxBytes = MAX_EVENT_BYTES) {
  let line = `${JSON.stringify(record)}\n`
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
    return { record, line }
  }
  // Shrink string fields inside payload while keeping envelope metadata intact
  const shrunk = {}
  const src = record.payload && typeof record.payload === 'object' ? record.payload : {}
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'string' && v.length > 512) {
      shrunk[k] = `${v.slice(0, 512)}…[truncated]`
    } else {
      shrunk[k] = v
    }
  }
  shrunk.truncated = true
  const boundedRecord = { ...record, payload: shrunk }
  line = `${JSON.stringify(boundedRecord)}\n`
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
    return { record: boundedRecord, line }
  }
  const minimalRecord = {
    ...record,
    payload: { truncated: true },
  }
  return { record: minimalRecord, line: `${JSON.stringify(minimalRecord)}\n` }
}

function appendLineNoFollow(filePath, line) {
  assertSafeFile(filePath)
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | NOFOLLOW_FLAG
  const fd = openSync(filePath, flags, 0o600)
  try {
    const buf = Buffer.from(line, 'utf8')
    let offset = 0
    while (offset < buf.length) {
      const written = writeSync(fd, buf, offset, buf.length - offset)
      if (written <= 0) {
        throw new Error('事件日志写入字节数不足')
      }
      offset += written
    }
  } finally {
    closeSync(fd)
  }
  try {
    chmodSync(filePath, 0o600)
  } catch {}
}

/**
 * Clean-room append-only NDJSON event log for persistent Agent Host turns.
 * Each session writes strictly opaque, redacted lifecycle events under:
 *   ~/.hsocial/dashboard/sessions/<sessionId>.ndjson
 */
export class AgentEventLog {
  constructor() {
    /** sessionId -> { seq: number, count: number, fileSize: number } */
    this.counters = new Map()
    this.lastWriteError = null
  }

  _dir() {
    return join(hsocialHome(), 'dashboard', 'sessions')
  }

  _filePath(sessionId) {
    const id = String(sessionId || '').trim()
    if (!SAFE_SESSION_ID_RE.test(id)) {
      throw new Error('非法的会话 ID')
    }
    return join(this._dir(), `${id}.ndjson`)
  }

  _lockPath(sessionId) {
    return `${this._filePath(sessionId)}.lock`
  }

  _withSessionLock(sessionId, fn) {
    const dir = this._dir()
    ensureSecureDir(dir)
    const lockPath = this._lockPath(sessionId)
    const ownerToken = `${process.pid}:${Date.now()}:${randomUUID()}`
    let fd = -1
    const lockFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | NOFOLLOW_FLAG
    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
      try {
        assertSafeFile(lockPath)
        fd = openSync(lockPath, lockFlags, 0o600)
        const tokenBuf = Buffer.from(ownerToken, 'utf8')
        let off = 0
        while (off < tokenBuf.length) {
          const w = writeSync(fd, tokenBuf, off, tokenBuf.length - off)
          if (w <= 0) throw new Error('写入会话锁标识失败')
          off += w
        }
        closeSync(fd)
        fd = -1
        break
      } catch (err) {
        if (fd >= 0) {
          try {
            closeSync(fd)
          } catch {}
          fd = -1
        }
        if (err && (err.code === 'EEXIST' || (process.platform === 'win32' && err.code === 'EPERM'))) {
          try {
            const st = lstatSync(lockPath)
            if (st.isSymbolicLink()) {
              throw new Error('拒绝使用符号链接作为事件日志锁文件')
            }
            if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
              // Serialize stale-lock reclamation through an exclusive reclaim mutex so two processes
              // never race between identity verification and lock replacement.
              const reclaimLockPath = `${lockPath}.reclaim`
              let reclaimFd = -1
              try {
                assertSafeFile(reclaimLockPath)
                reclaimFd = openSync(reclaimLockPath, lockFlags, 0o600)
                closeSync(reclaimFd)
                reclaimFd = -1
                try {
                  const st2 = lstatSync(lockPath)
                  if (st2.isSymbolicLink()) {
                    throw new Error('拒绝使用符号链接作为事件日志锁文件')
                  }
                  if (Date.now() - st2.mtimeMs > LOCK_STALE_MS) {
                    const staleBefore = readFileSync(lockPath, 'utf8').trim()
                    const stalePid = Number(staleBefore.split(':')[0])
                    let ownerAlive = false
                    if (Number.isInteger(stalePid) && stalePid > 0 && stalePid !== process.pid) {
                      try {
                        process.kill(stalePid, 0)
                        ownerAlive = true
                      } catch (killErr) {
                        ownerAlive = killErr?.code === 'EPERM'
                      }
                    }
                    // Never steal a lock while its owning PID is confirmed alive; only reclaim dead-PID stale locks
                    if (!ownerAlive) {
                      const recheck = readFileSync(lockPath, 'utf8').trim()
                      if (recheck === staleBefore) {
                        const reclaimedPath = `${lockPath}.stale.${process.pid}.${randomUUID().slice(0, 6)}`
                        try {
                          renameSync(lockPath, reclaimedPath)
                          unlinkSync(reclaimedPath)
                        } catch {
                          // Already removed or renamed
                        }
                      }
                    }
                  }
                } finally {
                  try {
                    unlinkSync(reclaimLockPath)
                  } catch {}
                }
                continue
              } catch (reclaimErr) {
                if (reclaimFd >= 0) {
                  try {
                    closeSync(reclaimFd)
                  } catch {}
                }
                if (reclaimErr instanceof Error && reclaimErr.message.includes('符号链接')) throw reclaimErr
                // Clean up abandoned reclaim mutex if stale for > 2x LOCK_STALE_MS
                try {
                  const rst = lstatSync(reclaimLockPath)
                  if (!rst.isSymbolicLink() && Date.now() - rst.mtimeMs > LOCK_STALE_MS * 2) {
                    unlinkSync(reclaimLockPath)
                  }
                } catch {}
              }
            }
          } catch (inspectErr) {
            if (inspectErr instanceof Error && inspectErr.message.includes('符号链接')) throw inspectErr
          }
          briefWaitMs(2)
          continue
        }
        throw err
      }
    }
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {}
    }
    // Verify we hold the lock before running critical section
    let currentOwner = ''
    try {
      currentOwner = readFileSync(lockPath, 'utf8').trim()
    } catch {}
    if (currentOwner !== ownerToken) {
      throw new Error('获取会话事件日志写入锁超时')
    }
    try {
      return fn()
    } finally {
      try {
        // Strictly verify owner token before unlinking so an expired holder never deletes a newer lock
        if (existsSync(lockPath) && !lstatSync(lockPath).isSymbolicLink()) {
          const onDisk = readFileSync(lockPath, 'utf8').trim()
          if (onDisk === ownerToken) {
            unlinkSync(lockPath)
          }
        }
      } catch {}
    }
  }

  _syncCounterFromDisk(sessionId) {
    const fp = this._filePath(sessionId)
    if (!existsSync(fp)) {
      const empty = { seq: 0, count: 0, fileSize: 0 }
      this.counters.set(sessionId, empty)
      return empty
    }
    assertSafeFile(fp)
    const fileSize = statSync(fp).size
    const raw = readPrivateText(fp)
    if (raw.length > 0 && !raw.endsWith('\n')) {
      throw new Error('会话事件日志尾部不完整，已停止追加以防损坏扩展')
    }
    const lines = raw.split(/\r?\n/).filter(Boolean)
    let prevSeq = 0
    for (let i = 0; i < lines.length; i++) {
      let parsed
      try {
        parsed = JSON.parse(lines[i])
      } catch {
        throw new Error('会话事件日志存在损坏行，已停止追加以防序号异常')
      }
      if (
        !parsed ||
        typeof parsed.seq !== 'number' ||
        !Number.isInteger(parsed.seq) ||
        parsed.seq <= 0 ||
        (i === 0 ? parsed.seq <= prevSeq : parsed.seq !== prevSeq + 1)
      ) {
        throw new Error('会话事件日志序号不连续或损坏，已停止追加以防序号回卷')
      }
      prevSeq = parsed.seq
    }
    const entry = { seq: prevSeq, count: lines.length, fileSize }
    this.counters.set(sessionId, entry)
    return entry
  }

  /**
   * Append a single redacted, size-bounded event record to the session NDJSON log.
   * Executes seq allocation, full-buffer append, and compaction inside a single per-session lock
   * so multiple processes/instances never collide on seq or drop records. Returns null on disk failure.
   */
  append(sessionId, type, payload = {}) {
    if (!SAFE_SESSION_ID_RE.test(String(sessionId || ''))) return null
    try {
      return this._withSessionLock(sessionId, () => {
        const counter = this._syncCounterFromDisk(sessionId)
        const nextSeq = counter.seq + 1

        const safeType = eventText(type) || 'unknown'
        const safePayload = projectPublicEventPayload(safeType, payload)
        const candidate = {
          seq: nextSeq,
          id: `ev_${randomUUID().slice(0, 8)}`,
          type: safeType,
          at: new Date().toISOString(),
          payload: safePayload,
        }
        const { record, line } = capPayloadBytes(candidate, MAX_EVENT_BYTES)

        const fp = this._filePath(sessionId)
        appendLineNoFollow(fp, line)
        // Commit counter strictly AFTER complete buffer write succeeds
        counter.seq = nextSeq
        counter.count += 1
        try {
          counter.fileSize = statSync(fp).size
        } catch {
          counter.fileSize += Buffer.byteLength(line, 'utf8')
        }
        this.lastWriteError = null
        let compactionFailed = false
        if (counter.count >= COMPACT_TRIGGER) {
          compactionFailed = !this._compact(sessionId, fp, counter)
        }
        return { ...record, persisted: true, ...(compactionFailed ? { compactionFailed: true } : {}) }
      })
    } catch (err) {
      this.lastWriteError = err instanceof Error ? err.message : String(err)
      return null
    }
  }

  _compact(sessionId, fp, counter) {
    try {
      assertSafeFile(fp)
      const lines = readPrivateText(fp).split(/\r?\n/).filter(Boolean)
      const kept = lines.slice(-MAX_EVENTS_PER_SESSION).map((line) => {
        const projected = projectPublicEventRecord(JSON.parse(line))
        if (!projected) throw new Error('事件序号异常')
        return JSON.stringify(projected)
      })
      const content = `${kept.join('\n')}\n`
      const tmp = `${fp}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
      const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG, 0o600)
      try {
        try {
          writeFileSync(fd, content, 'utf8')
        } finally {
          closeSync(fd)
        }
        renameSync(tmp, fp)
      } catch (err) {
        try { unlinkSync(tmp) } catch {}
        throw err
      }
      counter.count = kept.length
      try {
        counter.fileSize = statSync(fp).size
      } catch {}
      return true
    } catch (err) {
      this.lastWriteError = err instanceof Error ? `日志压缩失败: ${err.message}` : '日志压缩失败'
      return false
    }
  }

  /**
   * Read persisted events after `afterSeq` in ascending order, returning the earliest
   * unread batch (plus compaction metadata) so incremental replay never skips events.
   */
  readBatch(sessionId, { afterSeq = 0, limit = 200 } = {}) {
    if (!SAFE_SESSION_ID_RE.test(String(sessionId || ''))) {
      return { events: [], hasMore: false, truncatedBeforeSeq: null, latestSeq: 0, corrupted: false, readError: null }
    }
    const clampedLimit = Math.max(1, Math.min(MAX_EVENTS_PER_SESSION, Number(limit) || 200))
    const floorSeq = Math.max(0, Number(afterSeq) || 0)
    try {
      const fp = this._filePath(sessionId)
      if (!existsSync(fp)) {
        return { events: [], hasMore: false, truncatedBeforeSeq: null, latestSeq: 0, corrupted: false, readError: null }
      }
      assertSafeFile(fp)
      const raw = readPrivateText(fp)
      if (raw.length > 0 && !raw.endsWith('\n')) {
        return {
          events: [],
          hasMore: false,
          truncatedBeforeSeq: null,
          latestSeq: 0,
          corrupted: true,
          readError: '会话事件日志尾部不完整，请同步最新会话快照',
        }
      }
      const lines = raw.split(/\r?\n/).filter(Boolean)
      let firstSeq = null
      let latestSeq = 0
      const matching = []
      for (let i = 0; i < lines.length; i++) {
        let rec
        try {
          rec = JSON.parse(lines[i])
        } catch {
          return {
            events: [],
            hasMore: false,
            truncatedBeforeSeq: null,
            latestSeq: 0,
            corrupted: true,
            readError: '会话事件日志存在损坏记录，请同步最新会话快照',
          }
        }
        if (
          !rec ||
          typeof rec.seq !== 'number' ||
          !Number.isInteger(rec.seq) ||
          rec.seq <= 0 ||
          (i === 0 ? rec.seq <= latestSeq : rec.seq !== latestSeq + 1)
        ) {
          return {
            events: [],
            hasMore: false,
            truncatedBeforeSeq: null,
            latestSeq: 0,
            corrupted: true,
            readError: '会话事件日志序号异常，请同步最新会话快照',
          }
        }
        if (firstSeq === null) firstSeq = rec.seq
        latestSeq = rec.seq
        if (rec.seq > floorSeq) {
          const projected = projectPublicEventRecord(rec)
          if (projected) matching.push(projected)
        }
      }
      const truncatedBeforeSeq = firstSeq !== null && floorSeq > 0 && firstSeq > floorSeq + 1 ? firstSeq : null
      const events = matching.slice(0, clampedLimit)
      return {
        events,
        hasMore: matching.length > clampedLimit,
        truncatedBeforeSeq,
        latestSeq,
        corrupted: false,
        readError: null,
      }
    } catch {
      return {
        events: [],
        hasMore: false,
        truncatedBeforeSeq: null,
        latestSeq: 0,
        corrupted: false,
        readError: '会话事件日志读取失败，请同步最新会话快照',
      }
    }
  }

  /**
   * Read persisted events after `afterSeq` (bounded by `limit`, earliest unread batch).
   */
  read(sessionId, { afterSeq = 0, limit = 200 } = {}) {
    return this.readBatch(sessionId, { afterSeq, limit }).events
  }

  getLatestSeq(sessionId) {
    const id = String(sessionId || '').trim()
    const batch = this.readBatch(id, { afterSeq: 0, limit: 1 })
    const memSeq = this.counters.get(id)?.seq || 0
    return Math.max(batch.latestSeq || 0, memSeq)
  }

  /**
   * Atomically delete the session event log together with an external commit callback
   * inside a SINGLE session lock critical section. If `onBeforeCommit()` throws or returns
   * falsy, the staged NDJSON file and sequence counter are restored before the lock releases.
   */
  deleteSessionWithCommit(sessionId, onBeforeCommit) {
    if (!SAFE_SESSION_ID_RE.test(String(sessionId || ''))) {
      const committed = typeof onBeforeCommit === 'function' ? Boolean(onBeforeCommit()) : true
      return { ok: true, committed, error: null }
    }
    let committed = false
    let stageError = null
    let callbackError = null
    let rollbackError = null

    try {
      this._withSessionLock(sessionId, () => {
        const prevCounter = this.counters.get(sessionId) || null
        const origPath = this._filePath(sessionId)
        let stagedPath = null
        if (existsSync(origPath)) {
          assertSafeFile(origPath)
          const st = lstatSync(origPath)
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('事件日志路径不是普通文件，拒绝删除')
          }
          stagedPath = `${origPath}.deleting.${process.pid}.${randomUUID().slice(0, 6)}`
          renameSync(origPath, stagedPath)
        }
        this.counters.delete(sessionId)

        let shouldCommit = true
        if (typeof onBeforeCommit === 'function') {
          try {
            shouldCommit = Boolean(onBeforeCommit())
          } catch (err) {
            shouldCommit = false
            callbackError = err
          }
        }

        if (shouldCommit) {
          committed = true
          if (stagedPath && existsSync(stagedPath)) {
            try {
              unlinkSync(stagedPath)
            } catch {}
          }
          return
        }

        // Rollback staged event log inside the SAME session lock so no concurrent writer can collide
        try {
          if (stagedPath) {
            if (!existsSync(stagedPath)) {
              throw new Error('暂存的事件日志文件已丢失，无法恢复原日志')
            }
            if (existsSync(origPath)) {
              throw new Error('原始事件日志路径已被占用，无法精确回滚')
            }
            renameSync(stagedPath, origPath)
          }
          if (prevCounter) this.counters.set(sessionId, prevCounter)
        } catch (rbErr) {
          rollbackError = rbErr
        }
      })
    } catch (err) {
      stageError = err
    }

    if (stageError) {
      this.lastWriteError = '删除会话事件日志失败，请检查文件权限后重试'
      return { ok: false, committed: false, error: this.lastWriteError }
    }
    if (rollbackError) {
      this.lastWriteError = '删除会话失败且事件日志回滚异常，请检查文件权限'
      const err = new Error(this.lastWriteError)
      err._publicBusinessError = true
      err.code = 'EVENT_LOG_DELETE_FAILED'
      throw err
    }
    if (callbackError) {
      throw callbackError
    }
    return { ok: true, committed, error: null }
  }

  deleteSession(sessionId) {
    const res = this.deleteSessionWithCommit(sessionId, null)
    return { ok: res.ok, error: res.error }
  }
}
