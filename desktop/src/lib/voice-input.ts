import { rpc, subscribeEvents } from './api'

export interface VoiceCaptureCallbacks {
  locale?: string
  /** Sky always-listening mode: enables RMS energy-gated standby and pause/resume without respawning. */
  continuous?: boolean
  onReady?: (info: { mode: 'native' | 'web'; locale: string }) => void
  onLevel?: (level: number, bars: number[]) => void
  onTranscript?: (text: string, isFinal: boolean) => void
  onError?: (message: string, code?: string) => void
  onStop?: () => void
}

export interface VoiceCaptureHandle {
  pause: () => Promise<void>
  resume: () => Promise<void>
  stop: () => Promise<void>
}

interface VoiceStartResponse {
  ok: boolean
  mode: 'native' | 'web'
  locale: string
  sessionId: string
}

interface WebSpeechRecognitionAlternative {
  transcript: string
}

interface WebSpeechRecognitionResult {
  readonly isFinal: boolean
  readonly length: number
  [index: number]: WebSpeechRecognitionAlternative
}

interface WebSpeechRecognitionEvent {
  readonly resultIndex: number
  readonly results: {
    readonly length: number
    [index: number]: WebSpeechRecognitionResult
  }
}

interface WebSpeechRecognitionInstance {
  continuous: boolean
  interimResults: boolean
  lang: string
  onstart: (() => void) | null
  onresult: ((ev: WebSpeechRecognitionEvent) => void) | null
  onerror: ((ev: { error?: string; message?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

type WebSpeechRecognitionCtor = new () => WebSpeechRecognitionInstance

function getWebSpeechRecognitionCtor(): WebSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: WebSpeechRecognitionCtor
    webkitSpeechRecognition?: WebSpeechRecognitionCtor
  }
  return w.SpeechRecognition || w.webkitSpeechRecognition || null
}

function isAsciiAlnum(ch: string): boolean {
  return /^[a-zA-Z0-9]$/.test(ch)
}

export function joinSpeechSegments(prefix: string, suffix: string): string {
  const a = prefix.trim()
  const b = suffix.trim()
  if (!a) return b
  if (!b) return a
  const last = a[a.length - 1] || ''
  const first = b[0] || ''
  return isAsciiAlnum(last) && isAsciiAlnum(first) ? `${a} ${b}` : `${a}${b}`
}

async function startWebFallbackCapture(
  locale: string,
  callbacks: VoiceCaptureCallbacks,
  isCancelled: () => boolean,
): Promise<VoiceCaptureHandle> {
  const Ctor = getWebSpeechRecognitionCtor()
  if (!Ctor) {
    callbacks.onError?.(
      locale.startsWith('en')
        ? 'Voice recognition is not supported in this runtime environment.'
        : '当前运行环境暂不支持语音识别。',
      'UNSUPPORTED',
    )
    callbacks.onStop?.()
    return { pause: async () => {}, resume: async () => {}, stop: async () => {} }
  }

  let stopped = false
  let paused = false
  let emittedIdleLevel = true
  let committed = ''
  let interim = ''
  let recognition: WebSpeechRecognitionInstance | null = null
  let mediaStream: MediaStream | null = null
  let audioCtx: AudioContext | null = null
  let levelTimer: number | null = null

  const teardownAudio = async () => {
    if (levelTimer !== null) {
      window.clearInterval(levelTimer)
      levelTimer = null
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop()
        } catch {}
      }
      mediaStream = null
    }
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      try {
        await ctx.close()
      } catch {}
    }
  }

  const pause = async () => {
    if (stopped || paused) return
    paused = true
    committed = ''
    interim = ''
    const rec = recognition
    recognition = null
    try {
      rec?.stop()
    } catch {}
    if (!emittedIdleLevel) {
      emittedIdleLevel = true
      callbacks.onLevel?.(0, [0.06, 0.06, 0.06, 0.06, 0.06])
    }
  }

  const resume = async () => {
    if (stopped || !paused) return
    paused = false
    committed = ''
    interim = ''
    mountRecognizer(false)
  }

  const stop = async () => {
    if (stopped) return
    stopped = true
    paused = true
    const rec = recognition
    recognition = null
    try {
      rec?.stop()
    } catch {}
    await teardownAudio()
    callbacks.onStop?.()
  }

  // Optional live audio level analyzer via Web Audio API (Windows WebView2 / desktop browser)
  if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      if (isCancelled() || stopped) {
        for (const t of stream.getTracks()) t.stop()
        return { pause, resume, stop }
      }
      mediaStream = stream
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (AudioCtx) {
        const ctx = new AudioCtx()
        audioCtx = ctx
        const source = ctx.createMediaStreamSource(stream)
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        analyser.smoothingTimeConstant = 0.72
        source.connect(analyser)
        const timeBuf = new Float32Array(analyser.fftSize)
        let webNoiseFloor = 0.008
        let webCalib = 0
        levelTimer = window.setInterval(() => {
          if (stopped || paused || isCancelled()) return
          analyser.getFloatTimeDomainData(timeBuf)
          const barCount = 5
          const slice = Math.max(1, Math.floor(timeBuf.length / barCount))
          const sliceRmsList: number[] = []
          let totalSq = 0
          for (let b = 0; b < barCount; b++) {
            const s0 = b * slice
            const s1 = b === barCount - 1 ? timeBuf.length : Math.min(timeBuf.length, s0 + slice)
            let sq = 0
            for (let i = s0; i < s1; i++) {
              const v = timeBuf[i] || 0
              sq += v * v
            }
            totalSq += sq
            sliceRmsList.push(Math.sqrt(sq / Math.max(1, s1 - s0)))
          }
          const rms = Math.sqrt(totalSq / Math.max(1, timeBuf.length))
          webCalib += 1
          if (webCalib === 2) webNoiseFloor = Math.min(0.025, Math.max(0.003, rms))
          else if (webCalib > 2) {
            if (rms < webNoiseFloor) webNoiseFloor = webNoiseFloor * 0.85 + rms * 0.15
            else if (rms < 0.025) webNoiseFloor = webNoiseFloor * 0.96 + rms * 0.04
          }
          const gate = webNoiseFloor * 1.35 + 0.003
          const netRms = Math.max(0, rms - gate)
          const level = netRms <= 0 ? 0 : Math.min(1, Math.pow(netRms * 18, 0.72))
          const bars = sliceRmsList.map((s) => {
            const n = Math.max(0, s - gate)
            return n <= 0 ? 0.06 : Math.min(1, Math.max(0.06, Math.pow(n * 19, 0.72)))
          })
          // Zero-render silence gate: avoid flooding React setState during silence
          if (level < 0.035) {
            if (!emittedIdleLevel) {
              emittedIdleLevel = true
              callbacks.onLevel?.(0, [0.06, 0.06, 0.06, 0.06, 0.06])
            }
            return
          }
          emittedIdleLevel = false
          callbacks.onLevel?.(level, bars)
        }, 95)
      }
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
      if (denied) {
        callbacks.onError?.(
          locale.startsWith('en')
            ? 'Microphone access was denied. Please enable microphone permission in system settings.'
            : '麦克风权限被拒绝，请在系统设置中允许访问麦克风。',
          'MIC_DENIED',
        )
        await stop()
        return { pause, resume, stop }
      }
    }
  }

  const mountRecognizer = (isFirst: boolean) => {
    if (stopped || paused || isCancelled()) return
    const rec = new Ctor()
    rec.continuous = true
    rec.interimResults = true
    rec.lang = locale
    recognition = rec

    rec.onstart = () => {
      if (stopped || paused || isCancelled()) return
      if (isFirst) callbacks.onReady?.({ mode: 'web', locale })
    }

    rec.onresult = (ev) => {
      if (stopped || paused || isCancelled()) return
      let newlyFinal = ''
      let liveInterim = ''
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i]
        const piece = res?.[0]?.transcript || ''
        if (!piece) continue
        if (res.isFinal) newlyFinal = joinSpeechSegments(newlyFinal, piece)
        else liveInterim = joinSpeechSegments(liveInterim, piece)
      }
      if (newlyFinal) {
        committed = joinSpeechSegments(committed, newlyFinal)
      }
      interim = liveInterim
      const full = joinSpeechSegments(committed, interim)
      callbacks.onTranscript?.(full, Boolean(newlyFinal && !interim))
    }

    rec.onerror = (ev) => {
      if (stopped || paused || isCancelled()) return
      const errCode = String(ev?.error || '')
      if (errCode === 'no-speech' || errCode === 'aborted') return
      if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
        callbacks.onError?.(
          locale.startsWith('en')
            ? 'Microphone or speech permission denied.'
            : '未获得麦克风或语音识别权限，请检查系统隐私设置。',
          'PERMISSION_DENIED',
        )
        void stop()
        return
      }
      callbacks.onError?.(
        locale.startsWith('en') ? `Speech error: ${errCode || 'unknown'}` : `语音识别异常：${errCode || '未知错误'}`,
        errCode || 'WEB_SPEECH_ERROR',
      )
      void stop()
    }

    rec.onend = () => {
      if (stopped || paused || isCancelled()) return
      if (interim) {
        committed = joinSpeechSegments(committed, interim)
        interim = ''
      }
      // Seamlessly rotate continuous recognition across browser silence cutoffs
      window.setTimeout(() => {
        if (!stopped && !paused && !isCancelled()) {
          try {
            mountRecognizer(false)
          } catch {
            void stop()
          }
        }
      }, 60)
    }

    try {
      rec.start()
    } catch {
      void stop()
    }
  }

  mountRecognizer(true)
  return { pause, resume, stop }
}

