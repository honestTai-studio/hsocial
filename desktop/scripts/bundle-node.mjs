import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/

/**
 * Matches root package.json engines.node: `^22.22.2 || ^24.15.0 || >=26.0.0`.
 */
export function isSupportedNodeVersion(version) {
  const m = SEMVER_RE.exec(String(version || '').trim())
  if (!m) return false
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (major === 22) return minor > 22 || (minor === 22 && patch >= 2)
  if (major === 24) return minor >= 15
  return major >= 26
}

export function parseMacOtoolDeps(output) {
  const lines = String(output || '').split(/\r?\n/)
  const deps = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const lib = line.replace(/\s+\(compatibility version.*$/, '').trim()
    if (lib) deps.push(lib)
  }
  return deps
}

export function findNonSystemMacDeps(output) {
  return parseMacOtoolDeps(output).filter(
    (dep) => !dep.startsWith('/System/Library/') && !dep.startsWith('/usr/lib/'),
  )
}

function isValidNpmDir(dir) {
  if (!dir || !existsSync(join(dir, 'bin', 'npm-cli.js')) || !existsSync(join(dir, 'bin', 'npx-cli.js'))) {
    return false
  }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return pkg?.name === 'npm'
  } catch {
    return false
  }
}

export function resolveCompanionNpmDir(realNodeBin) {
  const nodeDir = dirname(realNodeBin)
  const candidates = [
    join(nodeDir, 'node_modules', 'npm'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm'),
    join(nodeDir, '..', 'libexec', 'lib', 'node_modules', 'npm'),
  ]
  for (const candidate of candidates) {
    if (isValidNpmDir(candidate)) {
      return realpathSync(candidate)
    }
  }
  // Fallback: follow sibling `npm` symlink (e.g. distro layouts where npm is under another prefix)
  for (const name of ['npm', 'npm.cmd']) {
    const sibling = join(nodeDir, name)
    if (!existsSync(sibling)) continue
    try {
      let cur = dirname(realpathSync(sibling))
      for (let i = 0; i < 4; i++) {
        if (isValidNpmDir(cur)) return cur
        const parent = dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    } catch {}
  }
  return null
}

export function buildIsolatedPath(nodeDir, platform = process.platform, baseEnv = process.env) {
  if (platform === 'win32') {
    const sysRoot = baseEnv.SystemRoot || baseEnv.SYSTEMROOT || 'C:\\Windows'
    return [nodeDir, join(sysRoot, 'System32'), sysRoot].join(';')
  }
  return [nodeDir, '/usr/bin', '/bin'].join(':')
}

export function bundleNodeRuntime(runtimeOut, options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const isWin = platform === 'win32'
  const requestedBin = options.sourceNodeBin || process.env.HSOCIAL_BUNDLE_NODE_BIN?.trim() || process.execPath
  if (!existsSync(requestedBin)) {
    throw new Error(`[pack-runtime] Node.js binary not found: ${requestedBin}`)
  }
  const realNode = realpathSync(requestedBin)

  const probeRaw = execFileSync(
    realNode,
    ['-p', 'JSON.stringify({ node: process.versions.node, platform: process.platform, arch: process.arch })'],
    { encoding: 'utf8', timeout: 15000, windowsHide: true },
  ).trim()
  const probe = JSON.parse(probeRaw)
  if (probe.platform !== platform || probe.arch !== arch) {
    throw new Error(
      `[pack-runtime] Node.js target mismatch: binary is ${probe.platform}-${probe.arch}, expected ${platform}-${arch}`,
    )
  }
  if (!isSupportedNodeVersion(probe.node)) {
    throw new Error(
      `[pack-runtime] Unsupported Node.js v${probe.node} for desktop bundle (requires ^22.22.2 || ^24.15.0 || >=26.0.0)`,
    )
  }

  if (platform === 'darwin' && !options.skipLinkageCheck) {
    const otoolOut = execFileSync('/usr/bin/otool', ['-L', realNode], { encoding: 'utf8', timeout: 15000 })
    const nonSystem = findNonSystemMacDeps(otoolOut)
    if (nonSystem.length > 0) {
      throw new Error(
        `[pack-runtime] Refusing to bundle non-standalone macOS Node.js binary (${realNode}) linked to host libraries: ${nonSystem.join(', ')}. Use an official standalone Node.js build (nodejs.org) or set HSOCIAL_BUNDLE_NODE_BIN.`,
      )
    }
  }

  const npmDir = resolveCompanionNpmDir(realNode)
  if (!npmDir) {
    throw new Error(
      `[pack-runtime] Companion npm package not found next to ${realNode}. Use a standard Node.js distribution that includes npm.`,
    )
  }

  const nodeDir = join(runtimeOut, 'node')
  mkdirSync(nodeDir, { recursive: true })

  const nodeBinName = isWin ? 'node.exe' : 'node'
  const nodeBin = join(nodeDir, nodeBinName)
  copyFileSync(realNode, nodeBin)
  if (!isWin) chmodSync(nodeBin, 0o755)

  const outNpmDir = join(nodeDir, 'node_modules', 'npm')
  mkdirSync(dirname(outNpmDir), { recursive: true })
  cpSync(npmDir, outNpmDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const rel = src.slice(npmDir.length).replace(/\\/g, '/')
      if (!rel) return true
      if (/^\/(docs|man)(\/|$)/i.test(rel)) return false
      if (/\/\.git(\/|$)/i.test(rel)) return false
      if (/^\/node_modules\/.*\/(test|tests|__tests__|docs|example|examples)(\/|$)/i.test(rel)) return false
      if (/\.(map|d\.ts|d\.mts|md|markdown)$/i.test(rel)) return false
      return true
    },
  })

  const npmCliJs = join(outNpmDir, 'bin', 'npm-cli.js')
  const npxCliJs = join(outNpmDir, 'bin', 'npx-cli.js')
  if (!existsSync(npmCliJs) || !existsSync(npxCliJs)) {
    throw new Error(`[pack-runtime] Packaged npm is missing CLI entrypoints under ${outNpmDir}`)
  }

  if (isWin) {
    writeFileSync(
      join(nodeDir, 'npm.cmd'),
      '@echo off\r\n"%~dp0node.exe" "%~dp0node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
      'utf8',
    )
    writeFileSync(
      join(nodeDir, 'npx.cmd'),
      '@echo off\r\n"%~dp0node.exe" "%~dp0node_modules\\npm\\bin\\npx-cli.js" %*\r\n',
      'utf8',
    )
    // Also provide POSIX shell wrappers so Git Bash / MSYS2 subshells find npm/npx cleanly.
    writeFileSync(
      join(nodeDir, 'npm'),
      '#!/bin/sh\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$DIR/node.exe" "$DIR/node_modules/npm/bin/npm-cli.js" "$@"\n',
      'utf8',
    )
    writeFileSync(
      join(nodeDir, 'npx'),
      '#!/bin/sh\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$DIR/node.exe" "$DIR/node_modules/npm/bin/npx-cli.js" "$@"\n',
      'utf8',
    )
  } else {
    for (const [name, script] of [
      ['npm', 'npm-cli.js'],
      ['npx', 'npx-cli.js'],
    ]) {
      const wrapper = join(nodeDir, name)
      writeFileSync(
        wrapper,
        `#!/bin/sh\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$DIR/node" "$DIR/node_modules/npm/bin/${script}" "$@"\n`,
        'utf8',
      )
      chmodSync(wrapper, 0o755)
    }
    chmodSync(npmCliJs, 0o755)
    chmodSync(npxCliJs, 0o755)
  }

  return {
    nodeDir,
    nodeBin,
    npmCliJs,
    npxCliJs,
    nodeVersion: probe.node,
  }
}

