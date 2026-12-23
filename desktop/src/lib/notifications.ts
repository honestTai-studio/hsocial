import { invoke } from '@tauri-apps/api/core'
import { isMacDesktop } from './api'

export type NotificationSoundKind = 'approval' | 'done' | 'error' | 'bot' | 'info'

export interface NotificationSettings {
  permissionNeeded: boolean
  turnCompleted: boolean
  errors: boolean
  botSessions: boolean
  appUpdates: boolean
  soundEnabled: boolean
  dockBadgeEnabled: boolean
  dynamicIslandEnabled: boolean
  dynamicIslandBackgroundOnly: boolean
  dynamicIslandApprovals: boolean
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  permissionNeeded: true,
  turnCompleted: true,
  errors: true,
  botSessions: false,
  appUpdates: true,
  soundEnabled: true,
  dockBadgeEnabled: true,
  dynamicIslandEnabled: true,
  dynamicIslandBackgroundOnly: false,
  dynamicIslandApprovals: true,
}

const NOTIFY_STORAGE_KEY = 'hsocial-notify-settings-v1'
const BASE_WINDOW_TITLE = 'hsocial'

export function loadNotificationSettings(): NotificationSettings {
  try {
    const raw = localStorage.getItem(NOTIFY_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_NOTIFICATION_SETTINGS }
    const parsed = JSON.parse(raw) as Partial<NotificationSettings> | null
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_NOTIFICATION_SETTINGS }
    return {
      permissionNeeded: typeof parsed.permissionNeeded === 'boolean' ? parsed.permissionNeeded : DEFAULT_NOTIFICATION_SETTINGS.permissionNeeded,
      turnCompleted: typeof parsed.turnCompleted === 'boolean' ? parsed.turnCompleted : DEFAULT_NOTIFICATION_SETTINGS.turnCompleted,
      errors: typeof parsed.errors === 'boolean' ? parsed.errors : DEFAULT_NOTIFICATION_SETTINGS.errors,
      botSessions: typeof parsed.botSessions === 'boolean' ? parsed.botSessions : DEFAULT_NOTIFICATION_SETTINGS.botSessions,
      appUpdates: typeof parsed.appUpdates === 'boolean' ? parsed.appUpdates : DEFAULT_NOTIFICATION_SETTINGS.appUpdates,
      soundEnabled: typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : DEFAULT_NOTIFICATION_SETTINGS.soundEnabled,
      dockBadgeEnabled: typeof parsed.dockBadgeEnabled === 'boolean' ? parsed.dockBadgeEnabled : DEFAULT_NOTIFICATION_SETTINGS.dockBadgeEnabled,
      dynamicIslandEnabled: typeof parsed.dynamicIslandEnabled === 'boolean' ? parsed.dynamicIslandEnabled : DEFAULT_NOTIFICATION_SETTINGS.dynamicIslandEnabled,
      dynamicIslandBackgroundOnly: typeof parsed.dynamicIslandBackgroundOnly === 'boolean' ? parsed.dynamicIslandBackgroundOnly : DEFAULT_NOTIFICATION_SETTINGS.dynamicIslandBackgroundOnly,
      dynamicIslandApprovals: typeof parsed.dynamicIslandApprovals === 'boolean' ? parsed.dynamicIslandApprovals : DEFAULT_NOTIFICATION_SETTINGS.dynamicIslandApprovals,
    }
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS }
  }
}

export function saveNotificationSettings(settings: NotificationSettings): void {
  try {
    localStorage.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(settings))
  } catch {}
}

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  try {
    if (!sharedAudioCtx) sharedAudioCtx = new Ctor()
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {})
    }
    return sharedAudioCtx
  } catch {
    return null
  }
}

/** 播放克制的短提示音（纯 Web Audio API 合成，零外部音频资源依赖）。 */
export function playNotificationSound(kind: NotificationSoundKind = 'info'): void {
  const ctx = getAudioContext()
  if (!ctx) return
  try {
    const now = ctx.currentTime
    const patterns: Record<NotificationSoundKind, Array<{ freq: number; at: number; dur: number; gain: number; wave: OscillatorType }>> = {
      approval: [
        { freq: 587.33, at: 0, dur: 0.09, gain: 0.045, wave: 'triangle' },
        { freq: 880, at: 0.1, dur: 0.14, gain: 0.05, wave: 'triangle' },
      ],
      done: [
        { freq: 523.25, at: 0, dur: 0.08, gain: 0.04, wave: 'sine' },
        { freq: 659.25, at: 0.085, dur: 0.14, gain: 0.04, wave: 'sine' },
      ],
      error: [
        { freq: 329.63, at: 0, dur: 0.1, gain: 0.045, wave: 'triangle' },
        { freq: 261.63, at: 0.11, dur: 0.16, gain: 0.045, wave: 'triangle' },
      ],
      bot: [{ freq: 698.46, at: 0, dur: 0.1, gain: 0.035, wave: 'sine' }],
      info: [{ freq: 659.25, at: 0, dur: 0.09, gain: 0.035, wave: 'sine' }],
    }
    const notes = patterns[kind] || patterns.info
    for (const note of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = note.wave
      osc.frequency.setValueAtTime(note.freq, now + note.at)
      gain.gain.setValueAtTime(0.0001, now + note.at)
      gain.gain.exponentialRampToValueAtTime(note.gain, now + note.at + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.at + note.dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + note.at)
      osc.stop(now + note.at + note.dur + 0.02)
    }
  } catch {}
}

