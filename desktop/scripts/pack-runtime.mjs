#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { bundleNodeRuntime, verifyBundledNodeRuntime } from './bundle-node.mjs'
import { googleClientDefine } from './google-client-define.mjs'
import { preparePty } from './prepare-pty.mjs'
import { SIMULATOR_CLANG_ARGS } from '../bridge/simulator-stream.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(DESKTOP_ROOT, '..')
const verificationDir = process.argv.includes('--verify-only') ? mkdtempSync(join(tmpdir(), 'hsocial-runtime-check-')) : null
if (verificationDir) process.once('exit', () => rmSync(verificationDir, { recursive: true, force: true }))
const RUNTIME_OUT = verificationDir ? join(verificationDir, 'runtime') : resolve(DESKTOP_ROOT, 'src-tauri/runtime')

const packCfgPath = join(DESKTOP_ROOT, 'pack.config.json')
const packCfg = existsSync(packCfgPath)
  ? JSON.parse(readFileSync(packCfgPath, 'utf8'))
  : { builtinPlatforms: [], obfuscate: false }

const expectedBuiltinCount = Array.isArray(packCfg.builtinPlatforms) ? packCfg.builtinPlatforms.length : 0
console.log(`[pack-runtime] Packaging pure open-source runtime (${expectedBuiltinCount} built-in platforms)`)

if (process.env.HSOCIAL_SKIP_ROOT_BUILD !== '1') {
  console.log('[pack-runtime] Ensuring root dist/ matches current TypeScript sources...')
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
}

rmSync(RUNTIME_OUT, { recursive: true, force: true })
mkdirSync(RUNTIME_OUT, { recursive: true })

const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
writeFileSync(
  join(RUNTIME_OUT, 'package.json'),
  JSON.stringify(
    {
      name: 'hsocial-cli',
      version: rootPkg.version || '0.6.0',
      private: true,
      type: 'module',
      engines: rootPkg.engines || { node: '^22.22.2 || ^24.15.0 || >=26.0.0' },
    },
    null,
    2,
  ),
)
writeFileSync(join(RUNTIME_OUT, 'pack.config.json'), JSON.stringify(packCfg, null, 2))

mkdirSync(join(RUNTIME_OUT, 'assets'), { recursive: true })
cpSync(join(REPO_ROOT, 'assets/banner.txt'), join(RUNTIME_OUT, 'assets/banner.txt'))

const srcStaticDir = join(REPO_ROOT, 'static')
const outStaticDir = join(RUNTIME_OUT, 'static')
mkdirSync(outStaticDir, { recursive: true })
if (existsSync(srcStaticDir)) {
  for (const name of readdirSync(srcStaticDir)) {
    if (name.startsWith('.')) continue
    cpSync(join(srcStaticDir, name), join(outStaticDir, name), { recursive: true })
  }
}

const entryPoints = {
  bridge: join(DESKTOP_ROOT, 'bridge/server.mjs'),
  cli: join(DESKTOP_ROOT, 'bridge/packaged-cli-entry.mjs'),
  'hsocial-shim': join(DESKTOP_ROOT, 'bridge/hsocial-shim.mjs'),
  'agent-collab-mcp': join(DESKTOP_ROOT, 'bridge/agent-collab-mcp.mjs'),
}

console.log('[pack-runtime] Bundling first-party open-source modules with esbuild...')
const { metafile } = await esbuild.build({
  metafile: true,
  entryPoints,
  outdir: RUNTIME_OUT,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'external',
  define: {
    __HSOCIAL_PACKAGED_RELEASE__: 'true',
    __HSOCIAL_LINUX_NODE_RUNTIME__: 'false',
    __HSOCIAL_GOOGLE_CLIENT__: googleClientDefine(),
  },
  dropLabels: ['HSOCIAL_DEVELOPMENT'],
  minify: false,
  sourcemap: false,
  keepNames: false,
  legalComments: 'none',
  entryNames: '[dir]/[name]',
  chunkNames: 'chunk-[hash]',
})

