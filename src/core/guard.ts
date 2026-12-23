import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { chmod, lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { HsocialError } from './errors.js'
import { ensureDir, withFileTransaction, writeFileAtomic } from './fsutil.js'
import { hsocialHome } from './paths.js'
import type { Handler, HandlerContext } from './registry.js'

export const RECOVERY_HINT = '请等待冷却结束，在账号管理中按平台提示完成人工验证并刷新登录状态'
export class CooldownError extends HsocialError {}
const minutes = [5, 15, 60, 120]
const timestamp = z.number().int().min(0).max(8640000000000000)
const entrySchema = z.object({
  next: timestamp,
  hits: z.number().int().nonnegative(),
  code: z.enum(['RISK_CONTROL', '429', 'CAPTCHA']).nullable(),
  at: timestamp.nullable(),
  until: timestamp,
  level: z.number().int().min(0).max(3),
})
const stateSchema = z.record(z.string(), entrySchema)
type Entry = z.infer<typeof entrySchema>
type State = z.infer<typeof stateSchema>
const empty: Entry = { next: 0, hits: 0, code: null, at: null, until: 0, level: 0 }

async function checkPath(path: string, directory = false) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (stat && !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) {
    throw new HsocialError('ERROR', '风控状态路径不安全，拒绝访问链接或特殊文件')
  }
  return stat
}

async function paths() {
  const home = hsocialHome()
  const dir = join(home, 'state')
  await checkPath(home, true)
  await checkPath(dir, true)
  return { dir, file: join(dir, 'risk-guard.json'), lock: join(dir, 'risk-guard.sqlite') }
}

async function readState(file: string): Promise<State> {
  if (!(await checkPath(file))) return {}
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return stateSchema.parse(JSON.parse(await handle.readFile('utf8')))
  } catch {
    throw new HsocialError('ERROR', '风控状态文件无法解析')
  } finally {
    await handle.close()
  }
}

async function update(key: string, change: (entry: Entry) => Entry | null | undefined, signal?: AbortSignal) {
  const { dir, file, lock } = await paths()
  await ensureDir(dir)
  const stat = await checkPath(dir, true)
  if (stat && (stat.mode & 0o777) !== 0o700 && process.platform !== 'win32') await chmod(dir, 0o700)
  for (const suffix of ['', '-journal', '-wal', '-shm']) await checkPath(lock + suffix)
  await withFileTransaction(lock, async () => {
    const state = await readState(file)
    const next = change(state[key] ?? empty)
    if (next === undefined || (next === null && !state[key])) return
    if (next === null) delete state[key]
    else state[key] = next
    await writeFileAtomic(file, JSON.stringify(state))
  }, signal)
}

export async function clearAccountGuard(platform: string, account: string) {
  // Saving a QQ endpoint (including offline login) cannot lift a live server cooldown.
  await update(`${platform}:${account}`, (entry) => platform === 'qq' && entry.until > Date.now() ? undefined : null)
}