export async function dispatchDesktopNotification(opts: {
  title: string
  body: string
  kind: NotificationSoundKind
  settings: NotificationSettings
  force?: boolean
  /** Suppresses both Web Audio chime and OS notification sound. */
  silent?: boolean
  /** The Dynamic Island already shows this on the only screen: sound yes, banner no. */
  onIsland?: boolean
  onInAppNotify?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
  onClick?: () => void
}): Promise<'os' | 'in-app' | 'island' | 'skipped'> {
  const { title, body, kind, settings, force = false, silent = false, onIsland = false, onInAppNotify, onClick } = opts
  const focused = typeof document !== 'undefined' ? document.hasFocus() : true
  const playSound = !silent && (settings.soundEnabled || (force && settings.soundEnabled))

  if (playSound) {
    playNotificationSound(kind)
  }

  const toastKind: 'success' | 'error' | 'info' =
    kind === 'error' ? 'error' : kind === 'done' ? 'success' : 'info'

  // 窗口处于前台且非测试通知时，改用窗口内轻提示，避免系统通知打扰
  if (!force && focused) {
    onInAppNotify?.(toastKind, title, body)
    return 'in-app'
  }

  if (onIsland && !force) return 'island'

  // macOS 原生通知中心直推（比 WKWebView Notification API 更稳定可靠）
  if (isMacDesktop()) {
    try {
      const ok = await invoke<boolean>('send_native_notification', {
        title,
        subtitle: kind === 'approval' ? '等待确认' : kind === 'error' ? '执行异常' : 'hsocial',
        body,
        sound: playSound,
      })
      if (ok) {
        if (force) {
          onInAppNotify?.('success', '已发送 macOS 系统通知', body)
        }
        return 'os'
      }
    } catch {}
  }

  if (typeof window !== 'undefined' && 'Notification' in window) {
    try {
      let perm = Notification.permission
      if (perm === 'default' && force) {
        perm = await Notification.requestPermission()
      }
      if (perm === 'granted') {
        const n = new Notification(title, { body, silent: !playSound })
        if (onClick) {
          n.onclick = () => {
            try {
              window.focus()
            } catch {}
            onClick()
            n.close()
          }
        }
        if (force) {
          onInAppNotify?.('success', '已发送测试系统通知', body)
        }
        return 'os'
      }
    } catch {}
  }

  onInAppNotify?.(toastKind, title, body)
  return 'in-app'
}

export function syncWindowBadge(waitingCount: number, enabled: boolean): void {
  if (typeof document === 'undefined') return
  const count = enabled && waitingCount > 0 ? waitingCount : 0
  document.title = count > 0 ? `(${count}) ${BASE_WINDOW_TITLE}` : BASE_WINDOW_TITLE
}

const QUESTION_HINT = /(是否|要不要|需不需要|需要我|可以吗|好吗|确认一下|请确认|请告诉我|请选择|你希望|您希望|你想|您想|哪一个|哪种|which (one|option)|would you like|do you want|should i|shall i|let me know|please confirm|please choose)/i

/**
 * When an agent ends its turn by asking the user something, return that
 * question (last question-like sentence) so it can be surfaced as a
 * notification. Returns null for ordinary completions.
 */
export function extractAgentQuestion(text: string | null | undefined): string | null {
  if (!text) return null
  const tail = text.replace(/```[\s\S]*?```/g, ' ').trim().slice(-600)
  if (!tail) return null
  const sentences = tail.split(/(?<=[。！？!?\n])\s*/).map((x) => x.replace(/^[\s>*#\-\d.、)]+/, '').trim()).filter(Boolean)
  const last = sentences.slice(-3)
  for (let i = last.length - 1; i >= 0; i--) {
    const sentence = last[i]
    if (/[?？]\s*$/.test(sentence) || (i === last.length - 1 && QUESTION_HINT.test(sentence))) {
      return sentence.replace(/\*\*/g, '').slice(0, 160)
    }
  }
  return null
}
