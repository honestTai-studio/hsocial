import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { HsocialError } from './errors.js'
import { isoNow, readTextIfExists, withFileTransaction, writeFileAtomic } from './fsutil.js'
import { authDir, hsocialHome } from './paths.js'
import type { Endpoint } from './registry.js'
import { type Account, type AccountUser, type AuthStatus, type Credential, CredentialSchema } from './schemas.js'
import { accountUser } from './normalize.js'

/** 凭证只由 core 读写（AGENTS 5）。目录：auth/<platform>/<endpoint>/<account>.json、guest.json、_current。 */

export const GUEST = 'guest'
export const ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function checkAccountName(name: string, options: { allowGuest?: boolean } = {}): string {
  if (!ACCOUNT_RE.test(name)) {
    throw new HsocialError('USAGE', `账号名不合法：${name}`, {
      hint: '账号名只能用小写字母、数字、_ 和 -，以字母或数字开头，最长 32 位',
    })
  }
  if (name === GUEST && !options.allowGuest) throw new HsocialError('USAGE', 'guest 是保留名，表示游客身份')
  return name
}

/** 给用户看的命令后缀：非 web 端时带上 -e。 */
export function endpointFlag(endpoint: Endpoint): string {
  return endpoint === 'web' ? '' : ` -e ${endpoint}`
}

function credentialFile(platform: string, endpoint: Endpoint, account: string): string {
  return authDir(platform, endpoint, `${account}.json`)
}

export async function readCredential(platform: string, endpoint: Endpoint, account: string): Promise<Credential | null> {
  const file = credentialFile(platform, endpoint, account)
  const text = await readTextIfExists(file)
  if (text == null) return null
  return parseCredential(text, file, platform, endpoint, account)
}

function parseCredential(text: string, file: string, platform: string, endpoint: Endpoint, account: string): Credential {
  let parsed
  try {
    parsed = CredentialSchema.safeParse(JSON.parse(text))
  } catch {
    parsed = null
  }
  if (!parsed?.success) {
    throw new HsocialError('ERROR', `凭证文件已损坏：${file}`, {
      hint: account === GUEST ? `删除该文件后重试` : `hsocial ${platform} auth logout -a ${account}${endpointFlag(endpoint)}`,
    })
  }
  return parsed.data
}

export async function* healthCredentials(platform: string, endpoint: Endpoint, filter?: string) {
  const seen = new Set<string>()
  let hasCurrent = false
  const read = (file: string) => readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  for (const root of ['auth', 'accounts']) {
    const base = join(hsocialHome(), root)
    const dir = join(base, platform, endpoint)
    const directory = async (path: string) => (await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    }))?.isDirectory()
    if (!await directory(base) || !await directory(join(base, platform)) || !await directory(dir)) continue
    const entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name)
    const current = entries.includes('_current') ? (await read(join(dir, '_current'))).trim() : null
    const active = !hasCurrent && current && entries.includes(`${current}.json`) ? current : null
    if (active) hasCurrent = true
    for (const name of entries.sort()) {
      if (!name.endsWith('.json')) continue
      const account = name.slice(0, -5)
      if (!ACCOUNT_RE.test(account) || account === GUEST || seen.has(account) || (filter && account !== filter)) continue
      seen.add(account)
      const file = join(dir, name)
      const saved = await read(file).then((text) => parseCredential(text, file, platform, endpoint, account)).catch(() => null)
      const credential = saved?.platform === platform && saved.endpoint === endpoint && saved.account === account ? saved : null
      yield { account, current: account === active, credential, primary: root === 'auth' }
    }
  }
}

function authTransaction<T>(platform: string, operation: () => Promise<T>): Promise<T> {
  return withFileTransaction(authDir(platform, '.transaction.sqlite'), operation)
}

