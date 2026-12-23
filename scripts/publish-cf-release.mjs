#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { lstat, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { writeFileAtomic } from '../dist/core/fsutil.js'
import {
  compareSemver, PROD_UPDATER_PUBLIC_KEY_SPKI_B64, signUpdateManifest, verifySignedUpdateManifest,
} from '../desktop/bridge/updater-client.mjs'

const consoleOrigin = 'https://console.hsocial.app'
const help = `npm run release:cf -- --version 0.6.0 --seq 2 --dir ./releases --notes-file CHANGELOG.md --out release-manifest.json
  --notes <Markdown> 或 --notes-file <路径>，可选 --force-update、--allow-partial、--pub-date <毫秒时间戳>
  默认仅离线签发。加 --publish-url ${consoleOrigin} 可同时发布记录。
  联网机可用 --manifest release-manifest.json --publish-url ${consoleOrigin} 单独发布已签名清单。
  管理员配置为 ~/.hsocial/portal-admin.json 的 adminKey 和可选 publishPath，默认 /api/admin/releases。
  请先把对应版本的文件上传到 R2 的 releases/v<版本>/。`
function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}
async function readLocal(path, secret, consume) {
  const before = await lstat(path, { bigint: true })
  requireValue(before.isFile() && before.nlink === 1n, '只允许无链接的普通文件')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat({ bigint: true })
    requireValue(stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino, '读取文件时身份发生变化')
    if (secret) requireValue(stat.size <= 32768n && (process.platform === 'win32' ||
      (stat.uid === BigInt(process.getuid()) && (stat.mode & 0o7777n) === 0o600n)), '本机密钥文件必须由当前用户所有且权限为 0600')
    const value = await consume(handle)
    requireValue((await handle.stat({ bigint: true })).ctimeNs === stat.ctimeNs, '签名期间文件已更改')
    return value
  } finally { await handle.close() }
}
async function secretConfig(name) {
  const folder = join(homedir(), '.hsocial')
  requireValue((await lstat(folder)).isDirectory(), '密钥目录禁止使用链接')
  return readLocal(join(folder, name), true, async handle => {
    try { return JSON.parse(await handle.readFile('utf8')) } catch { throw new Error('密钥配置 JSON 无效') }
  })
}
async function signingKey() {
  const config = await secretConfig('release-signing-key.json')
  const jwk = config.privateKeyJwk ?? config.privateJwk ?? config.privJwk ?? config.privateKeyJWK ?? (config.kty && config)
  const pkcs8 = config.privateKeyPkcs8B64 ?? config.pkcs8B64 ?? config.privPkcs8B64 ?? config.privateKeyPKCS8B64 ?? config.privateKeyPkcs8Base64
  try {
    return jwk ? createPrivateKey({ key: jwk, format: 'jwk' }) :
      createPrivateKey({ key: Buffer.from(pkcs8, 'base64'), type: 'pkcs8', format: 'der' })
  } catch { throw new Error('发布私钥配置无效，应使用 privateKeyJwk 或 privateKeyPkcs8B64') }
}
async function hashPackage(path, magic) {
  return readLocal(path, false, async handle => {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      if (!size && magic) requireValue(chunk.subarray(0, magic.length).equals(magic), '安装包魔数无效')
      size += chunk.length
      hash.update(chunk)
    }
    requireValue(size > 0, '不能发布空安装包')
    return { size, sha256: hash.digest('hex') }
  })
}

