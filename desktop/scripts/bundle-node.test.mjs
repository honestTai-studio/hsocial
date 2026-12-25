import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  bundleNodeRuntime,
  findNonSystemMacDeps,
  isSupportedNodeVersion,
  parseMacOtoolDeps,
  verifyBundledNodeRuntime,
} from './bundle-node.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TAURI_DIR = resolve(__dirname, '../src-tauri')

function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const st = lstatSync(full)
    assert.equal(st.isSymbolicLink(), false, `unexpected symlink in bundled node runtime: ${full}`)
    if (st.isDirectory()) assertNoSymlinks(full)
  }
}

test('isSupportedNodeVersion enforces ^22.22.2 || ^24.15.0 || >=26.0.0', () => {
  assert.equal(isSupportedNodeVersion('20.19.0'), false)
  assert.equal(isSupportedNodeVersion('22.22.1'), false)
  assert.equal(isSupportedNodeVersion('22.22.2'), true)
  assert.equal(isSupportedNodeVersion('v22.23.0'), true)
  assert.equal(isSupportedNodeVersion('23.11.0'), false)
  assert.equal(isSupportedNodeVersion('24.14.9'), false)
  assert.equal(isSupportedNodeVersion('24.15.0'), true)
  assert.equal(isSupportedNodeVersion('v24.16.0-nightly.1'), true)
  assert.equal(isSupportedNodeVersion('25.1.0'), false)
  assert.equal(isSupportedNodeVersion('26.0.0'), true)
  assert.equal(isSupportedNodeVersion(''), false)
  assert.equal(isSupportedNodeVersion('not-a-version'), false)
})

test('macOS otool linkage check accepts standalone Node and rejects Homebrew-linked Node', () => {
  const standalone = [
    '/opt/node/bin/node:',
    '\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 3038.1.255)',
    '\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1800.101.0)',
    '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)',
  ].join('\n')
  assert.equal(parseMacOtoolDeps(standalone).length, 3)
  assert.deepEqual(findNonSystemMacDeps(standalone), [])

  const homebrew = [
    '/opt/homebrew/Cellar/node/24.16.0/bin/node:',
    '\t/opt/homebrew/opt/icu4c@77/lib/libicui18n.77.dylib (compatibility version 77.0.0, current version 77.1.0)',
    '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)',
  ].join('\n')
  assert.deepEqual(findNonSystemMacDeps(homebrew), ['/opt/homebrew/opt/icu4c@77/lib/libicui18n.77.dylib'])
})

test('macOS NodeEntitlements.plist grants JIT/library validation without get-task-allow', () => {
  const plistPath = join(TAURI_DIR, 'NodeEntitlements.plist')
  assert.equal(existsSync(plistPath), true)
  const xml = readFileSync(plistPath, 'utf8')
  assert.match(xml, /com\.apple\.security\.cs\.allow-jit/)
  assert.match(xml, /com\.apple\.security\.cs\.allow-unsigned-executable-memory/)
  assert.match(xml, /com\.apple\.security\.cs\.disable-library-validation/)
  assert.doesNotMatch(xml, /get-task-allow/)
})

test('bundleNodeRuntime packs standalone node + npm/npx with zero symlinks and runs in paths with spaces', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hsocial node bundle '))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const runtimeDir = join(root, 'runtime with space')

  const bundled = bundleNodeRuntime(runtimeDir)
  assert.equal(existsSync(bundled.nodeBin), true)
  assert.equal(existsSync(bundled.npmCliJs), true)
  assert.equal(existsSync(bundled.npxCliJs), true)
  assertNoSymlinks(bundled.nodeDir)

  // Ensure bulky top-level docs/man were pruned while npm commands (docs.js/test.js) stayed intact.
  const npmRoot = join(bundled.nodeDir, 'node_modules', 'npm')
  assert.equal(existsSync(join(npmRoot, 'docs')), false)
  assert.equal(existsSync(join(npmRoot, 'man')), false)
  assert.equal(existsSync(join(npmRoot, 'lib', 'commands', 'docs.js')), true)
  assert.equal(existsSync(join(npmRoot, 'lib', 'commands', 'test.js')), true)

  const verified = verifyBundledNodeRuntime(bundled, { cwd: root })
  assert.equal(verified.nodeVersion, process.versions.node)
  assert.match(verified.npmVersion, /^\d+\.\d+\.\d+/)
})
