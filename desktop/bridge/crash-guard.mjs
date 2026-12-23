import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_LOG_BYTES = 256 * 1024

/**
 * One bridge process hosts every session, so a promise nobody awaited must not end them all.
 * The desktop app discards stderr: the reason is kept in a private file instead.
 * Synchronous exceptions still end the process, because its state is then unknown.
 */
export function guardUnhandledRejections(file, redact) {
  process.on('unhandledRejection', (reason) => {
    try {
      const text = String(redact(String(reason?.stack || reason))).slice(0, 4000)
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW || 0), 0o600)
      try {
        if (fstatSync(fd).size > MAX_LOG_BYTES) ftruncateSync(fd, 0)
        writeSync(fd, `${new Date().toISOString()} ${text}\n`)
      } finally {
        closeSync(fd)
      }
    } catch {}
  })
}
