// Who is driving the browser / terminal / computer of a session right now.
// The bridge answers from real tool calls, so nothing here guesses from tool names.
import { useEffect, useState } from 'react'
import { rpc } from './api'
import { NO_TOOL_ACTIVITY, type ToolActivity } from './panel-tools'

const CHANGED = 'hsocial:tool-activity'

/** Call after taking over or handing back so the rail updates without waiting for the next poll. */
export function notifyToolActivity() {
  window.dispatchEvent(new Event(CHANGED))
}

export function useToolActivity(sessionId: string | null, running: boolean): ToolActivity {
  const [state, setState] = useState<{ sessionId: string | null; activity: ToolActivity }>({
    sessionId: null,
    activity: NO_TOOL_ACTIVITY,
  })
  useEffect(() => {
    if (!sessionId) return
    let live = true
    const refresh = () => {
      if (document.hidden) return
      void rpc<ToolActivity>('workspace.activity', { sessionId })
        .then((next) => {
          if (!live) return
          setState((prev) =>
            prev.sessionId === sessionId &&
            prev.activity.browser === next.browser &&
            prev.activity.terminal === next.terminal &&
            prev.activity.computer === next.computer &&
            prev.activity.ask === next.ask
              ? prev
              : { sessionId, activity: next },
          )
        })
        .catch(() => {})
    }
    refresh()
    const timer = window.setInterval(refresh, running ? 1200 : 5000)
    window.addEventListener(CHANGED, refresh)
    return () => {
      live = false
      window.clearInterval(timer)
      window.removeEventListener(CHANGED, refresh)
    }
  }, [sessionId, running])
  return sessionId && state.sessionId === sessionId ? state.activity : NO_TOOL_ACTIVITY
}
