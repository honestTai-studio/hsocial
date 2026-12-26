import { downloadFile, listInbox } from '../lib/transfers'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Layers,
  Loader2,
  Maximize2,
  RefreshCw,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  BridgeError,
  copyText,
  isDesktop,
  isMacDesktop,
  type LocalPickedPreviewFile,
  pickAndReadPreviewFileNative,
  reloadAuthorizedPreviewFileNative,
  rpc,
} from '../lib/api'
import {
  classifyExtFrontend,
  extractPreviewableFilesFromText,
  attachmentTargetId,
  isAgentFileTarget,
  isPreviewableFileReference,
  MAX_CSV_COLS,
  parseCsvSheet,
  type PptxSlideData,
  type PreviewFileKind,
  type XlsxSheetData,
} from '../lib/file-preview-utils'
import { workspaceRpc } from '../lib/execution'
import { readPreview } from '../lib/preview-read'
import type { ChatArtifact } from '../lib/session-artifacts'
import { HsocialMarkdownProse } from '../views/SessionView'
import { useDesktopI18n } from '../lib/i18n'
import { PdfViewerStage } from './PdfViewerStage'

export {
  extractPreviewableFilesFromText,
  isPreviewableFileReference,
  parseCsvSheet,
  type PreviewFileKind,
  type XlsxSheetData,
}

export interface PreviewFileMeta {
  id: string
  name: string
  projectId?: string
  projectName?: string
  relPath: string
  ext: string
  kind: PreviewFileKind
  mime: string
  size: number
  updatedAt: string
  isLocalExternal?: boolean
  /** Opening it with the system could run it: only offer to locate it. */
  revealOnly?: boolean
  ambiguousCandidates?: string[]
}

interface PreviewFilePayload {
  file: PreviewFileMeta
  encoding: 'utf8' | 'base64' | 'xlsx' | 'pptx' | 'binary' | 'stream'
  /** A big file, read in pieces. */
  blob?: Blob
  text?: string
  base64?: string
  sheets?: XlsxSheetData[]
  slides?: PptxSlideData[]
  totalSlides?: number
  truncated?: boolean
}

const TABLE_PAGE_SIZE = 200

/** Files over the size of one message arrive in pieces. */
async function readInPieces(payload: PreviewFilePayload, signal: AbortSignal, onProgress: (ratio: number) => void): Promise<PreviewFilePayload> {
  const { file } = payload
  const parts: BlobPart[] = []
  for (let offset = 0; offset < file.size;) {
    const res = await rpc<{ data: string }>('files.readChunk', { target: file.id, offset, version: `${file.updatedAt}:${file.size}` }, signal)
    const bytes = base64ToUint8Array(res.data)
    if (!bytes.length) throw new Error('文件读取不完整')
    parts.push(bytes.buffer as ArrayBuffer)
    offset += bytes.length
    onProgress(offset / file.size)
  }
  const blob = new Blob(parts, { type: file.mime })
  if (file.kind !== 'pdf' && file.kind !== 'docx') return { ...payload, blob }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
  return { ...payload, encoding: 'base64', base64: url.slice(url.indexOf(',') + 1) }
}

/** An object URL for the bytes on screen, released when they change. */
function useMediaUrl(payload: PreviewFilePayload | null): string | null {
  const [url, setUrl] = useState<string | null>(null)
  const { blob, base64 } = payload ?? {}
  const kind = payload?.file.kind
  const mime = payload?.file.mime
  useEffect(() => {
    if (kind !== 'video' && kind !== 'audio' && kind !== 'image') return
    if (!blob && !base64) return
    const next = URL.createObjectURL(blob ?? new Blob([base64ToUint8Array(base64!).buffer as ArrayBuffer], { type: mime }))
    setUrl(next)
    return () => {
      URL.revokeObjectURL(next)
      setUrl(null)
    }
  }, [blob, base64, kind, mime])
  return url
}

