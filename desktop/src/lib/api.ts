import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { displayJson, displayValue } from './platform-meta'
import type { BridgePushEvent, CollectedDataset } from '../types'

export class BridgeError extends Error {
  code: string
  detail?: unknown

  constructor(code: string, message: string, detail?: unknown) {
    super(displayValue(message))
    this.name = 'BridgeError'
    this.code = code
    this.detail = detail
  }
}

export interface QqIdentityConfirmation {
  expectedExistingUin: string
  confirmedIncomingUin: string
}

export function qqReplacementRequest(
  err: unknown,
  alias: string,
  retry: (pair: QqIdentityConfirmation) => Promise<void>,
) {
  if (!(err instanceof BridgeError) || err.code !== 'CONFIRM_REQUIRED') return null
  const detail = err.detail as { account?: string; existingUin?: string; incomingUin?: string } | null
  if (!detail || detail.account !== alias) return null
  const { existingUin, incomingUin } = detail
  if (!existingUin || !incomingUin || existingUin === incomingUin) return null
  return {
    title: `替换别名「${alias}」下的 QQ 账号`,
    description: `本地别名「${alias}」原先绑定的是 QQ ${existingUin}，本次检测到的目标账号为 QQ ${incomingUin}。确认覆盖该别名并切换默认 QQ 账号？`,
    danger: true,
    confirmLabel: '确认替换并绑定',
    onConfirm: () => retry({ expectedExistingUin: existingUin, confirmedIncomingUin: incomingUin }),
  }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export function isDesktop(): boolean {
  return isTauri()
}

export function isMacDesktop(): boolean {
  return isTauri() && typeof navigator !== 'undefined' && /Mac|Darwin/i.test(navigator.platform || navigator.userAgent)
}

/** 仅 Windows 客户端展示 QQ 工作台与 QQ 账号接入，macOS 等非 Windows 环境自动隐藏 */
export function isQqEnabledForHost(hostPlatform?: string): boolean {
  if (hostPlatform) return hostPlatform === 'win32'
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`
    if (/Mac|Darwin/i.test(ua)) return false
    if (/Win/i.test(ua)) return true
  }
  return false
}

/** Backwards-compatible alias for desktop-only features */
export const isElectron = isDesktop

function toBridgeError(err: unknown): BridgeError {
  if (err instanceof BridgeError) return err
  if (err && typeof err === 'object') {
    const obj = err as { code?: unknown; message?: unknown; detail?: unknown }
    if (typeof obj.message === 'string') {
      return new BridgeError(typeof obj.code === 'string' ? obj.code : 'ERROR', obj.message, obj.detail)
    }
  }
  return new BridgeError('ERROR', err instanceof Error ? err.message : String(err))
}

export async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const requestId = isTauri() ? crypto.getRandomValues(new Uint32Array(4)).join('-') : null
  const abort = () => {
    if (controller.signal.aborted) return
    controller.abort()
    if (requestId) {
      void invoke('bridge_cancel', { requestId }).catch(() => console.warn('无法通知 Bridge 取消请求'))
    }
  }
  if (signal?.aborted) throw new BridgeError('CANCELLED', '已取消')
  signal?.addEventListener('abort', abort, { once: true })
  const deadline = method === 'updater.download' || method === 'updater.install' ? 1905000 : params.action === 'search' ? 35000 : 125000
  const timer = window.setTimeout(abort, deadline)
  try {
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () =>
          reject(
            signal?.aborted
              ? new BridgeError('CANCELLED', '已取消')
              : new BridgeError('TIMEOUT', '请求超时，请先核实操作结果'),
          ),
        { once: true },
      )
    })
    const response = requestId
      ? invoke<T>('bridge_rpc', { method, params, requestId })
      : webRpc<T>(method, params, controller.signal)
    return await Promise.race([response, cancelled])
  } catch (err) {
    throw toBridgeError(err)
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

async function webRpc<T>(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<T> {
  const res = await fetch('/api/rpc', {
    signal,
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  const json = (await res.json()) as {
    ok: boolean
    data?: T
    error?: { code?: string; message?: string; detail?: unknown }
  }
  if (!json.ok) {
    throw new BridgeError(json.error?.code || 'ERROR', json.error?.message || '请求失败', json.error?.detail)
  }
  return json.data as T
}

export function subscribeEvents(handler: (event: BridgePushEvent) => void, onError: () => void): () => void {
  if (isTauri()) {
    let active = true
    let unlisten: (() => void) | null = null
    void listen<BridgePushEvent | { channel: 'bridge:exit' }>('hsocial:event', (ev) => {
      if (!active) return
      if (ev.payload.channel === 'bridge:exit') onError()
      else handler(ev.payload)
    })
      .then((fn) => {
        if (active) unlisten = fn
        else return fn()
      })
      .catch(() => {
        if (active) onError()
      })
    return () => {
      active = false
      void Promise.resolve(unlisten?.()).catch(() => console.warn('取消事件订阅失败'))
    }
  }

  const es = new EventSource('/api/events')
  es.onerror = () => {
    // Allow EventSource native auto-reconnect without permanently closing
    onError()
  }
  es.onmessage = (e) => {
    try {
      const parsed = JSON.parse(e.data) as BridgePushEvent
      handler(parsed)
    } catch {}
  }
  return () => es.close()
}

export const EXTERNAL_OPEN_FAILED = 'hsocial:external-open-failed'

export async function openExternalUrl(url: string): Promise<boolean> {
  if (!url || !/^https?:\/\//i.test(url)) return false
  try {
    const target = new URL(url)
    if (isTauri()) {
      if (await invoke<boolean>('open_external', { url: target.href })) return true
    } else {
      // Reserve the tab during the click. A direct noopener open returns null even on success.
      const tab = window.open('about:blank', '_blank')
      if (tab) {
        tab.opener = null
        const policy = tab.document.createElement('meta')
        policy.name = 'referrer'
        policy.content = 'no-referrer'
        tab.document.head.appendChild(policy)
        tab.location.replace(target.href)
        return true
      }
    }
  } catch {
    // Browser errors can contain the full URL, including private query parameters.
  }
  window.dispatchEvent(new Event(EXTERNAL_OPEN_FAILED))
  return false
}

// Both actions need the original click in webviews. A pending clipboard
// permission prompt must not block navigation or consume the popup gesture.
export function openIssueDraft(webUrl: string, body: string) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(body)
      return true
    } catch {
      return false
    }
  }
  return { copied: copy(), opened: openExternalUrl(webUrl) }
}

export async function pickLocalPath(options: {
  mode?: 'file' | 'directory'
  title?: string
  multiple?: boolean
}): Promise<string | string[] | null> {
  if (isTauri()) {
    return invoke<string | string[] | null>('pick_path', { options })
  }
  return null
}

export interface DesktopChromeAuthDialogResult {
  authorized: boolean
  cancelled: boolean
  dir: string | null
  content: string | null
  remote_debugging_missing: boolean
}

export async function authorizeDesktopChromeNative(): Promise<DesktopChromeAuthDialogResult | null> {
  if (!isTauri()) return null
  return invoke<DesktopChromeAuthDialogResult>('authorize_desktop_chrome')
}

export async function tryReadDesktopChromePortSilent(): Promise<{ dir: string; content: string } | null> {
  if (!isTauri()) return null
  const res = await invoke<[string, string] | null>('try_read_desktop_chrome_port_silent').catch(() => null)
  if (!res || !Array.isArray(res) || res.length < 2) return null
  return { dir: res[0], content: res[1] }
}

export interface LocalPickedPreviewFile {
  name: string
  path: string
  ext: string
  size: number
  base64: string
}

export async function pickAndReadPreviewFileNative(): Promise<LocalPickedPreviewFile | null> {
  if (!isTauri()) return null
  return invoke<LocalPickedPreviewFile | null>('pick_and_read_preview_file')
}

export async function reloadAuthorizedPreviewFileNative(path: string): Promise<LocalPickedPreviewFile | null> {
  if (!isTauri()) return null
  return invoke<LocalPickedPreviewFile>('reload_authorized_preview_file', { path })
}

export async function openMacosFilesAndFolders(): Promise<boolean> {
  if (!isMacDesktop()) return false
  return invoke<boolean>('open_macos_files_and_folders').catch(() => false)
}

export async function openMacosFullDiskAccessSettings(): Promise<boolean> {
  if (!isTauri()) return false
  return invoke<boolean>('open_macos_full_disk_access').catch(() => false)
}

export async function openMacosAccessibilitySettings(): Promise<boolean> {
  if (!isMacDesktop()) return false
  return invoke<boolean>('open_macos_accessibility').catch(() => false)
}

export async function openMacosScreenRecordingSettings(): Promise<boolean> {
  if (!isMacDesktop()) return false
  return invoke<boolean>('open_macos_screen_recording').catch(() => false)
}

export async function revealAppInFinderNative(): Promise<boolean> {
  if (!isTauri()) return false
  return invoke<boolean>('reveal_app_in_finder').catch(() => false)
}

export function syncWindowTheme(theme: 'light' | 'dark'): void {
  if (isTauri()) {
    void invoke('set_theme_bg', { theme }).catch(() => console.warn('窗口背景色同步失败'))
  }
}

export async function copyText(
  text: string,
  title: string,
  notify: (kind: 'success' | 'error' | 'info', message: string) => void,
) {
  try {
    await navigator.clipboard.writeText(text)
    notify('success', title)
  } catch {
    notify('error', '无法写入剪贴板，请检查权限')
  }
}

/**
 * Returns a Referer-safe image URL:
 * - In Tauri desktop: served natively via Rust async `hsocial-img://` custom protocol (zero Node hop).
 * - In local Web dev preview: served via loopback `/api/image` proxy.
 */
export function coverImageSrc(url: string | null | undefined, platformId: string): string | null {
  if (!url || !/^https?:\/\//i.test(url)) return null
  const qs = `url=${encodeURIComponent(url)}&platform=${encodeURIComponent(platformId)}`
  if (isTauri()) {
    const isWin = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)
    return isWin ? `http://hsocial-img.localhost/?${qs}` : `hsocial-img://localhost/?${qs}`
  }
  return `/api/image?${qs}`
}

export function downloadDatasetFile(
  filenameBase: string,
  items: Record<string, unknown>[],
  format: 'json' | 'csv',
): void {
  const safeName = filenameBase.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5.-]+/g, '_').slice(0, 64) || 'collection-data'
  let content = ''
  let mime = 'application/json;charset=utf-8'

  if (format === 'json') {
    content = displayJson(items)
  } else {
    mime = 'text/csv;charset=utf-8'
    const rows = items.map((it) => {
      const author = it.author && typeof it.author === 'object' ? (it.author as { name?: unknown }).name : ''
      const stats = (it.stats && typeof it.stats === 'object' ? it.stats : {}) as Record<string, unknown>
      return {
        id: String(it.id ?? it.train_code ?? ''),
        title: String(it.title ?? ''),
        text: String(it.text ?? '').replace(/\s+/g, ' ').slice(0, 300),
        author: String(author ?? ''),
        likes: String(stats.likes ?? ''),
        comments: String(stats.comments ?? ''),
        collects: String(stats.collects ?? ''),
        views: String(stats.views ?? ''),
        created_at: String(it.created_at ?? it.depart_time ?? ''),
        url: String(it.url ?? ''),
      }
    })
    const headers = ['id', 'title', 'text', 'author', 'likes', 'comments', 'collects', 'views', 'created_at', 'url']
    const csvCell = (val: string) => `"${displayValue(val).replace(/"/g, '""')}"`
    content = '\uFEFF' + [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h as keyof typeof r])).join(','))].join('\n')
  }

  if (isTauri()) {
    void invoke<string | null>('save_text_file', {
      defaultName: `${safeName}.${format}`,
      content,
    }).catch(() => console.warn('保存导出文件失败'))
    return
  }

  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${safeName}.${format}`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function exportDatasetFull(
  dataset: CollectedDataset,
  format: 'json' | 'csv',
  remoteHostId?: string | null,
): Promise<void> {
  let items = Array.isArray(dataset.items) ? dataset.items : []
  if (dataset.count > items.length) {
    try {
      const res = remoteHostId
        ? await rpc<{ dataset: CollectedDataset | null }>('peers.dataset', { hostId: remoteHostId, id: dataset.id })
        : await rpc<{ dataset: CollectedDataset | null }>('dashboard.dataset', { id: dataset.id })
      if (res.dataset && Array.isArray(res.dataset.items)) {
        items = res.dataset.items
      }
    } catch {}
  }
  downloadDatasetFile(dataset.title, items, format)
}

export interface DeepLinkPreview {
  ticketId: string
  scheme: 'hsocial' | 'ccswitch' | 'hrouter'
  agentId: string
  name: string
  base: string
  alternateEndpoints: string[]
  keyTail: string
  keyField?: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'
  protocol?: 'anthropic' | 'openai'
  models: string | { sonnet: string; opus: string; haiku: string }
  web: string
  note: string
  icon: string
  sourceHost: string
  sourceOrigin: string
  file: string
  duplicate: { id: string; name: string; active?: boolean } | null
  existingByHost: { id: string; name: string; keyTail: string; active?: boolean } | null
  ignoredFields: string[]
}

export type DeepLinkNotice =
  | { id: number; kind: 'preview'; preview: DeepLinkPreview }
  | { id: number; kind: 'error'; message: string }

export const DEEPLINK_PREVIEW_WINDOW_EVENT = 'workbench:deeplink-preview'

export function dispatchDeepLinkPreview(preview: DeepLinkPreview, initialHostId = 'local'): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(DEEPLINK_PREVIEW_WINDOW_EVENT, { detail: { preview, initialHostId } }))
}

export function subscribeDeepLinks(handler: (notice: DeepLinkNotice) => void): () => void {
  if (!isTauri()) return () => {}
  let active = true
  let unlisten: (() => void) | null = null
  const seen = new Set<number>()
  const deliver = (notice: DeepLinkNotice) => {
    if (!active || !notice || typeof notice.id !== 'number' || seen.has(notice.id)) return
    seen.add(notice.id)
    void invoke('ack_deeplink_notice', { id: notice.id }).catch(() => {})
    handler(notice)
  }
  // Register live listener first, then drain all unacknowledged notices so cold starts and reloads never drop links.
  void listen<DeepLinkNotice>('hsocial:deeplink', (ev) => {
    if (ev.payload) deliver(ev.payload)
  })
    .then(async (fn) => {
      if (!active) {
        fn()
        return
      }
      unlisten = fn
      const queued = await invoke<DeepLinkNotice[]>('drain_pending_deeplinks').catch(() => [])
      if (!active || !Array.isArray(queued)) return
      for (const item of queued) deliver(item)
    })
    .catch(() => {})
  return () => {
    active = false
    void Promise.resolve(unlisten?.()).catch(() => {})
  }
}