interface Clock {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export function accountGuard(platform: string, account: string, clock: Clock = {}, opts: { sensitive?: boolean } = {}) {
  const key = `${platform}:${account}`
  const now = clock.now ?? Date.now
  const read = async () => (await readState((await paths()).file))[key] ?? empty
  function check(entry: Entry) {
    if (entry.until > now()) {
      throw new CooldownError('RISK_CONTROL', '该账号处于风控冷却期', {
        hint: RECOVERY_HINT,
        detail: { kind: 'cooldown', cooldown_until: new Date(entry.until).toISOString(), consecutive_hits: entry.hits, platform, account },
      })
    }
  }
  return {
    async inspect() {
      const entry = await read()
      const cooling = entry.until > now()
      return {
        state: cooling ? 'cooldown' as const : 'healthy' as const,
        consecutive_hits: entry.hits,
        cooldown_until: cooling ? new Date(entry.until).toISOString() : null,
        last_error_code: entry.code,
        last_error_at: entry.at === null ? null : new Date(entry.at).toISOString(),
      }
    },
    async check() {
      check(await read())
    },
    async pace(mock = false, signal?: AbortSignal) {
      if (!clock.sleep && (mock || process.env.HSOCIAL_DISABLE_GUARD === '1')) return check(await read())
      for (;;) {
        let wait = 0
        await update(key, (entry) => {
          check(entry)
          const time = now()
          wait = entry.next - time
          if (wait > 0) return
          const [min, range] = opts.sensitive ? [350, 251] : [150, 151]
          return { ...entry, next: time + min + Math.floor((clock.random ?? Math.random)() * range) }
        }, signal)
        if (wait <= 0) return
        if (clock.sleep) await clock.sleep(wait)
        else await delay(wait, undefined, { signal })
      }
    },
    async hit(code: NonNullable<Entry['code']>, options: { retryAfterMs?: number } = {}) {
      await update(key, (entry) => {
        const time = now()
        if (entry.until > time) return
        const hits = entry.code === code ? entry.hits + 1 : 1
        // Explicit human verification (CAPTCHA / 461 / 471) trips cooldown immediately on 1st hit!
        const threshold = code === 'CAPTCHA' ? 1 : code === '429' ? 3 : 2
        const retryWait = typeof options.retryAfterMs === 'number' && Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0
          ? Math.min(120 * 60_000, Math.ceil(options.retryAfterMs))
          : 0
        const trip = hits >= threshold || retryWait > 0
        const baseCooldown = minutes[entry.level]! * 60_000
        const until = trip ? time + Math.max(retryWait, hits >= threshold ? baseCooldown : 0) : 0
        return { next: entry.next, hits, code, at: time, until, level: hits >= threshold ? Math.min(3, entry.level + 1) : entry.level }
      })
    },
    async success() {
      if (!(await read()).hits) return
      await update(key, (entry) => entry.hits && entry.until <= now() ? { ...empty, next: entry.next } : undefined)
    },
  }
}

interface Scope {
  platform: string
  account: string
  requested?: boolean
  guard: ReturnType<typeof accountGuard>
  signal: AbortSignal
  limited?: HsocialError
}
const active = new AsyncLocalStorage<Scope>()
/** Branch-scoped active HTTP slot key so concurrent sibling branches inside one Scope remain serialized while same-branch re-entry never deadlocks. */
const httpSlotBranch = new AsyncLocalStorage<string>()
const GUARD_RECORDED = Symbol('hsocial.guardRecorded')

function isGuardRecorded(error: HsocialError): boolean {
  return Boolean((error as unknown as Record<symbol, unknown>)[GUARD_RECORDED])
}

function markGuardRecorded(error: HsocialError): void {
  Object.defineProperty(error, GUARD_RECORDED, { value: true, enumerable: false, configurable: true })
}

/** Per-account in-process serialization queue paired with cross-process per-account transaction lock. */
const inFlightTails = new Map<string, Promise<void>>()

function safeLockToken(raw: string): string {
  return String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'default'
}

function waitForSlotTurn(prev: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    prev.then(
      () => {
        cleanup()
        resolve()
      },
      () => {
        cleanup()
        resolve()
      },
    )
  })
}

export async function runWithAccountHttpSlot<T>(mock: boolean, work: () => Promise<T>): Promise<T> {
  const scope = active.getStore()
  if (!scope || mock || process.env.HSOCIAL_DISABLE_GUARD === '1') {
    return work()
  }
  const slotKey = `${scope.platform}:${scope.account}`
  if (httpSlotBranch.getStore() === slotKey) {
    return work()
  }
  const prev = inFlightTails.get(slotKey) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const tail = prev.then(() => gate, () => gate)
  inFlightTails.set(slotKey, tail)
  try {
    await waitForSlotTurn(prev, scope.signal)
    scope.signal.throwIfAborted()
    const { dir } = await paths()
    await ensureDir(dir)
    const slotLock = join(dir, `http-slot-${safeLockToken(scope.platform)}-${safeLockToken(scope.account)}.sqlite`)
    return await withFileTransaction(
      slotLock,
      async () => {
        scope.signal.throwIfAborted()
        // Re-check latest persisted cooldown AFTER acquiring cross-process HTTP slot so any
        // peer process that just tripped CAPTCHA / 429 immediately halts queued callers.
        await scope.guard.check()
        return await httpSlotBranch.run(slotKey, work)
      },
      scope.signal,
      30_000,
    )
  } finally {
    release()
    if (inFlightTails.get(slotKey) === tail) inFlightTails.delete(slotKey)
  }
}

export async function runInGuardScope<T>(
  platform: string,
  account: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const scope: Scope = { platform, account, guard: accountGuard(platform, account), signal }
  await scope.guard.check()
  return active.run(scope, work)
}

export async function beforeHttpRequest(mock: boolean) {
  const scope = active.getStore()
  if (scope?.limited) throw scope.limited
  if (!scope) return
  try {
    await scope.guard.pace(mock, scope.signal)
  } catch (error) {
    if (error instanceof CooldownError) scope.limited = error
    throw error
  }
  if (scope.limited) throw scope.limited
  scope.requested = true
}

function parseRetryAfterSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Math.ceil(Number(trimmed))
    return Number.isFinite(sec) && sec > 0 ? sec : null
  }
  const ts = Date.parse(trimmed)
  if (Number.isFinite(ts)) {
    const sec = Math.ceil((ts - Date.now()) / 1000)
    return sec > 0 ? sec : null
  }
  return null
}

