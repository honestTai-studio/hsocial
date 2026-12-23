import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { FileTransfers } from '../bridge/file-transfers.mjs'

const host = 'a'.repeat(26)

// Exercise the real renderer, workspace routing, Tauri JS bindings and inbox.
// Only the IPC boundary is simulated. The on-disk writer has its own Rust tests.
async function client(t, intercept) {
  const root = mkdtempSync(join(tmpdir(), 'hsocial-client-'))
  const spool = new FileTransfers(join(root, 'inbox'))
  const calls = []
  const ipc = []
  const previous = globalThis.window
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
    spool.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const outfile = join(root, 'client.mjs')
  await build({
    entryPoints: [fileURLToPath(new URL('../src/lib/transfers.ts', import.meta.url))],
    bundle: true, outfile, platform: 'browser', format: 'esm',
  })
  globalThis.window = {
    setTimeout, clearTimeout,
    __TAURI_INTERNALS__: {
      async invoke(command, args) {
        if (command !== 'bridge_rpc') {
          ipc.push({ command, ...args })
          return intercept?.(command, args, true) ?? true
        }
        assert.equal(args.method, 'peers.rpc')
        const { method, params, hostId } = args.params
        assert.equal(hostId, host)
        assert.equal(params.expectedHostId, host)
        calls.push({ method, ...params })
        const result = await spool.dispatch(method, params)
        return intercept?.(method, params, result) ?? result
      },
    },
  }
  return { ...await import(pathToFileURL(outfile).href), calls, ipc }
}

test('Upload uses the acknowledged offset and native download retries only the interrupted block', async (t) => {
  let lostWrite = false
  let lostRead = false
  const api = await client(t, (method, params) => {
    if (method === 'transfers.write' && !lostWrite) {
      lostWrite = true
      throw { code: 'OFFLINE', message: 'lost write reply' }
    }
    if (method === 'transfers.read' && params.offset === 65536 && !lostRead) {
      lostRead = true
      throw { code: 'timeout', message: 'lost read reply' }
    }
  })
  const bytes = randomBytes(131077)
  const file = await api.uploadFile(host, new File([bytes], 'report.json'))
  assert.equal(file.hostId, host)
  assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.deepEqual((await api.listInbox(host)).files.map((f) => f.id), [file.id])
  const byOp = (op) => api.calls.filter((p) => p.method === 'transfers.' + op)
  assert.equal(byOp('begin').length, 2)
  assert.equal(byOp('begin')[0].requestId, byOp('begin')[1].requestId)
  assert.deepEqual(byOp('write').map((p) => p.offset), [0, 65536, 131072])
  await api.downloadFile(host, file)
  assert.deepEqual(byOp('read').map((p) => p.offset), [0, 65536, 65536, 131072])
  assert.deepEqual(api.ipc.map((p) => p.command), ['begin_download', 'write_download', 'write_download', 'write_download', 'end_download'])
  assert.equal(api.ipc[0].sha256, file.sha256)
  assert.ok(api.ipc.every((p) => p.id === api.ipc[0].id))
  assert.equal(api.ipc.at(-1).commit, true)
  const writes = api.ipc.filter((p) => p.command === 'write_download')
  assert.deepEqual(writes.map((p) => p.offset), [0, 65536, 131072])
  assert.deepEqual(Buffer.concat(writes.map((p) => Buffer.from(p.data, 'base64'))), bytes)
})

test('Cancellation, mismatched devices and revoked access never publish partial downloads', async (t) => {
  let accept = false
  const api = await client(t, (method, params) => {
    if (method === 'begin_download') return accept
    if (method === 'transfers.read' && params.offset) throw { code: 'restricted', message: '设备权限已变化，请重新连接' }
  })
  const file = await api.uploadFile(host, new File([randomBytes(65537)], 'photo.png'))
  await assert.rejects(api.downloadFile('local', file), /设备/)
  assert.equal(api.ipc.length, 0)
  await assert.rejects(api.downloadFile(host, file), /取消/)
  assert.equal(api.ipc.length, 1)
  assert.ok(!api.calls.some((p) => p.method === 'transfers.read'))
  accept = true
  await assert.rejects(api.downloadFile(host, file), /权限/)
  assert.equal(api.calls.filter((p) => p.method === 'transfers.read').length, 2)
  assert.deepEqual(api.ipc.slice(1).map((p) => p.command), ['begin_download', 'write_download', 'end_download'])
  assert.equal(api.ipc.at(-1).commit, false)
})

test('Unsupported versions, invalid offsets and mismatched digests stop the transfer', async (t) => {
  let corrupt = true
  const api = await client(t, (method, _, result) => {
    if (method === 'transfers.list') return { ...result, version: 2 }
    if (method === 'transfers.finish' && corrupt) return { ...result, sha256: '0'.repeat(64) }
    if (method === 'transfers.read') return { ...result, offset: 0 }
  })
  await assert.rejects(api.listInbox(host), /协议/)
  const input = new File(['data'], 'text.txt')
  await assert.rejects(api.uploadFile(host, input), /校验/)
  corrupt = false
  const file = await api.uploadFile(host, input)
  await assert.rejects(api.downloadFile(host, file), /偏移/)
  assert.deepEqual(api.ipc.map((p) => p.command), ['begin_download', 'end_download'])
  assert.equal(api.ipc.at(-1).commit, false)
})
