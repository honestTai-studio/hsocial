import { randomBytes } from 'node:crypto'
import { closeSync, constants, openSync, renameSync } from 'node:fs'
import { link, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** 目录 0700（Windows 依赖用户目录本身的 ACL）。 */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
}

/**
 * 先写同目录临时文件（0600），默认 rename 覆盖。
 * overwrite=false 时用 hard link 原子发布完整文件；目标存在则抛 EEXIST，绝不覆盖。
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  options: { overwrite?: boolean; shouldPublish?: () => boolean } = {},
): Promise<void> {
  await ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (options.overwrite === false) {
      if (options.shouldPublish && !options.shouldPublish()) {
        throw Object.assign(new Error('文件发布前状态已变更，操作已中止'), { code: 'PUBLISH_ABORTED' })
      }
      await link(tmp, file)
      await rm(tmp, { force: true })
      return
    }
    // Windows 上目标文件被其他进程短暂占用时 rename 会失败，重试几次。
    // 当传入 shouldPublish 时，在最终 renameSync 前同步复核，绝不先发布再回滚（零可见窗口）。
    for (let i = 0; ; i++) {
      if (options.shouldPublish && !options.shouldPublish()) {
        throw Object.assign(new Error('文件发布前状态已变更，操作已中止'), { code: 'PUBLISH_ABORTED' })
      }
      try {
        if (options.shouldPublish) renameSync(tmp, file)
        else await rename(tmp, file)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (i >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err
        await sleep(20 * (i + 1))
      }
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export async function withFileTransaction<T>(lockFile: string, operation: () => Promise<T>, signal?: AbortSignal, waitMs = 10_000): Promise<T> {
  signal?.throwIfAborted()
  await ensureDir(dirname(lockFile))
  const { DatabaseSync } = await import('node:sqlite')
  try {
    closeSync(openSync(lockFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const stat = await lstat(lockFile + suffix).catch((error: NodeJS.ErrnoException) => {
      if (!suffix || error.code !== 'ENOENT') throw error
      return null
    })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('事务锁路径必须为无链接的普通文件')
  }
  const lock = new DatabaseSync(lockFile)
  try {
    const deadline = Date.now() + waitMs
    for (;;) {
      signal?.throwIfAborted()
      try {
        lock.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        const errcode = (error as { errcode?: number }).errcode
        if (errcode === undefined || (errcode & 255) !== 5 || Date.now() >= deadline) throw error
        await sleep(25, undefined, { signal })
      }
    }
    return await operation()
  } finally {
    lock.close()
  }
}

export async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** 带本地时区偏移的 ISO 8601，例如 2026-09-27T12:00:00+08:00。 */
export function isoNow(date = new Date()): string {
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  )
}
