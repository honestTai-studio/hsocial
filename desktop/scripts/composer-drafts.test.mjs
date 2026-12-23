import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/composer-drafts.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm',
})
const { draftKey, readDraft, saveDraft, clearAcceptedDraft } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

function tab(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const values = new Map()
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else delete globalThis.sessionStorage
  })
  return storage
}

const key = draftKey('local', 'project', 'project-id')
const empty = { text: '', attachments: [] }
const attachment = { id: 'item', hostId: 'local', name: 'app.ts', mime: 'text/plain', size: 42 }

test('Tab drafts isolate devices, projects and conversations and save references only', (t) => {
  const storage = tab(t)
  saveDraft(key, { text: '改代码', attachments: [{ ...attachment, path: '/private/example', previewUrl: 'data:example' }] })
  assert.doesNotMatch(storage.getItem(key), /private|data:example/)
  assert.deepEqual(readDraft(key, 'local').attachments, [attachment])
  for (const other of [draftKey('peer', 'project', 'project-id'), draftKey('local', 'project', null),
    draftKey('local', 'session', 'project-id'), draftKey('local', 'project', 'other')]) {
    assert.equal(storage.getItem(other), null)
  }
  assert.deepEqual(readDraft(key, 'peer'), empty)
  saveDraft(key, empty)
  assert.equal(storage.getItem(key), null)
})

test('A late send acknowledgement cannot erase a more recent draft', (t) => {
  const storage = tab(t)
  const retry = { id: 'initial-request', settings: 'coding' }
  saveDraft(key, { ...empty, text: 'first', retry })
  assert.deepEqual(readDraft(key, 'local').retry, retry)
  saveDraft(key, { ...empty, text: 'second', retry: { ...retry, id: 'second-request' } })
  clearAcceptedDraft(key, retry.id)
  assert.equal(readDraft(key, 'local').text, 'second')
  clearAcceptedDraft(key, 'second-request')
  assert.equal(storage.getItem(key), null)
})

test('Malformed or unavailable tab storage cannot break the composer', (t) => {
  const storage = tab(t)
  storage.setItem(key, '{')
  assert.deepEqual(readDraft(key, 'local'), empty)
  storage.getItem = storage.setItem = storage.removeItem = () => { throw Error('disabled') }
  assert.deepEqual(readDraft(key, 'local'), empty)
  saveDraft(key, { ...empty, text: 'new' })
  clearAcceptedDraft(key, 'previous')
})