export async function writeCredential(
  credential: Credential,
  options: { expected?: string | null; current?: 'always' | 'if-empty' } = {},
): Promise<{ written: boolean; current: boolean }> {
  const { platform, account } = credential
  const endpoint = credential.endpoint as Endpoint
  checkAccountName(account, { allowGuest: true })
  return authTransaction(platform, async () => {
    if (options.expected !== undefined) {
      const saved = await readCredential(platform, endpoint, account)
      if ((saved == null ? null : JSON.stringify(saved)) !== options.expected) return { written: false, current: false }
    }
    return persistCredential(credential, options.current, options.expected !== null)
  })
}

// 只在 authTransaction 内调用，避免嵌套获取同一平台的写锁。
async function persistCredential(credential: Credential, mode?: 'always' | 'if-empty', overwrite = true) {
  const { platform, endpoint, account } = credential
  credential.updated_at = isoNow()
  credential.revision = randomUUID()
  await writeFileAtomic(credentialFile(platform, endpoint, account), JSON.stringify(credential, null, 2) + '\n', { overwrite })
  const current = await getCurrent(platform, endpoint)
  if (mode === 'always' || (mode === 'if-empty' && current == null)) {
    await writeCurrent(platform, endpoint, account)
    return { written: true, current: true }
  }
  return { written: true, current: current === account }
}

type MetaPatch = { label?: string | null; tags?: string[]; setCurrent?: boolean }

export function normalizeAccountLabel(value: unknown) {
  if (value == null) return null
  if (typeof value !== 'string') throw new HsocialError('USAGE', '账号备注必须是字符串或 null')
  return Array.from(value.trim()).slice(0, 40).join('') || null
}

async function savedEntry(platform: string, endpoint: Endpoint, account: string) {
  checkAccountName(account)
  for await (const entry of healthCredentials(platform, endpoint, account)) {
    if (!entry.primary) break
    if (!entry.credential) throw new HsocialError('ERROR', '无法读取该账号的凭证')
    return entry.credential
  }
  throw new HsocialError('AUTH_REQUIRED', `账号 ${account} 不存在`)
}

export async function updateCredentialMeta(platform: string, endpoint: Endpoint, account: string, patch: MetaPatch) {
  return authTransaction(platform, async () => {
    const credential = await savedEntry(platform, endpoint, account)
    if (patch.label !== undefined) {
      const label = normalizeAccountLabel(patch.label)
      if (label) credential.extra.label = label
      else delete credential.extra.label
    }
    if (patch.tags !== undefined) {
      if (!Array.isArray(patch.tags) || patch.tags.some((tag) => typeof tag !== 'string')) {
        throw new HsocialError('USAGE', '标签必须是字符串数组')
      }
      credential.extra.tags = patch.tags.map((tag) => Array.from(tag.trim()).slice(0, 20).join('')).filter(Boolean).slice(0, 8)
    }
    const { current } = await persistCredential(credential, patch.setCurrent === true ? 'always' : undefined)
    return { platform, endpoint, account, current, updated_at: credential.updated_at }
  })
}

const PLACEHOLDER_IDENTITIES = new Set(['anonymous', 'unknown', 'guest', 'placeholder'])

function identity(id?: string | null) {
  const uid = id?.trim()
  return uid && !PLACEHOLDER_IDENTITIES.has(uid.toLowerCase()) ? uid : null
}

/** 只返回分配所需的字段。损坏文件、只读旧版账号也占用别名。 */
export async function listSavedAccountEntries(platform: string, endpoint: Endpoint) {
  const entries: { account: string; current: boolean; userId: string | null }[] = []
  for await (const item of healthCredentials(platform, endpoint)) {
    entries.push({ account: item.account, current: item.current, userId: item.primary ? identity(item.credential?.user?.id) : null })
  }
  return entries
}

function slotResult(account: string, reusedExistingAccount: boolean) {
  return { account, reusedExistingAccount, isNewAccount: !reusedExistingAccount }
}