/**
 * Starts dual-platform streaming voice capture:
 * - macOS desktop: uses native `VoiceInput.swift` (`AVAudioEngine` + `SFSpeechRecognizer`) via local Bridge RPC.
 * - Windows / Web fallback: uses WebView2 `SpeechRecognition` + Web Audio `AnalyserNode`.
 */
export async function startVoiceCapture(callbacks: VoiceCaptureCallbacks): Promise<VoiceCaptureHandle> {
  const locale =
    callbacks.locale ||
    (typeof navigator !== 'undefined' && /^en\b/i.test(navigator.language) ? 'en-US' : 'zh-CN')

  let cancelled = false
  let innerHandle: VoiceCaptureHandle | null = null

  const pause = async () => {
    if (innerHandle) await innerHandle.pause()
  }

  const resume = async () => {
    if (innerHandle && !cancelled) await innerHandle.resume()
  }

  const stop = async () => {
    cancelled = true
    const h = innerHandle
    innerHandle = null
    if (h) await h.stop()
  }

  let startRes: VoiceStartResponse | null = null
  try {
    startRes = await rpc<VoiceStartResponse>('voice.input', {
      action: 'start',
      locale,
      ...(callbacks.continuous ? { continuous: true } : {}),
    })
  } catch {
    // Bridge method unavailable (e.g. standalone web preview) -> fall back to Web Speech
    startRes = null
  }

  if (cancelled) {
    if (startRes?.mode === 'native' && startRes.sessionId) {
      void rpc('voice.input', { action: 'stop', sessionId: startRes.sessionId }).catch(() => {})
    }
    return { pause, resume, stop }
  }

  if (!startRes || startRes.mode === 'web') {
    const webHandle = await startWebFallbackCapture(locale, callbacks, () => cancelled)
    innerHandle = webHandle
    if (cancelled) await stop()
    return { pause, resume, stop }
  }

  // Native macOS streaming mode via Bridge push channel `voice:event`
  const sessionId = startRes.sessionId
  let stopped = false
  let unsub: (() => void) | null = null

  const finishNative = async (notifyBackend: boolean) => {
    if (stopped) return
    stopped = true
    const u = unsub
    unsub = null
    u?.()
    if (notifyBackend) {
      await rpc('voice.input', { action: 'stop', sessionId }).catch(() => {})
    }
    callbacks.onStop?.()
  }

  unsub = subscribeEvents(
    (ev) => {
      if (stopped || cancelled) return
      if (ev.channel !== 'voice:event' || ev.sessionId !== sessionId) return
      if (ev.type === 'ready') {
        callbacks.onReady?.({ mode: 'native', locale: ev.locale || locale })
      } else if (ev.type === 'level') {
        callbacks.onLevel?.(ev.level, Array.isArray(ev.bars) && ev.bars.length ? ev.bars : [ev.level])
      } else if (ev.type === 'transcript') {
        callbacks.onTranscript?.(ev.text, ev.isFinal)
      } else if (ev.type === 'error') {
        callbacks.onError?.(ev.message, ev.code)
        void finishNative(false)
      } else if (ev.type === 'stopped') {
        void finishNative(false)
      }
    },
    () => {},
  )

  innerHandle = {
    pause: async () => {
      if (stopped || cancelled) return
      await rpc('voice.input', { action: 'pause', sessionId }).catch(() => {})
    },
    resume: async () => {
      if (stopped || cancelled) return
      await rpc('voice.input', { action: 'resume', sessionId }).catch(() => {})
    },
    stop: () => finishNative(true),
  }
  return { pause, resume, stop }
}

