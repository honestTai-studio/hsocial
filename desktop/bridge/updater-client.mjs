import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, timingSafeEqual, verify } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { installVerifiedPackage, launchDetached, lockInstaller } from './updater-install.mjs'

export const PROD_PORTAL_SERVER_URL = 'https://hsocial.app'
export const PROD_UPDATER_PUBLIC_KEY_SPKI_B64 = 'MCowBQYDK2VwAyEA+Z0KZbcOU6bRULgVcT1TDGEJ/SPPWmEfF7OdEpZS9Fc='
export const PROD_DOWNLOAD_HOST_ALLOWLIST = Object.freeze(['dl.hsocial.app', 'hsocial.app'])
const IS_PACKAGED_RELEASE = typeof __HSOCIAL_PACKAGED_RELEASE__ !== 'undefined' && __HSOCIAL_PACKAGED_RELEASE__ === true
const targets = ['darwin-arm64', 'darwin-x64', 'win32-x64']
const noFollow = constants.O_NOFOLLOW ?? 0 // Windows additionally checks lstat and file identity.
const positive = n => Number.isSafeInteger(n) && n > 0
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const hexDigest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
function ensure(condition, message) {
  if (!condition) throw new Error(message)
}

function parseVersion(version) {
  const match = typeof version === 'string' && version.length <= 128 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.exec(version)
  ensure(match && !version.includes('_') && !match[4]?.split('.').some(s => /^0\d+$/.test(s)), '版本号不符合 SemVer')
  return [match[1], match[2], match[3], ...(match[4]?.split('.') ?? [])]
}
export function compareSemver(a, b) {
  const left = parseVersion(a), right = parseVersion(b)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i], y = right[i]
    if (x === y) continue
    if (!x || !y) return (x ? 1 : -1) * (i === 3 ? -1 : 1)
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
    if (nx !== ny) return nx ? -1 : 1
    if (nx && x.length !== y.length) return x.length > y.length ? 1 : -1
    return x > y ? 1 : -1
  }
  return 0
}

