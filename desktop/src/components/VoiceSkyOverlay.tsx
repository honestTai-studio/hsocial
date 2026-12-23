import {
  AudioLines,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  Send,
  ShieldAlert,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDesktopI18n } from '../lib/i18n'
import {
  markSkyTurnHandoff,
  speakSkyReply,
  startVoiceCapture,
  type SkySpeechHandle,
  type VoiceCaptureHandle,
} from '../lib/voice-input'
import { AgentMark } from './AgentMark'

export type SkyDrivePhase = 'connecting' | 'listening' | 'sending' | 'thinking' | 'speaking' | 'muted'

export interface SkyReplySnapshot {
  id: string
  text: string
  isError?: boolean
}

interface VoiceSkyOverlayProps {
  open: boolean
  initialMinimized?: boolean
  initialVoiceOutput?: boolean
  agentId: string
  agentName: string
  running: boolean
  awaitingApproval?: boolean
  currentStepLabel?: string | null
  latestReply?: SkyReplySnapshot | null
  onSendVoicePrompt: (text: string) => Promise<boolean>
  onCancelTurn: () => void
  onClose: () => void
}

const SILENCE_SEND_MS = 1150
const ACTIVE_VOICE_EXTEND_MS = 450

export function VoiceSkyOverlay({
  open,
  initialMinimized = true,
  initialVoiceOutput = true,
  agentId,
  agentName,
  running,
  awaitingApproval = false,
  currentStepLabel = null,
  latestReply = null,
  onSendVoicePrompt,
  onCancelTurn,
  onClose,
}: VoiceSkyOverlayProps) {
  const { isEn, t } = useDesktopI18n()
  const [phase, setPhase] = useState<SkyDrivePhase>(running ? 'thinking' : 'connecting')
  const [minimized, setMinimized] = useState(initialMinimized)
  const [muted, setMuted] = useState(false)
  const [voiceOutput, setVoiceOutput] = useState(initialVoiceOutput)
  const [transcript, setTranscript] = useState('')
  const [spokenCaption, setSpokenCaption] = useState('')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [audioLevel, setAudioLevel] = useState(0)
  const [bars, setBars] = useState<number[]>([0.08, 0.12, 0.16, 0.12, 0.08])

  const captureRef = useRef<VoiceCaptureHandle | null>(null)
  const speechRef = useRef<SkySpeechHandle | null>(null)
  const silenceTimerRef = useRef<number | null>(null)
  const lastVocalAtRef = useRef<number>(0)
  const vocalExtCountRef = useRef<number>(0)
  const transcriptRef = useRef('')
  const submitSpokenPromptRef = useRef<(rawText?: string) => Promise<void>>(async () => {})
  const submittingRef = useRef(false)
  const openRef = useRef(open)
  const mutedRef = useRef(muted)
  const runningRef = useRef(running)
  const voiceOutputRef = useRef(voiceOutput)
  // Remember which reply was already present before Sky opened so we only read NEW replies aloud
  const spokenReplyIdRef = useRef<string | null>(latestReply && !running ? latestReply.id : null)
  const announcedApprovalRef = useRef(false)
  const wasRunningRef = useRef(running)

  useEffect(() => {
    openRef.current = open
  }, [open])
  useEffect(() => {
    mutedRef.current = muted
  }, [muted])
  useEffect(() => {
    runningRef.current = running
  }, [running])
  useEffect(() => {
    voiceOutputRef.current = voiceOutput
  }, [voiceOutput])

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
  }, [])

  const pauseCapture = useCallback(async () => {
    clearSilenceTimer()
    const cap = captureRef.current
    if (cap) await cap.pause().catch(() => {})
    setAudioLevel(0)
    setBars([0.08, 0.08, 0.08, 0.08, 0.08])
  }, [clearSilenceTimer])

  const stopCapture = useCallback(async () => {
    clearSilenceTimer()
    const cap = captureRef.current
    captureRef.current = null
    if (cap) await cap.stop().catch(() => {})
    setAudioLevel(0)
    setBars([0.08, 0.08, 0.08, 0.08, 0.08])
  }, [clearSilenceTimer])

  const stopSpeech = useCallback(() => {
    const sp = speechRef.current
    speechRef.current = null
    sp?.stop()
    setSpokenCaption('')
  }, [])

  const submitSpokenPrompt = useCallback(
    async (rawText?: string) => {
      const clean = (rawText ?? transcriptRef.current).trim()
      if (!clean || submittingRef.current) return
      submittingRef.current = true
      clearSilenceTimer()
      setPhase('sending')
      // Pause engine cleanly instead of tearing down & respawning the native helper every turn
      await pauseCapture()
      stopSpeech()

      // Mark handoff in case onSendVoicePrompt transitions NewSessionView -> SessionView
      markSkyTurnHandoff({
        minimized,
        voiceOutputEnabled: voiceOutputRef.current,
      })

      try {
        const sent = await onSendVoicePrompt(clean)
        if (!openRef.current) return
        if (sent) {
          transcriptRef.current = ''
          setTranscript('')
          setPhase('thinking')
        } else {
          setPhase('listening')
          await captureRef.current?.resume().catch(() => {})
        }
      } catch (err) {
        if (openRef.current) {
          setErrorMsg(err instanceof Error ? err.message : t('发送语音指令失败', 'Failed to send voice prompt'))
          setPhase('muted')
          setMuted(true)
          await stopCapture()
        }
      } finally {
        submittingRef.current = false
      }
    },
    [clearSilenceTimer, minimized, onSendVoicePrompt, pauseCapture, stopCapture, stopSpeech, t],
  )
  submitSpokenPromptRef.current = submitSpokenPrompt

  const scheduleAutoSend = useCallback(
    (delayMs = SILENCE_SEND_MS, isExtension = false) => {
      clearSilenceTimer()
      if (!isExtension) vocalExtCountRef.current = 0
      silenceTimerRef.current = window.setTimeout(() => {
        if (!openRef.current || mutedRef.current || runningRef.current || submittingRef.current) return
        const textNow = transcriptRef.current.trim()
        if (!textNow) return
        // Allow at most ONE brief extension if clearly above noise floor so ambient noise can never stall auto-send
        const sinceVocal = Date.now() - lastVocalAtRef.current
        if (vocalExtCountRef.current < 1 && sinceVocal < 320) {
          vocalExtCountRef.current += 1
          scheduleAutoSend(ACTIVE_VOICE_EXTEND_MS, true)
          return
        }
        void submitSpokenPromptRef.current(textNow)
      }, delayMs)
    },
    [clearSilenceTimer],
  )

  const beginListening = useCallback(async () => {
    if (!openRef.current || mutedRef.current || runningRef.current || submittingRef.current) return
    stopSpeech()
    setErrorMsg(null)
    transcriptRef.current = ''
    setTranscript('')

    // Fast path: resume already-warm continuous voice stream (<15ms, zero process respawn)
    if (captureRef.current) {
      setPhase('listening')
      await captureRef.current.resume().catch(() => {})
      return
    }

    setPhase('connecting')

    const handle = await startVoiceCapture({
      locale: isEn ? 'en-US' : 'zh-CN',
      continuous: true,
      onReady: () => {
        if (!openRef.current || mutedRef.current) return
        setPhase('listening')
      },
      onLevel: (lvl, nextBars) => {
        if (!openRef.current || mutedRef.current) return
        setAudioLevel(lvl)
        if (nextBars.length) setBars(nextBars)
        if (lvl > 0.35) {
          lastVocalAtRef.current = Date.now()
        }
      },
      onTranscript: (text, isFinal) => {
        if (!openRef.current || mutedRef.current) return
        const clean = text.trim()
        const changed = clean !== transcriptRef.current.trim()
        transcriptRef.current = text
        setTranscript(text)
        setPhase('listening')
        if (!clean) {
          clearSilenceTimer()
          return
        }
        if (isFinal) {
          scheduleAutoSend(450)
        } else if (changed) {
          scheduleAutoSend(SILENCE_SEND_MS)
        }
      },
      onError: (msg) => {
        if (!openRef.current) return
        setErrorMsg(msg)
        setMuted(true)
        setPhase('muted')
        captureRef.current = null
      },
      onStop: () => {
        captureRef.current = null
      },
    })

    if (!openRef.current || mutedRef.current) {
      await handle.stop().catch(() => {})
      return
    }
    captureRef.current = handle
    if (runningRef.current) {
      await handle.pause().catch(() => {})
    }
  }, [clearSilenceTimer, isEn, scheduleAutoSend, stopSpeech])

  // Open / Close lifecycle
  useEffect(() => {
    if (!open) {
      stopSpeech()
      void stopCapture()
      return
    }
    setMinimized(initialMinimized)
    setVoiceOutput(initialVoiceOutput)
    if (running) {
      setPhase('thinking')
    } else if (!muted) {
      void beginListening()
    }
    return () => {
      stopSpeech()
      void stopCapture()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Watch Agent turn transitions (`running` -> finished -> speak reply -> auto-resume listening)
  useEffect(() => {
    if (!open) return

    if (running) {
      wasRunningRef.current = true
      if (captureRef.current) {
        void pauseCapture()
      }
      if (phase !== 'speaking') {
        setPhase('thinking')
      }
      if (awaitingApproval && !announcedApprovalRef.current) {
        announcedApprovalRef.current = true
        // Minimize automatically so the user can clearly see and click the approval card
        setMinimized(true)
        if (voiceOutputRef.current) {
          speechRef.current?.stop()
          speechRef.current = speakSkyReply(
            isEn ? 'An action needs your approval on screen.' : '有一项操作需要你在屏幕上确认。',
            { isEn },
          )
        }
      } else if (!awaitingApproval) {
        announcedApprovalRef.current = false
      }
      return
    }

    announcedApprovalRef.current = false
    const justFinishedTurn = wasRunningRef.current
    wasRunningRef.current = false

    const hasNewReply = Boolean(
      latestReply &&
        latestReply.text.trim() &&
        latestReply.id !== spokenReplyIdRef.current,
    )

    if ((justFinishedTurn || hasNewReply) && latestReply && latestReply.text.trim() && latestReply.id !== spokenReplyIdRef.current) {
      spokenReplyIdRef.current = latestReply.id
      if (voiceOutputRef.current) {
        void pauseCapture()
        setPhase('speaking')
        speechRef.current = speakSkyReply(latestReply.text, {
          isEn,
          onChunk: (sentence) => setSpokenCaption(sentence),
          onAmplitude: (lvl, nextBars) => {
            setAudioLevel(lvl)
            setBars(nextBars)
          },
          onEnd: () => {
            speechRef.current = null
            setSpokenCaption('')
            if (!openRef.current) return
            if (mutedRef.current) {
              setPhase('muted')
              return
            }
            // Brief acoustic cooldown so speaker tail doesn't bleed into the microphone
            window.setTimeout(() => {
              if (openRef.current && !mutedRef.current && !runningRef.current) {
                void beginListening()
              }
            }, 220)
          },
        })
        return
      }
    }

    if (justFinishedTurn && !mutedRef.current) {
      void beginListening()
    }
  }, [awaitingApproval, beginListening, isEn, latestReply, open, pauseCapture, phase, running])

  const handleToggleMute = useCallback(async () => {
    if (muted) {
      setMuted(false)
      mutedRef.current = false
      setErrorMsg(null)
      if (runningRef.current) {
        setPhase('thinking')
      } else {
        await beginListening()
      }
    } else {
      setMuted(true)
      mutedRef.current = true
      stopSpeech()
      await stopCapture()
      setPhase('muted')
    }
  }, [beginListening, muted, stopCapture, stopSpeech])

  const handlePrimaryOrbAction = useCallback(async () => {
    if (phase === 'speaking') {
      // Instant barge-in: interrupt TTS and immediately listen to the user
      stopSpeech()
      if (!mutedRef.current) {
        await beginListening()
      } else {
        setPhase('muted')
      }
      return
    }
    if (phase === 'listening' && transcript.trim()) {
      await submitSpokenPrompt(transcript)
      return
    }
    if (phase === 'muted') {
      await handleToggleMute()
    }
  }, [beginListening, handleToggleMute, phase, stopSpeech, submitSpokenPrompt, transcript])

  // Keyboard shortcuts when expanded (`Esc` closes, `Space` interrupts speech or sends spoken prompt)
  useEffect(() => {
    if (!open || minimized) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      } else if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        e.preventDefault()
        void handlePrimaryOrbAction()
      } else if (e.key === 'Enter' && phase === 'listening' && transcriptRef.current.trim()) {
        e.preventDefault()
        void submitSpokenPrompt(transcriptRef.current)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [handlePrimaryOrbAction, minimized, onClose, open, phase, submitSpokenPrompt])

  if (!open) return null

  const orbScale = 1 + Math.min(0.28, audioLevel * 0.32)
  const statusHeadline = errorMsg
    ? errorMsg
    : awaitingApproval
      ? t('等待你在屏幕上确认操作…', 'Waiting for your approval on screen…')
      : phase === 'connecting'
        ? t('正在唤醒麦克风…', 'Connecting microphone…')
        : phase === 'listening'
          ? transcript.trim()
            ? t('说完停顿即可自动发送（点击圆球立即发送）', 'Pause to auto-send (or tap orb to send now)')
            : t('我在听，请直接说话…', "I'm listening, go ahead…")
          : phase === 'sending'
            ? t('正在发送给智能体…', 'Sending to agent…')
            : phase === 'thinking'
              ? currentStepLabel
                ? `${agentName} · ${currentStepLabel}`
                : t(`${agentName} 正在思考与执行…`, `${agentName} is thinking…`)
              : phase === 'speaking'
                ? t('正在播报回复（点击圆球或按空格随时打断）', 'Speaking (tap orb or press Space to interrupt)')
                : t('麦克风已静音', 'Microphone muted')

  // ==================== Minimized Floating Sky Drive Pill ====================
  if (minimized) {
    return createPortal(
      <div
        role="region"
        aria-label={t('Sky 免提语音助手浮窗', 'Sky Voice Companion')}
        className="fixed right-5 bottom-24 z-[9998] flex max-w-[360px] items-center gap-2.5 rounded-full border px-3 py-2 shadow-2xl backdrop-blur-xl transition-all"
        style={{
          background: 'color-mix(in srgb, var(--bg-card) 88%, transparent)',
          borderColor: awaitingApproval ? 'var(--warning)' : 'var(--border-strong)',
          boxShadow: '0 14px 38px rgba(15, 23, 42, 0.18)',
        }}
      >
        <button
          type="button"
          onClick={() => void handlePrimaryOrbAction()}
          title={
            phase === 'speaking'
              ? t('点击打断播报并继续说话', 'Tap to interrupt and speak')
              : phase === 'listening' && transcript.trim()
                ? t('点击立即发送', 'Tap to send now')
                : t('Sky 语音状态', 'Sky voice state')
          }
          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
        >
          <span
            className={`sky-orb-core h-8 w-8 rounded-full sky-orb-${phase}`}
            style={{ transform: `scale(${(1 + Math.min(0.18, audioLevel * 0.22)).toFixed(3)})` }}
          />
          {awaitingApproval && (
            <ShieldAlert size={14} className="relative z-10 text-white" />
          )}
        </button>

        <div className="min-w-0 flex-1 pr-1">
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            <span>Sky Drive</span>
            <span className="text-[10.5px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
              · {agentName}
            </span>
          </div>
          <div className="truncate text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            {transcript.trim() || spokenCaption || statusHeadline}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void handleToggleMute()}
            title={muted ? t('取消静音', 'Unmute') : t('静音麦克风', 'Mute')}
            className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
            style={{ color: muted ? 'var(--danger)' : 'var(--text-secondary)' }}
          >
            {muted ? <MicOff size={13.5} /> : <Mic size={13.5} />}
          </button>
          <button
            type="button"
            onClick={() => setMinimized(false)}
            title={t('展开 Sky 全屏对话界面', 'Expand Sky overlay')}
            className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Maximize2 size={13} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={t('结束免提语音对话', 'End voice mode')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white transition hover:brightness-95"
            style={{ background: 'var(--danger)' }}
          >
            <PhoneOff size={12.5} />
          </button>
        </div>
      </div>,
      document.body,
    )
  }

  // ==================== Full-Stage ChatGPT Sky Conversational Overlay ====================
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('Sky 免提实时语音对话', 'Sky Hands-Free Voice Conversation')}
      className="fixed inset-0 z-[9998] flex flex-col justify-between px-6 py-7 backdrop-blur-2xl select-none"
      style={{
        background: 'radial-gradient(circle at 50% 38%, rgba(56, 189, 248, 0.13), rgba(15, 23, 42, 0.86) 72%)',
        color: '#f8fafc',
      }}
    >
      {/* Top Bar */}
      <div className="mx-auto flex w-full max-w-[760px] items-center justify-between gap-3">
        <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-3.5 py-1.5 text-[12.5px] font-medium backdrop-blur-md">
          <AudioLines size={14} className="text-sky-300" />
          <span>Sky Drive</span>
          <span className="text-white/40">·</span>
          <AgentMark agentId={agentId} size={13} />
          <span className="max-w-[180px] truncate text-white/90">{agentName}</span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const next = !voiceOutput
              setVoiceOutput(next)
              if (!next) stopSpeech()
            }}
            title={voiceOutput ? t('关闭语音播报（仅语音输入）', 'Mute voice readback') : t('开启语音播报', 'Enable voice readback')}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 text-[12px] text-white/85 transition hover:bg-white/18"
          >
            {voiceOutput ? <Volume2 size={13.5} className="text-sky-300" /> : <VolumeX size={13.5} className="text-white/50" />}
            <span className="hidden sm:inline">{voiceOutput ? t('播报开启', 'Voice On') : t('静音播报', 'Muted TTS')}</span>
          </button>

          <button
            type="button"
            onClick={() => setMinimized(true)}
            title={t('收起为悬浮灵动球（边看屏幕边对话）', 'Minimize to floating Drive pill')}
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 text-[12px] text-white/85 transition hover:bg-white/18"
          >
            <Minimize2 size={13} />
            <span className="hidden sm:inline">{t('悬浮挂起', 'Float')}</span>
          </button>
        </div>
      </div>

      {/* Center Breathing Sky Fluid Orb & Live Subtitles */}
      <div className="mx-auto flex w-full max-w-[680px] flex-1 flex-col items-center justify-center text-center">
        <button
          type="button"
          onClick={() => void handlePrimaryOrbAction()}
          aria-label={statusHeadline}
          className="group relative flex h-[230px] w-[230px] cursor-pointer items-center justify-center focus:outline-none"
        >
          {/* Ambient Halo */}
          <span
            className={`sky-orb-halo absolute inset-2 rounded-full sky-orb-${phase}`}
            style={{
              transform: `scale(${(orbScale * 1.14).toFixed(3)})`,
              opacity: phase === 'muted' ? 0.16 : 0.45 + Math.min(0.4, audioLevel * 0.45),
            }}
          />
          {/* Morphing Secondary Ring */}
          <span
            className={`sky-orb-ring absolute inset-7 rounded-full sky-orb-${phase}`}
            style={{
              transform: `scale(${(1 + audioLevel * 0.24).toFixed(3)})`,
            }}
          />
          {/* Core Fluid Sphere */}
          <span
            className={`sky-orb-core relative flex h-[146px] w-[146px] items-center justify-center rounded-full shadow-2xl sky-orb-${phase}`}
            style={{
              transform: `scale(${orbScale.toFixed(3)})`,
            }}
          >
            {/* 5 Reactive Harmonic Voice Filaments inside the Orb */}
            <span className="flex h-12 items-center justify-center gap-1.5">
              {bars.slice(0, 5).map((b, idx) => {
                const h = phase === 'muted' ? 6 : Math.round(10 + Math.min(1, Math.max(0.06, b)) * 34)
                return (
                  <span
                    key={idx}
                    className="w-[4.5px] rounded-full bg-white/90 transition-[height] duration-75"
                    style={{
                      height: `${h}px`,
                      opacity: phase === 'muted' ? 0.35 : 0.88,
                    }}
                  />
                )
              })}
            </span>
          </span>
        </button>

        {/* Status Headline */}
        <div
          className="mt-5 text-[13.5px] font-medium tracking-wide"
          style={{ color: errorMsg ? '#fca5a5' : 'rgba(226, 232, 240, 0.88)' }}
        >
          {statusHeadline}
        </div>

        {/* Live User Transcript or Spoken Reply Caption */}
        <div className="mt-3 min-h-[68px] max-w-[600px] px-4">
          {transcript.trim() ? (
            <p className="line-clamp-3 text-[19px] font-medium leading-relaxed text-white">
              “{transcript}”
            </p>
          ) : spokenCaption ? (
            <p className="line-clamp-3 text-[17px] leading-relaxed text-sky-100/95">
              {spokenCaption}
            </p>
          ) : null}
        </div>
      </div>

      {/* Bottom Drive Control Dock */}
      <div className="mx-auto flex items-center justify-center gap-4 pb-2">
        {/* Mute / Unmute Microphone */}
        <button
          type="button"
          onClick={() => void handleToggleMute()}
          title={muted ? t('开启麦克风', 'Unmute microphone') : t('静音麦克风', 'Mute microphone')}
          className={`flex h-13 w-13 items-center justify-center rounded-full border transition ${
            muted
              ? 'border-red-400/40 bg-red-500/25 text-red-200 hover:bg-red-500/35'
              : 'border-white/18 bg-white/12 text-white hover:bg-white/20'
          }`}
        >
          {muted ? <MicOff size={20} /> : <Mic size={20} />}
        </button>

        {/* Contextual Action: Send Immediately / Interrupt TTS / Stop Running Agent */}
        {phase === 'listening' && transcript.trim() ? (
          <button
            type="button"
            onClick={() => void submitSpokenPrompt(transcript)}
            title={t('立即发送当前语音内容 (Enter)', 'Send spoken prompt now (Enter)')}
            className="flex h-13 items-center gap-2 rounded-full bg-sky-500 px-5 text-[13.5px] font-semibold text-white shadow-lg transition hover:bg-sky-400"
          >
            <Send size={16} />
            <span>{t('立即发送', 'Send Now')}</span>
          </button>
        ) : phase === 'speaking' ? (
          <button
            type="button"
            onClick={() => void handlePrimaryOrbAction()}
            title={t('打断播报并直接说话 (Space)', 'Interrupt and speak (Space)')}
            className="flex h-13 items-center gap-2 rounded-full border border-sky-300/35 bg-sky-400/20 px-5 text-[13.5px] font-semibold text-sky-100 transition hover:bg-sky-400/30"
          >
            <Mic size={16} />
            <span>{t('打断并说话', 'Interrupt')}</span>
          </button>
        ) : running ? (
          <button
            type="button"
            onClick={onCancelTurn}
            title={t('停止当前智能体执行', 'Stop current agent turn')}
            className="flex h-13 items-center gap-2 rounded-full border border-amber-300/35 bg-amber-500/20 px-5 text-[13.5px] font-semibold text-amber-100 transition hover:bg-amber-500/30"
          >
            <Square size={14} fill="currentColor" />
            <span>{t('停止思考', 'Stop Turn')}</span>
          </button>
        ) : null}

        {/* End Sky Drive Mode */}
        <button
          type="button"
          onClick={onClose}
          title={t('退出 Sky 免提对话 (Esc)', 'Exit Sky voice mode (Esc)')}
          className="flex h-13 w-13 items-center justify-center rounded-full bg-red-500/90 text-white shadow-lg transition hover:bg-red-500"
        >
          <PhoneOff size={20} />
        </button>
      </div>
    </div>,
    document.body,
  )
}
