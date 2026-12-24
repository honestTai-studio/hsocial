import assert from 'node:assert/strict'
import test from 'node:test'
import { mcpIdentity, uniqueCatalog } from '../src/lib/mcp-identity.ts'

const npx = (id, ...args) => ({ id, command: 'npx', args: ['-y', ...args], installed: false })

test('the market lists each MCP once and marks the ones this machine already has', () => {
  const cards = uniqueCatalog(
    [
      npx('context7', '@upstash/context7-mcp@latest'),
      npx('playwright-mcp', '@playwright/mcp@latest'),
      npx('io.github.upstash/context7', '@upstash/context7-mcp'),
      npx('io.github.playwright/mcp', '@playwright/mcp@latest'),
      { id: 'notion', url: 'https://mcp.notion.com/mcp', command: '', args: [], installed: false },
      { id: 'linear', url: 'https://mcp.linear.app/mcp', command: '', args: [], installed: false },
    ],
    [
      { command: '/usr/local/bin/npx', args: ['-y', '@playwright/mcp@0.0.41', '--browser=chrome'] },
      { command: 'npx', args: ['-y', 'mcp-remote', 'https://mcp.notion.com/mcp/'] },
    ],
  )
  assert.deepEqual(cards.map((c) => [c.id, c.installed]), [['context7', false], ['playwright-mcp', true], ['notion', true], ['linear', false]])
})

test('different programs stay apart', () => {
  assert.notEqual(mcpIdentity({ command: 'node', args: ['/a.mjs'] }), mcpIdentity({ command: 'node', args: ['/b.mjs'] }))
  assert.notEqual(mcpIdentity({ command: 'npx', args: ['@scope/a'] }), mcpIdentity({ command: 'npx', args: ['@scope/b'] }))
  assert.equal(mcpIdentity({ command: 'npx.cmd', args: ['-y', '@scope/a@1.2.3'] }), mcpIdentity({ command: 'npx', args: ['@scope/a'] }))
})
