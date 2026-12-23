import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { HsocialError } from '../../dist/core/errors.js'
import { IS_PACKAGED_RUNTIME } from './cli-runner.mjs'

export const VOICE_METHODS = Object.freeze(['voice.input'])

const SAFE_LOCALE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/
const MAX_VOICE_SESSION_MS = 15 * 60_000

function defaultMacVoiceSpec() {
  const binary = IS_PACKAGED_RUNTIME
    ? fileURLToPath(new URL('./voice-input', import.meta.url))
    : '/usr/bin/swift'
  const args = IS_PACKAGED_RUNTIME
    ? []
    : [fileURLToPath(new URL('../native/VoiceInput.swift', import.meta.url))]
  return { binary, args }
}

function normalizeLocale(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return 'zh-CN'
  return SAFE_LOCALE_RE.test(trimmed) ? trimmed : 'zh-CN'
}

/**
 * Local-only voice input controller.
 * - On macOS (`darwin`): spawns native `VoiceInput` (`AVAudioEngine` + `SFSpeechRecognizer`) and streams
 *   local-only `voice:event` push frames (audio levels + real-time punctuated transcripts).
 * - On Windows / Linux (`!darwin`): returns `mode: 'web'` without touching native helpers so the WebView
 *   seamlessly falls back to Web Speech API + Web Audio `AnalyserNode`.
 */
export class VoiceInputController {
  active = null

  constructor({ emitLocalEvent = () => {}, platform = process.platform, spec = null, spawnFn = spawn, execFileFn = execFile } = {}) {
    this.emitLocalEvent = emitLocalEvent
    this.platform = platform
    this.spec = spec
    this.spawnFn = spawnFn
    this.execFileFn = execFileFn
  }

  _helperSpec() {
    return this.spec || defaultMacVoiceSpec()
  }

  async call(params = {}) {
    const action = String(params?.action || 'status').trim()
    if (action === 'status') return this.status()
    if (action === 'start') return this.start(params)
    if (action === 'pause') return this.pause(params)
    if (action === 'resume') return this.resume(params)
    if (action === 'stop') return this.stop(params)
    throw new HsocialError('USAGE', `未知语音操作：${action}`)
  }

  async status() {
    if (this.platform !== 'darwin') {
      return {
        ok: true,
        supported: true,
        mode: 'web',
        active: false,
        sessionId: null,
      }
    }
    const { binary, args } = this._helperSpec()
    const auth = await new Promise((resolve) => {
      this.execFileFn(
        binary,
        [...args, '--status'],
        {
          timeout: 6000,
          env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
        },
        (err, stdout) => {
          if (err || !stdout) {
            resolve({ microphone: 'unknown', speech: 'unknown' })
            return
          }
          try {
            const line = String(stdout).trim().split('\n').pop() || '{}'
            const parsed = JSON.parse(line)
            resolve({
              microphone: String(parsed.microphone || 'unknown'),
              speech: String(parsed.speech || 'unknown'),
            })
          } catch {
            resolve({ microphone: 'unknown', speech: 'unknown' })
          }
        },
      )
    })
    return {
      ok: true,
      supported: true,
      mode: 'native',
      active: Boolean(this.active),
      sessionId: this.active?.sessionId ?? null,
      ...auth,
    }
  }

  async start(params = {}) {
    const locale = normalizeLocale(params.locale)
    if (this.platform !== 'darwin') {
      return {
        ok: true,
        mode: 'web',
        locale,
        sessionId: `web_${randomUUID().slice(0, 12)}`,
      }
    }

    // Single-flight microphone ownership: cleanly tear down any previous stream first.
    if (this.active) {
      await this.stop({ sessionId: this.active.sessionId })
    }

    const sessionId = `v_${randomUUID().slice(0, 12)}`
    const continuous = params.continuous === true
    const { binary, args } = this._helperSpec()
    let child
    try {
      child = this.spawnFn(
        binary,
        [...args, '--stream', '--locale', locale, ...(continuous ? ['--continuous'] : [])],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
        },
      )
    } catch {
      throw new HsocialError('ERROR', '无法启动 macOS 原生语音输入组件')
    }

