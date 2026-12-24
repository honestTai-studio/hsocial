import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WorkspaceComputer } from '../bridge/workspace-computer.mjs'
import { cleanCommand, DesktopHost, DesktopViewer, RateControl, VIDEO } from '../bridge/remote-desktop.mjs'
import { StreamMux } from '../bridge/stream-mux.mjs'
import { chord, codecOf, KeyMapper, parsePacket } from '../src/lib/remote-desktop.ts'

const tick = () => new Promise((r) => setTimeout(r, 15))

/** Two ends of one connection. */
function link() {
  let b
  const a = new StreamMux((id, data) => b.receive(id, Buffer.from(data)))
  b = new StreamMux((id, data) => a.receive(id, Buffer.from(data)))
  return { a, b }
}

function videoPacket(seq, size = 100) {
  const p = Buffer.alloc(12 + 4 + size)
  p[0] = VIDEO
  p[1] = 1
  p.writeUInt32BE(seq, 2)
  p.writeUInt16BE(1280, 6)
  p.writeUInt16BE(800, 8)
  p.writeUInt16BE(4, 10)
  p.set([1, 0x64, 0, 0x33], 12)
  return p
}

function fakeHelper() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} })
  const got = []
  let text = ''
  child.stdin.on('data', (d) => {
    text += d
    const lines = text.split('\n')
    text = lines.pop()
    got.push(...lines.map((l) => JSON.parse(l)))
  })
  let ended = false
  child.stdin.on('end', () => { ended = true })
  const emit = (packet) => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(packet.length)
    child.stdout.write(Buffer.concat([head, packet]))
  }
  return { child, got, emit, ended: () => ended }
}

function setup(t, extra = {}) {
  const helper = fakeHelper()
  const { a, b } = link()
  const state = { allowed: true, changes: [] }
  const host = new DesktopHost({ supported: true, helper: () => helper.child, onChange: (v) => state.changes.push(v.length), ...extra })
  t.after(() => host.dispose())
  const check = () => { if (!state.allowed) throw Object.assign(new Error('off'), { code: 'remote_disabled' }) }
  const seen = []
  let closed = false
  const stream = a.view({ onData: (d) => seen.push(parsePacket(new Uint8Array(d).buffer)), onClose: () => { closed = true } })
  const open = () => host.open({ deviceId: 'phone', name: 'Phone', mux: b, relay: false, check }, { streamId: stream.id })
  const tell = (o) => stream.send(Buffer.from(JSON.stringify(o)))
  return { helper, a, b, host, state, seen, stream, open, tell, closed: () => closed }
}

test('A picture reaches the viewer unchanged and the answer reaches the helper', async (t) => {
  const s = setup(t)
  s.open()
  s.helper.emit(videoPacket(1))
  await tick()
  const { video } = s.seen.find((p) => p?.video)
  assert.deepEqual([video.key, video.seq, video.width, video.height, codecOf(video.config), video.data.length], [true, 1, 1280, 800, 'avc1.640033', 100])
  s.tell({ op: 'ack', seq: 1 })
  s.tell({ op: 'input', events: [{ t: 'move', x: 0.5, y: 0.5, evil: 1 }, { t: 'exec', cmd: 'x' }] })
  s.tell({ op: 'start', display: 9 })
  await tick()
  assert.deepEqual(s.helper.got.slice(1), [{ op: 'ack', seq: 1 }, { op: 'input', events: [{ t: 'move', x: 0.5, y: 0.5 }] }])
  assert.equal(s.host.viewers()[0].name, 'Phone')
})

test('Withdrawing access, or losing the connection, ends control at once', async (t) => {
  const s = setup(t)
  s.open()
  s.state.allowed = false
  s.tell({ op: 'input', events: [{ t: 'down', x: 0, y: 0 }] })
  await tick()
  assert.equal(s.helper.got.some((c) => c.op === 'input'), false)
  assert.equal(s.helper.ended(), true, 'the helper releases held keys when its input ends')
  assert.equal(s.seen.at(-1).message.code, 'remote_disabled')
  assert.deepEqual(s.state.changes, [1, 0])

  const lost = setup(t)
  lost.open()
  lost.b.close()
  await tick()
  assert.equal(lost.helper.ended(), true)
  assert.equal(lost.host.streams.size, 0)
})

test('Touching the desktop pauses the agent, looking or moving does not, and leaving hands it back', async (t) => {
  const computer = new WorkspaceComputer(async () => ({}))
  const lease = computer._startLease({ session: 's', project: null })
  t.after(() => computer.clear())
  const s = setup(t, { computer })
  s.open()
  s.tell({ op: 'input', events: [{ t: 'move', x: 0, y: 0 }] })
  assert.equal(lease.held, false)
  s.tell({ op: 'input', events: [{ t: 'key', code: 'KeyA', down: true }] })
  assert.equal(lease.held, true)
  s.tell({ op: 'stop' })
  assert.equal(lease.held, false)
})

