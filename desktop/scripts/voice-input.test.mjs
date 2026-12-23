import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { VOICE_METHODS, VoiceInputController } from '../bridge/voice-input.mjs'

function createFakeVoiceChild() {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.killedWith = []
  child.stdinWrites = ''
  child.stdin.setEncoding('utf8')
  child.stdin.on('data', (chunk) => {
    child.stdinWrites += chunk
    if (chunk.includes('"stop"')) {
      child.stdout.write('{"type":"stopped"}\n')
      setImmediate(() => child.emit('exit', 0, null))
    }
  })
  child.kill = (sig) => {
    child.killedWith.push(sig)
    setImmediate(() => child.emit('exit', 0, sig))
  }
  return child
}

test('Windows and Linux voice input seamlessly fall back to web mode without spawning native helpers', async () => {
  assert.deepEqual(VOICE_METHODS, ['voice.input'])
  let spawned = 0
  const events = []
  const win = new VoiceInputController({
    platform: 'win32',
    emitLocalEvent: (ev) => events.push(ev),
    spawnFn: () => {
      spawned++
      throw new Error('must not spawn on Windows')
    },
    execFileFn: () => {
      spawned++
      throw new Error('must not execFile on Windows')
    },
  })

  const st = await win.call({ action: 'status' })
  assert.equal(st.mode, 'web')
  assert.equal(st.supported, true)
  assert.equal(st.active, false)

  const started = await win.call({ action: 'start', locale: 'en-US' })
  assert.equal(started.mode, 'web')
  assert.equal(started.locale, 'en-US')
  assert.match(started.sessionId, /^web_/)
  assert.equal(spawned, 0)
  assert.equal(events.length, 0)
})

test('macOS VoiceInputController streams local NDJSON events, preempts previous mic session and cleans up on stop', async () => {
  const events = []
  const children = []
  const mac = new VoiceInputController({
    platform: 'darwin',
    spec: { binary: '/mock/voice-input', args: [] },
    emitLocalEvent: (ev) => events.push(ev),
    execFileFn: (_bin, _args, _opts, cb) => {
      cb(null, '{"ok":true,"supported":true,"microphone":"authorized","speech":"authorized"}\n')
    },
    spawnFn: (_bin, args) => {
      const child = createFakeVoiceChild()
      child.spawnArgs = args
      children.push(child)
      return child
    },
  })

  const st0 = await mac.call({ action: 'status' })
  assert.deepEqual(st0, {
    ok: true,
    supported: true,
    mode: 'native',
    active: false,
    sessionId: null,
    microphone: 'authorized',
    speech: 'authorized',
  })

  // Malformed locale falls back safely to zh-CN
  const s1 = await mac.call({ action: 'start', locale: 'bad locale; rm -rf' })
  assert.equal(s1.mode, 'native')
  assert.equal(s1.locale, 'zh-CN')
  assert.deepEqual(children[0].spawnArgs, ['--stream', '--locale', 'zh-CN'])

  // Stream ready, clamped level/bars, and punctuated transcript
  children[0].stdout.write('{"type":"ready","locale":"zh-CN","onDevice":true}\n')
  children[0].stdout.write('{"type":"level","level":1.8,"bars":[-0.2,0.4,1.5]}\n')
  children[0].stdout.write('{"type":"transcript","text":"打开微信发消息。","segment":"打开微信发消息。","isFinal":false}\n')

  await new Promise((r) => setImmediate(r))
  assert.equal(events[0].channel, 'voice:event')
  assert.equal(events[0].type, 'ready')
  assert.equal(events[1].type, 'level')
  assert.equal(events[1].level, 1)
  assert.deepEqual(events[1].bars, [0, 0.4, 1])
  assert.equal(events[2].type, 'transcript')
  assert.equal(events[2].text, '打开微信发消息。')

  // Mismatched sessionId stop does not kill active stream
  const ignoredStop = await mac.call({ action: 'stop', sessionId: 'v_other' })
  assert.equal(ignoredStop.stopped, false)
  assert.equal((await mac.call({ action: 'status' })).active, true)

  // Starting a second session automatically stops the first (single-flight mic ownership)
  const s2 = await mac.call({ action: 'start', locale: 'en-US', continuous: true })
  assert.notEqual(s2.sessionId, s1.sessionId)
  assert.equal(s2.continuous, true)
  assert.match(children[0].stdinWrites, /"action":"stop"/)
  assert.equal(children.length, 2)
  assert.deepEqual(children[1].spawnArgs, ['--stream', '--locale', 'en-US', '--continuous'])

  // Pause & resume reuse the running process cleanly without spawning a third child
  const paused = await mac.call({ action: 'pause', sessionId: s2.sessionId })
  assert.equal(paused.paused, true)
  const resumed = await mac.call({ action: 'resume', sessionId: s2.sessionId })
  assert.equal(resumed.resumed, true)
  assert.match(children[1].stdinWrites, /"action":"pause"/)
  assert.match(children[1].stdinWrites, /"action":"resume"/)
  assert.equal(children.length, 2)

  // Dispose stops the active session cleanly
  await mac.dispose()
  assert.match(children[1].stdinWrites, /"action":"stop"/)
  assert.equal((await mac.call({ action: 'status' })).active, false)

  await assert.rejects(() => mac.call({ action: 'unknown' }), /未知语音操作/)
})