    let exited = false
    let resolveExit
    const exitPromise = new Promise((done) => {
      resolveExit = done
    })

    const maxTimer = setTimeout(() => {
      void this.stop({ sessionId })
    }, MAX_VOICE_SESSION_MS)
    maxTimer.unref?.()

    const session = {
      sessionId,
      locale,
      child,
      buffer: '',
      stopping: false,
      maxTimer,
      exitPromise,
    }
    this.active = session

    const emit = (payload) => {
      this.emitLocalEvent({
        channel: 'voice:event',
        sessionId,
        ...payload,
      })
    }

    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on?.('data', (chunk) => {
      session.buffer += chunk
      let nl
      while ((nl = session.buffer.indexOf('\n')) >= 0) {
        const line = session.buffer.slice(0, nl).trim()
        session.buffer = session.buffer.slice(nl + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (!msg || typeof msg.type !== 'string') continue
        if (msg.type === 'ready') {
          emit({ type: 'ready', locale: String(msg.locale || locale), onDevice: Boolean(msg.onDevice) })
        } else if (msg.type === 'level') {
          const level = Math.min(1, Math.max(0, Number(msg.level) || 0))
          const bars = Array.isArray(msg.bars)
            ? msg.bars.slice(0, 8).map((v) => Math.min(1, Math.max(0, Number(v) || 0)))
            : []
          emit({ type: 'level', level, bars })
        } else if (msg.type === 'transcript') {
          emit({
            type: 'transcript',
            text: String(msg.text || '').slice(0, 12_000),
            segment: String(msg.segment || '').slice(0, 4_000),
            isFinal: Boolean(msg.isFinal),
          })
        } else if (msg.type === 'error') {
          emit({
            type: 'error',
            code: String(msg.code || 'VOICE_ERROR').slice(0, 48),
            message: String(msg.message || '语音输入不可用').slice(0, 240),
          })
        } else if (msg.type === 'stopped') {
          emit({ type: 'stopped' })
        }
      }
    })

    const onDone = (err) => {
      if (exited) return
      exited = true
      clearTimeout(maxTimer)
      if (this.active === session) {
        this.active = null
      }
      if (err && !session.stopping) {
        emit({ type: 'error', code: 'SPAWN_FAILED', message: '无法启动 macOS 原生语音输入服务' })
      }
      emit({ type: 'stopped' })
      resolveExit()
    }

    child.once('exit', () => onDone(null))
    child.once('error', (err) => onDone(err))
    child.stdin?.on?.('error', () => {})

    return {
      ok: true,
      mode: 'native',
      locale,
      continuous,
      sessionId,
    }
  }

  async pause(params = {}) {
    const session = this.active
    if (!session) return { ok: true, paused: false }
    if (params?.sessionId && String(params.sessionId) !== session.sessionId) {
      return { ok: true, paused: false }
    }
    try {
      session.child.stdin?.write?.('{"action":"pause"}\n')
      return { ok: true, paused: true }
    } catch {
      return { ok: false, paused: false }
    }
  }

  async resume(params = {}) {
    const session = this.active
    if (!session) return { ok: true, resumed: false }
    if (params?.sessionId && String(params.sessionId) !== session.sessionId) {
      return { ok: true, resumed: false }
    }
    try {
      session.child.stdin?.write?.('{"action":"resume"}\n')
      return { ok: true, resumed: true }
    } catch {
      return { ok: false, resumed: false }
    }
  }

  async stop(params = {}) {
    const session = this.active
    if (!session) return { ok: true, stopped: false }
    if (params?.sessionId && String(params.sessionId) !== session.sessionId) {
      return { ok: true, stopped: false }
    }
    session.stopping = true
    clearTimeout(session.maxTimer)
    if (this.active === session) this.active = null

    const { child, exitPromise } = session
    try {
      child.stdin?.write?.('{"action":"stop"}\n')
      child.stdin?.end?.()
    } catch {}

    const termTimer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
    }, 350)
    termTimer.unref?.()

    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
    }, 1200)
    killTimer.unref?.()

    await exitPromise.catch(() => {})
    clearTimeout(termTimer)
    clearTimeout(killTimer)
    return { ok: true, stopped: true }
  }

  async dispose() {
    await this.stop()
  }
}
