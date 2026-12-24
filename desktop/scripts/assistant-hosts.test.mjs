import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/assistant-hosts.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm', platform: 'node', define: { 'import.meta.env': '{}' },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/');" },
})
const { assistantServers, pickAssistant } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)
const at = (hostId, id, templateId = 'assistant', enabled = true) => ({ hostId, hostName: hostId, bot: { id, templateId, enabled } })

test('assistants are only looked for on cloud servers', () => {
  const peers = [
    { hostId: 'mac', headless: false, revoked: false }, { hostId: 'server', headless: true, revoked: false }, { hostId: 'old', headless: true, revoked: true },
  ]
  assert.deepEqual(assistantServers(peers).map((p) => p.hostId), ['server'])
})

test('the personal assistant comes first, and the last one used wins', () => {
  const writer = at('one', 'w', 'writer'), personal = at('one', 'b'), other = at('two', 'c')
  assert.equal(pickAssistant([writer, personal, other], null), personal)
  assert.equal(pickAssistant([writer, personal, other], 'two:c'), other)
  assert.equal(pickAssistant([writer, personal], 'local:a'), personal)
  assert.equal(pickAssistant([at('one', 'b', 'assistant', false), other], null), other)
  assert.equal(pickAssistant([], null), null)
})