{
  if (Object.keys(metafile.inputs).some(path => /(?:^|[\\/])dist[\\/]cli[\\/]main\.js$/.test(path))) {
    throw new Error('CLI main entrypoint should be bundled via packaged-cli-entry.mjs')
  }
  const emittedJsFiles = []
  const collectJs = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'static') continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) collectJs(full)
      else if (ent.name.endsWith('.js')) emittedJsFiles.push(full)
    }
  }
  collectJs(RUNTIME_OUT)
  for (const jsPath of emittedJsFiles) {
    const raw = readFileSync(jsPath, 'utf8').replace(/^#!.*\n/, '')
    if (/HSOCIAL_TEST_SKIP_UPDATER|HSOCIAL_PORTAL_SERVER|HSOCIAL_UPDATER_PUBKEY_SPKI_B64|__HSOCIAL_PACKAGED_RELEASE__|__HSOCIAL_LINUX_NODE_RUNTIME__|__HSOCIAL_GOOGLE_CLIENT__|HSOCIAL_DEVELOPMENT/.test(raw)) {
      throw new Error(`Unexpected development-only override survived in ${jsPath}`)
    }
  }
}

if (process.platform !== 'win32') {
  chmodSync(join(RUNTIME_OUT, 'cli.js'), 0o755)
  chmodSync(join(RUNTIME_OUT, 'hsocial-shim.js'), 0o755)
  chmodSync(join(RUNTIME_OUT, 'agent-collab-mcp.js'), 0o755)
}

function resolvePkgDir(pkgName, searchRoots) {
  for (const root of searchRoots) {
    const candidate = join(root, 'node_modules', pkgName)
    if (existsSync(join(candidate, 'package.json'))) {
      const real = realpathSync(candidate)
      return { srcDir: real, pkgJsonPath: join(real, 'package.json') }
    }
  }
  return null
}

const searchRoots = [DESKTOP_ROOT, REPO_ROOT]
const seedDeps = [
  ...Object.keys(rootPkg.dependencies || {}),
  '@agentclientprotocol/sdk',
  '@agentclientprotocol/claude-agent-acp',
  'node-pty',
]
const visitedPkgs = new Map()
const queue = [...seedDeps]

while (queue.length > 0) {
  const pkgName = queue.shift()
  if (!pkgName || visitedPkgs.has(pkgName)) continue
  const found = resolvePkgDir(pkgName, searchRoots)
  if (!found) continue
  visitedPkgs.set(pkgName, found.srcDir)
  try {
    const pJson = JSON.parse(readFileSync(found.pkgJsonPath, 'utf8'))
    const deps = {
      ...(pJson.dependencies || {}),
      ...(pJson.optionalDependencies || {}),
    }
    for (const childDep of Object.keys(deps)) {
      if (!visitedPkgs.has(childDep)) queue.push(childDep)
    }
  } catch {}
}

console.log(`[pack-runtime] Copying ${visitedPkgs.size} production runtime packages...`)
const outNodeModules = join(RUNTIME_OUT, 'node_modules')
mkdirSync(outNodeModules, { recursive: true })

for (const [pkgName, srcDir] of visitedPkgs.entries()) {
  const destDir = join(outNodeModules, pkgName)
  mkdirSync(dirname(destDir), { recursive: true })
  cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const rel = src.slice(srcDir.length).replace(/\\/g, '/')
      if (!rel) return true
      if (pkgName === 'node-pty' && /^\/prebuilds\/[^/]+/.test(rel) &&
          !rel.startsWith(`/prebuilds/${process.platform}-${process.arch}`)) return false
      if (pkgName === 'node-pty' && /^\/(deps|src|third_party|scripts|build\/(?!Release))/.test(rel)) return false
      if (/\/(\.git|test|tests|__tests__|docs|example|examples)(\/|$)/i.test(rel)) return false
      if (/\.(map|d\.ts|d\.mts|md|markdown)$/i.test(rel)) return false
      return true
    },
  })
}

