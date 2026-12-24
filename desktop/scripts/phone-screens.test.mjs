import assert from 'node:assert/strict'
import test from 'node:test'
import { MobileLink } from '../bridge/mobile-link.mjs'
import { PhoneScreens } from '../bridge/phone-screens.mjs'
import { StreamMux } from '../bridge/stream-mux.mjs'

function setup() {
  let pc
  const phone = new StreamMux((id, data) => pc.receive(id, Buffer.from(data)))
  pc = new StreamMux((id, data) => phone.receive(id, Buffer.from(data)))
  const changes = [], got = []
  const screens = new PhoneScreens({ onChange: (c) => changes.push(c.active) })
  const share = () => {
    const s = phone.view({ onData: (d) => got.push(JSON.parse(d)) })
    screens.accept({ deviceId: 'p', name: 'iPhone', mux: pc, streamId: s.id })
    return s
  }
  const watch = () => {
    const seen = [], state = { seen, closed: false }
    state.stream = screens.connect('phone:p', {}, { onData: (d) => seen.push(d[0] === 2 ? JSON.parse(d.subarray(1)) : d.length), onClose: () => { state.closed = true } })
    return state
  }
  return { screens, share, watch, changes, got, phone, pc }
}
const info = Buffer.concat([Buffer.from([2]), Buffer.from('{"type":"info","rotation":90}')])

test('A phone shows its screen: it sends only while watched, and a late viewer learns how it is turned', () => {
  const s = setup(), stream = s.share()
  stream.send(info)
  assert.deepEqual(s.got, [], 'nobody watches yet')
  const v = s.watch()
  assert.deepEqual(v.seen, [{ type: 'info', rotation: 90 }])
  stream.send(Buffer.alloc(50, 1))
  assert.equal(v.seen.at(-1), 50)
  v.stream.send(Buffer.from('{"op":"ack","seq":7,"x":1}'))
  v.stream.send(Buffer.from('{"op":"input","events":[{"t":"move"}]}'))
  v.stream.send(Buffer.from('no json'))
  assert.deepEqual(s.got, [{ op: 'start' }, { op: 'ack', seq: 7 }], 'a phone gets no input')
  v.stream.close()
  assert.deepEqual([s.got.at(-1), v.closed], [{ op: 'stop' }, true])
})

test('Stopping on the phone, or losing it, ends the picture; reconnecting starts a new one', () => {
  const s = setup()
  s.share()
  const v = s.watch()
  s.share()
  assert.equal(v.seen.at(-1).code, 'stopped')
  assert.ok(v.closed)
  assert.deepEqual(s.changes, [true, false, true])
  const again = s.watch()
  s.pc.close()
  assert.ok(again.closed)
  assert.equal(s.changes.at(-1), false)
  assert.throws(() => s.watch(), { code: 'stopped' })
})

test('The extra connection of a sharing phone can do nothing else, and only phones may share', async (t) => {
  const link = new MobileLink({ dispatch: async () => assert.fail('must not get through'), subscribeEvents: () => () => {} })
  t.after(() => link.dispose())
  link.devices = [{ deviceId: 'p', name: 'iPhone', role: 'mobile', grant: 'full' }]
  const phone = { role: 'mobile', deviceId: 'p', grant: 'full', screenOnly: true, mux: 'mux' }
  await assert.rejects(link.handleMethod(phone, 'screen.share', { streamId: 1 }), { code: 'unsupported' })
  const shares = []
  link.onScreenShare = (s) => { shares.push(s); return { ok: true } }
  await link.handleMethod(phone, 'screen.share', { streamId: 1 })
  assert.deepEqual(shares, [{ deviceId: 'p', name: 'iPhone', mux: 'mux', streamId: 1 }])
  await assert.rejects(link.handleMethod(phone, 'acp.prompt', { text: 'x' }), { code: 'restricted' })
  await assert.rejects(link.handleMethod({ ...phone, role: 'peer', screenOnly: false }, 'screen.share', {}), { code: 'restricted' })
})