function validateUrl(raw) {
  ensure(typeof raw === 'string' && raw.length < 2048 && /^https:\/\/[a-z0-9.-]+(?::443)?\//i.test(raw)
    && !/[\s\\@#\x00-\x1f]/.test(raw), '更新包 URL 无效')
  const u = new URL(raw)
  ensure(u.protocol === 'https:' && !u.username && !u.password && !u.port && PROD_DOWNLOAD_HOST_ALLOWLIST.includes(u.hostname), '更新包 URL 不在官方白名单内')
}
function validatePayload(p) {
  ensure(object(p) && p.v === 1 && p.iss === 'hsocial-updater' && positive(p.seq) && positive(p.pubDate) &&
    p.pubDate <= 8640000000000000 && typeof p.forceUpdate === 'boolean' && typeof p.notes === 'string' &&
    Buffer.byteLength(p.notes) <= 65536 && object(p.artifacts) && Object.keys(p.artifacts).length, '更新清单格式无效')
  parseVersion(p.version)
  for (const [target, a] of Object.entries(p.artifacts)) {
    ensure(targets.includes(target) && object(a) && positive(a.size) && hexDigest(a.sha256), '更新包元数据无效')
    validateUrl(a.url)
    validateUrl(a.installerUrl)
  }
  return p
}

export function signUpdateManifest(payload, privateKey) {
  const key = privateKey?.type === 'private' ? privateKey : createPrivateKey(privateKey?.kty ? { key: privateKey, format: 'jwk' } : privateKey)
  ensure(key.asymmetricKeyType === 'ed25519', '发布密钥必须为 Ed25519')
  const message = `HSUPD1.${Buffer.from(JSON.stringify(validatePayload(payload))).toString('base64url')}`
  return `${message}.${sign(null, Buffer.from(message), key).toString('base64url')}`
}
function keyFor(options) {
  HSOCIAL_DEVELOPMENT: if (!IS_PACKAGED_RELEASE) {
    return options.publicKeySpkiB64 || process.env.HSOCIAL_UPDATER_PUBKEY_SPKI_B64 || PROD_UPDATER_PUBLIC_KEY_SPKI_B64
  }
  return PROD_UPDATER_PUBLIC_KEY_SPKI_B64
}
export function verifySignedUpdateManifest(token, options = {}) {
  const invalid = '更新清单 Ed25519 签名无效'
  ensure(typeof token === 'string' && token.length <= 150000 && /^HSUPD1\.[\w-]+\.[\w-]{86}$/.test(token), invalid)
  const [, encoded, signature] = token.split('.')
  const bytes = Buffer.from(encoded, 'base64url'), sig = Buffer.from(signature, 'base64url')
  const key = createPublicKey({ key: Buffer.from(keyFor(options), 'base64'), format: 'der', type: 'spki' })
  ensure(bytes.toString('base64url') === encoded && sig.toString('base64url') === signature && key.asymmetricKeyType === 'ed25519'
    && verify(null, Buffer.from(`HSUPD1.${encoded}`), key, sig), invalid)
  return validatePayload(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}

const maybeStat = path => lstat(path, { bigint: true }).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return null
})
function checkIdentity(actual, expected) {
  ensure(actual?.isFile() && actual.nlink === 1n && actual.dev === expected?.dev && actual.ino === expected.ino &&
    actual.mode === expected.mode && actual.size === expected.size && actual.ctimeNs === expected.ctimeNs &&
    (process.platform === 'win32' || ((actual.mode & 0o7777n) === 0o600n && actual.uid === BigInt(process.getuid()))),
  '文件身份、权限或内容已改变，禁止链接或调包')
}
async function privateDirectory(dir) {
  try { await mkdir(dir, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const stat = await lstat(dir)
  ensure(stat.isDirectory() && (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077))),
    '更新目录必须由当前用户独占（0700），禁止符号链接')
}
async function openPrivate(path, expected) {
  checkIdentity(await maybeStat(path), expected)
  const file = await open(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK)
  try {
    checkIdentity(await file.stat({ bigint: true }), expected)
    return file
  } catch (e) { await file.close(); throw e }
}
async function readState(path, currentVersion) {
  const stat = await maybeStat(path)
  if (!stat) return { highestSeenVersion: currentVersion, highestSeenSeq: 0 }
  ensure(stat.size <= 4096n, '更新状态文件过大')
  const file = await openPrivate(path, stat)
  try {
    let state
    try { state = JSON.parse(await file.readFile('utf8')) } catch { throw new Error('更新状态损坏，已停止更新') }
    ensure(object(state) && positive(state.highestSeenSeq) && (!('digest' in state) || hexDigest(state.digest)), '更新状态损坏，已停止更新')
    if (compareSemver(currentVersion, state.highestSeenVersion) > 0) state.highestSeenVersion = currentVersion
    return state
  } finally { await file.close() }
}
function assertFresh(payload, digest, state) {
  const cmp = compareSemver(payload.version, state.highestSeenVersion)
  ensure(cmp >= 0 && payload.seq >= state.highestSeenSeq, '检测到旧版本或低序号重放，拒绝降级')
  ensure(payload.seq !== state.highestSeenSeq || !state.digest || state.digest === digest, '同序号更新清单冲突')
  return cmp > 0
}

async function get(fetchImpl, url, timeout) {
  const response = await fetchImpl(url, { redirect: 'error', cache: 'no-store', credentials: 'omit',
    signal: AbortSignal.timeout(timeout), headers: { 'accept-encoding': 'identity' } })
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url) || !response.body) {
    await response.body?.cancel()
    throw new Error('更新服务请求失败或发生重定向')
  }
  return response
}
async function metadata(fetchImpl, url) {
  const response = await get(fetchImpl, url, 12000)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    ensure(size <= 4 * 1024 * 1024, '更新信息超出限制')
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('更新服务响应无效') }
  ensure(data?.ok === true, '更新服务暂不可用')
  return data
}
function releaseInfo({ version, seq, pubDate, forceUpdate, notes }) {
  return { version, seq, pubDate, forceUpdate, notes }
}
function collectHistory(groups, latest, options) {
  const history = new Map([[latest.seq, releaseInfo(latest)]])
  for (const row of groups.flatMap(rows => Array.isArray(rows) ? rows.slice(0, 200) : [])) {
    let entry
    try { entry = verifySignedUpdateManifest(row?.manifestToken, options) } catch { continue }
    ensure(entry.seq <= latest.seq && compareSemver(entry.version, latest.version) <= 0, '更新日志中存在更高版本，拒绝旧清单')
    if (!history.has(entry.seq)) history.set(entry.seq, releaseInfo(entry))
  }
  return [...history.values()].sort((a, b) => b.seq - a.seq).slice(0, 200)
}

