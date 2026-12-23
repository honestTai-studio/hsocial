// The window's side of the live browser (bridge/workspace-browser.mjs): pictures and state come in over
// a loopback socket, pointer and key events go back.
import { useCallback, useEffect, useRef, useState } from 'react'
import { rpc } from './api'

export interface BrowserTab { targetId: string; title: string; url: string; active: boolean }
export interface BrowserAction { kind: string; label: string; x?: number; y?: number; at: number }
export type BrowserPreset = 'auto' | 'desktop' | 'fit' | 'tablet' | 'mobile' | 'custom'
export interface BrowserState {
  open: boolean
  starting?: boolean
  mode?: 'ephemeral' | 'persistent' | 'desktop'
  profile?: string | null
  held?: boolean
  agentUsed?: boolean
  /** The agent is using the browser in the turn that is running now. */
  driving?: boolean
  url?: string
  title?: string
  loading?: boolean
  back?: boolean
  forward?: boolean
  tabs?: BrowserTab[]
  preset?: BrowserPreset
  width?: number
  height?: number
  dialog?: { type: string; message: string; value: string } | null
  chooser?: { multiple: boolean } | null
  ask?: string | null
  action?: BrowserAction | null
  notice?: string
  errors?: number
  message?: string
}
export interface BrowserSelect {
  ref: string
  index: number
  x: number
  y: number
  width: number
  options: Array<{ label: string; disabled: boolean }>
}
export type BrowserEvent = { t: string; [field: string]: string | number | boolean }
export type BrowserCall = <T = BrowserState>(action: string, extra?: Record<string, unknown>) => Promise<T>

export const modifiersOf = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

/** `draw` paints one picture; it is acknowledged afterwards, so the next one is always current. */
export function useBrowserLive({ projectId, sessionId, draw, onSelect, onCursor, onBlocked }: {
  projectId: string | null
  sessionId: string | null
  draw: (picture: ImageBitmap) => void
  onSelect: (select: BrowserSelect) => void
  onCursor: (cursor: string) => void
  onBlocked: () => void
}) {
  const [state, setState] = useState<BrowserState | null>(null)
  const [message, setMessage] = useState('')
  const wsRef = useRef<WebSocket | null>(null)
  const viewRef = useRef({ w: 0, h: 0, dpr: 1, visible: false })
  const handlers = useRef({ draw, onSelect, onCursor, onBlocked })
  handlers.current = { draw, onSelect, onCursor, onBlocked }

  const call = useCallback<BrowserCall>((action, extra = {}) => rpc('workspace.browser', { projectId, sessionId, action, ...extra }), [projectId, sessionId])
  const tell = useCallback((o: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify(o))
  }, [])
  const view = useCallback((next: { w: number; h: number; dpr: number; visible: boolean }) => {
    viewRef.current = next
    tell({ op: 'view', ...next })
  }, [tell])
  const input = useCallback((events: BrowserEvent[]) => tell({ op: 'input', events }), [tell])

  useEffect(() => {
    let live = true
    let timer = 0
    let count = 0
    let drawn = 0
    const connect = async () => {
      try {
        const { url } = await call<{ url: string }>('stream')
        if (!live) return
        const ws = new WebSocket(url)
        ws.binaryType = 'arraybuffer'
        wsRef.current = ws
        ws.onopen = () => tell({ op: 'view', ...viewRef.current })
        ws.onclose = () => { if (live) timer = window.setTimeout(() => void connect(), 800) }
        ws.onmessage = (e) => {
          if (typeof e.data === 'string') {
            const m = JSON.parse(e.data)
            if (m.type === 'state') {
              setState(m)
              if (m.message) setMessage(m.message)
            } else if (m.type === 'select') handlers.current.onSelect(m)
            else if (m.type === 'cursor') handlers.current.onCursor(m.cursor)
            else if (m.type === 'blocked') handlers.current.onBlocked()
            return
          }
          const seq = ++count
          void createImageBitmap(new Blob([new Uint8Array(e.data, 5)], { type: 'image/jpeg' })).then((picture) => {
            if (live && seq > drawn) {
              drawn = seq
              handlers.current.draw(picture)
            }
            picture.close()
          }).catch(() => {}).finally(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"op":"ack"}') })
        }
      } catch {
        if (live) timer = window.setTimeout(() => void connect(), 1500)
      }
    }
    void connect()
    return () => {
      live = false
      window.clearTimeout(timer)
      wsRef.current?.close()
      wsRef.current = null
    }
  }, [call, tell])

  return { state, call, view, input, message, setMessage }
}