// ==================== Natural TTS Engine for Sky Drive Mode ====================

export function stripMarkdownForSpeech(markdown: string, isEn = false): string {
  if (!markdown) return ''
  let s = markdown
  // Replace fenced code blocks with a concise spoken cue instead of reading symbols aloud
  s = s.replace(/```[\s\S]*?```/g, isEn ? ' (Code snippet ready.) ' : '（已生成代码片段。）')
  // Markdown links: keep visible link label, strip URL
  s = s.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  // Strip raw URLs & file:// paths
  s = s.replace(/\b(?:https?|file):\/\/[^\s)]+/gi, '')
  // Strip inline code backticks, headings, emphasis, blockquotes, HTML tags & table dividers
  s = s.replace(/`([^`]+)`/g, '$1')
  s = s.replace(/^#{1,6}\s+/gm, '')
  s = s.replace(/^\s*[-*+]\s+/gm, '')
  s = s.replace(/^\s*\d+\.\s+/gm, '')
  s = s.replace(/^\s*>\s?/gm, '')
  s = s.replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, '')
  s = s.replace(/\|/g, '，')
  s = s.replace(/[*_~]{1,3}/g, '')
  s = s.replace(/<[^>]+>/g, '')
  s = s.replace(/\s+\n/g, '\n').replace(/\n{2,}/g, '。').replace(/\n/g, '，')
  s = s.replace(/[，。]{2,}/g, '。').replace(/\s{2,}/g, ' ').trim()

  const maxChars = isEn ? 900 : 620
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars)
    const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('. '))
    const head = lastStop > maxChars * 0.55 ? cut.slice(0, lastStop + 1) : `${cut}…`
    return isEn ? `${head} Full details are on screen.` : `${head}详细内容已显示在屏幕上。`
  }
  return s
}

function splitIntoSpeechChunks(cleanText: string): string[] {
  const parts = cleanText
    .split(/(?<=[。！？；!?;.\n])\s*/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!parts.length) return cleanText.trim() ? [cleanText.trim()] : []
  const chunks: string[] = []
  let current = ''
  for (const part of parts) {
    if (current && current.length + part.length > 135) {
      chunks.push(current)
      current = part
    } else {
      current = current ? `${current} ${part}`.replace(/\s+(?=[\u4e00-\u9fa5])/g, '') : part
    }
  }
  if (current) chunks.push(current)
  return chunks
}

function detectMostlyChinese(text: string): boolean {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length
  return cjk >= 2 || cjk * 3 >= text.length
}

function pickBestVoice(synth: SpeechSynthesis, preferChinese: boolean): SpeechSynthesisVoice | null {
  const voices = synth.getVoices() || []
  if (!voices.length) return null
  const targetPrefix = preferChinese ? /^zh/i : /^en/i
  const candidates = voices.filter((v) => targetPrefix.test(v.lang))
  const pool = candidates.length ? candidates : voices

  const scoreVoice = (v: SpeechSynthesisVoice): number => {
    const name = `${v.name} ${v.voiceURI}`.toLowerCase()
    let score = 0
    if (/natural|premium|enhanced|siri|neural/.test(name)) score += 50
    if (preferChinese) {
      if (/zh[-_]?cn|hans/i.test(v.lang)) score += 25
      if (/tingting|婷婷|xiaoxiao|晓晓|yunxi|云希|meijia|美佳/.test(name)) score += 20
    } else {
      if (/en[-_]?us/i.test(v.lang)) score += 20
      if (/samantha|ava|aria|jenny|allison|zoe|sky/.test(name)) score += 20
    }
    if (v.localService) score += 5
    return score
  }

  return [...pool].sort((a, b) => scoreVoice(b) - scoreVoice(a))[0] || null
}

export interface SkySpeechHandle {
  stop: () => void
}

export function speakSkyReply(
  rawMarkdown: string,
  options: {
    isEn?: boolean
    onChunk?: (sentence: string, index: number, total: number) => void
    onAmplitude?: (level: number, bars: number[]) => void
    onEnd?: () => void
  } = {},
): SkySpeechHandle {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    options.onEnd?.()
    return { stop: () => {} }
  }
  const synth = window.speechSynthesis
  try {
    synth.cancel()
  } catch {}

  const clean = stripMarkdownForSpeech(rawMarkdown, Boolean(options.isEn))
  const chunks = splitIntoSpeechChunks(clean)
  if (!chunks.length) {
    options.onEnd?.()
    return { stop: () => {} }
  }

  const preferChinese = detectMostlyChinese(clean)
  const voice = pickBestVoice(synth, preferChinese)
  let stopped = false
  let idx = 0
  let pulsePhase = 0

  const pulseTimer = window.setInterval(() => {
    if (stopped) return
    pulsePhase += 0.34
    const base = 0.32 + 0.24 * Math.sin(pulsePhase) + 0.14 * Math.cos(pulsePhase * 1.9)
    const bars = [0, 1, 2, 3, 4].map((i) =>
      Math.min(0.96, Math.max(0.12, base + 0.26 * Math.sin(pulsePhase * 1.35 + i * 0.85))),
    )
    options.onAmplitude?.(Math.min(0.95, Math.max(0.14, base)), bars)
  }, 60)

  const finish = () => {
    if (stopped) return
    stopped = true
    window.clearInterval(pulseTimer)
    options.onAmplitude?.(0, [0.06, 0.06, 0.06, 0.06, 0.06])
    options.onEnd?.()
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    window.clearInterval(pulseTimer)
    try {
      synth.cancel()
    } catch {}
    options.onAmplitude?.(0, [0.06, 0.06, 0.06, 0.06, 0.06])
  }

  const speakNext = () => {
    if (stopped) return
    if (idx >= chunks.length) {
      finish()
      return
    }
    const text = chunks[idx] || ''
    options.onChunk?.(text, idx, chunks.length)
    idx += 1
    const utter = new SpeechSynthesisUtterance(text)
    if (voice) utter.voice = voice
    utter.lang = voice?.lang || (preferChinese ? 'zh-CN' : 'en-US')
    utter.rate = preferChinese ? 1.05 : 1.03
    utter.pitch = 1.0
    utter.onend = () => {
      if (!stopped) speakNext()
    }
    utter.onerror = () => {
      if (!stopped) speakNext()
    }
    try {
      synth.speak(utter)
    } catch {
      finish()
    }
  }

  // Ensure voices list is populated (Safari/WKWebView sometimes loads voices asynchronously)
  if ((synth.getVoices() || []).length === 0) {
    let started = false
    const startOnce = () => {
      if (started || stopped) return
      started = true
      synth.removeEventListener?.('voiceschanged', startOnce)
      speakNext()
    }
    synth.addEventListener?.('voiceschanged', startOnce)
    window.setTimeout(startOnce, 120)
  } else {
    speakNext()
  }

  return { stop }
}

// ==================== Cross-View Sky Drive Handoff (NewSessionView -> SessionView) ====================

interface SkyHandoffToken {
  at: number
  minimized: boolean
  voiceOutputEnabled: boolean
}

let pendingSkyHandoff: SkyHandoffToken | null = null

export function markSkyTurnHandoff(state: { minimized: boolean; voiceOutputEnabled: boolean }): void {
  pendingSkyHandoff = {
    at: Date.now(),
    minimized: state.minimized,
    voiceOutputEnabled: state.voiceOutputEnabled,
  }
}

export function consumeSkyTurnHandoff(): { minimized: boolean; voiceOutputEnabled: boolean } | null {
  const tok = pendingSkyHandoff
  pendingSkyHandoff = null
  if (!tok || Date.now() - tok.at > 8000) return null
  return {
    minimized: tok.minimized,
    voiceOutputEnabled: tok.voiceOutputEnabled,
  }
}