function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const st = lstatSync(full)
    if (st.isSymbolicLink()) {
      throw new Error(`[pack-runtime] Unexpected symlink in packaged runtime: ${full}`)
    }
    if (st.isDirectory()) assertNoSymlinks(full)
  }
}
preparePty(RUNTIME_OUT)
const bundledNode = bundleNodeRuntime(RUNTIME_OUT)
console.log(`[pack-runtime] Bundled standalone Node.js v${bundledNode.nodeVersion} (+ npm/npx) into runtime/node/`)
if (process.platform === 'darwin') {
  const control = join(RUNTIME_OUT, 'workspace-control')
  const voice = join(RUNTIME_OUT, 'voice-input')
  const entitlements = join(DESKTOP_ROOT, 'src-tauri/Entitlements.plist')
  const nodeEntitlements = join(DESKTOP_ROOT, 'src-tauri/NodeEntitlements.plist')
  const helpers = [
    [control, 'WorkspaceControl', null],
    [join(RUNTIME_OUT, 'remote-desktop'), 'RemoteDesktop', null],
    [voice, 'VoiceInput', entitlements],
    [join(RUNTIME_OUT, 'simulator-stream'), 'SimulatorStream', null],
  ]
  // Without a target they would only run on the macOS version of the build machine.
  const target = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.0`
  for (const [out, name] of helpers) {
    if (name === 'SimulatorStream') execFileSync('/usr/bin/clang', [...SIMULATOR_CLANG_ARGS, '-target', target, join(DESKTOP_ROOT, `native/${name}.m`), '-o', out], { stdio: 'inherit' })
    else execFileSync('/usr/bin/swiftc', ['-O', '-target', target, join(DESKTOP_ROOT, `native/${name}.swift`), '-o', out], { stdio: 'inherit' })
  }
  const signingIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim()
  if (signingIdentity && signingIdentity !== '-') {
    console.log('[pack-runtime] Signing native helpers, addons, and bundled Node.js with APPLE_SIGNING_IDENTITY...')
    const nativeAddons = []
    const collectAddons = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name)
        if (ent.isDirectory()) collectAddons(full)
        else if (ent.name.endsWith('.node') || ent.name === 'spawn-helper') nativeAddons.push(full)
      }
    }
    collectAddons(outNodeModules)
    const signTargets = [
      ...helpers.map(([file, , ent]) => [file, ent]),
      ...nativeAddons.map((file) => [file, null]),
      [bundledNode.nodeBin, nodeEntitlements],
    ]
    for (const [file, ent] of signTargets) execFileSync('/usr/bin/codesign', [
      '--force',
      '--options', 'runtime',
      ...(ent && existsSync(ent) ? ['--entitlements', ent] : []),
      '--timestamp',
      '--sign', signingIdentity,
      file,
    ], { stdio: 'inherit' })
  }
  const state = JSON.parse(execFileSync(control, { input: '{"action":"status"}', encoding: 'utf8' }))
  if (typeof state.trusted !== 'boolean') throw new Error('Invalid macOS Accessibility driver')
  const voiceState = JSON.parse(execFileSync(voice, ['--status'], { encoding: 'utf8' }))
  if (voiceState.supported !== true) throw new Error('Invalid macOS VoiceInput helper')
}
if (process.platform === 'win32') {
  const crate = join(DESKTOP_ROOT, 'native/remote-desktop-win')
  execFileSync('cargo', ['build', '--release'], { cwd: crate, stdio: 'inherit' })
  const helper = join(RUNTIME_OUT, 'remote-desktop.exe')
  cpSync(join(crate, 'target/release/remote-desktop.exe'), helper)
  // It has to start, answer the first command with a packet, and exit cleanly when its input closes.
  const child = spawn(helper, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const spawned = new Promise((resolve) => { child.once('error', (e) => resolve(e.message)); child.once('spawn', () => resolve(null)) })
  const closed = new Promise((resolve) => { child.once('close', (c) => resolve(c)) })
  let out = Buffer.alloc(0)
  child.stdout?.on('data', (d) => { out = Buffer.concat([out, d]) })
  const spawnError = await spawned
  if (spawnError) throw new Error(`[pack-runtime] Windows remote desktop helper did not start: ${spawnError}`)
  child.stdin.on('error', () => {})
  child.stdin.write(`${JSON.stringify({ op: 'start', fps: 30, maxSize: 640, bitrate: 200000, window: 1 })}\n`)
  const deadline = Date.now() + 10000
  while (Date.now() < deadline && child.exitCode === null) {
    if (out.length >= 4 && out.length >= 4 + out.readUInt32BE(0)) break
    await new Promise((r) => setTimeout(r, 50))
  }
  if (!child.stdin.destroyed && child.exitCode === null) child.stdin.end()
  const code = await Promise.race([
    closed,
    new Promise((resolve) => setTimeout(() => { child.kill(); resolve('timeout') }, 5000)),
  ])
  const size = out.length >= 5 ? out.readUInt32BE(0) : 0
  const first = out.length >= 4 + size && out[4] === 2 ? JSON.parse(out.subarray(5, 4 + size).toString('utf8')) : null
  if (code !== 0 || !first || (first.type !== 'info' && first.type !== 'ended')) {
    throw new Error(`[pack-runtime] Invalid Windows remote desktop helper: exit ${code}, first packet ${JSON.stringify(first)}`)
  }
  console.log(`[pack-runtime] Verified Windows remote desktop helper (${first.type === 'info' ? `${first.width}x${first.height}` : `ended: ${first.code}`})`)
}

// Installing a server sends it this package, so it always runs the same version as this app.
{
  const parent = mkdtempSync(join(tmpdir(), 'hsocial-linux-node-'))
  try {
    const bundle = join(parent, 'bundle')
    execFileSync(process.execPath, [join(__dirname, 'pack-linux-daemon.mjs'), '--portable', '--out', bundle], {
      stdio: 'inherit', env: { ...process.env, HSOCIAL_SKIP_ROOT_BUILD: '1' },
    })
    // Without these, macOS tar adds its own metadata files. Other systems do not know the option.
    execFileSync('tar', [...(process.platform === 'darwin' ? ['--no-xattrs'] : []), '-czf', 'linux-node.tgz', '-C', 'bundle', '.'], { cwd: parent, stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } })
    cpSync(join(parent, 'linux-node.tgz'), join(RUNTIME_OUT, 'linux-node.tgz'))
  } finally { rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
}
assertNoSymlinks(RUNTIME_OUT)

const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-pack-verify-'))
if (process.platform !== 'win32') chmodSync(tempHome, 0o700)
try {
  // Run all packaged runtime checks with the bundled Node.js under an isolated PATH
  // (no host Node/npm on PATH) to match a fresh computer install.
  const { npmVersion, isolatedEnv } = verifyBundledNodeRuntime(bundledNode, { cwd: tempHome })
  console.log(`[pack-runtime] Verified bundled Node.js v${bundledNode.nodeVersion} + npm v${npmVersion} (isolated PATH)`)
  const verifyEnv = { ...isolatedEnv, HSOCIAL_HOME: tempHome }

  const ttyCheck = spawnSync(bundledNode.nodeBin, ['-e', `
    const pty = require('node-pty')
    const win = process.platform === 'win32'
    const tty = pty.spawn(win ? 'cmd.exe' : '/bin/sh', win ? ['/c', 'echo tty-ok'] : ['-c', 'test -t 0 && echo tty-ok'])
    let output = ''
    tty.onData(data => { output += data })
    tty.onExit(({exitCode}) => process.exit(exitCode || !output.includes('tty-ok') ? 1 : 0))
  `], { cwd: RUNTIME_OUT, env: verifyEnv, timeout: 10000, encoding: 'utf8' })
  if (ttyCheck.status !== 0) throw new Error('Packaged interactive PTY probe failed')
  console.log('[pack-runtime] Verified packaged PTY')
  const platOut = execFileSync(bundledNode.nodeBin, [join(RUNTIME_OUT, 'cli.js'), 'platforms'], {
    cwd: tempHome,
    env: verifyEnv,
    encoding: 'utf8',
  })
  const platJson = JSON.parse(platOut)
  if (!platJson.ok || !Array.isArray(platJson.data) || platJson.data.length !== expectedBuiltinCount) {
    throw new Error(`[pack-runtime] Expected ${expectedBuiltinCount} built-in platforms, got ${platJson.data?.length}`)
  }

  const docOut = execFileSync(bundledNode.nodeBin, [join(RUNTIME_OUT, 'cli.js'), 'doctor'], {
    cwd: tempHome,
    env: verifyEnv,
    encoding: 'utf8',
  })
  const docJson = JSON.parse(docOut)
  if (!docJson.ok || !Array.isArray(docJson.data) || !docJson.data.every((c) => c.ok)) {
    throw new Error(`[pack-runtime] Packaged CLI doctor check failed: ${docOut}`)
  }

  for (const entry of ['cli.js', 'hsocial-shim.js']) {
    const probe = spawnSync(bundledNode.nodeBin, [join(RUNTIME_OUT, entry), '--version'], {
      cwd: tempHome, encoding: 'utf8', timeout: 20000,
      env: verifyEnv,
    })
    if (probe.status !== 0) {
      throw new Error(`[pack-runtime] Packaged entry failed version check in ${entry}: ${probe.stderr || probe.stdout}`)
    }
  }

  const updaterProbe = 'data:text/javascript,' + encodeURIComponent(`
    import crypto from 'node:crypto'
    import { syncBuiltinESMExports } from 'node:module'
    const original = crypto.createPublicKey
    crypto.createPublicKey = input => {
      if (input.key.toString('base64') !== 'MCowBQYDK2VwAyEA+Z0KZbcOU6bRULgVcT1TDGEJ/SPPWmEfF7OdEpZS9Fc=') process.exit(92)
      process.stderr.write('production-updater-key-ok\\n')
      return original(input)
    }
    syncBuiltinESMExports()
    globalThis.fetch = async (url, init) => {
      if (url !== 'https://hsocial.app/api/updater/latest.json' || init.redirect !== 'error') process.exit(93)
      return Response.json({ ok: true, manifestToken: 'HSUPD1.e30.' + 'A'.repeat(86) })
    }
  `)
  const result = spawnSync(bundledNode.nodeBin, ['--import', updaterProbe, join(RUNTIME_OUT, 'bridge.js'), '--stdio'], {
    input: '{"id":"probe","method":"updater.check"}\n{"id":"feedback","method":"diagnostics.previewIssue","params":{"title":"Preview"}}\n',
    cwd: tempHome, encoding: 'utf8', timeout: 20000,
    env: { ...verifyEnv, HSOCIAL_PORTAL_SERVER: 'https://test.invalid',
      HSOCIAL_TEST_SKIP_UPDATER: '1', HSOCIAL_UPDATER_PUBKEY_SPKI_B64: 'invalid' },
  })
  if (result.status !== 0 || !result.stderr.includes('production-updater-key-ok') ||
      !result.stdout.split('\n').some(line => line && JSON.parse(line).id === 'probe' && JSON.parse(line).ok === false)) {
    throw new Error('[pack-runtime] Packaged updater failed production URL, key or signature checks')
  }
  if (result.stdout.includes('hsocial-relay')) throw new Error('[pack-runtime] The packaged Bridge starts a relay server of its own')
  console.log('[pack-runtime] Verified production updater origin and Ed25519 key in packaged Bridge')
  const feedback = result.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(msg => msg.id === 'feedback')
  if (!feedback?.ok || !feedback.result?.body?.includes(`v${rootPkg.version}`) || feedback.result.title !== '[Bug] Preview') {
    throw new Error('[pack-runtime] Packaged feedback preview failed or returned the wrong application version')
  }
  console.log('[pack-runtime] Verified packaged feedback preview via stdio')

  for (const file of readdirSync(RUNTIME_OUT).filter((f) => f.endsWith('.js'))) {
    const txt = readFileSync(join(RUNTIME_OUT, file), 'utf8')
    if (txt.includes('Documents/GitHub/hsocial')) {
      throw new Error(`[pack-runtime] Developer path leaked in ${file}`)
    }
  }

  console.log(
    `[pack-runtime] Verified standalone open-source core runtime OK (${platJson.data.length} built-in platforms: ${platJson.data.map((p) => p.id).join(', ')}, ${docJson.data.length} doctor checks green)!`,
  )
} finally {
  rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
