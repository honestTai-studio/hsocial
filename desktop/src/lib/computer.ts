import { useEffect, useState } from 'react'
import { rpc } from './api'

export type LastAction = { kind: string; label?: string; x?: number; y?: number; at: number }
export type ComputerFallbackMode = 'strict' | 'idle_borrow'
export type ComputerNotifyMode = 'once_silent' | 'island_pill'
export type ComputerPrefs = {
  silent: boolean
  fallback: ComputerFallbackMode
  notifyMode: ComputerNotifyMode
}
export type ComputerStatus = {
  supported: boolean
  prefs?: ComputerPrefs
  active: {
    leaseId?: string
    session: string
    /** The whole computer rather than one window; `app` is empty until the agent picks one. */
    whole: boolean
    app: string
    name: string
    bundle?: string
    held: boolean
    silent?: boolean
    title: string
    expires: number
    lastAction?: LastAction | null
  } | null
}

const changed = 'hsocial:computer-changed'

export function notifyComputerChanged() {
  window.dispatchEvent(new Event(changed))
}

/** Whether an agent may be controlling this computer right now, and which app. */
export function useComputerStatus() {
  const [status, set] = useState<ComputerStatus>()
  useEffect(() => {
    let active = true
    const refresh = () =>
      void rpc<ComputerStatus>('workspace.computer', { action: 'status' })
        .then((r) => {
          if (active) set(r)
        })
        .catch(() => {})
    refresh()
    const timer = setInterval(refresh, 3000)
    window.addEventListener(changed, refresh)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener(changed, refresh)
    }
  }, [])
  return status
}

export async function stopComputer() {
  await rpc('workspace.computer', { action: 'stop' })
  window.dispatchEvent(new Event(changed))
}