test('Only one stream per device; both ends may open streams on one connection', () => {
  const { a, b } = link()
  const got = []
  const one = a.view({ onData: (d) => got.push(`a:${d}`) })
  const two = b.view({ onData: (d) => got.push(`b:${d}`) })
  assert.equal(one.id, two.id)
  const forA = b.accept(one.id, { onData: (d) => got.push(`host b:${d}`) })
  const forB = a.accept(two.id, { onData: (d) => got.push(`host a:${d}`) })
  one.send(Buffer.from('1')); forA.send(Buffer.from('2')); two.send(Buffer.from('3')); forB.send(Buffer.from('4'))
  assert.deepEqual(got, ['host b:1', 'a:2', 'host a:3', 'b:4'])
  assert.throws(() => b.accept(0x80000001, {}), /编号/)
})

test('The bitrate drops when pictures queue and recovers when the network clears', () => {
  const rate = new RateControl({ relay: true })
  const start = rate.bitrate
  let now = 0
  let seq = 0
  const run = (delay, frames) => {
    for (let i = 0; i < frames; i++) {
      now += 16
      rate.onSent(++seq, rate.bitrate / 8 / 60, now - delay)
      rate.onAck(seq, now)
    }
  }
  run(40, 60)
  run(400, 200)
  const low = rate.bitrate
  assert.ok(low < start / 2, `${low}`)
  assert.ok(low >= rate.floor)
  run(40, 1500)
  assert.ok(rate.bitrate > low * 3)
  assert.ok(rate.window <= 20)
})

test('The local socket needs a fresh ticket, and passes streams through', async (t) => {
  let handlers
  const sent = []
  const viewer = new DesktopViewer(async (_host, _params, h) => { handlers = h; return { send: (d) => sent.push(d.toString()), close() {} } })
  t.after(() => viewer.dispose())
  const { url } = await viewer.open({ hostId: 'x' })
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'
  const got = []
  ws.onmessage = (e) => got.push(e.data.byteLength)
  await new Promise((r) => { ws.onopen = r })
  await tick()
  handlers.onData(videoPacket(1, 300_000))
  ws.send(Buffer.from('{"op":"ack","seq":1}'))
  await new Promise((r) => setTimeout(r, 60))
  assert.deepEqual(got, [300_016])
  assert.deepEqual(sent, ['{"op":"ack","seq":1}'])
  for (const bad of [url, url.replace(/[^/]+$/, 'guess')]) {
    const again = new WebSocket(bad)
    await new Promise((r) => { again.onerror = r })
  }
  ws.close()
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(sent.at(-1), '{"op":"stop"}')
})

test('A refused connection tells the viewer why', async (t) => {
  const viewer = new DesktopViewer(async (_host, _params, h) => { h.onClose(); throw Object.assign(new Error('没有允许'), { code: 'remote_disabled' }) })
  t.after(() => viewer.dispose())
  const ws = new WebSocket((await viewer.open({ hostId: 'x' })).url)
  ws.binaryType = 'arraybuffer'
  const packet = await new Promise((r) => { ws.onmessage = (e) => r(parsePacket(e.data)); ws.onclose = () => r(null) })
  assert.deepEqual(packet?.message, { type: 'ended', code: 'remote_disabled', message: '没有允许' })
})

test('Keys survive Command on a Mac, and Ctrl means Command from other systems', () => {
  const ev = (type, code, metaKey = false) => ({ type, code, metaKey })
  const mac = new KeyMapper(true)
  assert.deepEqual([ev('keydown', 'MetaLeft', true), ev('keydown', 'KeyC', true), ev('keyup', 'MetaLeft')].flatMap((e) => mac.map(e)),
    [{ t: 'key', code: 'MetaLeft', down: true }, { t: 'key', code: 'KeyC', down: true }, { t: 'key', code: 'KeyC', down: false }, { t: 'key', code: 'MetaLeft', down: false }])
  assert.deepEqual(new KeyMapper(false).map(ev('keydown', 'ControlLeft')), [{ t: 'key', code: 'MetaLeft', down: true }])
  assert.deepEqual(chord('MetaLeft', 'Tab').map((e) => `${e.code}${e.down ? '+' : '-'}`), ['MetaLeft+', 'Tab+', 'Tab-', 'MetaLeft-'])
  assert.equal(cleanCommand({ op: 'configure', quality: 'constructor' }).quality, undefined)
  assert.deepEqual(cleanCommand({ op: 'input', events: [{ t: 'toString' }, null] }).events, [])
})

