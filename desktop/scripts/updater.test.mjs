import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { once } from 'node:events'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  compareSemver, createUpdateManager, signUpdateManifest, verifySignedUpdateManifest, PROD_PORTAL_SERVER_URL,
  PROD_DOWNLOAD_HOST_ALLOWLIST, PROD_UPDATER_PUBLIC_KEY_SPKI_B64,
} from '../bridge/updater-client.mjs'
import { buildRelease, postRelease } from '../../scripts/publish-cf-release.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const publicKeySpkiB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const verifyTest = token => verifySignedUpdateManifest(token, { publicKeySpkiB64 })
const mac = process.platform === 'darwin'
const exe = Buffer.from('MZ\0\0 signed test package')
const zip = Buffer.from('PK\x03\x04 signed test package')
const hash = data => createHash('sha256').update(data).digest('hex')
const url = 'https://dl.hsocial.app/releases/v1.0.0/hsocial.app.zip'
const bin = 'Contents/MacOS/hsocial-desktop'
const root = dirname(fileURLToPath(import.meta.url))
const stateFile = 'updater-state.json'
const hints = { version: '9.9.9', notes: '<script>forged</script>', forceUpdate: true, seq: 1000, pubDate: 9 }
function payload(data = zip, overrides = {}) {
  const a = { url, installerUrl: 'https://hsocial.app/test.dmg', sha256: hash(data), size: data.length }
  return { v: 1, iss: 'hsocial-updater', version: '1.0.0', seq: 10, pubDate: 1797480000000, forceUpdate: false,
    notes: '**已签名**', artifacts: { 'darwin-arm64': a, 'darwin-x64': a, 'win32-x64': a }, ...overrides }
}
function encode(p) { return Buffer.from(JSON.stringify(p)).toString('base64url') }
function rawToken(p) {
  const message = `HSUPD1.${encode(p)}`
  return `${message}.${sign(null, Buffer.from(message), privateKey).toString('base64url')}`
}
const token = p => signUpdateManifest(p, privateKey)
async function temp(t) {
  const home = await mkdtemp(join(tmpdir(), 'hsocial-update-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {}))
  return home
}
async function fixture(t, data = zip, options = {}) {
  const homeDir = await temp(t)
  const env = { data, latest: token(payload(data)), requests: [], events: [], launches: [], history: [], exits: 0,
    dir: join(homeDir, 'updates/1.0.0'), homeDir, state: join(homeDir, stateFile) }
  const fetchImpl = async (address, init) => {
    assert.equal(init.redirect, 'error')
    env.requests.push(address)
    if (address === url) return env.response ?? new Response(env.data)
    if (address.endsWith('/api/updater/latest.json')) return Response.json({ ok: true, ...hints, manifestToken: env.latest, changelog: env.inline })
    assert.equal(address, 'https://hsocial.app/api/releases/changelog')
    return Response.json({ ok: true, releases: env.history })
  }
  env.manager = (extra = {}) => createUpdateManager({ currentVersion: '0.4.0', homeDir, fetchImpl, publicKeySpkiB64,
    platform: 'darwin', arch: 'arm64', launch: async (...args) => env.launches.push(args), onBeforeExit: () => env.exits++,
    emitEvent: event => env.events.push(event), ...options, ...extra })
  env.m = env.manager()
  env.download = async () => {
    await env.m.checkForUpdates()
    await env.m.downloadUpdate()
    return join(env.dir, (await readdir(env.dir))[0])
  }
  return env
}

test('SemVer 稳定版、预发布序号、构建元数据与非法路径', () => {
  for (const [a,b] of [['1.0.0-rc.2','1.0.0-rc.10'],['1.0.0-rc.1','1.0.0'],['1.0.0','1.1.0'],['1.0.0-alpha','1.0.0-alpha.1']]) {
    assert.equal(compareSemver(a,b), -1)
    assert.equal(compareSemver(b,a), 1)
  }
  assert.equal(compareSemver('1.0.0+build','1.0.0'), 0)
  for (const x of ['01.0.0', '1.0.0-01', '1.0.0/../a', '1', '1.0.0\n']) assert.throws(() => compareSemver(x,'1.0.0'))
})

test('HSUPD1 Ed25519 对拍、公钥固定、版本/URL/日志篡改与非规范编码拒绝', () => {
  const p = payload(), signed = token(p), [,body,sig] = signed.split('.')
  assert.ok(verify(null, Buffer.from('HSUPD1.' + body), publicKey, Buffer.from(sig, 'base64url')))
  assert.deepEqual(verifyTest(rawToken(p)), p)
  assert.equal(createPublicKey({ key: Buffer.from(PROD_UPDATER_PUBLIC_KEY_SPKI_B64, 'base64'), format: 'der', type: 'spki' }).export({ format: 'jwk' }).x,
    '-Z0KZbcOU6bRULgVcT1TDGEJ_SPPWmEfF7OdEpZS9Fc')
  for (const field of ['version', 'notes', 'url']) {
    const bad = structuredClone(p)
    if (field === 'url') bad.artifacts['darwin-x64'].url = 'https://hsocial.app/other.zip'
    else bad[field] = '2.3.4'
    assert.throws(() => verifyTest(`HSUPD1.${encode(bad)}.${sig}`), /Ed25519/)
  }
  for (const bad of [signed + '=', signed.replace('HSUPD1','HSL1'), 'HSUPD1.' + body + '.' + sig.slice(0,-1) + 'B']) assert.throws(() => verifyTest(bad))
  for (const changes of [{ seq: 0 }, { forceUpdate: 'true' }, { v: 2 }, { iss: 'other' }, { artifacts: {} }]) {
    assert.throws(() => verifyTest(rawToken({ ...p, ...changes })))
  }
})

test('只展示已验签的两种来源日志，忽略外层字段、错误签名和无令牌记录', async t => {
  const f = await fixture(t)
  f.inline = [hints, { ...hints, manifestToken: token(payload(zip, { seq: 4, version: '0.4.0' })) }]
  f.history = [{ manifestToken: f.latest + 'A' }, ...f.inline, { manifestToken: token(payload(zip, { seq: 3, version: '0.3.0' })) }]
  const status = await f.m.checkForUpdates()
  assert.equal(status.signatureVerified, true)
  assert.equal(status.forceUpdate, false)
  assert.equal(status.pubDate, payload().pubDate)
  assert.deepEqual(status.changelog.map(row => row.version), ['1.0.0','0.4.0','0.3.0'])
  assert.doesNotMatch(JSON.stringify(status), /forged|manifestToken|HSUPD1|dl\.hsocial/)
})

test('恶意签名 URL 仍拒绝，含 HTTP 降级、端口、用户信息、子域名及安装链接', () => {
  for (const raw of ['http://hsocial.app/a', 'https://dl.hsocial.app.attacker.test/a', 'https://evil.hsocial.app/x',
    'https://user:pass@hsocial.app/a', 'https://hsocial.app:8443/x', 'file:///tmp/a', 'https://127.0.0.1/a']) {
    for (const key of ['url','installerUrl']) {
      const p = payload()
      p.artifacts['darwin-arm64'][key] = raw
      assert.throws(() => verifyTest(rawToken(p)), /URL/)
    }
  }
})

test('拒绝签名旧版本、低 seq 和同序冲突，跨重启、重复检查及并发安装仍生效', async t => {
  const f = await fixture(t)
  assert.ok((await f.m.checkForUpdates()).updateAvailable)
  assert.equal((await f.manager().checkForUpdates()).updateAvailable, false)
  const state = JSON.parse(await readFile(f.state))
  assert.equal(state.highestSeenVersion, '1.0.0')
  assert.equal(state.highestSeenSeq, 10)
  if (process.platform !== 'win32') assert.equal((await lstat(f.state)).mode & 0o777, 0o600)
  for (const [version,seq] of [['0.9.0', 11],['1.1.0',9], ['1.1.0',10]]) {
    f.latest = token(payload(zip,{ version, seq }))
    await assert.rejects(f.manager().checkForUpdates(), /降级|冲突/)
  }
  f.latest = token(payload(zip, { version: '1.1.0', seq: 11 }))
  await assert.rejects(f.manager({ currentVersion: '1.2.0' }).checkForUpdates(), /降级/)
  await f.m.downloadUpdate()
  await f.manager().checkForUpdates()
  await assert.rejects(f.m.installAndRelaunch(), /降级/)
  assert.equal(f.launches.length, 0)
})

for (const scenario of ['单比特篡改', '超长流', '截断', '魔数', '重定向']) test(`下载失败立即清理临时文件 · ${scenario}`, async t => {
  const f = await fixture(t)
  let cancelled = false
  if (scenario === '单比特篡改') { f.data = Buffer.from(zip); f.data[8] ^= 1 }
  if (scenario === '超长流') f.response = new Response(new ReadableStream({
    start(c) { c.enqueue(zip); c.enqueue(Uint8Array.of(0)) }, cancel() { cancelled = true },
  }))
  if (scenario === '魔数') { f.latest = token(payload(exe)); f.data = exe }
  if (scenario === '截断') f.data = zip.subarray(0, 5)
  if (scenario === '重定向') f.response = Response.redirect('https://hsocial.app/mirror')
  await f.m.checkForUpdates()
  await assert.rejects(f.m.downloadUpdate(), /SHA-256|大小|魔数|重定向/)
  if (scenario === '超长流') assert.ok(cancelled)
  assert.deepEqual(await readdir(f.dir), [])
  assert.equal(f.m.getStatus().sha256Verified, false)
  assert.equal(f.launches.length, 0)
})

test('单飞、进度、文件权限、Windows 静默参数与退出时序', async t => {
  const f = await fixture(t, exe, { platform: 'win32', arch: 'x64' })
  await f.m.checkForUpdates()
  const first = f.m.downloadUpdate()
  assert.equal(f.m.downloadUpdate(), first)
  await first
  assert.equal(f.requests.filter(x => x === url).length, 1)
  assert.ok(f.events.some(e => e.channel === 'updater:status' && e.status.downloadedBytes === exe.length && e.status.phase === 'verifying'))
  const result = await f.m.installAndRelaunch()
  assert.equal(result.phase, 'restarting')
  assert.equal(f.exits, 1)
  const [[file,args]] = f.launches
  assert.match(file, /\.exe$/)
  assert.deepEqual(args, ['/S','/R'])
  if (process.platform !== 'win32') {
    assert.equal((await lstat(file)).mode & 0o777, 0o600)
    assert.equal((await lstat(f.dir)).mode & 0o777, 0o700)
  }
})

for (const method of ['inode','原位修改','权限','符号链接','硬链接']) test(`安装前 TOCTOU 拦截 · ${method}`, { skip: process.platform === 'win32' && (method === '权限' || method === '符号链接') }, async t => {
  const f = await fixture(t, exe, { platform: 'win32', arch: 'x64' })
  const path = await f.download()
  if (method === 'inode') { await rename(path, path + '.old'); await writeFile(path,exe,{mode:0o600}) }
  if (method === '原位修改') await writeFile(path, Buffer.alloc(exe.length))
  if (method === '权限') await chmod(path, 0o644)
  if (method === '符号链接') { await rename(path,path + '.old'); await symlink(path + '.old',path) }
  if (method === '硬链接') await link(path, path + '.other')
  await assert.rejects(f.m.installAndRelaunch(), /身份|链接/)
  assert.deepEqual(f.launches, [])
  assert.equal(f.exits, 0)
})

test('重启后复用已下载且字节一致的更新包，损坏的重新下载，已安装版本的目录被清理', async t => {
  const f = await fixture(t)
  const path = await f.download()
  await writeFile(join(f.dir, `${randomUUID()}.app.zip.part`), 'half', { mode: 0o600 })
  await mkdir(join(f.homeDir, 'updates/0.3.0'), { mode: 0o700 })
  const downloads = () => f.requests.filter(x => x === url).length
  f.m = f.manager()
  await f.m.checkForUpdates()
  const ready = await f.m.downloadUpdate()
  assert.deepEqual([ready.phase, ready.downloadedBytes, downloads()], ['ready', zip.length, 1])
  assert.deepEqual(await readdir(f.dir), [path.split(/[\\/]/).at(-1)])
  assert.deepEqual(await readdir(join(f.homeDir, 'updates')), ['1.0.0'])
  await writeFile(path, Buffer.alloc(zip.length))
  f.m = f.manager()
  await f.m.checkForUpdates()
  assert.equal((await f.m.downloadUpdate()).phase, 'ready')
  assert.equal(downloads(), 2)
  assert.equal((await readdir(f.dir)).length, 1)
})

test('后台静默检查离线时不改变界面状态，签名错误仍会显示', async t => {
  const f = await fixture(t)
  await f.m.checkForUpdates()
  const before = f.m.getStatus()
  const offline = f.manager({ fetchImpl: async () => { throw new TypeError('offline') } })
  await assert.rejects(offline.checkForUpdates({ quiet: true }))
  assert.equal(offline.getStatus().phase, 'idle')
  assert.equal(before.phase, 'available')
  f.latest = 'bad'
  await assert.rejects(f.m.checkForUpdates({ quiet: true }))
  assert.equal(f.m.getStatus().phase, 'error')
})

test('拒绝状态文件、事务锁和更新目录符号链接及损坏状态', async t => {
  if (process.platform !== 'win32') {
    for (const name of [stateFile, stateFile + '.lock', 'updates', 'updates/1.0.0']) {
      const f = await fixture(t)
      if (name === 'updates/1.0.0') await mkdir(join(f.homeDir,'updates'), {mode:0o700})
      await symlink(f.homeDir, join(f.homeDir,name))
      await assert.rejects(f.download(), /链接/)
    }
  }
  const f = await fixture(t)
  await writeFile(f.state, '{', {mode:0o600})
  await assert.rejects(f.m.checkForUpdates(), /损坏/)
})

async function macFixture(t, kind = '') {
  const dir = await temp(t), appPath = join(dir, 'hsocial.app'), exePath = join(appPath,bin)
  await mkdir(dirname(exePath), { recursive: true })
  await writeFile(exePath, 'next', { mode: kind === 'mode' ? 0o600 : 0o755 })
  if (kind === 'escape') await symlink('../../outside',join(appPath,'bad'))
  if (kind === 'absolute') await symlink('/etc/passwd',join(appPath,'bad'))
  if (kind === 'traversal') await writeFile(join(appPath,'safe'), 'test')
  execFileSync('/usr/bin/zip',['-qry','update.zip','hsocial.app'],{ cwd: dir })
  const data = await readFile(join(dir,'update.zip'))
  if (kind === 'traversal') {
    const target = 'hsocial.app/safe'
    for (let offset = data.indexOf(target); offset !== -1; offset = data.indexOf(target,offset + target.length)) {
      data.write('hsocial.app/../x',offset)
    }
  }
  await writeFile(exePath,'old')
  const f = await fixture(t, data, { appPath })
  await f.download()
  return { ...f, appPath, exePath, parent: dir }
}
for (const kind of ['escape','absolute','traversal','mode']) test(`macOS 恶意归档拒绝 · ${kind}`, { skip: !mac }, async t => {
  const f = await macFixture(t,kind)
  await assert.rejects(f.m.installAndRelaunch(), /符号链接|路径|可执行|解压/)
  assert.equal(f.launches.length, 0)
  assert.equal(await readFile(f.exePath,'utf8'), 'old')
  assert.ok(!(await readdir(f.parent)).some(name => name.startsWith('.hsocial-update-')))
})
for (const success of [true,false]) test(`macOS 真实临时目录替换脚本 · ${success ? '成功' : '启动失败回滚'}`, {skip: !mac}, async t => {
  const f = await macFixture(t)
  await f.m.installAndRelaunch()
  const [[cmd,args]] = f.launches
  assert.equal(cmd,'/bin/sh')
  assert.equal(args[3], String(process.ppid))
  args[3] = '2147483647'
  assert.match(args[1], /\/usr\/bin\/open -n/)
  args[1] = args[1].replaceAll('/usr/bin/open -n',success ? '/usr/bin/true' : '/usr/bin/false')
  const result = spawnSync(cmd, args, {timeout:5000,encoding:'utf8'})
  assert.equal(result.status,success ? 0 : 1,result.stderr)
  assert.equal(await readFile(f.exePath,'utf8'),success ? 'next' : 'old')
  if (success) await assert.rejects(lstat(args[5]), {code:'ENOENT'})
})

test('macOS 非 .app 启动回退，只能打开经复验的本地目录', async t => {
  const f = await fixture(t,zip,{appPath:'/no/app'})
  await f.download()
  assert.equal((await f.m.installAndRelaunch()).phase,'manual')
  await f.m.installAndRelaunch({reveal:true})
  assert.deepEqual(f.launches,[['/usr/bin/open',[f.dir]]])
  assert.equal(f.exits,0)
})

test('esbuild 发布版移除开发覆盖，即使传入测试密钥和自定义 fetch 仍使用生产来源', async t => {
  const homeDir = await temp(t)
  const outfile = join(homeDir,'release.mjs')
  await build({ entryPoints: [join(root,'../bridge/updater-client.mjs')], outfile, platform: 'node', format: 'esm',
    bundle: true, define: { __HSOCIAL_PACKAGED_RELEASE__: 'true' }, dropLabels: ['HSOCIAL_DEVELOPMENT'] })
  const source = await readFile(outfile,'utf8')
  assert.doesNotMatch(source,/HSOCIAL_UPDATER_|HSOCIAL_PORTAL_SERVER|HSOCIAL_DEVELOPMENT|__HSOCIAL_PACKAGED_RELEASE__/)
  const release = await import(pathToFileURL(outfile))
  assert.equal(release.PROD_PORTAL_SERVER_URL,PROD_PORTAL_SERVER_URL)
  assert.deepEqual(PROD_DOWNLOAD_HOST_ALLOWLIST,['dl.hsocial.app','hsocial.app'])
  assert.ok(Object.isFrozen(release.PROD_DOWNLOAD_HOST_ALLOWLIST))
  const manifestToken = token(payload())
  assert.throws(() => release.verifySignedUpdateManifest(manifestToken,{publicKeySpkiB64}),/签名/)
  const requests = []
  t.mock.method(globalThis,'fetch',async (url,init) => {
    requests.push(url)
    assert.equal(init.redirect,'error')
    return Response.json({ok:true,manifestToken})
  })
  const m = release.createUpdateManager({ currentVersion:'0.4.0', serverUrl:'https://bad.invalid', publicKeySpkiB64,
    fetchImpl: async () => assert.fail('生产版使用了开发覆盖') })
  await assert.rejects(m.checkForUpdates(), /签名/)
  assert.deepEqual(requests, ['https://hsocial.app/api/updater/latest.json'])
})

test('未激活真实 stdio Bridge 请求与状态推送 · check → download → status', {timeout:15000}, async t => {
  const home = await temp(t)
  const bytes = process.platform === 'win32' ? exe : zip
  const manifestToken = token(payload(bytes))
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    globalThis.fetch = async (address,init) => {
      const isUpdaterUrl = address === ${JSON.stringify(url)} || address === 'https://hsocial.app/api/updater/latest.json' || address === 'https://hsocial.app/api/releases/changelog'
      if (isUpdaterUrl && init?.redirect !== 'error') process.exit(92)
      if (address === ${JSON.stringify(url)}) return new Response(Buffer.from('${bytes.toString('hex')}','hex'))
      if (address === 'https://hsocial.app/api/updater/latest.json') return Response.json({ok:true,manifestToken:'${manifestToken}',notes:'unsafe'})
      if (address === 'https://hsocial.app/api/releases/changelog') return Response.json({ok:true,releases:[{version:'forged'}]})
      throw new Error('offline')
    }
  `)
  const env = { ...process.env, HSOCIAL_HOME:home, HOME:home, USERPROFILE:home, HSOCIAL_TEST_SKIP_UPDATER:'1',
    HSOCIAL_UPDATER_PUBKEY_SPKI_B64:publicKeySpkiB64 }
  delete env.HSOCIAL_TEST_SKIP_LICENSE
  delete env.HSOCIAL_PORTAL_SERVER
  const child = spawn(process.execPath,['--import',preload,join(root,'../bridge/server.mjs'),'--stdio'],{
    env,cwd:home,stdio:['pipe','pipe','ignore'],timeout:12000,
  })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const reader = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const events = []
  async function rpc(method) {
    child.stdin.write(JSON.stringify({id:method,method,params:{url:'https://evil.invalid',forceUpdate:true}}) + '\n')
    for (;;) {
      const {done,value} = await reader.next()
      assert.ok(!done)
      assert.doesNotMatch(value,/unsafe|forged|HSUPD1|\.exe"|\.zip"/)
      const row = JSON.parse(value)
      if (row.channel) { events.push(row); continue }
      assert.equal(row.id,method)
      return row
    }
  }
  const cat = (await rpc('meta.catalog')).result
  assert.ok(Array.isArray(cat.platforms))
  assert.equal((await rpc('updater.check')).result.updateAvailable,true)
  assert.equal((await rpc('updater.download')).result.phase,'ready')
  const status = (await rpc('updater.status')).result
  assert.ok(status.sha256Verified)
  assert.equal(status.changelog.length,1)
  assert.ok(events.some(e=>e.channel==='updater:status' && e.status.phase==='downloading'))
  assert.ok(Array.isArray((await rpc('meta.catalog')).result.platforms))
  child.stdin.end()
  await once(child,'close')
})

test('五件发布文件逐一散列，离线复验，控制台只接收签名令牌且禁止跨域', async t => {
  const dir = await temp(t)
  const spec = { dir,version:'1.0.0',seq:20,notes:'## 更新' }
  for (const suffix of ['macos_aarch64.app.zip','macos_aarch64.dmg','macos_x64.app.zip','macos_x64.dmg','windows_x64-setup.exe']) {
    await writeFile(join(dir,`hsocial_1.0.0_${suffix}`),suffix.endsWith('.exe') ? exe : zip)
  }
  await assert.rejects(buildRelease(spec,privateKey), /公钥/)
  const {manifestToken,files} = await buildRelease(spec,privateKey,publicKeySpkiB64)
  assert.equal(Object.keys(files).length,5)
  const p = verifyTest(manifestToken)
  assert.equal(p.artifacts['win32-x64'].sha256,hash(exe))
  assert.equal(p.artifacts['darwin-x64'].size,zip.length)
  assert.equal(p.artifacts['darwin-arm64'].installerUrl,'https://dl.hsocial.app/releases/v1.0.0/hsocial_1.0.0_macos_aarch64.dmg')
  const cfg = {adminKey:'test-only'}
  await assert.rejects(postRelease('https://example.org',manifestToken,cfg),/官方/)
  await postRelease('https://console.hsocial.app',manifestToken,cfg,async (url,init) => {
    assert.equal(url,'https://console.hsocial.app/api/admin/releases')
    assert.equal(init.redirect,'error')
    assert.equal(init.headers.authorization,'Bearer test-only')
    assert.deepEqual(JSON.parse(init.body),{manifestToken})
    return Response.json({ok:true})
  })
})

test('离线签名器拒绝宽权限密钥文件，不在终端打印密钥', {skip:process.platform==='win32'}, async t => {
  const home = await temp(t)
  await mkdir(join(home,'.hsocial'),{mode:0o700})
  const secret = 'DO-NOT-PRINT-THIS'
  const path = join(home,'.hsocial/release-signing-key.json')
  await writeFile(path,JSON.stringify({privateKeyJwk:secret}))
  await chmod(path,0o644)
  const result = spawnSync(process.execPath,[join(root,'../../scripts/publish-cf-release.mjs'),'--dir',home,'--notes','hello','--seq','1','--version','1.0.0'], {cwd:home,encoding:'utf8',env:{...process.env,HOME:home}})
  assert.equal(result.status,1)
  assert.match(result.stderr,/0600/)
  assert.ok(!(result.stderr+result.stdout).includes(secret))
})

test('签名检查失败后不沿用旧安装许可，重新验签成功后可继续升级', async t => {
  const f = await fixture(t, exe, { platform:'win32', arch:'x64' })
  await f.download()
  const signed = f.latest
  f.latest += '!'
  await assert.rejects(f.m.checkForUpdates(), /签名/)
  assert.equal(f.m.getStatus().signatureVerified, false)
  await assert.rejects(f.m.installAndRelaunch(), /下载/)
  assert.equal(f.launches.length, 0)
  f.latest = signed
  assert.equal((await f.m.checkForUpdates()).canResume,true)
  assert.equal((await f.m.installAndRelaunch()).phase,'restarting')
})

test('跨分块魔数、长流落盘和安装复验使用同一份字节', async t => {
  const data = Buffer.concat([exe,Buffer.alloc(1024 * 1024,0xa5)])
  const f = await fixture(t,data,{platform:'win32', arch:'x64'})
  f.response = new Response(new ReadableStream({start(c) {
    for (const part of [data.subarray(0,1), data.subarray(1,88888), data.subarray(88888)]) c.enqueue(part)
    c.close()
  }}))
  const path = await f.download()
  assert.equal(hash(await readFile(path)),hash(data))
  await f.m.installAndRelaunch()
  assert.equal(f.launches.length,1)
})

test('更新日志的 HTML、图片与危险链接只能成为文本', async () => {
  const { outputFiles } = await build({ stdin:{contents:`
    import { createElement } from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { ReleaseNotes, ChangelogEntryNotes } from './components/UpdateModal.tsx'
    export const renderRaw = notes => renderToStaticMarkup(createElement(ReleaseNotes, {notes}))
    export const renderEntry = (version, notes, lang) => renderToStaticMarkup(createElement(ChangelogEntryNotes, {version, notes, lang}))`,resolveDir:join(root,'../src') },
    platform:'node', bundle:true, write:false, format:'cjs', jsx:'automatic' })
  const { createRequire } = await import('node:module')
  const module = {exports:{}}
  new Function('module','exports','require',outputFiles[0].text)(module,module.exports,createRequire(import.meta.url))
  const html = module.exports.renderRaw('## 日志\n- **修复** [下载](javascript:alert(1)) ![图](https://evil.test/pixel)\n<img src=x onerror=evil()>')
  assert.match(html, /<strong>修复<\/strong>/)
  assert.doesNotMatch(html, /<img|<script|<a\s|href=|javascript:|evil\.test/)

  // Matches website bilingual changelog for known releases (ZH vs EN)
  const zhHtml = module.exports.renderEntry('0.7.4', '## Added\n- raw english fallback', 'zh')
  assert.match(zhHtml, /市场插件自动更新/)
  assert.match(zhHtml, /官方市场插件现已支持后台静默检测/)
  assert.doesNotMatch(zhHtml, /raw english fallback/)

  const enHtml = module.exports.renderEntry('0.7.4', '## Added\n- raw english fallback', 'en')
  assert.match(enHtml, /Automatic Marketplace Plugin Updates/)
  assert.match(enHtml, /Background auto-updates for official marketplace plugins/)
  assert.doesNotMatch(enHtml, /市场插件自动更新/)

  // Future versions not yet in curated website changelog support bilingual markers & safe fallback
  const bilingualNotes = '<!-- lang:zh -->\n## 新增\n- 中文特性\n<!-- lang:en -->\n## Added\n- English feature'
  assert.match(module.exports.renderEntry('9.9.9', bilingualNotes, 'zh'), /中文特性/)
  assert.doesNotMatch(module.exports.renderEntry('9.9.9', bilingualNotes, 'zh'), /English feature/)
  assert.match(module.exports.renderEntry('9.9.9', bilingualNotes, 'en'), /English feature/)
  assert.doesNotMatch(module.exports.renderEntry('9.9.9', bilingualNotes, 'en'), /中文特性/)
  const rawFallback = module.exports.renderEntry('9.9.8', '- Safe **note** <img src=x onerror=1>', 'zh')
  assert.match(rawFallback, /<strong>note<\/strong>/)
  assert.doesNotMatch(rawFallback, /<img/)
})

test('server emitEvent preserves updater restarting status after disposal and swapScript cleans stage before swap', async () => {
  const serverSrc = await readFile(join(root, '../bridge/server.mjs'), 'utf8')
  assert.match(
    serverSrc,
    /if\s*\(\s*disposal\s*&&\s*!\(\s*event\?\.channel\s*===\s*'updater:status'\s*&&\s*event\?\.status\?\.phase\s*===\s*'restarting'\s*\)\s*\)\s*return/,
    'server.mjs must deliver updater:status restarting even after onBeforeExit sets disposal',
  )
  const installSrc = await readFile(join(root, '../bridge/updater-install.mjs'), 'utf8')
  assert.match(installSrc, /else\s*\n\s*\/bin\/rm -rf "\$stage"/, 'swapScript rollback should clean stage if swap never started')
})
