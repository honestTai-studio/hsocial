import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyInstalledMcp,
  classifyMarketplaceItem,
  classifyMcpCatalogItem,
  detectLinkedProject,
  normalizeVendorAuthor,
} from '../src/lib/marketplace-origin.ts'

test('classifyMarketplaceItem separates hsocial official, third-party vendor, and local plugins', () => {
  assert.equal(
    classifyMarketplaceItem({ kind: 'plugin', author: 'hsocial 官方', enAuthor: 'hsocial Official', builtin: false, hasRemotePackage: true }),
    'hsocial',
  )
  assert.equal(
    classifyMarketplaceItem({ kind: 'plugin', author: 'Built-in', builtin: true, hasRemotePackage: false }),
    'hsocial',
  )
  assert.equal(
    classifyMarketplaceItem({ kind: 'plugin', author: 'Notion', builtin: false, hasRemotePackage: true }),
    'vendor',
  )
  assert.equal(
    classifyMarketplaceItem({ kind: 'plugin', author: '本地插件', builtin: false, hasRemotePackage: false }),
    'local',
  )
  assert.equal(
    classifyMarketplaceItem({ kind: 'plugin', origin: 'hsocial', author: 'Custom Label', builtin: false, hasRemotePackage: false }),
    'hsocial',
  )
})

test('classifyMcpCatalogItem and normalizeVendorAuthor clean vendor identities', () => {
  assert.equal(classifyMcpCatalogItem({ author: 'hsocial 官方' }), 'hsocial')
  assert.equal(classifyMcpCatalogItem({ author: 'GitHub' }), 'vendor')
  assert.equal(classifyMcpCatalogItem({ author: 'official' }), 'vendor')
  assert.equal(normalizeVendorAuthor('official'), 'Model Context Protocol')
  assert.equal(normalizeVendorAuthor('cloudflare.com'), 'Cloudflare')
  assert.equal(normalizeVendorAuthor('getsentry'), 'Sentry')
  assert.equal(normalizeVendorAuthor('stripe'), 'Stripe')
  assert.equal(normalizeVendorAuthor('google.com'), 'Google')
  assert.equal(normalizeVendorAuthor('Upstash'), 'Upstash')
})

test('classifyInstalledMcp distinguishes vendor MCPs from custom/project MCPs even when discovered via agents', () => {
  const catalog = [
    {
      id: 'chrome-devtools-mcp',
      name: 'Chrome DevTools MCP',
      enName: 'Chrome DevTools MCP',
      category: 'browser',
      origin: 'vendor',
      author: 'ChromeDevTools',
      description: '',
      enDescription: '',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest'],
      requiredEnvKeys: [],
      installed: false,
    },
    {
      id: 'com.cloudflare/docs-mcp',
      name: 'Cloudflare Docs',
      enName: 'Cloudflare Docs',
      category: 'docs',
      origin: 'vendor',
      author: 'Cloudflare',
      description: '',
      enDescription: '',
      transport: 'http',
      url: 'https://docs.mcp.cloudflare.com/mcp',
      command: 'npx',
      args: ['-y', 'mcp-remote', 'https://docs.mcp.cloudflare.com/mcp'],
      requiredEnvKeys: [],
      installed: false,
    },
    {
      id: 'hsocial-official-mcp',
      name: 'hsocial Studio MCP',
      enName: 'hsocial Studio MCP',
      category: 'official',
      origin: 'hsocial',
      author: 'hsocial 官方',
      description: '',
      enDescription: '',
      transport: 'http',
      url: 'https://mcp.hsocial.app/mcp',
      command: 'npx',
      args: ['-y', 'mcp-remote', 'https://mcp.hsocial.app/mcp'],
      requiredEnvKeys: [],
      installed: false,
    },
  ]

  // Matched by catalogId -> vendor
  assert.equal(
    classifyInstalledMcp(
      { catalogId: 'com.cloudflare/docs-mcp', command: 'npx', args: ['-y', 'mcp-remote', 'https://docs.mcp.cloudflare.com/mcp'] },
      catalog,
    ).origin,
    'vendor',
  )
  // Auto-discovered from Antigravity with no catalogId -> matched by package identity -> vendor
  assert.equal(
    classifyInstalledMcp(
      { catalogId: null, command: '/usr/local/bin/npx', args: ['-y', 'chrome-devtools-mcp@0.12.0'] },
      catalog,
    ).origin,
    'vendor',
  )
  // Official hsocial catalog MCP -> hsocial
  assert.equal(
    classifyInstalledMcp(
      { catalogId: 'hsocial-official-mcp', command: 'npx', args: ['-y', 'mcp-remote', 'https://mcp.hsocial.app/mcp'] },
      catalog,
    ).origin,
    'hsocial',
  )
  // User's own project MCP -> local
  assert.equal(
    classifyInstalledMcp(
      { catalogId: null, command: 'node', args: ['/Users/dev/indie-site/mcp/server.js'] },
      catalog,
    ).origin,
    'local',
  )
})

test('detectLinkedProject matches explicit project scope or local command/args paths', () => {
  const projects = [
    { id: 'prj_1', name: 'hsocial', path: '/Users/dev/GitHub/hsocial' },
    { id: 'prj_2', name: 'hsocial-sub', path: '/Users/dev/GitHub/hsocial/sub' },
    { id: 'prj_3', name: 'indie-site', path: '/Users/dev/GitHub/indie-site' },
  ]

  assert.equal(
    detectLinkedProject({ projects: ['prj_3'], command: 'npx', args: ['foo'] }, projects)?.name,
    'indie-site',
  )
  assert.equal(
    detectLinkedProject({ projects: null, command: 'node', args: ['/Users/dev/GitHub/hsocial/sub/mcp.mjs'] }, projects)?.name,
    'hsocial-sub',
  )
  assert.equal(
    detectLinkedProject({ projects: null, command: 'python3', args: ['--cwd=/Users/dev/GitHub/indie-site/tools'] }, projects)?.name,
    'indie-site',
  )
  assert.equal(
    detectLinkedProject({ projects: null, command: 'npx', args: ['-y', 'some-custom-mcp'] }, projects),
    null,
  )
})
