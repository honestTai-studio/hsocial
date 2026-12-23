import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MarketplaceManager } from '../bridge/marketplace-manager.mjs'

test('MarketplaceManager: zero hardcoded private platforms, HTTP official catalog pull, SHA-256 verification, hot-load & uninstall', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hsocial-mkt-home-'))
  const pluginsRoot = join(home, 'plugins')
  const stageDir = mkdtempSync(join(tmpdir(), 'hsocial-mkt-pkg-'))
  const regDir = mkdtempSync(join(tmpdir(), 'hsocial-mkt-reg-'))
  const pkgArchive = join(regDir, 'demo_plugin-1.0.0.tgz')

  let server
  try {
    writeFileSync(
      join(stageDir, 'manifest.json'),
      JSON.stringify({
        id: 'demo_plugin',
        kind: 'plugin',
        name: 'Demo Market Plugin',
        enName: 'Demo Market Plugin',
        version: '1.0.0',
        entry: 'index.cjs',
        author: 'hsocial Official Marketplace',
        description: 'Standalone test platform plugin',
      }, null, 2),
      'utf8',
    )
    writeFileSync(
      join(stageDir, 'index.cjs'),
      `module.exports = {
        id: 'demo_plugin',
        name: 'Demo Market Plugin',
        aliases: ['demoplat'],
        defaultEndpoint: 'web',
        endpoints: {
          web: {
            auth: 'guest',
            commands: new Map(),
          },
        },
      }\n`,
      'utf8',
    )
    execFileSync('tar', ['-czf', pkgArchive, '-C', stageDir, '.'], { stdio: 'pipe' })
    const pkgBytes = readFileSync(pkgArchive)
    const sha256 = createHash('sha256').update(pkgBytes).digest('hex')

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
              version: '1.0.0',
              description: 'Standalone test platform plugin',
              downloadUrl: '/packages/demo_plugin-1.0.0.tgz',
              sha256,
              size: pkgBytes.length,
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
      if (req.url === '/packages/demo_plugin-1.0.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(pkgBytes)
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

    // 3. Install standalone plugin -> verifies SHA-256 + extracts + hot-loads into PLATFORMS & ACTIVE_PLATFORMS
    const installRes = await mgr.installPlugin({ id: 'demo_plugin' })
    assert.equal(installRes.ok, true)
    assert.equal(installRes.pluginId, 'demo_plugin')
    assert.equal(existsSync(join(pluginsRoot, 'demo_plugin', 'manifest.json')), true)
    assert.equal(installRes.snapshot.installedExternalCount, 1)

    const { findActivePlatform } = await import('../bridge/pack-filter.mjs')
    const { isExternalPlatform } = await import('../../dist/platforms/index.js')
    assert.equal(isExternalPlatform('demo_plugin'), true)
    assert.equal(findActivePlatform('demo_plugin')?.id, 'demo_plugin')
    assert.equal(findActivePlatform('demoplat')?.id, 'demo_plugin')

    // Give fire-and-forget install-ping a brief moment
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(pinged, 1)

    // 4. Toggle installed plugin off & back on
    await mgr.togglePlatform('demo_plugin', false)
    assert.equal(mgr.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.enabled, false)
    await mgr.togglePlatform('demo_plugin', true)
    assert.equal(mgr.getSnapshot().platforms.find((p) => p.id === 'demo_plugin')?.enabled, true)

    // 5. Uninstall -> deletes files & hot-unloads from runtime
    const unRes = await mgr.uninstallPlugin('demo_plugin')
    assert.equal(unRes.ok, true)
    assert.equal(existsSync(join(pluginsRoot, 'demo_plugin')), false)
    assert.equal(unRes.snapshot.installedExternalCount, 0)
    assert.equal(findActivePlatform('demo_plugin'), undefined)
  } finally {
    if (server) await new Promise((r) => server.close(r))
    rmSync(home, { recursive: true, force: true })
    rmSync(stageDir, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
})