/** 未知 UID 时只分配空槽。候选名并不持锁，首次落盘仍须禁止覆盖。 */
export async function resolveAutoAccountSlot(platform: string, endpoint: Endpoint, opts: { userId?: string | null; exclude?: string } = {}) {
  const entries = (await listSavedAccountEntries(platform, endpoint)).filter((e) => e.account !== opts.exclude)
  const uid = identity(opts.userId)
  const matches = uid ? entries.filter((e) => e.userId === uid) : []
  const existing = matches.find((e) => e.current) ?? matches[0]
  if (existing) return slotResult(existing.account, true)
  const used = new Set(entries.map((e) => e.account))
  if (!used.size) return slotResult('default', false)
  if (uid) {
    const shortId = uid.toLowerCase().replace(/[^a-z0-9_-]/g, '')
    const alias = `u_${shortId}`.slice(0, 32)
    if (shortId && !used.has(alias)) return slotResult(alias, false)
  }
  let index = 2
  while (used.has(`acct_${index}`)) index++
  return slotResult(`acct_${index}`, false)
}

type AutoOptions = { label?: string | null; setDefault?: boolean }

function preserveMeta(incoming: Credential, previous: Credential) {
  incoming.created_at = previous.created_at
  for (const key of ['label', 'tags']) {
    if (Object.hasOwn(previous.extra, key)) incoming.extra[key] = previous.extra[key]
  }
}

/** 已校验身份的直接绑定。锁内重新选槽，并检查在线校验前的快照。 */
export async function writeAutoCredential(credential: Credential, opts: AutoOptions & { expected: string | null }) {
  const { platform, endpoint, account } = credential
  const userId = identity(credential.user?.id)
  if (!userId) throw new HsocialError('USAGE', '无法确认账号身份')
  return authTransaction(platform, async () => {
    const slot = await resolveAutoAccountSlot(platform, endpoint, { userId })
    const previous = slot.reusedExistingAccount ? await savedEntry(platform, endpoint, slot.account) : null
    if (account !== slot.account || (previous ? JSON.stringify(previous) : null) !== opts.expected) {
      throw new HsocialError('CONFIRM_REQUIRED', '账号在校验期间发生变化，请刷新后重试')
    }
    const label = normalizeAccountLabel(opts.label)
    if (previous) preserveMeta(credential, previous)
    else if (label) credential.extra.label = label
    const mode = opts.setDefault === true ? 'always' : previous ? undefined : 'if-empty'
    await persistCredential(credential, mode, !!previous)
    return slot
  })
}

/** 采集器以 overwrite=false、setCurrent=false 写入新槽，随后在同一把平台锁内归位。 */
export async function reconcileCapturedAccountSlot(
  platform: string,
  endpoint: Endpoint,
  candidate: string,
  opts: AutoOptions & { userId: string | null; scope?: string },
) {
  return authTransaction(platform, async () => {
    const captured = await savedEntry(platform, endpoint, candidate)
    const userId = identity(captured.user?.id)
    if (userId !== identity(opts.userId)) throw new HsocialError('ERROR', '采集账号身份发生变化，请重新采集')
    const slot = await resolveAutoAccountSlot(platform, endpoint, { userId, exclude: candidate })
    const current = await getCurrent(platform, endpoint)
    const label = normalizeAccountLabel(opts.label)
    if (slot.reusedExistingAccount) {
      const previous = await savedEntry(platform, endpoint, slot.account)
      const scope = opts.scope || 'main'
      if (!Object.hasOwn(captured.scopes, scope)) throw new HsocialError('ERROR', '采集的账号缺少指定作用域')
      captured.scopes = { ...previous.scopes, [scope]: captured.scopes[scope]! }
      if (scope === 'main') {
        // 主站使用全新的设备信息，只保留独立子站自己的设备字段。
        for (const field of ['creator', 'creator_browser_fingerprint']) {
          if (Object.hasOwn(previous.device, field)) captured.device[field] = previous.device[field]
        }
      } else {
        captured.device = { ...previous.device, ...captured.device }
        captured.extra = { ...previous.extra, captured_via: captured.extra.captured_via, captured_at: captured.extra.captured_at }
      }
      captured.account = slot.account
      preserveMeta(captured, previous)
      await persistCredential(captured, opts.setDefault === true || current === candidate ? 'always' : undefined)
      await rm(credentialFile(platform, endpoint, candidate))
    } else {
      slot.account = candidate
      if (label) {
        captured.extra.label = label
        await persistCredential(captured)
      }
      if (opts.setDefault === true || !current) await writeCurrent(platform, endpoint, candidate)
    }
    return { ...slot, switched_current: current !== slot.account && await getCurrent(platform, endpoint) === slot.account }
  })
}

