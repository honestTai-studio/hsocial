import { HsocialError } from '../core/errors.js'

/**
 * 轻量级 Chrome DevTools Protocol (CDP) WebSocket 客户端。
 * 直接使用 Node 22+/24+ 内置 WebSocket，零额外原生依赖。
 */

interface PendingRequest {
  method: string
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  abortCleanup?: () => void
}

type EventHandler = (params: any, sessionId?: string) => void

export function safeEndpointLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return `${u.protocol}//${u.host}`
  } catch {
    return '<invalid-cdp-url>'
  }
}

export class CdpClient {
  private ws: WebSocket | null = null
  private nextId = 0
  private closedError: Error | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private readonly listeners = new Map<string, Set<EventHandler>>()
  private readonly closeCallbacks = new Set<() => void>()

  constructor(readonly wsUrl: string) {}

  get closed(): boolean {
    return this.closedError !== null || this.ws?.readyState === WebSocket.CLOSED
  }

  onClose(cb: () => void): () => void {
    this.closeCallbacks.add(cb)
    return () => this.closeCallbacks.delete(cb)
  }

  async connect(timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new HsocialError('NETWORK', '连接 Chrome CDP 已取消')
    const label = safeEndpointLabel(this.wsUrl)
    await new Promise<void>((resolve, reject) => {
      let opened = false
      let settled = false
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        fn()
      }

      const onAbort = () => {
        const err = new HsocialError('NETWORK', `连接 Chrome CDP 已取消（${label}）`)
        finish(() => {
          this.failAll(err)
          try {
            ws.close()
          } catch {}
          reject(err)
        })
      }

      const timer = setTimeout(() => {
        const err = new HsocialError('NETWORK', `连接 Chrome CDP 超时（${label}）`)
        finish(() => {
          this.failAll(err)
          try {
            ws.close()
          } catch {}
          reject(err)
        })
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })

      ws.addEventListener('open', () => {
        opened = true
        finish(() => resolve())
      })
      ws.addEventListener('error', () => {
        const err = new HsocialError('NETWORK', `无法连接 Chrome CDP（${label}）`)
        this.failAll(err)
        finish(() => reject(err))
      })
      ws.addEventListener('close', () => {
        const err = new HsocialError(opened ? 'ERROR' : 'NETWORK', opened ? 'Chrome CDP 连接已关闭' : `Chrome CDP 握手阶段连接中断（${label}）`)
        this.failAll(err)
        if (!opened) finish(() => reject(err))
      })
      ws.addEventListener('message', (event) => {
        try {
          this.onMessage(String(event.data ?? ''))
        } catch {}
      })
    })
  }

  on(method: string, handler: EventHandler): () => void {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(handler)
    return () => set!.delete(handler)
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    opts: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<any> {
    if (opts.signal?.aborted) return Promise.reject(new HsocialError('NETWORK', `Chrome CDP 调用 ${method} 已取消`))
    if (this.closedError) return Promise.reject(this.closedError)
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new HsocialError('ERROR', 'Chrome CDP 尚未建立连接'))
    }
    const id = ++this.nextId
    const timeoutMs = Math.max(100, opts.timeoutMs ?? 30_000)
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        if (onAbort) opts.signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
      }
      const onAbort = opts.signal
        ? () => {
            cleanup()
            reject(new HsocialError('NETWORK', `Chrome CDP 调用 ${method} 已取消`))
          }
        : undefined
      const timer = setTimeout(() => {
        cleanup()
        reject(new HsocialError('NETWORK', `Chrome CDP 调用 ${method} 超时（${Math.ceil(timeoutMs / 1000)}s）`))
      }, timeoutMs)

      if (onAbort) opts.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        method,
        resolve,
        reject,
        timer,
        abortCleanup: onAbort ? () => opts.signal?.removeEventListener('abort', onAbort) : undefined,
      })

      const payload: Record<string, unknown> = { id, method, params }
      if (opts.sessionId) payload.sessionId = opts.sessionId
      try {
        this.ws!.send(JSON.stringify(payload))
      } catch (err) {
        cleanup()
        reject(new HsocialError('NETWORK', `发送 Chrome CDP 指令 ${method} 失败：${(err as Error).message}`))
      }
    })
  }

  close(): void {
    this.failAll(new HsocialError('ERROR', 'Chrome CDP 已主动断开'))
    try {
      this.ws?.close()
    } catch {}
    this.ws = null
  }

  private onMessage(raw: string): void {
    let msg: unknown
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
    const frame = msg as Record<string, any>
    if (typeof frame.id === 'number') {
      const pending = this.pending.get(frame.id)
      if (!pending) return
      this.pending.delete(frame.id)
      clearTimeout(pending.timer)
      pending.abortCleanup?.()
      if (frame.error && typeof frame.error === 'object') {
        pending.reject(new HsocialError('ERROR', `CDP ${pending.method} 失败`))
      } else {
        pending.resolve(frame.result ?? {})
      }
      return
    }
    if (typeof frame.method === 'string') {
      const handlers = this.listeners.get(frame.method)
      if (!handlers) return
      const params = frame.params && typeof frame.params === 'object' ? frame.params : {}
      const sid = typeof frame.sessionId === 'string' ? frame.sessionId : undefined
      for (const fn of [...handlers]) {
        try {
          fn(params, sid)
        } catch {}
      }
    }
  }

  private failAll(err: Error): void {
    if (this.closedError) return
    this.closedError = err
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.abortCleanup?.()
      p.reject(err)
    }
    this.pending.clear()
    for (const cb of [...this.closeCallbacks]) {
      try {
        cb()
      } catch {}
    }
  }
}