export async function buildRelease({ version, seq, notes, dir, forceUpdate = false, allowPartial = false, pubDate = Date.now() }, privateKey,
  publicKeySpkiB64 = PROD_UPDATER_PUBLIC_KEY_SPKI_B64) {
  compareSemver(version, version)
  requireValue(Number.isSafeInteger(seq) && seq > 0 && typeof notes === 'string', '请提供正整数 --seq 和合法的更新日志字符串')
  requireValue(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64') === publicKeySpkiB64,
    '离线私钥与固定发布公钥不匹配')
  requireValue((await lstat(dir)).isDirectory(), '安装包目录不允许使用链接')
  const root = `https://dl.hsocial.app/releases/v${version}/`
  const prefix = `hsocial_${version}_`
  const artifacts = {}, files = {}
  for (const [id, suffix] of [['darwin-arm64', 'macos_aarch64'], ['darwin-x64', 'macos_x64'], ['win32-x64', 'windows_x64-setup']]) {
    const windows = id === 'win32-x64'
    const name = prefix + suffix + (windows ? '.exe' : '.app.zip')
    const installer = windows ? name : prefix + suffix + '.dmg'
    if (allowPartial && !existsSync(join(dir, name))) continue
    files[name] = await hashPackage(join(dir, name), Buffer.from(windows ? '4d5a' : '504b0304', 'hex'))
    if (!windows) files[installer] = await hashPackage(join(dir, installer))
    artifacts[id] = { url: root + name, installerUrl: root + installer, ...files[name] }
  }
  requireValue(Object.keys(artifacts).length > 0, '安装包目录中未找到任何匹配的目标安装包')
  const payload = { v: 1, iss: 'hsocial-updater', version, seq, pubDate, forceUpdate, notes, artifacts }
  const manifestToken = signUpdateManifest(payload, privateKey)
  verifySignedUpdateManifest(manifestToken, { publicKeySpkiB64 })
  // DMG hashes are local audit data. The wire format binds the automatic zip/exe only.
  return { manifestToken, files }
}

export async function postRelease(origin, manifestToken, config, fetchImpl = fetch) {
  requireValue(origin === consoleOrigin || origin === consoleOrigin + '/', '只允许向官方控制台发布')
  const path = config.publishPath ?? '/api/admin/releases'
  const key = config.adminKey ?? config.adminApiKey ?? config.apiKey ?? config.token
  requireValue(/^\/api\/[A-Za-z0-9_/-]+$/.test(path) && typeof key === 'string' && key.trim(), '管理员凭证或发布路径无效')
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` }
  const cfId = config.cfAccessClientId ?? process.env.CF_ACCESS_CLIENT_ID
  const cfSecret = config.cfAccessClientSecret ?? process.env.CF_ACCESS_CLIENT_SECRET
  if (typeof cfId === 'string' && cfId.trim() && typeof cfSecret === 'string' && cfSecret.trim()) {
    headers['CF-Access-Client-Id'] = cfId.trim()
    headers['CF-Access-Client-Secret'] = cfSecret.trim()
  }
  const res = await fetchImpl(consoleOrigin + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers, body: JSON.stringify({ manifestToken }) })
  requireValue(res.ok && !res.redirected && (await res.json().catch(() => null))?.ok === true, `发布失败 (HTTP ${res.status})`)
}

async function main() {
  const string = { type: 'string' }, flag = { type: 'boolean' }
  let args
  try {
    args = parseArgs({ options: { version: string, seq: string, dir: string, notes: string, 'notes-file': string,
      'pub-date': string, 'force-update': flag, 'allow-partial': flag, out: string, 'publish-url': string, manifest: string, help: flag } }).values
  } catch { throw new Error('参数无效。使用 --help 查看用法，禁止在命令行传递密钥。') }
  if (args.help) return console.log(help)
  const origin = args['publish-url']
  let record
  if (args.manifest) {
    requireValue(origin && Object.keys(args).length === 2, '--manifest 仅与 --publish-url 一起使用')
    try { record = JSON.parse(await readFile(args.manifest, 'utf8')) } catch { throw new Error('无法读取已签名清单') }
    verifySignedUpdateManifest(record?.manifestToken, { publicKeySpkiB64: PROD_UPDATER_PUBLIC_KEY_SPKI_B64 })
  } else {
    requireValue(args.dir && args.version && args.seq && ((args.notes != null) !== (args['notes-file'] != null)), help)
    const notes = args.notes ?? await readFile(args['notes-file'], 'utf8')
    record = await buildRelease({ version: args.version, seq: Number(args.seq), notes, dir: resolve(args.dir),
      pubDate: Number(args['pub-date'] ?? Date.now()), forceUpdate: !!args['force-update'], allowPartial: !!args['allow-partial'] }, await signingKey())
    const out = resolve(args.out ?? 'release-manifest.json')
    await writeFileAtomic(out, JSON.stringify(record, null, 2) + '\n', { overwrite: false })
    console.log(`已签名并复验 ${args.version}，清单已保存到 ${out}`)
  }
  if (origin) {
    await postRelease(origin, record.manifestToken, await secretConfig('portal-admin.json'))
    console.log('已发布签名更新记录')
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.code === 'EEXIST' ? '输出文件已存在，请指定新的 --out 路径' : error.code ? `本地操作失败 (${error.code})` : error.message)
    process.exitCode = 1
  })
}