// The same byte checks run twice. Never reopen by path between a hash and reading the magic.
async function checkBytes(source, artifact, platform, onChunk) {
  const hash = createHash('sha256')
  const magic = Buffer.from(platform === 'win32' ? '4d5a' : '504b0304', 'hex')
  const header = Buffer.alloc(magic.length)
  let total = 0
  for await (const chunk of source) {
    if (total < magic.length) header.set(chunk.subarray(0, magic.length - total), total)
    total += chunk.byteLength
    ensure(total <= artifact.size, '下载超出签名大小，已中止')
    hash.update(chunk)
    if (onChunk) await onChunk(chunk, total)
  }
  ensure(total === artifact.size, '下载大小不匹配')
  ensure(timingSafeEqual(hash.digest(), Buffer.from(artifact.sha256, 'hex')), 'SHA-256 校验失败')
  ensure(header.equals(magic), '安装包魔数无效')
}
async function downloadTo(dir, artifact, platform, fetchImpl, progress) {
  const path = join(dir, `${randomUUID()}${platform === 'win32' ? '.exe' : '.app.zip'}`)
  const temp = `${path}.part`
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600)
  let moved = false
  try {
    const response = await get(fetchImpl, artifact.url, 30 * 60_000)
    await checkBytes(response.body, artifact, platform, async (chunk, total) => {
      await file.writeFile(chunk)
      progress(total)
    })
    await file.sync()
    const written = await file.stat({ bigint: true })
    checkIdentity(await maybeStat(temp), written)
    await rename(temp, path)
    moved = true
    const stat = await file.stat({ bigint: true })
    checkIdentity(await maybeStat(path), stat)
    return { path, stat }
  } catch (e) {
    await unlink(moved ? path : temp).catch(() => {})
    throw e
  } finally { await file.close() }
}

const PACKAGE_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:exe|app\.zip)(?:\.part)?$/
/** A package fetched before a restart is used again if its bytes still match; anything else is removed. */
async function reusePackage(dir, artifact, platform) {
  let found
  for (const name of await readdir(dir)) {
    if (!PACKAGE_RE.test(name)) continue
    const path = join(dir, name)
    if (!found && name.endsWith(platform === 'win32' ? '.exe' : '.app.zip')) {
      try {
        const stat = await maybeStat(path)
        ensure(stat.size === BigInt(artifact.size), '大小不匹配')
        const file = await openPrivate(path, stat)
        try { await checkBytes(file.createReadStream({ start: 0, autoClose: false }), artifact, platform) } finally { await file.close() }
        checkIdentity(await maybeStat(path), stat)
        found = { path, stat }
        continue
      } catch {}
    }
    await unlink(path).catch(() => {})
  }
  return found
}
async function removeInstalled(root, currentVersion) {
  for (const name of await readdir(root)) {
    try {
      if (compareSemver(name, currentVersion) <= 0) await rm(join(root, name), { recursive: true, force: true })
    } catch {} // not a version folder
  }
}

