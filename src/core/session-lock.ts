import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { ACCOUNT_RE } from './auth-store.js'
import { HsocialError } from './errors.js'
import { ensureDir, withFileTransaction } from './fsutil.js'
import { hsocialHome } from './paths.js'
import { ENDPOINTS, type Endpoint } from './registry.js'
import type { Credential } from './schemas.js'

export type SessionIsolation = 'dedicated' | 'shared_desktop' | 'unknown'

export function getSessionIsolation(credential: Credential): SessionIsolation {
  const isolation = credential.extra.session_isolation
  return isolation === 'dedicated' || isolation === 'shared_desktop' ? isolation : 'unknown'
}

export function isSharedDesktopSession(credential: Credential): boolean {
  return getSessionIsolation(credential) === 'shared_desktop'
}

async function checkDirectory(path: string) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (stat && !stat.isDirectory()) throw new HsocialError('ERROR', '凭证轮换锁目录不安全，拒绝访问链接或特殊文件')
  return stat
}

export async function withCredentialRotateLock<T>(
  platform: string, endpoint: Endpoint, account: string, fn: () => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  if (!/^[a-z0-9]{1,32}$/.test(platform) || !ENDPOINTS.includes(endpoint) || !ACCOUNT_RE.test(account)) {
    throw new HsocialError('USAGE', '凭证轮换锁的平台、端或账号不合法')
  }
  signal?.throwIfAborted()
  const home = hsocialHome()
  const dir = join(home, 'state')
  await checkDirectory(home)
  await checkDirectory(dir)
  await ensureDir(dir)
  await checkDirectory(home)
  const stat = await checkDirectory(dir)
  if (process.platform !== 'win32' && stat && (stat.mode & 0o777) !== 0o700) {
    const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      await handle.chmod(0o700)
    } finally {
      await handle.close()
    }
  }
  return withFileTransaction(join(dir, `rotate-${platform}-${endpoint}-${account}.sqlite`), fn, signal, 120_000)
}