export function verifyBundledNodeRuntime(bundled, { cwd, env = process.env, platform = process.platform } = {}) {
  const isWin = platform === 'win32'
  const isolatedPath = buildIsolatedPath(bundled.nodeDir, platform, env)
  const isolatedEnv = {
    ...env,
    PATH: isolatedPath,
    ...(isWin ? { Path: isolatedPath } : {}),
  }

  const nodeRes = spawnSync(bundled.nodeBin, ['-p', 'process.versions.node'], {
    cwd,
    env: isolatedEnv,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  })
  if (nodeRes.status !== 0 || nodeRes.stdout.trim() !== bundled.nodeVersion) {
    throw new Error(
      `[pack-runtime] Bundled Node.js probe failed: status=${nodeRes.status} stdout=${nodeRes.stdout} stderr=${nodeRes.stderr}`,
    )
  }

  const npmDirect = spawnSync(bundled.nodeBin, [bundled.npmCliJs, '--version'], {
    cwd,
    env: isolatedEnv,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  })
  const npmVersion = npmDirect.stdout.trim()
  if (npmDirect.status !== 0 || !SEMVER_RE.test(npmVersion)) {
    throw new Error(
      `[pack-runtime] Bundled npm-cli.js probe failed: status=${npmDirect.status} stdout=${npmDirect.stdout} stderr=${npmDirect.stderr}`,
    )
  }

  for (const tool of ['npm', 'npx']) {
    const res = isWin
      ? spawnSync(env.ComSpec || 'cmd.exe', ['/d', '/c', `${tool}.cmd`, '--version'], {
          cwd,
          env: isolatedEnv,
          encoding: 'utf8',
          timeout: 20000,
          windowsHide: true,
        })
      : spawnSync(join(bundled.nodeDir, tool), ['--version'], {
          cwd,
          env: isolatedEnv,
          encoding: 'utf8',
          timeout: 20000,
          windowsHide: true,
        })
    if (res.status !== 0 || !SEMVER_RE.test(res.stdout.trim())) {
      throw new Error(
        `[pack-runtime] Bundled ${tool} wrapper probe failed: status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`,
      )
    }
  }

  return { nodeVersion: bundled.nodeVersion, npmVersion, isolatedEnv }
}