export async function checkHttpStatus(status: number, headers?: { get(name: string): string | null }, retryAfterBodySec?: number | null) {
  const scope = active.getStore()
  if (!scope || status !== 429) return
  if (scope.limited) throw scope.limited
  const retryAfterSec = retryAfterBodySec ?? parseRetryAfterSeconds(headers?.get('retry-after'))
  const hintSuffix = retryAfterSec ? `（服务端要求等待 ${retryAfterSec} 秒后重试）` : ''
  const detail: { kind: 'rate_limit'; status: 429; retry_after?: number; guard_warning?: string } = {
    kind: 'rate_limit', status: 429, ...(retryAfterSec ? { retry_after: retryAfterSec } : {}),
  }
  const err = new HsocialError('RISK_CONTROL', `平台请求过于频繁（HTTP 429）${hintSuffix}`, {
    hint: RECOVERY_HINT,
    detail,
  })
  scope.limited = err
  markGuardRecorded(err)
  try {
    await scope.guard.hit('429', retryAfterSec ? { retryAfterMs: retryAfterSec * 1000 } : {})
  } catch {
    detail.guard_warning = '风控状态持久化失败'
  }
  throw err
}

export async function recordGuardError(guard: ReturnType<typeof accountGuard>, error: HsocialError): Promise<void> {
  if (error instanceof CooldownError || isGuardRecorded(error)) return
  const detail = error.detail as { kind?: string; status?: number; http_status?: number; retry_after?: number; verify_url?: string } | null
  if (detail?.status === 429 || detail?.http_status === 429 || detail?.kind === 'rate_limit') {
    const retryMs = typeof detail.retry_after === 'number' && detail.retry_after > 0 ? detail.retry_after * 1000 : undefined
    await guard.hit('429', retryMs ? { retryAfterMs: retryMs } : {})
    markGuardRecorded(error)
    return
  }
  if (error.code === 'RISK_CONTROL') {
    const isManualCaptcha =
      detail?.kind === 'captcha' ||
      detail?.status === 461 ||
      detail?.status === 471 ||
      detail?.http_status === 461 ||
      detail?.http_status === 471
    await guard.hit(isManualCaptcha ? 'CAPTCHA' : 'RISK_CONTROL')
    markGuardRecorded(error)
  }
}

async function guarded<T>(scope: Scope, work: () => Promise<T>) {
  await scope.guard.check()
  try {
    const result = await active.run(scope, work)
    if (scope.limited) throw scope.limited
    await scope.guard.success()
    return result
  } catch (error) {
    if (scope.limited) throw scope.limited
    if (error instanceof HsocialError) {
      if (error instanceof CooldownError) throw error
      await recordGuardError(scope.guard, error)
      const hint = RECOVERY_HINT
      // Preserve platform-specific hints (e.g. verification URLs) instead of clobbering them!
      const hasSpecificHint = Boolean(
        error.hint &&
          (error.hint.includes('http://') ||
            error.hint.includes('https://') ||
            error.hint.includes('browser_capture_session')),
      )
      if (error.code === 'RISK_CONTROL' && !hasSpecificHint) {
        const mergedHint = error.hint ? `${error.hint}；${hint}` : hint
        const wrapped = new HsocialError('RISK_CONTROL', error.message, { hint: mergedHint, detail: error.detail })
        if (isGuardRecorded(error)) markGuardRecorded(wrapped)
        throw wrapped
      }
    }
    throw error
  }
}

export function guardHandler(handler: Handler, stream = false): Handler {
  function scopeFor(ctx: HandlerContext): Scope {
    const platform = ctx.platform.id
    const account = ctx.account ?? 'guest'
    return {
      platform,
      account,
      guard: accountGuard(platform, account, {}, { sensitive: Boolean(ctx.platform.hooks?.sensitiveGuard) }),
      signal: ctx.signal,
    }
  }
  if (stream) return async function* (ctx) {
    const scope = scopeFor(ctx)
    await scope.guard.check()
    const iterator = (handler(ctx) as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    try {
      for (;;) {
        const result = await guarded(scope, () => iterator.next())
        if (result.done) return
        yield result.value
      }
    } finally {
      await active.run(scope, () => iterator.return?.())
    }
  }
  return (ctx) => {
    // Only pure local auth actions bypass guard; online `auth status` & QQ online login MUST obey cooldown & pacing!
    const localOnlyAuth = ctx.resource === 'auth' && ['list', 'logout', 'use', 'health'].includes(ctx.action)
    const nonQqInteractiveLogin = ctx.resource === 'auth' && ctx.action === 'login' && ctx.platform.id !== 'qq'
    const qqOfflineLogin = ctx.resource === 'auth' && ctx.action === 'login' && ctx.platform.id === 'qq' && Boolean(ctx.options.offline)
    if (localOnlyAuth || nonQqInteractiveLogin || qqOfflineLogin) return handler(ctx)
    return guarded(scopeFor(ctx), async () => handler(ctx))
  }
}
