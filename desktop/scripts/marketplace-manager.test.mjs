import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compareSemver, inferMarketplaceOrigin, MarketplaceManager } from '../bridge/marketplace-manager.mjs'

function buildDemoArchive(dir, { version, name = 'Demo Market Plugin', broken = false, extraCmd = false }) {
  const stageDir = mkdtempSync(join(tmpdir(), 'hsocial-mkt-stage-'))
  const archive = join(dir, `demo_plugin-${version}.tgz`)
  try {
    writeFileSync(
      join(stageDir, 'manifest.json'),
      JSON.stringify({
        id: 'demo_plugin',
        kind: 'plugin',
        name,
        enName: name,
        version,
        entry: 'index.cjs',
        author: 'hsocial Official Marketplace',
        description: `Standalone test platform plugin v${version}`,
      }, null, 2),
      'utf8',
    )
    writeFileSync(
      join(stageDir, 'index.cjs'),
      broken
        ? `throw new Error('simulated broken plugin v${version}')\n`
        : `const cmds = new Map();
${extraCmd ? `cmds.set('item pin', { key: 'item pin', resource: 'item', action: 'pin', status: 'implemented' });` : ''}
module.exports = {
  id: 'demo_plugin',
  name: ${JSON.stringify(name)},
  aliases: ['demoplat'],
  defaultEndpoint: 'web',
  endpoints: {
    web: {
      auth: 'guest',
      commands: cmds,
    },
  },
}\n`,
      'utf8',
    )
    execFileSync('tar', ['-czf', archive, '-C', stageDir, '.'], { stdio: 'pipe' })
    const bytes = readFileSync(archive)
    return {
      archive,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

test('inferMarketplaceOrigin: separates hsocial official, third-party vendor, and local packages', () => {
  assert.equal(inferMarketplaceOrigin({ author: 'hsocial 官方', fromRemote: true }), 'hsocial')
  assert.equal(inferMarketplaceOrigin({ author: 'hsocial Official', fromRemote: false }), 'hsocial')
  assert.equal(inferMarketplaceOrigin({ author: 'GitHub', fromRemote: true }), 'vendor')
  assert.equal(inferMarketplaceOrigin({ author: 'Upstash', fromRemote: true }), 'vendor')
  assert.equal(inferMarketplaceOrigin({ author: '本地插件', fromRemote: false }), 'local')
  assert.equal(inferMarketplaceOrigin({ author: 'My Team', fromRemote: false }), 'local')
  assert.equal(
    inferMarketplaceOrigin({ author: 'Unknown', fromRemote: false, sourceUrl: 'https://dl.hsocial.app/marketplace/plugins/x-0.6.1.tgz' }),
    'hsocial',
  )
})

test('compareSemver: handles major/minor/patch and prerelease versions', () => {
  assert.equal(compareSemver('0.6.1', '0.6.0'), 1)
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1)
  assert.equal(compareSemver('0.6.0', '0.6.0'), 0)
  assert.equal(compareSemver('0.6.0', '0.6.1'), -1)
  assert.equal(compareSemver('1.0.0', '1.0.0-beta.1'), 1)
  assert.equal(compareSemver('v0.7.0', '0.6.9'), 1)
})

test('MarketplaceManager: zero hardcoded private platforms, HTTP official catalog pull, SHA-256 verification, hot-load, update & rollback, and uninstall', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-mkt-home-'))
  const pluginsRoot = join(home, 'plugins')
  const regDir = mkdtempSync(join(tmpdir(), 'hsocial-mkt-reg-'))

  let server
  try {
    const pkg100 = buildDemoArchive(regDir, { version: '1.0.0' })
    const pkg110 = buildDemoArchive(regDir, { version: '1.1.0', extraCmd: true })
    const pkg110Hotfix = buildDemoArchive(regDir, { version: '1.1.0', name: 'Demo Market Plugin Hotfix', extraCmd: true })
    const pkg120Broken = buildDemoArchive(regDir, { version: '1.2.0', broken: true })

    let currentRemote = { version: '1.0.0', pkg: pkg100, urlPath: '/packages/demo_plugin-1.0.0.tgz' }
    const pkgMap = new Map([
      ['/packages/demo_plugin-1.0.0.tgz', pkg100.bytes],
      ['/packages/demo_plugin-1.1.0.tgz', pkg110.bytes],
      ['/packages/demo_plugin-1.1.0-hotfix.tgz', pkg110Hotfix.bytes],
      ['/packages/demo_plugin-1.2.0.tgz', pkg120Broken.bytes],
    ])

    let pinged = 0
    server = http.createServer((req, res) => {
      if (req.url === '/api/marketplace/catalog') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          schemaVersion: 2,
          name: 'hsocial Official Marketplace (Mock)',
          items: [
            {
              id: 'demo_plugin',
              kind: 'plugin',
              category: 'social',
              name: 'Demo Market Plugin',
              enName: 'Demo Market Plugin',
              version: currentRemote.version,
              description: 'Standalone test platform plugin',
              downloadUrl: currentRemote.urlPath,
              sha256: currentRemote.pkg.sha256,
              size: currentRemote.pkg.bytes.length,
              featured: true,
            },
            {
              id: 'github-mcp',
              kind: 'mcp',
              category: 'developer',
              name: 'GitHub',
              enName: 'GitHub',
              version: '1.0.0',
              description: 'GitHub MCP',
              mcpSpec: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
            },
          ],
        }))
        return
      }
      if (req.url && pkgMap.has(req.url)) {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(pkgMap.get(req.url))
        return
      }
      if (req.method === 'POST' && req.url === '/api/marketplace/items/demo_plugin/install-ping') {
        pinged++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      res.writeHead(404).end()
    })
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const port = server.address().port
    const mockCatalogUrl = `http://127.0.0.1:${port}/api/marketplace/catalog`

    // 1. Offline init without autoSync: ZERO hardcoded social platforms in pure open-source core
    const offlineMgr = new MarketplaceManager({
      homeDir: join(home, 'wb-offline'),
      pluginsDir: join(home, 'plugins-offline'),
      officialUrl: mockCatalogUrl,
      autoSync: false,
    })
    await offlineMgr.init()
    const offlineSnap = offlineMgr.getSnapshot()
    assert.deepEqual(offlineSnap.platforms, [])

    // 2. Online init against mock official catalog -> fetches plugin + MCP dynamically
    const mgr = new MarketplaceManager({
      homeDir: join(home, 'workbench'),
      pluginsDir: pluginsRoot,
      officialUrl: mockCatalogUrl,
      autoSync: true,
    })
    await mgr.init()
    const snap1 = mgr.getSnapshot()
    assert.equal(snap1.registryStatus, 'connected')
    assert.equal(snap1.catalog.length, 2)
    assert.equal(snap1.platforms.find((p) => p.id === 'demo_plugin')?.hasRemotePackage, true)
    assert.equal(snap1.platforms.find((p) => p.id === 'demo_plugin')?.origin, 'hsocial')
    assert.equal(snap1.catalog.find((p) => p.id === 'github-mcp')?.origin, 'vendor')
    assert.equal(snap1.updatablePluginCount, 0)

    // 3. Install standalone plugin -> verifies SHA-256 + extracts + hot-loads into PLATFORMS & ACTIVE_PLATFORMS
    const installRes = await mgr.installPlugin({ id: 'demo_plugin' })
    assert.equal(installRes.ok, true)
    assert.equal(installRes.updated, false)
    assert.equal(installRes.pluginId, 'demo_plugin')
    assert.equal(existsSync(join(pluginsRoot, 'demo_plugin', 'manifest.json')), true)
    assert.equal(installRes.snapshot.installedExternalCount, 1)
    assert.equal(installRes.snapshot.platforms.find((p) => p.id === 'demo_plugin')?.updateAvailable, false)

    const { findActivePlatform } = await import('../bridge/pack-filter.mjs')
    const { isExternalPlatform } = await import('../../dist/platforms/index.js')
    assert.equal(isExternalPlatform('demo_plugin'), true)
    assert.equal(findActivePlatform('demo_plugin')?.id, 'demo_plugin')
    assert.equal(findActivePlatform('demoplat')?.id, 'demo_plugin')
    assert.equal(findActivePlatform('demo_plugin')?.endpoints?.web?.commands?.has('item pin'), false)

    // Give fire-and-forget install-ping a brief moment
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(pinged, 1)

    // 4. Remote catalog publishes v1.1.0 -> refresh detects updateAvailable, one-click update hot-loads new command
    currentRemote = { version: '1.1.0', pkg: pkg110, urlPath: '/packages/demo_plugin-1.1.0.tgz' }
    const snapUpdateReady = await mgr.refreshRegistry()
    const platReady = snapUpdateReady.platforms.find((p) => p.id === 'demo_plugin')
    assert.equal(platReady?.version, '1.0.0')
    assert.equal(platReady?.availableVersion, '1.1.0')
    assert.equal(platReady?.updateAvailable, true)
    assert.equal(snapUpdateReady.updatablePluginCount, 1)

    const updateRes = await mgr.installPlugin({ id: 'demo_plugin' })
    assert.equal(updateRes.ok, true)
    assert.equal(updateRes.updated, true)
    assert.equal(updateRes.previousVersion, '1.0.0')
    assert.equal(updateRes.manifest.version, '1.1.0')
    assert.equal(updateRes.snapshot.updatablePluginCount, 0)
    assert.equal(updateRes.snapshot.platforms.find((p) => p.id === 'demo_plugin')?.updateAvailable, false)
    assert.equal(findActivePlatform('demo_plugin')?.endpoints?.web?.commands?.has('item pin'), true)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(pinged, 1) // updates do not double-count fresh installs

    // 5. Same-version SHA-256 hotfix is also detected as updateAvailable
    currentRemote = { version: '1.1.0', pkg: pkg110Hotfix, urlPath: '/packages/demo_plugin-1.1.0-hotfix.tgz' }
    const snapHotfix = await mgr.refreshRegistry()
    assert.equal(snapHotfix.platforms.find((p) => p.id === 'demo_plugin')?.updateAvailable, true)

    // 6. Older remote version than installed local dev build does NOT prompt downgrade
    currentRemote = { version: '1.0.0', pkg: pkg100, urlPath: '/packages/demo_plugin-1.0.0.tgz' }
    const snapOlder = await mgr.refreshRegistry()
    assert.equal(snapOlder.platforms.find((p) => p.id === 'demo_plugin')?.updateAvailable, false)

    // 7. Broken v1.2.0 update fails and automatically rolls back to working v1.1.0
    currentRemote = { version: '1.2.0', pkg: pkg120Broken, urlPath: '/packages/demo_plugin-1.2.0.tgz' }
    await mgr.refreshRegistry()
    await assert.rejects(
      () => mgr.installPlugin({ id: 'demo_plugin' }),
      /已回滚至旧版本/,
    )
    const afterRollback = mgr.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')
    assert.equal(afterRollback?.installed, true)
    assert.equal(afterRollback?.version, '1.1.0')
    assert.equal(findActivePlatform('demo_plugin')?.endpoints?.web?.commands?.has('item pin'), true)

    // 8. Toggle installed plugin off & back on
    await mgr.togglePlatform('demo_plugin', false)
    assert.equal(mgr.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.enabled, false)
    await mgr.togglePlatform('demo_plugin', true)
    assert.equal(mgr.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.enabled, true)

    // 9. Uninstall -> deletes files & hot-unloads from runtime
    const unRes = await mgr.uninstallPlugin('demo_plugin')
    assert.equal(unRes.ok, true)
    assert.equal(existsSync(join(pluginsRoot, 'demo_plugin')), false)
    assert.equal(unRes.snapshot.installedExternalCount, 0)
    assert.equal(findActivePlatform('demo_plugin'), undefined)
    mgr.dispose()
    offlineMgr.dispose()
  } finally {
    if (server) await new Promise((r) => server.close(r))
    rmSync(home, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
})

