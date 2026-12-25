import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

const MAX_LOG_BYTES = 256 * 1024

/** Safely appends a single line to a 0600 crash log file without following symlinks, rotating at 256 KiB. */
export function appendCrashLine(file, line) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    try {
      if (lstatSync(file).isSymbolicLink()) return
    } catch {}
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW || 0), 0o600)
    try {
      if (fstatSync(fd).size > MAX_LOG_BYTES) ftruncateSync(fd, 0)
      writeSync(fd, `${line}\n`)
    } finally {
      closeSync(fd)
    }
  } catch {}
}

/**
 * One bridge process hosts every session, so a promise nobody awaited must not end them all.
 * The desktop app discards stderr: the reason is kept in a private file instead.
 * Synchronous exceptions still end the process, because its state is then unknown.
 */
export function guardUnhandledRejections(file, redact) {
  process.on('unhandledRejection', (reason) => {
    try {
      const text = String(redact(String(reason?.stack || reason))).slice(0, 4000)
      appendCrashLine(file, `${new Date().toISOString()} ${text}`)
    } catch {}
  })
}

/**
 * Structured JSONL crash recorder for Bridge processes:
 * - Captures unhandledRejection without crashing active sessions;
 * - Observes uncaughtException via uncaughtExceptionMonitor (records synchronously, never swallows).
 */
export function guardProcessCrashes(file, redact) {
  const writeRecord = (kind, err) => {
    try {
      const rawMsg = err instanceof Error ? err.message : String(err || kind)
      const rawStack = err instanceof Error ? (err.stack || err.message) : String(err || '')
      const record = {
        id: `br_${randomUUID().slice(0, 8)}`,
        at: new Date().toISOString(),
        layer: 'bridge',
        kind,
        title: String(redact(rawMsg)).replace(/\s+/g, ' ').trim().slice(0, 180) || kind,
        message: String(redact(rawMsg)).slice(0, 800),
        stack: String(redact(rawStack)).slice(0, 4000),
      }
      appendCrashLine(file, JSON.stringify(record))
    } catch {}
  }

  process.on('unhandledRejection', (reason) => writeRecord('unhandledRejection', reason))
  process.on('uncaughtExceptionMonitor', (err) => writeRecord('uncaughtException', err))
}
