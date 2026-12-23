import { useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { PromptAttachment } from '../types'
import { BridgeError, isTauri } from './api'
import { workspaceRpc } from './execution'

export interface InboxFile extends PromptAttachment {
  sha256: string
  sender?: string
  createdAt?: string
  canRemove?: boolean
}
export interface Inbox {
  files: InboxFile[]
  recipients?: { deviceId: string; name: string }[]
}
export interface Transfer {
  id: string
  hostId: string
  name: string
  action: 'upload' | 'download'
  state: 'running' | 'done' | 'failed' | 'cancelled'
  progress: number
  error?: string
  cancel: () => void
  retry?: () => void
}
const CHUNK = 65536
const MAX = 64 * 1024 * 1024
const listeners = new Set<() => void>()
let tasks: Transfer[] = []
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useTransfers = () => useSyncExternalStore(subscribe, () => tasks)
export async function listInbox(hostId: string): Promise<Inbox> {
  const data = await workspaceRpc<Inbox & { version: number; hash: string; chunkBytes: number }>(hostId, 'transfers.list')
  if (data.version !== 1 || data.hash !== 'sha256' || data.chunkBytes !== CHUNK || !Array.isArray(data.files)) {
    throw new Error('设备的传输协议不兼容，请更新客户端')
  }
  return data
}
export const inboxEvent = 'workbench:transfers'
export const inboxChanged = 'workbench:inbox-changed'
export const showTransfers = (hostId: string) => window.dispatchEvent(new CustomEvent(inboxEvent, { detail: hostId }))
export const transferSize = (bytes: number) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : `${Math.ceil(bytes / 1024)} KiB`

async function sha256(data: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}
function encode(buffer: Uint8Array) {
  let str = ''
  for (let i = 0; i < buffer.length; i += 8192) str += String.fromCharCode(...buffer.subarray(i, i + 8192))
  return btoa(str)
}
// Only retry an idempotent operation. For uploads that means re-opening the
// request and consulting the receiver's offset, never replaying a blind write.
async function withReconnect<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      return await operation()
    } catch (err) {
      const code = err instanceof BridgeError ? err.code.toUpperCase() : ''
      const retryable = ['OFFLINE', 'TIMEOUT', 'DISCONNECTED', 'NETWORK'].includes(code)
        || (code === 'ERROR' && /连接中断|断开|离线|超时|timeout|network|fetch/i.test(String(err)))
        || (code === 'TRANSFER' && String(err).includes('传输偏移不一致'))
      if (attempt >= 2 || signal.aborted || !retryable) throw err
      await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)))
    }
  }
}
function update(task: Transfer, changes: Partial<Transfer>) {
  Object.assign(task, changes)
  const rest = tasks.filter((t) => t.id !== task.id)
  let finished = 0
  tasks = [{ ...task }, ...rest].filter((t) => t.state === 'running' || ++finished <= 20)
  for (const listener of listeners) listener()
}
async function track<T>(action: Transfer['action'], hostId: string, name: string, id: string,
  work: (signal: AbortSignal, progress: (ratio: number) => void) => Promise<T>, retry?: () => void) {
  const abort = new AbortController()
  const task: Transfer = { id, action, hostId, name, progress: 0, state: 'running', cancel: () => abort.abort() }
  update(task, {})
  try {
    const result = await work(abort.signal, (progress) => {
      if (Math.floor(progress * 100) !== Math.floor(task.progress * 100)) update(task, { progress })
    })
    update(task, { state: 'done', progress: 1 })
    return result
  } catch (err) {
    const cancelled = abort.signal.aborted || (err instanceof Error && err.name === 'AbortError')
    const error = cancelled ? '已取消' : err instanceof Error ? err.message : String(err)
    update(task, { state: cancelled ? 'cancelled' : 'failed', error, retry: cancelled ? undefined : retry })
    throw new Error(error)
  }
}