export async function deleteCredential(platform: string, endpoint: Endpoint, account: string): Promise<void> {
  await authTransaction(platform, async () => {
    if (await getCurrent(platform, endpoint) === account) await writeCurrent(platform, endpoint, null)
    await rm(credentialFile(platform, endpoint, account), { force: true })
  })
}

export function newCredential(init: {
  platform: string
  endpoint: Endpoint
  account: string
  method: Credential['method']
  user?: AccountUser | null
}): Credential {
  const now = isoNow()
  return {
    schema: 1,
    platform: init.platform,
    endpoint: init.endpoint,
    account: init.account,
    user: init.user ?? null,
    method: init.method,
    created_at: now,
    updated_at: now,
    scopes: { main: { cookies: [], tokens: {} } },
    device: {},
    extra: {},
  }
}

/** 当前账号；`_current` 不存在、不合法或指向已删除的账号时为 null。 */
export async function getCurrent(platform: string, endpoint: Endpoint): Promise<string | null> {
  const name = (await readTextIfExists(authDir(platform, endpoint, '_current')))?.trim()
  if (!name || name === GUEST || !ACCOUNT_RE.test(name)) return null
  const exists = await readTextIfExists(credentialFile(platform, endpoint, name))
  return exists == null ? null : name
}

export async function setCurrent(platform: string, endpoint: Endpoint, account: string | null): Promise<void> {
  await authTransaction(platform, async () => {
    if (account != null) {
      checkAccountName(account)
      if (await readTextIfExists(credentialFile(platform, endpoint, account)) == null) {
        throw new HsocialError('AUTH_REQUIRED', `账号 ${account} 不存在`)
      }
    }
    await writeCurrent(platform, endpoint, account)
  })
}

async function writeCurrent(platform: string, endpoint: Endpoint, account: string | null): Promise<void> {
  const file = authDir(platform, endpoint, '_current')
  if (account == null) await rm(file, { force: true })
  else await writeFileAtomic(file, account + '\n')
}

export function toAccount(credential: Credential, current: boolean): Account {
  return {
    platform: credential.platform,
    endpoint: credential.endpoint,
    account: credential.account,
    current,
    user: accountUser(credential.user),
    method: credential.method,
    updated_at: credential.updated_at,
  }
}

/** 某平台某端的账号，按名字排序。损坏的凭证文件也列出来，user / method 为 null。 */
export async function listAccounts(platform: string, endpoint: Endpoint): Promise<Account[]> {
  let files: string[]
  try {
    files = await readdir(authDir(platform, endpoint))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const current = await getCurrent(platform, endpoint)
  const accounts: Account[] = []
  for (const file of files.sort()) {
    const name = file.replace(/\.json$/, '')
    if (name === file || name === GUEST || !ACCOUNT_RE.test(name)) continue
    const credential = await readCredential(platform, endpoint, name).catch(() => null)
    accounts.push(
      credential
        ? toAccount(credential, name === current)
        : { platform, endpoint, account: name, current: name === current, user: null, method: null, updated_at: null },
    )
  }
  return accounts
}

/**
 * `auth status` 的结果：user 补齐 avatar；在线校验成功、返回的是凭证里的同一个用户时，
 * 把新的昵称 / 主页 / 头像合并进凭证（由 dispatch 在命令结束时原子写回，AGENTS 5.3）。
 * 平台这次没给出的字段保留原值。
 */
export function syncStatusUser(credential: Credential, status: AuthStatus): AuthStatus {
  const user = accountUser(status.user)
  const saved = credential.user
  if (status.logged_in && user && saved && saved.id === user.id && credential.account !== GUEST) {
    credential.user = {
      id: saved.id,
      name: user.name ?? saved.name,
      url: user.url ?? saved.url,
      avatar: user.avatar ?? saved.avatar ?? null,
    }
  }
  status.user = user
  return status
}