export function createUpdateManager(options = {}) {
  const { currentVersion, emitEvent = () => {}, onBeforeExit = async () => {} } = options
  parseVersion(currentVersion)
  let portal = PROD_PORTAL_SERVER_URL, fetchImpl = globalThis.fetch, platform = process.platform, arch = process.arch
  let launch = launchDetached, appPath, home = hsocialHome()
  HSOCIAL_DEVELOPMENT: if (!IS_PACKAGED_RELEASE) {
    portal = (options.serverUrl || process.env.HSOCIAL_PORTAL_SERVER || portal).replace(/\/+$/, '')
    fetchImpl = options.fetchImpl ?? fetchImpl
    platform = options.platform ?? platform
    arch = options.arch ?? arch
    home = options.homeDir ?? home
    appPath = options.appPath
    launch = options.launch ?? launch
  }
  const key = { publicKeySpkiB64: keyFor(options) }
  const statePath = join(resolve(home), 'updater-state.json')
  const target = `${platform}-${arch}`
  let offer, downloaded, pending
  let status = { currentVersion, phase: 'idle', updateAvailable: false, signatureVerified: false, sha256Verified: false,
    downloadedBytes: 0, totalBytes: 0, changelog: [], revision: 0 }
  const getStatus = () => structuredClone(status)
  function publish(change) {
    status = { ...status, ...change, revision: status.revision + 1 }
    emitEvent({ channel: 'updater:status', status: getStatus() })
    return getStatus()
  }
  function single(kind, fn, quiet = false) {
    if (pending?.kind === kind) return pending.promise
    if (pending || status.phase === 'restarting') return Promise.reject(new Error('更新操作正在进行中'))
    const promise = Promise.resolve().then(fn).catch(error => {
      const offline = error instanceof TypeError || error.code || error.name === 'TimeoutError'
      // A background check without a connection changes nothing on screen.
      if (quiet && offline) throw error
      const message = offline ? '无法完成更新，请检查网络、目录权限和可用空间后重试' : error.message
      const reset = kind === 'check' ? { signatureVerified: false, updateAvailable: false, canResume: false,
        latestVersion: undefined, pubDate: undefined, forceUpdate: undefined, changelog: [] } : {}
      if (kind === 'check') offer = undefined
      publish({ ...reset, phase: 'error', error: message, sha256Verified: !!offer && !!downloaded })
      throw new Error(message)
    }).finally(() => { pending = undefined })
    pending = { kind, promise }
    return promise
  }
  async function transaction(fn) {
    await privateDirectory(home)
    return withFileTransaction(`${statePath}.lock`, async () => fn(await readState(statePath, currentVersion)))
  }
  async function directory() {
    const root = join(home, 'updates'), dir = join(root, offer.payload.version)
    await privateDirectory(home)
    await privateDirectory(root)
    await privateDirectory(dir)
    return dir
  }
  function checkForUpdates({ quiet = false } = {}) {
    return single('check', async () => {
      if (!quiet) publish({ phase: 'checking', error: undefined })
      const latest = await metadata(fetchImpl, portal + '/api/updater/latest.json')
      const payload = verifySignedUpdateManifest(latest.manifestToken, key)
      const digest = createHash('sha256').update(latest.manifestToken).digest('hex')
      const history = await metadata(fetchImpl, portal + '/api/releases/changelog').catch(() => null)
      const changelog = collectHistory([latest.changelog, history?.releases], payload, key)
      const updateAvailable = await transaction(async state => {
        const newer = assertFresh(payload, digest, state)
        if (state.digest !== digest) await writeFileAtomic(statePath, JSON.stringify({
          highestSeenVersion: payload.version, highestSeenSeq: payload.seq, digest,
        }) + '\n')
        return newer
      })
      // Equal to the high-water mark is not a new offer. An interrupted, pinned
      // update is still resumable until the running version catches up.
      if (downloaded?.digest !== digest) downloaded = undefined
      const artifact = payload.artifacts[target]
      const outstanding = compareSemver(payload.version, currentVersion) > 0
      offer = outstanding && artifact ? { payload, artifact, digest } : undefined
      return publish({ phase: downloaded ? 'ready' : outstanding ? 'available' : 'current',
        latestVersion: payload.version, pubDate: payload.pubDate, forceUpdate: payload.forceUpdate,
        updateAvailable, canResume: !!offer && !updateAvailable, supported: !!artifact,
        changelog, signatureVerified: true, sha256Verified: !!downloaded, totalBytes: artifact?.size ?? 0,
        downloadedBytes: downloaded ? artifact.size : 0, error: undefined })
    }, quiet)
  }
  function downloadUpdate() {
    return single('download', async () => {
      ensure(offer, '请先检查更新，确认存在适用于本机的更新包')
      await transaction(state => assertFresh(offer.payload, offer.digest, state))
      if (downloaded) return getStatus()
      publish({ phase: 'downloading', downloadedBytes: 0, sha256Verified: false, error: undefined })
      let last = 0
      const dir = await directory()
      await removeInstalled(join(home, 'updates'), currentVersion)
      const result = await reusePackage(dir, offer.artifact, platform) ?? await downloadTo(dir, offer.artifact, platform, fetchImpl, total => {
        const done = total === offer.artifact.size
        if (done || Date.now() - last >= 125) {
          last = Date.now()
          publish({ downloadedBytes: total, phase: done ? 'verifying' : 'downloading' })
        }
      })
      downloaded = { ...result, digest: offer.digest }
      return publish({ phase: 'ready', sha256Verified: true, downloadedBytes: offer.artifact.size })
    })
  }
  function installAndRelaunch({ reveal = false } = {}) {
    return single('install', async () => {
      ensure(offer && downloaded, '请先下载并校验更新包')
      publish({ phase: 'installing', error: undefined, sha256Verified: false })
      try {
        const manual = await transaction(async state => {
          assertFresh(offer.payload, offer.digest, state)
          const dir = await directory()
          const { path, stat } = downloaded
          const guard = process.platform === 'win32' && launch === launchDetached ? await lockInstaller(path) : null
          let file
          try {
            file = await openPrivate(path, stat)
            await checkBytes(file.createReadStream({ start: 0, autoClose: false }), offer.artifact, platform)
            checkIdentity(await file.stat({ bigint: true }), stat)
            checkIdentity(await maybeStat(path), stat)
            if (reveal && platform === 'darwin') {
              await launch('/usr/bin/open', [dir])
              return '已打开更新包所在目录，请手动安装。'
            }
            return await installVerifiedPackage({ platform, appPath, launch, path, file, guard,
              recheck: async () => checkIdentity(await maybeStat(path), stat) })
          } finally {
            guard?.stdin.end()
            await file?.close()
          }
        })
        if (manual) return publish({ phase: 'manual', sha256Verified: true, manual })
      } catch (error) {
        downloaded = undefined
        throw error
      }
      await onBeforeExit()
      return publish({ phase: 'restarting', sha256Verified: true })
    })
  }
  return { getStatus, checkForUpdates, downloadUpdate, installAndRelaunch }
}