test('MarketplaceManager: automatic background plugin update on startup, disabled plugin skip, and opt-out toggle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-mkt-autoupd-'))
  const pluginsRoot = join(home, 'plugins')
  const regDir = mkdtempSync(join(tmpdir(), 'hsocial-mkt-autoreg-'))

  let server
  try {
    const pkg100 = buildDemoArchive(regDir, { version: '1.0.0' })
    const pkg110 = buildDemoArchive(regDir, { version: '1.1.0', extraCmd: true })
    const pkg120 = buildDemoArchive(regDir, { version: '1.2.0', extraCmd: true })
    let remote = { version: '1.0.0', pkg: pkg100, urlPath: '/packages/demo_plugin-1.0.0.tgz' }
    const pkgMap = new Map([
      ['/packages/demo_plugin-1.0.0.tgz', pkg100.bytes],
      ['/packages/demo_plugin-1.1.0.tgz', pkg110.bytes],
      ['/packages/demo_plugin-1.2.0.tgz', pkg120.bytes],
    ])

    server = http.createServer((req, res) => {
      if (req.url === '/api/marketplace/catalog') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          schemaVersion: 2,
          name: 'Mock Official Marketplace',
          items: [
            {
              id: 'demo_plugin',
              kind: 'plugin',
              category: 'social',
              name: 'Demo Market Plugin',
              enName: 'Demo Market Plugin',
              version: remote.version,
              description: 'Test plugin',
              downloadUrl: remote.urlPath,
              sha256: remote.pkg.sha256,
              size: remote.pkg.bytes.length,
              featured: true,
            },
          ],
        }))
        return
      }
      if (req.url && pkgMap.has(req.url)) {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(pkgMap.get(req.url))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const catalogUrl = `http://127.0.0.1:${server.address().port}/api/marketplace/catalog`

    // Install v1.0.0 initially
    const mgr1 = new MarketplaceManager({
      homeDir: join(home, 'workbench'),
      pluginsDir: pluginsRoot,
      officialUrl: catalogUrl,
      autoSync: true,
      autoUpdateIntervalMs: 0,
    })
    await mgr1.init()
    assert.equal(mgr1.getSnapshot().autoUpdatePlugins, true)
    await mgr1.installPlugin({ id: 'demo_plugin' })
    assert.equal(mgr1.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.version, '1.0.0')
    mgr1.dispose()

    // Remote publishes v1.1.0 -> restarting MarketplaceManager auto-updates on startup and fires onAutoUpdate
    remote = { version: '1.1.0', pkg: pkg110, urlPath: '/packages/demo_plugin-1.1.0.tgz' }
    let autoUpdatedPayload = null
    const autoDone = new Promise((resolveDone) => {
      const mgr2 = new MarketplaceManager({
        homeDir: join(home, 'workbench'),
        pluginsDir: pluginsRoot,
        officialUrl: catalogUrl,
        autoSync: true,
        autoUpdateIntervalMs: 0,
        onAutoUpdate: (payload) => {
          autoUpdatedPayload = payload
          resolveDone(mgr2)
        },
      })
      void mgr2.init()
    })
    const mgr2 = await autoDone
    assert.equal(autoUpdatedPayload.updated.length, 1)
    assert.equal(autoUpdatedPayload.updated[0].id, 'demo_plugin')
    assert.equal(autoUpdatedPayload.updated[0].previousVersion, '1.0.0')
    assert.equal(autoUpdatedPayload.updated[0].version, '1.1.0')
    assert.equal(mgr2.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.version, '1.1.0')
    const { findActivePlatform } = await import('../bridge/pack-filter.mjs')
    assert.equal(findActivePlatform('demo_plugin')?.endpoints?.web?.commands?.has('item pin'), true)

    // Disable auto-update -> remote publishes v1.2.0 -> next startup does NOT auto-update, shows updateAvailable=true
    await mgr2.setAutoUpdatePlugins(false)
    assert.equal(mgr2.getSnapshot().autoUpdatePlugins, false)
    mgr2.dispose()

    remote = { version: '1.2.0', pkg: pkg120, urlPath: '/packages/demo_plugin-1.2.0.tgz' }
    let calledWhenDisabled = false
    const mgr3 = new MarketplaceManager({
      homeDir: join(home, 'workbench'),
      pluginsDir: pluginsRoot,
      officialUrl: catalogUrl,
      autoSync: true,
      autoUpdateIntervalMs: 0,
      onAutoUpdate: () => { calledWhenDisabled = true },
    })
    await mgr3.init()
    const manualRun = await mgr3.autoUpdateInstalledPlugins()
    assert.equal(manualRun.skipped, true)
    assert.equal(calledWhenDisabled, false)
    assert.equal(mgr3.getSnapshot().autoUpdatePlugins, false)
    const plat3 = mgr3.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')
    assert.equal(plat3?.version, '1.1.0')
    assert.equal(plat3?.availableVersion, '1.2.0')
    assert.equal(plat3?.updateAvailable, true)

    // Disabled plugins are skipped even when auto-update is re-enabled
    await mgr3.togglePlatform('demo_plugin', false)
    await mgr3.setAutoUpdatePlugins(true)
    const disabledRun = await mgr3.autoUpdateInstalledPlugins()
    assert.equal(disabledRun.updated.length, 0)
    assert.equal(mgr3.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.version, '1.1.0')

    await mgr3.uninstallPlugin('demo_plugin')
    mgr3.dispose()
  } finally {
    if (server) await new Promise((r) => server.close(r))
    rmSync(home, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
})