const WINDOWS_HELPER = fileURLToPath(new URL('../native/remote-desktop-win/target/release/remote-desktop.exe', import.meta.url))

test('On Windows the real helper reports its display, sends a key frame and exits when its input closes', { skip: process.platform !== 'win32' }, async (t) => {
  assert.ok(existsSync(WINDOWS_HELPER), `build the helper first: cargo build --release in native/remote-desktop-win (${WINDOWS_HELPER})`)
  const child = spawn(WINDOWS_HELPER, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  t.after(() => { child.kill() })
  let buffer = Buffer.alloc(0)
  const packets = []
  child.stdout.on('data', (d) => {
    buffer = Buffer.concat([buffer, d])
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0)
      if (buffer.length < 4 + length) break
      const type = buffer[4]
      const payload = buffer.subarray(5, 4 + length)
      buffer = buffer.subarray(4 + length)
      if (type === 2) packets.push({ json: JSON.parse(payload.toString('utf8')) })
      else if (type === 1) packets.push({ video: payload })
    }
  })
  const wait = async (pick, what) => {
    const end = Date.now() + 15000
    while (Date.now() < end) {
      const found = packets.find(pick)
      if (found) return found
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.fail(`the helper did not send ${what}`)
  }
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
  child.stdin.on('error', () => {})
  child.stdin.write(`${JSON.stringify({ op: 'start', fps: 60, maxSize: 1280, bitrate: 4000000, window: 3 })}\n`)

  const first = (await wait((p) => p.json?.type === 'info' || p.json?.type === 'ended', 'info or ended')).json
  if (first.type === 'ended' && first.code === 'capture' && process.env.CI) {
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 5000))])
    assert.equal(code, 0, 'the helper exits cleanly when capture is unavailable on headless CI')
    t.skip('headless CI has no interactive desktop for DXGI capture')
    return
  }
  assert.equal(first.type, 'info', `expected info packet, got ${JSON.stringify(first)}`)
  const info = first
  // info describes the shown display; the picture itself is scaled to maxSize (1280 wide here).
  assert.ok(info.displays.some((d) => d.id === info.display && d.width === info.width && d.height === info.height && d.width >= 1280 && d.height >= 720 && typeof d.name === 'string'))
  assert.ok(info.displays.some((d) => d.main))
  assert.ok(Number.isFinite(info.cursor?.x) && Number.isFinite(info.cursor?.y))

  const frame = (await wait((p) => p.video, 'a picture')).video
  const seq = frame.readUInt32BE(1)
  const size = frame.readUInt16BE(9)
  assert.deepEqual([frame[0], seq, frame.readUInt16BE(5), frame.readUInt16BE(7)], [1, 1, 1280, 720], 'key flag, seq, width, height')
  const avcc = frame.subarray(11, 11 + size)
  assert.deepEqual([avcc[0], avcc[1], avcc[4] & 0x03], [1, 0x64, 3], 'avcC version, High profile, 4-byte NAL lengths')
  assert.ok(codecOf(avcc).startsWith('avc1.64'), codecOf(avcc))
  let at = 5
  const sps = []
  for (let i = 0, n = avcc[at++] & 0x1f; i < n; i++) { const len = avcc.readUInt16BE(at); sps.push(avcc.subarray(at + 2, at + 2 + len)); at += 2 + len }
  const pps = []
  for (let i = 0, n = avcc[at++]; i < n; i++) { const len = avcc.readUInt16BE(at); pps.push(avcc.subarray(at + 2, at + 2 + len)); at += 2 + len }
  assert.ok(sps.length >= 1 && sps[0].length > 4 && pps.length >= 1 && pps[0].length > 1 && at <= avcc.length, 'SPS and PPS are inside the avcC record')

  // AVCC: every NAL unit is its 4-byte big-endian length followed by that many bytes; a key frame starts with an IDR slice.
  const data = frame.subarray(11 + size)
  const types = []
  let pos = 0
  while (pos < data.length) {
    const len = data.readUInt32BE(pos)
    assert.ok(len > 0 && pos + 4 + len <= data.length, `NAL length ${len} at ${pos} of ${data.length}`)
    types.push(data[pos + 4] & 0x1f)
    pos += 4 + len
  }
  assert.equal(pos, data.length)
  assert.equal(types[0], 5, 'IDR slice')

  child.stdin.write(`${JSON.stringify({ op: 'ack', seq })}\n`)
  await new Promise((r) => setTimeout(r, 100))
  child.stdin.end()
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 5000))])
  assert.equal(code, 0, 'the helper exits by itself when its input closes')
})
