#!/usr/bin/env node
/**
 * 打包开源跨平台无头节点运行时（dist-linux/）：
 * - 纯开源核心（零内置闭源社交平台源码），支持按需通过市场热加载插件；
 * - 打包 daemon.js / relay-server.js / cli.js / hsocial-shim.js / agent-collab-mcp.js；
 * - 自动执行打包后验证（独立 relay-server 监听 + daemon 启动）。
 */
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
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { googleClientDefine } from './google-client-define.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(DESKTOP_ROOT, '..')
const BUNDLE_MANIFEST_FILE = '.hsocial-linux-bundle-manifest.json'

const outFlagIdx = process.argv.indexOf('--out')
const explicitOut = outFlagIdx >= 0 && process.argv[outFlagIdx + 1] ? resolve(process.argv[outFlagIdx + 1]) : null
const verifyOnly = process.argv.includes('--verify-only')
const FINAL_OUT = explicitOut || resolve(DESKTOP_ROOT, 'dist-linux')
const stageParent = verifyOnly ? tmpdir() : dirname(FINAL_OUT)
mkdirSync(stageParent, { recursive: true })
// Node resolves the main module to its physical path, while argv[1] can
// contain the macOS /var symlink. Use one path for all CLI entry guards.
const stageRoot = realpathSync(mkdtempSync(join(stageParent, '.hsocial-linux-daemon-stage-')))
process.once('exit', () => {
  try { rmSync(stageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
})
const RUNTIME_OUT = join(stageRoot, 'dist-linux')

const packCfgPath = join(DESKTOP_ROOT, 'pack.config.json')
const packCfg = existsSync(packCfgPath)
  ? JSON.parse(readFileSync(packCfgPath, 'utf8'))
  : { builtinPlatforms: [], obfuscate: false }

const copyNodeModules = process.argv.includes('--with-node-modules')
// What the desktop app sends to a new server: no node_modules, the server installs the ones for its own CPU.
const portable = process.argv.includes('--portable')

if (process.env.HSOCIAL_SKIP_ROOT_BUILD !== '1') {
  console.log('[pack-linux-daemon] Building root TypeScript sources...')
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
}

mkdirSync(RUNTIME_OUT, { recursive: true })

const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
const runtimePkg = {
  name: 'hsocial-cli',
  version: rootPkg.version || '0.6.0',
  private: true,
  type: 'module',
  engines: rootPkg.engines || { node: '^22.22.2 || ^24.15.0 || >=26.0.0' },
}
if (portable) {
  // `npm ci` on the server then installs exactly the versions tested here.
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'))
  const desktopLock = JSON.parse(readFileSync(join(DESKTOP_ROOT, 'package-lock.json'), 'utf8'))
  const sdk = 'node_modules/@agentclientprotocol/sdk'
  runtimePkg.dependencies = { ...rootPkg.dependencies, '@agentclientprotocol/sdk': desktopLock.packages[sdk].version }
  const packages = { '': { ...runtimePkg } }
  for (const [path, entry] of Object.entries(lock.packages)) if (path && !entry.dev) packages[path] = entry
  const pty = JSON.parse(readFileSync(join(DESKTOP_ROOT, 'scripts/linux-pty.lock.json'), 'utf8'))
  runtimePkg.dependencies['@lydell/node-pty'] = pty['node_modules/@lydell/node-pty'].version
  packages[''].dependencies = runtimePkg.dependencies
  Object.assign(packages, pty)
  const { dev: _dev, ...sdkEntry } = desktopLock.packages[sdk]
  packages[sdk] = sdkEntry
  writeFileSync(join(RUNTIME_OUT, 'package-lock.json'), JSON.stringify({ name: runtimePkg.name, version: runtimePkg.version, lockfileVersion: 3, requires: true, packages }))
  cpSync(join(REPO_ROOT, 'deploy/linux-node/install-systemd.sh'), join(RUNTIME_OUT, 'install-systemd.sh'))
}
writeFileSync(join(RUNTIME_OUT, 'package.json'), JSON.stringify(runtimePkg, null, 2))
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
  daemon: join(DESKTOP_ROOT, 'bridge/daemon.mjs'),
  'relay-server': join(DESKTOP_ROOT, 'bridge/packaged-relay-entry.mjs'),
  cli: join(DESKTOP_ROOT, 'bridge/packaged-cli-entry.mjs'),
  'hsocial-shim': join(DESKTOP_ROOT, 'bridge/hsocial-shim.mjs'),
  'agent-collab-mcp': join(DESKTOP_ROOT, 'bridge/agent-collab-mcp.mjs'),
}

console.log('[pack-linux-daemon] Bundling open-source Linux daemon runtime...')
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
    __HSOCIAL_LINUX_NODE_RUNTIME__: 'true',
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

if (Object.keys(metafile.inputs).some((p) => /(?:^|[\\/])(?:dist[\\/]cli[\\/]main\.js|desktop[\\/]bridge[\\/]server\.mjs)$/.test(p))) {
  throw new Error('[pack-linux-daemon] Desktop bridge must never be bundled into Linux daemon runtime')
}

if (process.platform !== 'win32') {
  for (const f of ['daemon.js', 'relay-server.js', 'cli.js', 'hsocial-shim.js', 'agent-collab-mcp.js']) {
    chmodSync(join(RUNTIME_OUT, f), 0o755)
  }
}

if (copyNodeModules || verifyOnly || portable) {
  const searchRoots = [DESKTOP_ROOT, REPO_ROOT]
  const seedDeps = [...Object.keys(rootPkg.dependencies || {}), '@agentclientprotocol/sdk', 'qrcode']
  const visited = new Map()
  const queue = [...seedDeps]
  const resolvePkgDir = (pkgName) => {
    for (const root of searchRoots) {
      const candidate = join(root, 'node_modules', pkgName)
      if (existsSync(join(candidate, 'package.json'))) {
        const real = realpathSync(candidate)
        return { srcDir: real, pkgJsonPath: join(real, 'package.json') }
      }
    }
    return null
  }
  while (queue.length > 0) {
    const pkgName = queue.shift()
    if (!pkgName || visited.has(pkgName)) continue
    const found = resolvePkgDir(pkgName)
    if (!found) continue
    visited.set(pkgName, found.srcDir)
    try {
      const pJson = JSON.parse(readFileSync(found.pkgJsonPath, 'utf8'))
      for (const dep of Object.keys({ ...(pJson.dependencies || {}), ...(pJson.optionalDependencies || {}) })) {
        if (!visited.has(dep)) queue.push(dep)
      }
    } catch {}
  }
  const outNodeModules = join(RUNTIME_OUT, 'node_modules')
  mkdirSync(outNodeModules, { recursive: true })
  for (const [pkgName, srcDir] of visited.entries()) {
    const destDir = join(outNodeModules, pkgName)
    mkdirSync(dirname(destDir), { recursive: true })
    cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const rel = src.slice(srcDir.length).replace(/\\/g, '/')
        if (!rel) return true
        if (/\/(\.git|test|tests|__tests__|docs|example|examples)(\/|$)/i.test(rel)) return false
        if (/\.(map|d\.ts|d\.mts|md|markdown)$/i.test(rel)) return false
        return true
      },
    })
  }
}