export function uploadFile(hostId: string, file: File, recipientDeviceId?: string, requestId = crypto.randomUUID()): Promise<InboxFile> {
  return track('upload', hostId, file.name, requestId, async (signal, progress) => {
    if (file.size > MAX) throw new Error('单文件上限为 64 MiB')
    const digest = await sha256(await file.arrayBuffer())
    const meta = { name: file.name, size: file.size, mime: file.type, sha256: digest, recipientDeviceId, requestId }
    const api = <T>(op: string, args: Record<string, unknown>) => workspaceRpc<T>(hostId, 'transfers.' + op, args)
    let id = ''
    try {
      return await withReconnect(signal, async () => {
        const start = await api<{ id: string; offset: number; chunkBytes: number }>('begin', meta)
        id = start.id
        let offset = start.offset
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size || start.chunkBytes !== CHUNK) throw new Error('传输参数无效')
        while (offset < file.size) {
          signal.throwIfAborted()
          const data = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer())
          signal.throwIfAborted()
          const ack = await api<{ offset: number }>('write', { id, offset, data: encode(data) })
          if (!data.length || ack.offset !== offset + data.length) throw new Error('传输进度不一致')
          offset = ack.offset
          progress(offset / file.size)
        }
        signal.throwIfAborted()
        const done = await api<InboxFile>('finish', { id })
        if (done.id !== id || done.sha256 !== digest || done.size !== file.size) throw new Error('文件校验失败')
        return { ...done, hostId }
      })
    } finally {
      if (id && signal.aborted) void api('cancel', { id }).catch(() => {})
    }
  }, () => { void uploadFile(hostId, file, recipientDeviceId, requestId).catch(() => {}) })
}

export function downloadFile(hostId: string, file: PromptAttachment, exportPath?: string) {
  const id = crypto.randomUUID()
  return track('download', hostId, file.name, id, async (signal, progress) => {
    if (file.hostId && file.hostId !== hostId) throw new Error('文件所属设备与下载目标不一致')
    const source = exportPath ? await workspaceRpc<InboxFile>(hostId, 'transfers.openExport', { target: exportPath }) : file
    if (!Number.isSafeInteger(source.size) || source.size < 0 || source.size > MAX || !source.sha256 || !/^[a-f0-9]{64}$/.test(source.sha256)) throw new Error('无效的文件信息')
    signal.throwIfAborted()
    const native = isTauri()
    const bytes = native ? null : new Uint8Array(source.size)
    if (native && !await invoke<boolean>('begin_download', { id, name: source.name, size: source.size, sha256: source.sha256 })) {
      throw new DOMException('已取消', 'AbortError')
    }
    try {
      for (let offset = 0; offset < source.size;) {
        signal.throwIfAborted()
        const part = await withReconnect(signal, () =>
          workspaceRpc<{ data: string; offset: number }>(hostId, 'transfers.read', { id: source.id, offset }))
        signal.throwIfAborted()
        if (part.data.length > 87384) throw new Error('文件分块无效')
        const expected = Math.min(CHUNK, source.size - offset)
        if (part.offset !== offset + expected) throw new Error('下载偏移不一致')
        if (bytes) {
          const chunk = Uint8Array.from(atob(part.data), (c) => c.charCodeAt(0))
          if (chunk.length !== expected) throw new Error('文件分块无效')
          bytes.set(chunk, offset)
        } else await invoke('write_download', { id, offset, data: part.data })
        offset = part.offset
        progress(offset / source.size)
      }
      signal.throwIfAborted()
      if (!bytes) {
        await invoke('end_download', { id, commit: true })
        return
      }
    } catch (err) {
      if (native) await invoke('end_download', { id, commit: false }).catch(() => {})
      throw err
    }
    if (await sha256(bytes.buffer) !== source.sha256) throw new Error('文件校验失败，未保存')
    signal.throwIfAborted()
    const url = URL.createObjectURL(new Blob([bytes.buffer], { type: 'application/octet-stream' }))
    const anchor = document.createElement('a')
    anchor.download = source.name.replace(/[\\/\x00-\x1f]/g, '_')
    anchor.href = url
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }, () => { void downloadFile(hostId, file, exportPath).catch(() => {}) })
}