// Module-level bounded local file cache so switching right-board tabs never loses opened local files (R2-M1)
const PERSISTENT_LOCAL_PAYLOADS = new Map<string, PreviewFilePayload>()
function cachedLocalFiles() {
  return Array.from(PERSISTENT_LOCAL_PAYLOADS.values(), (entry) => entry.file).reverse()
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function decodeBase64Utf8(b64: string): string {
  const bytes = base64ToUint8Array(b64)
  return new TextDecoder('utf-8').decode(bytes)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function excelColumnLabel(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/**
 * Native slide-by-slide PowerPoint (.pptx) preview stage with speaker notes.
 */
function PptxSlideStage({ slides, totalSlides, truncated }: { slides: PptxSlideData[]; totalSlides?: number; truncated?: boolean }) {
  const [idx, setIdx] = useState(0)
  const [showNotes, setShowNotes] = useState(false)
  const safeIdx = Math.min(idx, Math.max(0, slides.length - 1))
  const cur = slides[safeIdx]

  useEffect(() => {
    setIdx(0)
  }, [slides])

  if (!cur) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
        未检测到可展示的幻灯片文本内容
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden" style={{ background: 'var(--bg-subtle)' }}>
      {/* Slide Toolbar */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2 text-[12px]"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={safeIdx <= 0}
            onClick={() => setIdx((i) => Math.max(0, i - 1))}
            className="hs-btn-surface flex h-7 w-7 items-center justify-center disabled:opacity-35"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="tabular font-medium" style={{ color: 'var(--text-primary)' }}>
            {safeIdx + 1} / {totalSlides || slides.length}
          </span>
          <button
            type="button"
            disabled={safeIdx >= slides.length - 1}
            onClick={() => setIdx((i) => Math.min(slides.length - 1, i + 1))}
            className="hs-btn-surface flex h-7 w-7 items-center justify-center disabled:opacity-35"
          >
            <ChevronRight size={14} />
          </button>
          {truncated && (
            <span className="ml-1 text-[11px]" style={{ color: 'var(--warning)' }}>
              已截取前 {slides.length} 页
            </span>
          )}
        </div>
        {cur.notes && (
          <button
            type="button"
            onClick={() => setShowNotes((v) => !v)}
            className="hs-btn-surface h-7 px-2.5 text-[11.5px]"
          >
            {showNotes ? '隐藏备注' : '演讲者备注'}
          </button>
        )}
      </div>

      {/* 16:9 Slide Canvas */}
      <div className="flex flex-1 flex-col items-center justify-center overflow-auto p-5">
        <div
          className="flex aspect-video w-full max-w-[780px] flex-col justify-between rounded-[14px] border p-8 shadow-md"
          style={{ background: '#ffffff', borderColor: 'var(--border-default)', color: '#111827' }}
        >
          <div className="space-y-4 overflow-y-auto">
            <div className="text-[22px] font-bold tracking-tight text-neutral-900">
              {cur.title}
            </div>
            {cur.bullets.length > 0 && (
              <ul className="space-y-2.5 text-[14.5px] leading-relaxed text-neutral-700">
                {cur.bullets.map((line, i) => (
                  <li key={`${cur.index}-${i}`} className="flex items-start gap-2.5">
                    <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-neutral-900" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex items-center justify-between pt-3 text-[11px] text-neutral-400">
            <span>Slide {cur.index}</span>
            <span>{safeIdx + 1} / {slides.length}</span>
          </div>
        </div>

        {showNotes && cur.notes && (
          <div
            className="mt-3 w-full max-w-[780px] rounded-[10px] border p-3 text-[12px] leading-relaxed whitespace-pre-wrap"
            style={{ background: 'var(--bg-card)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
          >
            {cur.notes}
          </div>
        )}
      </div>

      {/* Bottom Slide Strip */}
      {slides.length > 1 && (
        <div
          className="flex shrink-0 gap-1.5 overflow-x-auto border-t px-3 py-2"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}
        >
          {slides.map((s, i) => (
            <button
              key={s.index}
              type="button"
              onClick={() => setIdx(i)}
              className="shrink-0 rounded-[7px] border px-2.5 py-1 text-[11px] font-medium transition"
              style={{
                borderColor: i === safeIdx ? 'var(--accent)' : 'var(--border-subtle)',
                background: i === safeIdx ? 'var(--accent-soft)' : 'var(--bg-surface)',
                color: i === safeIdx ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              #{s.index} {s.title.slice(0, 12)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Native Video (.mp4 / .webm / .mov) preview stage with safe Blob URL lifecycle cleanup.
 */
function VideoPreviewStage({ url, name }: { url: string | null; name: string }) {
  const { t } = useDesktopI18n()
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [url])
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-5" style={{ background: '#0b0c10' }}>
      {failed ? (
        <div className="text-[12.5px] text-white/80">{t('这个视频的编码不能在这里播放，请用右上角的系统应用打开。', 'This video format cannot play here. Open it with the system app, top right.')}</div>
      ) : url ? (
        <video key={url} src={url} controls playsInline preload="metadata" onError={() => setFailed(true)} className="max-h-full min-h-0 max-w-full rounded-[12px] bg-black" />
      ) : (
        <Loader2 size={20} className="animate-spin text-white/60" />
      )}
      <div className="shrink-0 text-[11.5px] text-white/60">{name}</div>
    </div>
  )
}

/**
 * Word (.docx) ShadowRoot Stage powered by `docx-preview`.
 */
function WordDocxStage({ base64, zoom }: { base64: string; zoom: number }) {
  const outerRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [loading, setLoading] = useState(true)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [fitScale, setFitScale] = useState(1)

  useEffect(() => {
    const outer = outerRef.current
    if (!outer) return
    let timer: number | undefined
    const updateFit = () => {
      const w = outer.clientWidth
      if (w > 0) {
        setFitScale(Math.min(1, Math.max(0.42, (w - 32) / 820)))
      }
    }
    updateFit()
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(updateFit, 100)
    })
    ro.observe(outer)
    return () => {
      window.clearTimeout(timer)
      ro.disconnect()
    }
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let cancelled = false
    setLoading(true)
    setErrMsg(null)

    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    shadow.innerHTML = ''
    const styleEl = document.createElement('style')
    styleEl.textContent = `
      :host { display: block; color: #111827; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
      .docx-wrapper { background: transparent !important; padding: 12px 0 !important; display: flex; flex-direction: column; align-items: center; gap: 16px; }
      .docx-wrapper > section.docx { background: #ffffff !important; box-shadow: 0 2px 14px rgba(0, 0, 0, 0.10) !important; border-radius: 4px; }
    `
    shadow.appendChild(styleEl)
    const bodyMount = document.createElement('div')
    const styleMount = document.createElement('div')
    shadow.appendChild(styleMount)
    shadow.appendChild(bodyMount)

    void (async () => {
      try {
        const docx = await import('docx-preview')
        if (cancelled) return
        const bytes = base64ToUint8Array(base64)
        await docx.renderAsync(bytes.buffer, bodyMount, styleMount, {
          className: 'docx',
          breakPages: true,
          ignoreLastRenderedPageBreak: false,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          renderAltChunks: false,
          useBase64URL: true,
          ignoreFonts: true,
        })
        if (!cancelled) setLoading(false)
      } catch (err) {
        if (!cancelled) {
          setErrMsg(err instanceof Error ? err.message : 'Word 文档解析失败')
          setLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [base64])

  const effectiveZoom = Number((fitScale * zoom).toFixed(3))

  return (
    <div ref={outerRef} className="relative h-full w-full overflow-auto px-3 py-3" style={{ background: 'var(--bg-subtle)' }}>
      {loading && (
        <div className="flex items-center justify-center gap-2 py-16 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
          <Loader2 size={15} className="animate-spin" />
          <span>正在渲染 Word 文档页面…</span>
        </div>
      )}
      {errMsg && (
        <div
          className="mx-auto max-w-md rounded-lg border p-4 text-center text-[12.5px]"
          style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
        >
          {errMsg}
        </div>
      )}
      <div style={{ zoom: effectiveZoom }}>
        <div ref={hostRef} data-quotable-shadow="1" />
      </div>
    </div>
  )
}

/**
 * Spreadsheet Grid Stage for `.xlsx` and `.csv` files.
 * Preserves sparse Excel row numbers (`<row r="N">`), keeps sheet tabs accessible even on empty sheets,
 * and paginates DOM rows (`200` rows/page) so wide workbooks render instantaneously.
 */
function SpreadsheetStage({
  sheets,
  workbookTruncated = false,
}: {
  sheets: XlsxSheetData[]
  workbookTruncated?: boolean
}) {
  const [sheetIdx, setSheetIdx] = useState(0)
  const [filterText, setFilterText] = useState('')
  const [pageIdx, setPageIdx] = useState(0)

  useEffect(() => {
    setSheetIdx(0)
    setPageIdx(0)
  }, [sheets])

  useEffect(() => {
    setPageIdx(0)
  }, [sheetIdx, filterText])

  const activeSheet = sheets[sheetIdx] ?? sheets[0] ?? null

  const indexedEntries = useMemo(() => {
    if (!activeSheet) return []
    return activeSheet.rows.map((row, idx) => ({
      row,
      rowNumber: activeSheet.rowNumbers?.[idx] ?? idx + 1,
      isHeaderRow: idx === 0,
    }))
  }, [activeSheet])

  const filteredEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return indexedEntries
    return indexedEntries.filter(
      (entry) => entry.isHeaderRow || entry.row.some((c) => String(c).toLowerCase().includes(q)),
    )
  }, [indexedEntries, filterText])

  if (sheets.length === 0 || !activeSheet) {
    return (
      <div className="flex h-full items-center justify-center text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
        工作簿中暂无工作表数据
      </div>
    )
  }

  const colCount = Math.min(
    MAX_CSV_COLS,
    Math.max(1, activeSheet.totalCols || activeSheet.rows[0]?.length || 1),
  )
  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / TABLE_PAGE_SIZE))
  const clampedPage = Math.min(pageIdx, totalPages - 1)
  const pageSlice = filteredEntries.slice(
    clampedPage * TABLE_PAGE_SIZE,
    (clampedPage + 1) * TABLE_PAGE_SIZE,
  )
  const isTruncated = Boolean(workbookTruncated || activeSheet.truncated)

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Sheet Switcher + Filter + Truncation Notice (ALWAYS visible even if current sheet has 0 rows) */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)' }}
      >
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {sheets.map((sh, i) => (
            <button
              key={`${sh.name}-${i}`}
              type="button"
              onClick={() => setSheetIdx(i)}
              className="shrink-0 rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition"
              style={{
                background: i === sheetIdx ? 'var(--fill-ink)' : 'var(--bg-surface)',
                color: i === sheetIdx ? 'var(--on-fill)' : 'var(--text-secondary)',
              }}
            >
              {sh.name} ({sh.totalRows})
            </button>
          ))}
          {isTruncated && (
            <span
              className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
              style={{ background: 'var(--warning-tint)', color: 'var(--warning)' }}
              title="为保证流畅度，右侧栏内联预览最多加载前 1500 行 × 48 列（最多 12 张工作表），完整数据请点右上角「外部打开」"
            >
              <AlertTriangle size={10.5} />
              <span>预览已截断</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {totalPages > 1 && (
            <div className="flex items-center gap-0.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              <button
                type="button"
                disabled={clampedPage === 0}
                onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                className="hs-icon-btn !h-6 !w-6 disabled:opacity-35"
                title="上一页"
              >
                <ChevronLeft size={12} />
              </button>
              <span className="tabular px-1">
                {clampedPage + 1}/{totalPages}
              </span>
              <button
                type="button"
                disabled={clampedPage >= totalPages - 1}
                onClick={() => setPageIdx((p) => Math.min(totalPages - 1, p + 1))}
                className="hs-icon-btn !h-6 !w-6 disabled:opacity-35"
                title="下一页"
              >
                <ChevronRight size={12} />
              </button>
            </div>
          )}
          <input
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="筛选单元格…"
            className="paper-input h-6.5 w-32 px-2 text-[11.5px]"
          />
        </div>
      </div>

      {activeSheet.rows.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
          当前工作表「{activeSheet.name}」暂无单元格数据
          {sheets.length > 1 ? '，可点击上方标签切换其他工作表' : ''}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead className="sticky top-0 z-10" style={{ background: 'var(--bg-card-soft)' }}>
              <tr>
                <th
                  className="w-11 border-r border-b px-2 py-1 text-center text-[10.5px] font-medium"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
                >
                  行号
                </th>
                {Array.from({ length: colCount }).map((_, cIdx) => (
                  <th
                    key={cIdx}
                    className="border-r border-b px-2.5 py-1 text-[10.5px] font-semibold"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                  >
                    {excelColumnLabel(cIdx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageSlice.map((entry) => (
                <tr
                  key={entry.rowNumber}
                  className={entry.isHeaderRow ? 'font-semibold' : 'hover:bg-[var(--bg-hover)]'}
                  style={entry.isHeaderRow ? { background: 'var(--bg-subtle)' } : undefined}
                >
                  <td
                    className="tabular border-r border-b px-2 py-1 text-center text-[10.5px]"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
                  >
                    {entry.rowNumber}
                  </td>
                  {Array.from({ length: colCount }).map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className="max-w-[260px] truncate border-r border-b px-2.5 py-1"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                      title={entry.row[cIdx] || ''}
                    >
                      {entry.row[cIdx] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** An artifact of the conversation on the left, with the target the preview reads it from. */
export type PanelArtifact = ChatArtifact
const NO_ARTIFACTS: PanelArtifact[] = []

interface FilePreviewPaneProps {
  previewTarget: string | null
  /** On screen. A hidden pane keeps its document but reads nothing. */
  active?: boolean
  /** Only this project's exports are listed; null lists the default workspace. */
  projectId?: string | null
  artifacts?: PanelArtifact[]
  remoteHostId?: string | null
  remoteHostLabel?: string | null
  onSelectPreviewTarget: (target: string) => void
  /** In a chat dialog, replace the nested fullscreen control with an always-available exit. */
  onClosePreview?: () => void
  /** Opens a file mentioned inside a rendered document. */
  onOpenReference?: (target: string) => void
  onToast?: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}

export const FilePreviewPane = memo(function FilePreviewPane({
  previewTarget: requestedTarget,
  active: paneActive = true,
  projectId = null,
  artifacts = NO_ARTIFACTS,
  remoteHostId = null,
  remoteHostLabel = null,
  onSelectPreviewTarget,
  onClosePreview,
  onOpenReference = onSelectPreviewTarget,
  onToast,
}: FilePreviewPaneProps) {
  const { t } = useDesktopI18n()
  // A file picked while the pane is hidden loads once it is shown.
  const shownTargetRef = useRef<string | null>(null)
  if (paneActive) shownTargetRef.current = requestedTarget
  const previewTarget = shownTargetRef.current
  const isRemoteFile = Boolean(remoteHostId)
  const remoteLabel = remoteHostLabel || '远端设备'
  const [files, setFiles] = useState<PreviewFileMeta[]>([])
  const [localFiles, setLocalFiles] = useState<PreviewFileMeta[]>(cachedLocalFiles)
  const [selectedMeta, setSelectedMeta] = useState<PreviewFileMeta | null>(null)
  const [payload, setPayload] = useState<PreviewFilePayload | null>(null)
  const [ambiguousCandidates, setAmbiguousCandidates] = useState<string[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const mediaUrl = useMediaUrl(payload)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>('rendered')
  const [zoom, setZoom] = useState(1)
  const [iframeNonce, setIframeNonce] = useState(0)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [pdfPages, setPdfPages] = useState<number | null>(null)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const fileMenuRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<HTMLIFrameElement | null>(null)

  // Keyboard events in the sandbox do not bubble to the containing dialog.
  useEffect(() => {
    if (!onClosePreview && !fullscreen) return
    const escapeFrame = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow || event.data?.type !== 'hsocial-preview-escape') return
      if (onClosePreview) onClosePreview()
      else setFullscreen(false)
    }
    window.addEventListener('message', escapeFrame)
    return () => window.removeEventListener('message', escapeFrame)
  }, [onClosePreview, fullscreen])

  useEffect(() => {
    if (!fileMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (fileMenuRef.current && !fileMenuRef.current.contains(e.target as Node)) setFileMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFileMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [fileMenuOpen])

  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [fullscreen])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      localOpAbortRef.current?.abort()
    }
  }, [])

  const filesRef = useRef<PreviewFileMeta[]>([])
  filesRef.current = files
  const loadSeqRef = useRef(0)
  const listSeqRef = useRef(0)
  const forceNextReadRef = useRef(false)
  const localOpAbortRef = useRef<AbortController | null>(null)
  const previewTargetRef = useRef<string | null>(previewTarget)
  previewTargetRef.current = previewTarget

  const notifyError = useCallback(
    (title: string, err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err)
      if (onToast) {
        onToast('error', title, detail)
      } else {
        setErrorMsg(`${title}：${detail}`)
      }
    },
    [onToast],
  )

  const refreshFileList = useCallback(async (signal?: AbortSignal, forceRefresh = false) => {
    const seq = ++listSeqRef.current
    try {
      const res = remoteHostId
        ? await rpc<{ files: PreviewFileMeta[] }>('peers.files', { hostId: remoteHostId, projectId, forceRefresh }, signal)
        : await rpc<{ files: PreviewFileMeta[] }>('files.list', { projectId, forceRefresh }, signal)
      if (!mountedRef.current || signal?.aborted || seq !== listSeqRef.current) return []
      // An older paired device ignores projectId and lists every shared project.
      const list = (res.files ?? []).filter((f) => (f.projectId ?? null) === projectId)
      // Polling an unchanged folder must not re-render an open document.
      setFiles((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list))
      return list
    } catch {
      return []
    }
  }, [remoteHostId, projectId])

  // Lists the folder only. What is shown is the conversation's choice, never the newest file around.
  useEffect(() => setFiles([]), [refreshFileList])
  useEffect(() => {
    if (!paneActive) return
    const controller = new AbortController()
    void refreshFileList(controller.signal, false)
    return () => controller.abort()
  }, [paneActive, refreshFileList])

  // Unified target loader (handles both workspace files and `local:<path>` picked files with AbortController + seq)
  useLayoutEffect(() => {
    localOpAbortRef.current?.abort()
    localOpAbortRef.current = null
    const seq = ++loadSeqRef.current
    if (!previewTarget) {
      setSelectedMeta(null)
      setPayload(null)
      setAmbiguousCandidates(null)
      setErrorMsg(null)
      setPdfPages(null)
      setLoading(false)
      return
    }
    const controller = new AbortController()

    if (previewTarget.startsWith('local:')) {
      const cached = PERSISTENT_LOCAL_PAYLOADS.get(previewTarget)
      setPdfPages(null)
      setAmbiguousCandidates(null)
      if (cached) {
        PERSISTENT_LOCAL_PAYLOADS.delete(previewTarget)
        PERSISTENT_LOCAL_PAYLOADS.set(previewTarget, cached)
        setSelectedMeta(cached.file)
        setPayload(cached)
        setErrorMsg(null)
        setViewMode('rendered')
        setZoom(1)
      } else {
        setSelectedMeta(null)
        setPayload(null)
        setErrorMsg('本地预览缓存未命中，请重新点击「打开本地文档…」选择该文件')
      }
      setLoading(false)
      return () => controller.abort()
    }

    const forceRefresh = forceNextReadRef.current
    forceNextReadRef.current = false
    if (forceRefresh) void refreshFileList(controller.signal, true)
    const preMatched = filesRef.current.find((f) => f.id === previewTarget || f.relPath === previewTarget) ?? null
    setSelectedMeta(preMatched)
    setPayload(null)
    setPdfPages(null)
    setErrorMsg(null)
    setAmbiguousCandidates(null)
    setProgress(null)
    setLoading(true)

    void (async () => {
      try {
        const first = await readPreview<PreviewFilePayload>(previewTarget, remoteHostId || 'local', controller.signal, forceRefresh)
        if (!mountedRef.current || controller.signal.aborted || seq !== loadSeqRef.current) return
        if (first.encoding === 'stream') setSelectedMeta(first.file)
        const data = first.encoding === 'stream'
          ? await readInPieces(first, controller.signal, (ratio) => { if (seq === loadSeqRef.current) setProgress(ratio) })
          : first
        if (!mountedRef.current || controller.signal.aborted || seq !== loadSeqRef.current) return
        setSelectedMeta(data.file)
        setPayload(data)
        setAmbiguousCandidates(data.file.ambiguousCandidates ?? null)
        setViewMode('rendered')
        setZoom(1)
        setLoading(false)
        if (!preMatched && !forceRefresh) {
          void refreshFileList(undefined, forceRefresh)
        }
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted || seq !== loadSeqRef.current) return
        const detailObj =
          err instanceof BridgeError && err.detail && typeof err.detail === 'object'
            ? (err.detail as { file?: PreviewFileMeta; candidates?: string[] })
            : null
        if (detailObj?.file) {
          setSelectedMeta(detailObj.file)
          setAmbiguousCandidates(detailObj.file.ambiguousCandidates ?? null)
        }
        if (Array.isArray(detailObj?.candidates) && detailObj.candidates.length > 1) {
          setAmbiguousCandidates(detailObj.candidates)
        }
        setPayload(null)
        setErrorMsg(err instanceof Error ? err.message : String(err))
        setLoading(false)
      }
    })()

    return () => {
      controller.abort()
    }
  }, [previewTarget, reloadNonce, refreshFileList])

  // Poll only while the preview is visible, and only what is on screen: the open file, or the
  // folder when it is being browsed. A new publish is picked up at once.
  const revision = `${paneActive}:${fileMenuOpen}:${artifacts.find((a) => a.target === previewTarget)?.updatedAt ?? 0}`
  const checkedRevisionRef = useRef(revision)
  useEffect(() => {
    if (!paneActive) return
    const controller = new AbortController()
    let timer: number
    const check = async () => {
      if (!document.hidden && !loading && !localOpAbortRef.current) {
        const exported = Boolean(previewTarget && !isAgentFileTarget(previewTarget) && !attachmentTargetId(previewTarget) && !previewTarget.startsWith('local:'))
        const list = !previewTarget || fileMenuOpen || exported ? await refreshFileList(controller.signal) : []
        if (controller.signal.aborted) return
        if (!localOpAbortRef.current) {
          if (previewTarget && isAgentFileTarget(previewTarget) && payload) {
            const { id, updatedAt, size } = payload.file
            const next = await workspaceRpc<PreviewFilePayload & { unchanged?: boolean }>(remoteHostId || 'local', 'files.readAgent', {
              target: isAgentFileTarget(id) ? id : previewTarget, known: `${updatedAt}:${size}`, stream: !remoteHostId,
            }).catch(() => null)
            if (controller.signal.aborted) return
            if (next?.encoding === 'stream') setReloadNonce((value) => value + 1)
            else if (next?.file) setPayload({ ...next, file: { ...next.file, ambiguousCandidates: payload.file.ambiguousCandidates } })
          } else if (exported && payload) {
            const next = list.find((file) => file.id === payload.file.id)
            if (next && (next.updatedAt !== payload.file.updatedAt || next.size !== payload.file.size)) {
              onSelectPreviewTarget(next.id)
              setReloadNonce((value) => value + 1)
            }
          }
        }
      }
      timer = window.setTimeout(check, 3000)
    }
    const changed = checkedRevisionRef.current !== revision
    checkedRevisionRef.current = revision
    timer = window.setTimeout(check, changed ? 0 : 3000)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [paneActive, revision, fileMenuOpen, remoteHostId, loading, payload, previewTarget, refreshFileList, onSelectPreviewTarget])

  async function ingestLocalPickedFile(
    picked: LocalPickedPreviewFile,
    opSeq: number,
    controller: AbortController,
  ) {
    const cls = classifyExtFrontend(picked.ext)
    const localId = `local:${picked.path}`
    const meta: PreviewFileMeta = {
      id: localId,
      name: picked.name,
      relPath: picked.path,
      ext: picked.ext,
      kind: cls.kind,
      mime: cls.mime,
      size: picked.size,
      updatedAt: new Date().toISOString(),
      isLocalExternal: true,
    }

    let builtPayload: PreviewFilePayload
    if (cls.kind === 'xlsx') {
      const parsed = await rpc<{ sheets: XlsxSheetData[]; truncated?: boolean }>(
        'files.parseXlsxBase64',
        { base64: picked.base64 },
        controller.signal,
      )
      if (!mountedRef.current || controller.signal.aborted || opSeq !== loadSeqRef.current) return
      builtPayload = {
        file: meta,
        encoding: 'xlsx',
        sheets: parsed.sheets,
        truncated: parsed.truncated,
      }
    } else if (cls.kind === 'pptx') {
      const parsed = await rpc<{ slides: PptxSlideData[]; totalSlides?: number; truncated?: boolean }>(
        'files.parsePptxBase64',
        { base64: picked.base64 },
        controller.signal,
      )
      if (!mountedRef.current || controller.signal.aborted || opSeq !== loadSeqRef.current) return
      builtPayload = {
        file: meta,
        encoding: 'pptx',
        slides: parsed.slides,
        totalSlides: parsed.totalSlides,
        truncated: parsed.truncated,
      }
    } else if (cls.kind === 'docx' || cls.kind === 'pdf' || cls.kind === 'image' || cls.kind === 'video') {
      builtPayload = { file: meta, encoding: 'base64', base64: picked.base64 }
    } else {
      builtPayload = { file: meta, encoding: 'utf8', text: decodeBase64Utf8(picked.base64) }
    }

    if (!mountedRef.current || controller.signal.aborted || opSeq !== loadSeqRef.current) return

    // Maintain one insertion-ordered cache bounded by BOTH count (<= 8) and total payload bytes (<= 28 MiB).
    PERSISTENT_LOCAL_PAYLOADS.delete(localId)
    PERSISTENT_LOCAL_PAYLOADS.set(localId, builtPayload)
    const payloadByteWeight = (p: PreviewFilePayload) =>
      (p.base64?.length ?? 0) + (p.text?.length ?? 0) + (p.file?.size ?? 0)
    const MAX_CACHE_BYTES = 28 * 1024 * 1024
    let totalBytes = 0
    for (const p of PERSISTENT_LOCAL_PAYLOADS.values()) totalBytes += payloadByteWeight(p)
    while (PERSISTENT_LOCAL_PAYLOADS.size > 8 || (PERSISTENT_LOCAL_PAYLOADS.size > 1 && totalBytes > MAX_CACHE_BYTES)) {
      const oldestKey = PERSISTENT_LOCAL_PAYLOADS.keys().next().value
      if (!oldestKey) break
      const oldestVal = PERSISTENT_LOCAL_PAYLOADS.get(oldestKey)
      PERSISTENT_LOCAL_PAYLOADS.delete(oldestKey)
      if (oldestVal) totalBytes -= payloadByteWeight(oldestVal)
    }
    setLocalFiles(cachedLocalFiles())

    if (previewTargetRef.current === localId) {
      if (meta.kind !== 'pdf' || builtPayload.base64 !== payload?.base64) setPdfPages(null)
      setSelectedMeta(meta)
      setPayload(builtPayload)
      setErrorMsg(null)
      setLoading(false)
      setIframeNonce((n) => n + 1)
    } else {
      onSelectPreviewTarget(localId)
    }
  }

  async function loadLocalDocument(reloadPath?: string) {
    // Claim the picker before awaiting native UI. Cancellation leaves the existing workspace read intact.
    localOpAbortRef.current?.abort()
    const controller = new AbortController()
    localOpAbortRef.current = controller
    const stillCurrent = () => mountedRef.current && !controller.signal.aborted
    try {
      const picked = reloadPath
        ? await reloadAuthorizedPreviewFileNative(reloadPath)
        : await pickAndReadPreviewFileNative()
      if (!stillCurrent() || !picked) return
      await ingestLocalPickedFile(picked, loadSeqRef.current, controller)
    } catch (err) {
      if (stillCurrent() && !(err instanceof BridgeError && err.code === 'CANCELLED')) {
        notifyError(reloadPath ? '重新读取本地文档失败' : '读取本地文档失败', err)
      }
    } finally {
      if (stillCurrent()) localOpAbortRef.current = null
    }
  }

  async function handleReloadCurrentDocument() {
    if (toolbarFile?.isLocalExternal) {
      return loadLocalDocument(toolbarFile.relPath)
    }
    forceNextReadRef.current = true
    setReloadNonce((n) => n + 1)
    setIframeNonce((n) => n + 1)
  }

  async function handleOpenInOs(targetFile: PreviewFileMeta, reveal = false) {
    if (isRemoteFile) return
    try {
      await rpc(reveal ? 'files.reveal' : 'files.openExternal', {
        target: targetFile.id || targetFile.relPath,
      })
      onToast?.(
        'info',
        reveal ? '已请求系统在文件夹中定位文档' : '已请求系统默认应用打开文档',
        targetFile.name,
      )
    } catch (err) {
      notifyError(reveal ? '定位文件失败' : '调用系统默认应用打开失败', err)
    }
  }

  async function handleDownloadRemoteCopy(file: PreviewFileMeta) {
    if (!remoteHostId) return
    try {
      await downloadFile(remoteHostId, file, file.relPath)
      onToast?.('success', '已校验原文件并开始保存', file.name)
    } catch (err) { notifyError('无法获取原文件', err) }
  }

  async function handleSaveAttachment() {
    const id = attachmentTargetId(previewTarget)
    const host = remoteHostId || 'local'
    try {
      const file = (await listInbox(host)).files.find((f) => f.id === id)
      if (!file) throw new Error(t('文件已从收件箱移除', 'The file was removed from the inbox'))
      await downloadFile(host, file)
    } catch (err) { notifyError(t('无法保存附件', 'Could not save attachment'), err) }
  }

  const isAttachment = Boolean(attachmentTargetId(previewTarget))
  const toolbarFile = payload?.file ?? selectedMeta
  const activeFile = payload?.file ?? null
  const supportsSourceToggle =
    Boolean(payload && activeFile && ['html', 'markdown', 'json', 'csv', 'svg'].includes(activeFile.kind))

  const htmlSrcDoc = useMemo(() => {
    if (!payload || payload.file.kind !== 'html' || !payload.text) return ''
    const raw = payload.text
    const selectionBridge = `<script>(function(){function send(){try{var s=window.getSelection();var t=s&&!s.isCollapsed?String(s.toString()||'').trim():'';if(t.length<2){window.parent.postMessage({type:'hsocial-preview-selection',text:''},'*');return;}var r=s.getRangeAt(0).getBoundingClientRect();window.parent.postMessage({type:'hsocial-preview-selection',text:t.slice(0,4000),rect:{top:r.top,left:r.left,width:r.width,height:r.height}},'*');}catch(e){}}document.addEventListener('mouseup',function(){setTimeout(send,0);});document.addEventListener('keyup',function(e){if(e.shiftKey)setTimeout(send,0);});})();</script>`
    const escapeBridge = `<script>window.addEventListener('keydown',function(e){if(e.key==='Escape'&&!e.defaultPrevented)window.parent.postMessage({type:'hsocial-preview-escape'},'*')})</script>`
    const withBase = /<head[\s>]/i.test(raw)
      ? raw.replace(/<head(\s[^>]*)?>/i, (m) => `${m}<base target="_blank">`)
      : `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"></head><body>${raw}</body></html>`
    return /<\/body>/i.test(withBase)
      ? withBase.replace(/<\/body>/i, `${selectionBridge}${escapeBridge}</body>`)
      : `${withBase}${selectionBridge}${escapeBridge}`
  }, [payload])

  const csvSheets = useMemo<XlsxSheetData[]>(() => {
    if (!payload || payload.file.kind !== 'csv' || !payload.text) return []
    const delim = payload.file.ext === '.tsv' ? '\t' : ','
    return [parseCsvSheet(payload.file.name, payload.text, delim)]
  }, [payload])

  const prettyJsonText = useMemo(() => {
    if (!payload || payload.file.kind !== 'json') return ''
    const raw = payload.text || ''
    try {
      return JSON.stringify(JSON.parse(raw), null, 2)
    } catch {
      return raw
    }
  }, [payload])

  const combinedStripFiles = useMemo(() => {
    // An artifact of this conversation has its own row above; the folder listing would repeat it.
    const own = new Set(artifacts.map((a) => (a.projectId ? `project-exports/${a.projectId}/${a.relPath.replace(/^exports\//, '')}` : `workspace/${a.relPath}`)))
    const rest = files.filter((f) => !own.has(f.relPath))
    return isRemoteFile ? rest : [...localFiles, ...rest]
  }, [isRemoteFile, localFiles, files, artifacts])
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    for (const file of combinedStripFiles) {
      if (seen.has(file.name)) duplicates.add(file.name)
      seen.add(file.name)
    }
    return duplicates
  }, [combinedStripFiles])

  const renderStageBody = () => {
    if (loading) {
      return (
        <div className="flex h-full items-center justify-center gap-2 text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
          <Loader2 size={15} className="animate-spin" />
          <span className="tabular">{progress === null ? t('正在加载…', 'Loading…') : t(`正在加载 ${Math.round(progress * 100)}%`, `Loading ${Math.round(progress * 100)}%`)}</span>
        </div>
      )
    }
    if (errorMsg) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <div
            className="max-w-md rounded-xl border px-4 py-3 text-[12.5px]"
            style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
          >
            {errorMsg}
          </div>
          {isAttachment && (
            <button
              type="button"
              onClick={() => void handleSaveAttachment()}
              className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
            >
              <Download size={13} />
              <span>{t('保存附件', 'Save attachment')}</span>
            </button>
          )}
          {toolbarFile && !toolbarFile.isLocalExternal && (
            <div className="flex items-center gap-2">
              {isRemoteFile ? (
                <button
                  type="button"
                  onClick={() => void handleReloadCurrentDocument()}
                  className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
                >
                  <RefreshCw size={13} />
                  <span>重新加载远端文档</span>
                </button>
              ) : (
                <>
                  {!toolbarFile.revealOnly && <button
                    type="button"
                    onClick={() => void handleOpenInOs(toolbarFile, false)}
                    className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
                  >
                    <ExternalLink size={13} />
                    <span>使用系统默认应用打开</span>
                  </button>}
                  <button
                    type="button"
                    onClick={() => void handleOpenInOs(toolbarFile, true)}
                    className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]"
                  >
                    <FolderOpen size={13} />
                    <span>定位文件</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )
    }
    if (!payload || !activeFile) {
      return (
        <div className="flex h-full flex-col items-center justify-center px-6 text-center">
          <div className="hs-empty-tile mb-3">
            <FileText size={19} />
          </div>
          <div className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
            {t('这个对话还没有 Artifact', 'No artifacts in this conversation yet')}
          </div>
          <p className="mt-1 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            {t('让 Agent 做网页、设计稿、报告或图表，完成后会自动显示在这里。', 'Ask the agent for a page, design, report or chart. It shows up here when it is ready.')}
          </p>
          {files.length > 0 && (
            <div className="mt-4 w-full max-w-[300px] text-left">
              <div className="px-2 pb-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                {projectId ? t('项目 exports/ 中的文件', 'Files in the project\u2019s exports/') : t('工作区中的文件', 'Files in the workspace')}
              </div>
              {files.slice(0, 5).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => onSelectPreviewTarget(f.relPath)}
                  title={f.relPath}
                  className="flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <FileText size={12.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                  <span className="min-w-0 flex-1 truncate text-left">{f.name}</span>
                </button>
              ))}
            </div>
          )}
          {isRemoteFile ? (
            <button
              type="button"
              onClick={() => void refreshFileList(undefined, true)}
              className="hs-btn-surface mt-3 flex h-8 items-center gap-1.5 px-3 text-[12px]"
            >
              <RefreshCw size={13} />
              <span>刷新远端文档列表</span>
            </button>
          ) : isDesktop() ? (
            <button
              type="button"
              onClick={() => void loadLocalDocument()}
              className="hs-btn-surface mt-3 flex h-8 items-center gap-1.5 px-3 text-[12px]"
            >
              <Upload size={13} />
              <span>打开本地 HTML / Word / PDF / Excel 文档</span>
            </button>
          ) : null}
        </div>
      )
    }
    if (viewMode === 'source') {
      return (
        <pre
          className="font-mono-code h-full w-full overflow-auto whitespace-pre-wrap p-3.5 text-[11.5px] leading-relaxed"
          style={{ background: 'var(--bg-code-block)', color: 'var(--text-primary)' }}
        >
          {payload.text ?? ''}
        </pre>
      )
    }
    if (activeFile.kind === 'html') {
      return (
        <div className="h-full w-full overflow-auto bg-white">
          <iframe
            ref={frameRef}
            key={`${activeFile.id}-${iframeNonce}`}
            title={activeFile.name}
            data-quotable-iframe="1"
            data-quotable-zoom={String(zoom)}
            sandbox="allow-scripts allow-forms allow-popups allow-downloads"
            srcDoc={htmlSrcDoc}
            className="block h-full w-full border-0"
            style={
              zoom === 1
                ? undefined
                : {
                    width: `${100 / zoom}%`,
                    height: `${100 / zoom}%`,
                    transform: `scale(${zoom})`,
                    transformOrigin: '0 0',
                  }
            }
          />
        </div>
      )
    }
    if (activeFile.kind === 'docx' && payload.base64) return <WordDocxStage base64={payload.base64} zoom={zoom} />
    if (activeFile.kind === 'pptx' && payload.slides) {
      return <PptxSlideStage slides={payload.slides} totalSlides={payload.totalSlides} truncated={payload.truncated} />
    }
    if (activeFile.kind === 'video') {
      return <VideoPreviewStage url={mediaUrl} name={activeFile.name} />
    }
    if (activeFile.kind === 'audio') {
      return (
        <div className="flex h-full items-center justify-center p-6">
          <audio controls src={mediaUrl ?? undefined} className="w-full max-w-[520px]" />
        </div>
      )
    }
    if (activeFile.kind === 'binary') {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
          <span>{t('这种格式不能在这里显示', 'This format can\'t be shown here')}</span>
          {!isRemoteFile && (
            <div className="flex items-center gap-2">
              {!activeFile.revealOnly && (
                <button type="button" onClick={() => void handleOpenInOs(activeFile, false)} className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]">
                  <ExternalLink size={13} />
                  <span>{t('用系统应用打开', 'Open with system app')}</span>
                </button>
              )}
              <button type="button" onClick={() => void handleOpenInOs(activeFile, true)} className="hs-btn-surface flex h-8 items-center gap-1.5 px-3 text-[12px]">
                <FolderOpen size={13} />
                <span>{t('在文件夹中显示', 'Show in folder')}</span>
              </button>
            </div>
          )}
        </div>
      )
    }
    if (activeFile.kind === 'pdf' && payload.base64) {
      return (
        <PdfViewerStage
          base64={payload.base64}
          cacheKey={`${activeFile.id}:${iframeNonce}`}
          zoom={zoom}
          onZoomChange={setZoom}
          onPageState={(st) => setPdfPages(st.total)}
        />
      )
    }
    if (activeFile.kind === 'xlsx' && payload.sheets) {
      return <SpreadsheetStage sheets={payload.sheets} workbookTruncated={payload.truncated} />
    }
    if (activeFile.kind === 'csv') return <SpreadsheetStage sheets={csvSheets} />
    if (activeFile.kind === 'markdown') {
      return (
        <div className="h-full w-full overflow-auto p-4" style={{ background: 'var(--bg-app)' }}>
          <HsocialMarkdownProse
            text={payload.text || ''}
            onPreviewFile={onOpenReference}
            onCopy={onToast ? (txt) => void copyText(txt, '已复制代码块内容', onToast) : undefined}
          />
        </div>
      )
    }
    if (activeFile.kind === 'image') {
      return (
        <div className="flex h-full w-full items-center justify-center overflow-auto p-4" style={{ background: 'var(--bg-subtle)' }}>
          <img
            src={mediaUrl ?? undefined}
            alt={activeFile.name}
            style={{ transform: `scale(${zoom})`, transformOrigin: 'center center' }}
            className="max-h-full max-w-full rounded-lg object-contain shadow-md transition-transform"
          />
        </div>
      )
    }
    if (activeFile.kind === 'svg' && payload.text) {
      return (
        <div className="flex h-full w-full items-center justify-center overflow-auto p-4" style={{ background: 'var(--bg-subtle)' }}>
          <img
            src={`data:image/svg+xml;utf8,${encodeURIComponent(payload.text)}`}
            alt={activeFile.name}
            style={{ transform: `scale(${zoom})`, transformOrigin: 'center center' }}
            className="max-h-full max-w-full object-contain transition-transform"
          />
        </div>
      )
    }
    return (
      <pre
        className="font-mono-code h-full w-full overflow-auto whitespace-pre-wrap p-4 text-[12px] leading-relaxed"
        style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}
      >
        {activeFile.kind === 'json' ? prettyJsonText : payload.text || ''}
      </pre>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Compact Single-Row Preview Action Bar (38px — never wraps or steals vertical space) */}
      <div
        className="flex min-h-[38px] shrink-0 flex-wrap items-center justify-between gap-1.5 border-b px-2.5 py-1"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card-soft)', paddingLeft: onClosePreview && isMacDesktop() ? 76 : undefined }}
      >
        {/* Left: Compact File Switcher Dropdown */}
        <div ref={fileMenuRef} className="relative min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setFileMenuOpen((v) => !v)}
            aria-expanded={fileMenuOpen}
            title={toolbarFile ? `${toolbarFile.relPath} (${formatBytes(toolbarFile.size)})` : '选择预览文档'}
            className="flex h-[26px] max-w-full items-center gap-1.5 rounded-[7px] border px-2 text-[11.5px] font-medium transition hover:border-[var(--border-strong)]"
            style={{
              background: 'var(--bg-surface)',
              borderColor: fileMenuOpen ? 'var(--border-strong)' : 'var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            {toolbarFile ? (
              <>
                <span
                  className="font-mono-code shrink-0 rounded px-1 py-0.2 text-[9.5px] font-bold uppercase"
                  style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                >
                  {toolbarFile.ext.replace('.', '') || toolbarFile.kind}
                </span>
                <span className="min-w-0 truncate">{artifacts.find((a) => a.target === previewTarget)?.title ?? toolbarFile.name}</span>
                <span className="tabular hidden shrink-0 text-[10.5px] sm:inline" style={{ color: 'var(--text-tertiary)' }}>
                  · {formatBytes(toolbarFile.size)}
                  {pdfPages !== null ? ` · ${pdfPages}p` : ''}
                </span>
              </>
            ) : (
              <span className="truncate" style={{ color: 'var(--text-tertiary)' }}>
                {combinedStripFiles.length > 0 ? `选择文档 (${combinedStripFiles.length})` : '暂无预览文档'}
              </span>
            )}
            <ChevronDown size={11.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
          </button>

          {fileMenuOpen && (
            <div className="ks-picker-popover absolute top-[calc(100%+5px)] left-0 z-50 max-h-[320px] w-[min(300px,84vw)] overflow-auto p-1.5">
              {artifacts.length > 0 && (
                <div className="mb-1 border-b pb-1" style={{ borderColor: 'var(--border-subtle)' }}>
                  <div className="px-2 py-1 text-[10.5px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                    {t('本对话的 Artifact', 'Artifacts in this conversation')} ({artifacts.length})
                  </div>
                  {artifacts.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      title={a.relPath}
                      onClick={() => {
                        onSelectPreviewTarget(a.target)
                        setFileMenuOpen(false)
                      }}
                      className="flex w-full items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                      style={{ background: a.target === previewTarget ? 'var(--bg-selected)' : undefined, color: 'var(--text-primary)' }}
                    >
                      <Layers size={12.5} className="shrink-0" style={{ color: 'var(--fox)' }} />
                      <span className="min-w-0 flex-1 truncate">{a.title}</span>
                      <span className="shrink-0 text-[10.5px] uppercase" style={{ color: 'var(--text-tertiary)' }}>{a.kind}</span>
                      {a.target === previewTarget && <Check size={12.5} style={{ color: 'var(--control-on)' }} />}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                <span>{isRemoteFile ? `${remoteLabel} 共享文档` : `${projectId ? t('项目 exports/', 'Project exports/') : t('工作区文件', 'Workspace files')} (${combinedStripFiles.length})`}</span>
                <button
                  type="button"
                  onClick={() => void refreshFileList(undefined, true)}
                  className="hs-icon-btn !h-5 !w-5"
                  title="刷新文档列表"
                >
                  <RefreshCw size={11} />
                </button>
              </div>
              {combinedStripFiles.length === 0 ? (
                <div className="px-2 py-3 text-center text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  暂无已导出的文档
                </div>
              ) : (
                <div className="space-y-0.5">
                  {combinedStripFiles.map((f) => {
                    const targetKey = f.isLocalExternal ? f.id : f.relPath
                    const active = toolbarFile
                      ? f.isLocalExternal
                        ? toolbarFile.id === f.id
                        : !toolbarFile.isLocalExternal && toolbarFile.relPath === f.relPath
                      : previewTarget === targetKey
                    const Icon =
                      f.kind === 'html'
                        ? Globe
                        : f.kind === 'xlsx' || f.kind === 'csv'
                          ? FileSpreadsheet
                          : f.kind === 'json'
                            ? FileCode2
                            : FileText
                    return (
                      <button
                        key={targetKey}
                        type="button"
                        onClick={() => {
                          onSelectPreviewTarget(targetKey)
                          setFileMenuOpen(false)
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 text-left text-[12px] transition hover:bg-[var(--bg-hover)]"
                        style={{
                          background: active ? 'var(--bg-selected)' : undefined,
                          color: 'var(--text-primary)',
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Icon size={12.5} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                          <span className="truncate">
                            {duplicateNames.has(f.name) ? f.relPath.replace(/^project-exports\/[^/]+\//, '') : f.name}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <span className="tabular text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                            {formatBytes(f.size)}
                          </span>
                          {active && <Check size={12.5} style={{ color: 'var(--control-on)' }} />}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              {!isRemoteFile && isDesktop() && (
                <>
                  <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
                  <button
                    type="button"
                    onClick={() => {
                      setFileMenuOpen(false)
                      void loadLocalDocument()
                    }}
                    className="flex w-full items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-[12px] font-medium transition hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--control-on)' }}
                  >
                    <Upload size={12.5} />
                    <span>打开本地文档…</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Right: Compact Controls */}
        {toolbarFile && (
          <div className="flex shrink-0 items-center gap-1">
            {supportsSourceToggle && (
              <div className="hs-seg">
                <button
                  type="button"
                  onClick={() => setViewMode('rendered')}
                  className={`hs-seg-btn !h-[22px] !px-1.5 !text-[10.5px] ${viewMode === 'rendered' ? 'hs-seg-btn-active' : ''}`}
                >
                  <Eye size={10.5} />
                  <span>渲染</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('source')}
                  className={`hs-seg-btn !h-[22px] !px-1.5 !text-[10.5px] ${viewMode === 'source' ? 'hs-seg-btn-active' : ''}`}
                >
                  <Code2 size={10.5} />
                  <span>源码</span>
                </button>
              </div>
            )}

            {payload &&
              viewMode === 'rendered' &&
              ['html', 'docx', 'pdf', 'image', 'svg'].includes(toolbarFile.kind) && (
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                    className="hs-icon-btn !h-6 !w-6"
                    title="缩小"
                  >
                    <ZoomOut size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom(1)}
                    className="tabular rounded px-1 py-0.5 text-[10.5px] hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-secondary)' }}
                    title="重置为 100%"
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
                    className="hs-icon-btn !h-6 !w-6"
                    title="放大"
                  >
                    <ZoomIn size={12} />
                  </button>
                </div>
              )}

            <button
              type="button"
              onClick={() => void handleReloadCurrentDocument()}
              className="hs-icon-btn !h-6 !w-6"
              title="刷新文档"
            >
              <RefreshCw size={12} />
            </button>

            {payload && !onClosePreview && (
              <button
                type="button"
                onClick={() => setFullscreen(true)}
                className="hs-icon-btn !h-6 !w-6"
                title="全屏沉浸预览"
              >
                <Maximize2 size={12} />
              </button>
            )}

            {!toolbarFile.isLocalExternal && !isRemoteFile && (
              <>
                {!toolbarFile.revealOnly && <button
                  type="button"
                  onClick={() => void handleOpenInOs(toolbarFile, false)}
                  className="hs-icon-btn !h-6 !w-6"
                  title="使用系统默认应用打开"
                >
                  <ExternalLink size={12} />
                </button>}
                <button
                  type="button"
                  onClick={() => void handleOpenInOs(toolbarFile, true)}
                  className="hs-icon-btn !h-6 !w-6"
                  title="在访达 / 资源管理器中定位文件"
                >
                  <FolderOpen size={12} />
                </button>
              </>
            )}

            {isAttachment && (
              <button
                type="button"
                onClick={() => void handleSaveAttachment()}
                className="hs-icon-btn !h-6 !w-6"
                title={t('保存附件', 'Save attachment')}
              >
                <Download size={12} />
              </button>
            )}

            {isRemoteFile && !isAttachment && !isAgentFileTarget(toolbarFile.id) && !(previewTarget && isAgentFileTarget(previewTarget)) && (
              <button
                type="button"
                onClick={() => void handleDownloadRemoteCopy(toolbarFile)}
                className="hs-btn-surface flex h-6 items-center gap-1 px-2 text-[10.5px]"
                title="将远端设备上的该文档保存到本机下载目录"
              >
                <Download size={11} />
                <span>保存</span>
              </button>
            )}
          </div>
        )}
        {onClosePreview && (
          <button type="button" onClick={onClosePreview} title={t('关闭预览 (Esc)', 'Close preview (Esc)')}
            className="hs-btn-surface flex h-7 shrink-0 items-center gap-1 px-2 text-[12px]">
            <X size={14} />{t('返回对话', 'Back to chat')}
          </button>
        )}
      </div>

      {payload?.truncated && payload.encoding === 'utf8' && (
        <div className="shrink-0 border-b px-3 py-1.5 text-[11.5px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}>
          {t('文件较大，这里只显示开头 2 MB。完整内容请用系统应用打开。', 'Large file: only the first 2 MB are shown. Open it with the system app for the rest.')}
        </div>
      )}

      {ambiguousCandidates && ambiguousCandidates.length > 1 && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
        >
          <span>检测到多个同名文档，可精确切换：</span>
          {ambiguousCandidates.map((cand) => (
            <button
              key={cand}
              type="button"
              onClick={() => onSelectPreviewTarget(cand)}
              className="font-mono-code rounded px-1.5 py-0.5 text-[10.5px] hover:opacity-85"
              style={{
                background: toolbarFile?.id === cand ? 'var(--fill-ink)' : 'var(--bg-subtle)',
                color: toolbarFile?.id === cand ? 'var(--on-fill)' : 'var(--text-primary)',
              }}
            >
              {cand.replace(/^project-files\/[^/]+\//, '')}
            </button>
          ))}
        </div>
      )}

      {/* Main Document Rendering Stage (guaranteed full flex height) */}
      <div
        data-quotable-source={toolbarFile?.name || '预览产物'}
        data-quotable-kind="artifact"
        data-quotable-path={toolbarFile?.relPath || toolbarFile?.name || ''}
        className="relative min-h-0 flex-1 overflow-hidden"
      >
        {!fullscreen ? renderStageBody() : (
          <div className="flex h-full items-center justify-center text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            正在全屏窗口预览中…
          </div>
        )}
      </div>

      {/* Fullscreen Immersive Preview Modal */}
      {fullscreen && toolbarFile &&
        createPortal(
          <div
            className="fixed inset-0 z-[10000] flex items-center justify-center p-5 backdrop-blur-sm"
            style={{ background: 'rgba(0, 0, 0, 0.56)' }}
            onClick={() => setFullscreen(false)}
          >
            <div
              className="flex h-[90vh] w-[min(1260px,95vw)] flex-col overflow-hidden rounded-[16px] border"
              style={{
                background: 'var(--bg-sheet)',
                borderColor: 'var(--border-default)',
                boxShadow: 'var(--shadow-modal)',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                className="flex h-[46px] shrink-0 items-center justify-between gap-3 border-b px-4"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="font-mono-code rounded px-1.5 py-0.5 text-[10px] font-bold uppercase"
                    style={{ background: 'var(--fox-soft)', color: 'var(--fox-ink)' }}
                  >
                    {toolbarFile.ext.replace('.', '') || toolbarFile.kind}
                  </span>
                  <span className="truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {toolbarFile.relPath || toolbarFile.name}
                  </span>
                  <span className="tabular shrink-0 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                    · {formatBytes(toolbarFile.size)}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {supportsSourceToggle && (
                    <div className="hs-seg">
                      <button
                        type="button"
                        onClick={() => setViewMode('rendered')}
                        className={`hs-seg-btn !h-6 !px-2 !text-[11px] ${viewMode === 'rendered' ? 'hs-seg-btn-active' : ''}`}
                      >
                        渲染
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode('source')}
                        className={`hs-seg-btn !h-6 !px-2 !text-[11px] ${viewMode === 'source' ? 'hs-seg-btn-active' : ''}`}
                      >
                        源码
                      </button>
                    </div>
                  )}
                  {!toolbarFile.isLocalExternal && !toolbarFile.revealOnly && !isRemoteFile && (
                    <button
                      type="button"
                      onClick={() => void handleOpenInOs(toolbarFile, false)}
                      className="hs-btn-surface flex h-7 items-center gap-1 px-2.5 text-[11.5px]"
                    >
                      <ExternalLink size={12} />
                      <span>外部打开</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setFullscreen(false)}
                    className="hs-btn-primary flex h-7 items-center gap-1 px-2.5 text-[11.5px]"
                  >
                    <X size={13} />
                    <span>关闭 (Esc)</span>
                  </button>
                </div>
              </div>
              <div
                data-quotable-source={toolbarFile.name}
                data-quotable-kind="artifact"
                data-quotable-path={toolbarFile.relPath || toolbarFile.name}
                className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
              >
                {renderStageBody()}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
})