const tempHome = mkdtempSync(join(tmpdir(), 'hsocial-linux-pack-verify-'))
if (process.platform !== 'win32') chmodSync(tempHome, 0o700)
try {
  const testEnv = { ...process.env, HSOCIAL_HOME: tempHome }
  for (const entry of ['cli.js', 'hsocial-shim.js']) {
    const probe = spawnSync(process.execPath, [join(RUNTIME_OUT, entry), '--version'], {
      cwd: tempHome, encoding: 'utf8', timeout: 20000, env: testEnv,
    })
    if (probe.status !== 0) {
      throw new Error(`[pack-linux-daemon] ${entry} failed version check: ${probe.stderr || probe.stdout}`)
    }
  }
  if (existsSync(join(RUNTIME_OUT, 'bridge.js')) || existsSync(join(RUNTIME_OUT, 'server.mjs'))) {
    throw new Error('[pack-linux-daemon] Desktop bridge must not exist in Linux runtime')
  }

  const stopChildCleanly = (child) =>
    new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done()
      const hard = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        done()
      }, 1500)
      hard.unref?.()
      child.once('exit', () => { clearTimeout(hard); done() })
      try { child.kill('SIGTERM') } catch { clearTimeout(hard); done() }
    })

  await new Promise((resolveRelay, rejectRelay) => {
    const child = spawn(process.execPath, [join(RUNTIME_OUT, 'relay-server.js'), '--host', '127.0.0.1', '--port', '0'], {
      cwd: tempHome,
      env: testEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = '', err = '', settled = false
    const finish = (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void stopChildCleanly(child).then(() => (e ? rejectRelay(e) : resolveRelay()))
    }
    const timer = setTimeout(() => finish(new Error(`[pack-linux-daemon] relay-server.js failed to start: out=${out} err=${err}`)), 12_000)
    child.stderr.on('data', (d) => { err += d })
    child.stdout.on('data', (d) => {
      out += d
      const idx = out.indexOf('\n')
      if (idx < 0) return
      let info
      try { info = JSON.parse(out.slice(0, idx)) } catch { return finish(new Error(`Invalid relay-server.js output: ${out}`)) }
      if (!info?.ok || !info?.origin) return finish(new Error(`Unexpected relay-server.js output: ${out}`))
      fetch(`${info.origin}/v1/ping`, { signal: AbortSignal.timeout(4000) })
        .then((res) => {
          if (res.status !== 204) throw new Error(`Expected 204 from /v1/ping, got ${res.status}`)
          finish(null)
        })
        .catch((e) => finish(e))
    })
    child.on('exit', (code) => { if (!settled) finish(new Error(`relay-server.js exited prematurely (${code}): ${err}`)) })
  })

  await new Promise((resolveDaemon, rejectDaemon) => {
    const child = spawn(
      process.execPath,
      [join(RUNTIME_OUT, 'daemon.js'), 'start', '--lan-port', '0', '--relay', ''],
      {
        cwd: tempHome,
        env: testEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    let out = '', err = '', settled = false
    const finish = (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void stopChildCleanly(child).then(() => (e ? rejectDaemon(e) : resolveDaemon()))
    }
    const timer = setTimeout(() => finish(new Error(`[pack-linux-daemon] daemon.js start timed out: out=${out} err=${err}`)), 15_000)
    child.stderr.on('data', (d) => { err += d })
    child.stdout.on('data', (d) => {
      out += d
      const trimmed = out.trim()
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return
      try {
        const started = JSON.parse(trimmed)
        if (!started?.ok || started.service !== 'hsocial-daemon') {
          return finish(new Error(`Unexpected daemon start output: ${out}`))
        }
        finish(null)
      } catch {}
    })
    child.on('exit', (code) => { if (!settled) finish(new Error(`daemon.js start exited prematurely (${code}): ${err}`)) })
  })

  writeFileSync(
    join(RUNTIME_OUT, BUNDLE_MANIFEST_FILE),
    `${JSON.stringify({ generator: 'pack-linux-daemon', version: rootPkg.version || '0.6.0', generatedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  )

  function isOwnedBundleManifest(dir) {
    const manifestPath = join(dir, BUNDLE_MANIFEST_FILE)
    if (!existsSync(manifestPath)) return false
    const mst = lstatSync(manifestPath)
    if (!mst.isFile() || mst.isSymbolicLink()) return false
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
      return Boolean(parsed && typeof parsed === 'object' && parsed.generator === 'pack-linux-daemon' && typeof parsed.version === 'string')
    } catch {
      return false
    }
  }

  // Only needed for the checks above.
  if (portable) rmSync(join(RUNTIME_OUT, 'node_modules'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })

  if (!verifyOnly) {
    if (existsSync(FINAL_OUT)) {
      const stOut = lstatSync(FINAL_OUT)
      if (!stOut.isDirectory() || stOut.isSymbolicLink()) {
        throw new Error(`[pack-linux-daemon] Refusing to replace non-directory or symlink destination: ${FINAL_OUT}`)
      }
      const existingEntries = readdirSync(FINAL_OUT)
      if (existingEntries.length > 0 && !isOwnedBundleManifest(FINAL_OUT)) {
        throw new Error(`[pack-linux-daemon] Refusing to remove unrecognized non-empty destination directory: ${FINAL_OUT}`)
      }
      const backupPath = `${FINAL_OUT}.bak-${process.pid}-${Date.now()}`
      let movedOldToBackup = false
      try {
        renameSync(FINAL_OUT, backupPath)
        movedOldToBackup = true
        renameSync(RUNTIME_OUT, FINAL_OUT)
      } catch (swapErr) {
        if (movedOldToBackup && !existsSync(FINAL_OUT) && existsSync(backupPath)) {
          renameSync(backupPath, FINAL_OUT)
        }
        throw swapErr
      }
      rmSync(backupPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } else {
      mkdirSync(dirname(FINAL_OUT), { recursive: true })
      renameSync(RUNTIME_OUT, FINAL_OUT)
    }
  }
  console.log('[pack-linux-daemon] Verified open-source Linux daemon bundle OK (relay & daemon startup verified)!')
} finally {
  rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
