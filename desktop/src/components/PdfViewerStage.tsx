import { AlertTriangle, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker'
import { openExternalUrl } from '../lib/api'
import { useDesktopI18n } from '../lib/i18n'
import './pdf-viewer.css'

type ViewerLibrary = typeof import('pdfjs-dist/web/pdf_viewer.mjs')
let viewerLibraryPromise: Promise<ViewerLibrary> | null = null

function loadPdfViewerLibrary(): Promise<ViewerLibrary> {
  if (!viewerLibraryPromise) {
    viewerLibraryPromise = (async () => {
      ;(globalThis as { pdfjsLib?: unknown }).pdfjsLib = pdfjs
      return import('pdfjs-dist/web/pdf_viewer.mjs')
    })().catch((err) => {
      // Reset cached promise on transient import failure so manual reload can retry
      viewerLibraryPromise = null
      throw err
    })
  }
  return viewerLibraryPromise
}

function pdfjsAssetBaseUrl(): string {
  const base = import.meta.env.BASE_URL || '/'
  return new URL(`${base}assets/pdfjs/`, document.baseURI).href
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return bytes
}

export interface PdfViewerStageProps {
  base64: string
  cacheKey?: string
  zoom: number
  onZoomChange?: (nextZoom: number) => void
  onPageState?: (state: { current: number; total: number }) => void
}

const FIT_MARGIN_PX = 20
const PDF_INIT_TIMEOUT_MS = 20_000

/**
 * PDF Viewer powered by `pdfjs-dist/web/pdf_viewer.mjs` (`PDFViewer` + `PDFLinkService`).
 * - Dedicated Vite `?worker` instance (works reliably across Vite dev, obfuscated prod builds, and Tauri webviews)
 * - Bundled CJK `cmaps/`, `standard_fonts/`, and `useWasm: false` JS fallbacks so Chinese PDFs never render blank
 * - Immediate idempotent cancellation on file switch/unmount + `AbortController` teardown for PDFViewer internals
 * - Smooth virtualized scrolling across all pages, selectable TextLayer, clickable links, and Ctrl/Cmd+Wheel zoom
 */
export function PdfViewerStage({
  base64,
  cacheKey,
  zoom,
  onZoomChange,
  onPageState,
}: PdfViewerStageProps) {
  const { t } = useDesktopI18n()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const viewerHostRef = useRef<HTMLDivElement | null>(null)
  const viewerRef = useRef<InstanceType<ViewerLibrary['PDFViewer']> | null>(null)
  const fitScaleRef = useRef(1)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  const callbacksRef = useRef({ onZoomChange, onPageState, t })
  callbacksRef.current = { onZoomChange, onPageState, t }

  const [ready, setReady] = useState(false)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [pageInfo, setPageInfo] = useState<{ current: number; total: number }>({ current: 1, total: 0 })

  // Mount / parse PDF document when `base64` or `cacheKey` changes
  useEffect(() => {
    const container = scrollRef.current
    const viewerElement = viewerHostRef.current
    if (!container || !viewerElement) return

    let disposed = false
    let finished = false
    let tornDown = false
    const abortCtrl = new AbortController()
    let port: Worker | null = null
    let worker: pdfjs.PDFWorker | null = null
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null
    let activeViewer: InstanceType<ViewerLibrary['PDFViewer']> | null = null
    let ro: ResizeObserver | null = null
    let resizeTimer: number | undefined
    let initTimeout: number | undefined

    const teardown = () => {
      finished = true
      if (tornDown) return
      tornDown = true
      window.clearTimeout(resizeTimer)
      window.clearTimeout(initTimeout)
      try {
        abortCtrl.abort()
      } catch {}
      try {
        ro?.disconnect()
      } catch {}
      ro = null
      if (activeViewer) {
        if (viewerRef.current === activeViewer) viewerRef.current = null
        try {
          activeViewer.cleanup()
          activeViewer.setDocument(null as unknown as pdfjs.PDFDocumentProxy)
        } catch {}
        activeViewer = null
      }
      const task = loadingTask
      const w = worker
      const p = port
      loadingTask = null
      worker = null
      port = null
      if (task) {
        void task.destroy().catch(() => {}).finally(() => {
          try {
            w?.destroy()
          } catch {}
          try {
            p?.terminate()
          } catch {}
        })
      } else {
        try {
          w?.destroy()
        } catch {}
        try {
          p?.terminate()
        } catch {}
      }
    }

    const reportFailure = (err: unknown) => {
      if (disposed || finished) return
      teardown()
      const errName = (err as { name?: string } | null)?.name || ''
      const tr = callbacksRef.current.t
      if (errName === 'PasswordException') {
        setErrMsg(tr('该 PDF 文档受密码保护，暂不支持直接预览，请使用外部阅读器打开。', 'This PDF is password-protected. Open it with your system viewer.'))
      } else if (errName === 'InvalidPDFException' || errName === 'FormatError') {
        setErrMsg(tr('该 PDF 文件格式无效或已损坏，无法解析。', 'Invalid or corrupted PDF structure.'))
      } else {
        setErrMsg(
          err instanceof Error && err.message
            ? err.message
            : tr('PDF 解析失败，请尝试外部打开。', 'Failed to render PDF document.'),
        )
      }
      setReady(true)
    }

    setReady(false)
    setErrMsg(null)
    setPageInfo({ current: 1, total: 0 })
    viewerElement.innerHTML = ''

    let phase: 'library' | 'document' | 'pagesinit' | 'firstrender' = 'library'
    // Start total init timeout at entry so dynamic import, Worker init, parsing, and first render are all bounded
    initTimeout = window.setTimeout(() => {
      const tr = callbacksRef.current.t
      const detail =
        phase === 'library'
          ? tr('PDF 渲染引擎加载超时，请重试或使用外部阅读器打开。', 'PDF viewer library timed out.')
          : phase === 'document'
            ? tr('PDF 文档解析超时（文件可能过大或结构损坏），请尝试外部打开。', 'PDF document parsing timed out.')
            : tr('PDF 首页渲染超时（可能首页损坏或字体异常），请尝试外部打开。', 'PDF first-page rendering timed out.')
      reportFailure(new Error(detail))
    }, PDF_INIT_TIMEOUT_MS)

    void (async () => {
      try {
        const library = await loadPdfViewerLibrary()
        // Re-check BOTH disposed and finished (e.g. initTimeout fired while dynamic import was in flight!)
        if (disposed || finished) {
          teardown()
          return
        }

        phase = 'document'
        port = new PdfWorker()
        port.onerror = (ev) => {
          reportFailure(new Error(ev.message || callbacksRef.current.t('PDF Worker 运行异常，请尝试外部打开。', 'PDF Worker crashed.')))
        }
        worker = pdfjs.PDFWorker.create({ port })
        const dataBase = pdfjsAssetBaseUrl()
        const data = base64ToBytes(base64)

        loadingTask = pdfjs.getDocument({
          data,
          worker,
          cMapUrl: `${dataBase}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${dataBase}standard_fonts/`,
          wasmUrl: dataBase,
          useWasm: false,
          useWorkerFetch: false,
          enableXfa: false,
          verbosity: pdfjs.VerbosityLevel.ERRORS,
        })

        const pdfDoc = await loadingTask.promise
        if (disposed || finished || tornDown) {
          try {
            void pdfDoc.cleanup()
          } catch {}
          teardown()
          return
        }

        phase = 'pagesinit'
        const eventBus = new library.EventBus()
        const linkService = new library.PDFLinkService({ eventBus })
        const viewer = new library.PDFViewer({
          container,
          viewer: viewerElement,
          eventBus,
          linkService,
          annotationMode: pdfjs.AnnotationMode.ENABLE,
          annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
          ...({ abortSignal: abortCtrl.signal } as Record<string, unknown>),
        })
        activeViewer = viewer
        linkService.setViewer(viewer)
        viewerRef.current = viewer

        const computeFitScale = () => {
          const firstView = viewer.getPageView(0)
          const rawWidth = firstView ? firstView.viewport.width / Math.max(0.01, viewer.currentScale) : 0
          const avail = container.clientWidth - FIT_MARGIN_PX * 2
          if (!rawWidth || avail < 120) return 1
          return Math.max(0.25, Math.min(1.6, avail / rawWidth))
        }

        const applyZoom = (nextZoom: number) => {
          if (!viewer.pagesCount) return
          const target = Math.max(0.2, Math.min(4, fitScaleRef.current * nextZoom))
          if (Math.abs(viewer.currentScale - target) > 0.005) {
            viewer.currentScale = target
          }
        }

        let firstPagePainted = false
        eventBus.on('pagesinit', () => {
          if (disposed || finished || tornDown) return
          phase = 'firstrender'
          fitScaleRef.current = computeFitScale()
          applyZoom(zoomRef.current)
          container.scrollTop = 0
          const nextInfo = { current: viewer.currentPageNumber || 1, total: pdfDoc.numPages }
          setPageInfo(nextInfo)
          callbacksRef.current.onPageState?.(nextInfo)
          if (pdfDoc.numPages === 0) {
            firstPagePainted = true
            window.clearTimeout(initTimeout)
            setReady(true)
          }
        })

        eventBus.on('pagerendered', ({ error }: { error?: unknown }) => {
          if (disposed || finished || tornDown) return
          if (error && !firstPagePainted) {
            reportFailure(error)
            return
          }
          if (!firstPagePainted) {
            firstPagePainted = true
            window.clearTimeout(initTimeout)
            setReady(true)
          }
        })

        eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
          if (disposed) return
          const nextInfo = { current: pageNumber, total: pdfDoc.numPages }
          setPageInfo(nextInfo)
          callbacksRef.current.onPageState?.(nextInfo)
        })

        viewer.setDocument(pdfDoc)
        linkService.setDocument(pdfDoc, null)

        // Catch corrupt page-1 / pagesPromise failure so Loading never hangs forever
        const pagesPromise = (viewer as unknown as { pagesPromise?: Promise<unknown> }).pagesPromise
        if (pagesPromise && typeof pagesPromise.catch === 'function') {
          void pagesPromise.catch((err: unknown) => reportFailure(err))
        }

        // ResizeObserver debounced to avoid thrashing canvases while dragging split pane
        ro = new ResizeObserver(() => {
          window.clearTimeout(resizeTimer)
          resizeTimer = window.setTimeout(() => {
            if (disposed || !viewer.pagesCount) return
            fitScaleRef.current = computeFitScale()
            applyZoom(zoomRef.current)
          }, 120)
        })
        ro.observe(container)

        // Safe link interception: internal `#dest` handled by PDFLinkService; external http(s) opened via OS
        const onLinkClick = (ev: MouseEvent) => {
          const anchor = (ev.target as Element | null)?.closest('a')
          if (!anchor) return
          const href = anchor.getAttribute('href') ?? ''
          if (!href || href.startsWith('#')) return
          ev.preventDefault()
          ev.stopPropagation()
          try {
            const parsed = new URL(anchor.href)
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
              openExternalUrl(parsed.href)
            }
          } catch {}
        }
        container.addEventListener('click', onLinkClick, { capture: true, signal: abortCtrl.signal })

        // Ctrl/Cmd + Wheel smooth zoom
        const onWheel = (ev: WheelEvent) => {
          if (!ev.ctrlKey && !ev.metaKey) return
          ev.preventDefault()
          const nextZoom = Number(
            Math.max(0.5, Math.min(2.4, zoomRef.current * Math.exp(-ev.deltaY * 0.0025))).toFixed(2),
          )
          callbacksRef.current.onZoomChange?.(nextZoom)
          applyZoom(nextZoom)
        }
        container.addEventListener('wheel', onWheel, { passive: false, signal: abortCtrl.signal })
      } catch (err) {
        reportFailure(err)
      }
    })()

    return () => {
      disposed = true
      teardown()
    }
  }, [base64, cacheKey])

  // Apply external toolbar zoom changes cleanly without re-parsing the PDF binary
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer || !viewer.pagesCount) return
    const target = Math.max(0.2, Math.min(4, fitScaleRef.current * zoom))
    if (Math.abs(viewer.currentScale - target) > 0.005) {
      viewer.currentScale = target
    }
  }, [zoom])

  function jumpPage(delta: number) {
    const viewer = viewerRef.current
    if (!viewer || !pageInfo.total) return
    const next = Math.max(1, Math.min(pageInfo.total, pageInfo.current + delta))
    viewer.currentPageNumber = next
  }

  return (
    <div className="hs-pdf">
      <div ref={scrollRef} tabIndex={0} className="hs-pdf__scroll">
        <div ref={viewerHostRef} className="pdfViewer" />
      </div>

      {/* Floating Page Navigator Pill for multi-page PDFs */}
      {ready && !errMsg && pageInfo.total > 1 && (
        <div
          className="pointer-events-auto absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border px-2 py-1 text-[11.5px] shadow-md backdrop-blur"
          style={{
            background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
            borderColor: 'var(--border-default)',
            color: 'var(--text-secondary)',
          }}
        >
          <button
            type="button"
            disabled={pageInfo.current <= 1}
            onClick={() => jumpPage(-1)}
            className="hs-icon-btn !h-5.5 !w-5.5 disabled:opacity-35"
            title={t('上一页', 'Previous page')}
          >
            <ChevronLeft size={13} />
          </button>
          <span className="tabular px-1.5 font-medium" style={{ color: 'var(--text-primary)' }}>
            {pageInfo.current} / {pageInfo.total}
          </span>
          <button
            type="button"
            disabled={pageInfo.current >= pageInfo.total}
            onClick={() => jumpPage(1)}
            className="hs-icon-btn !h-5.5 !w-5.5 disabled:opacity-35"
            title={t('下一页', 'Next page')}
          >
            <ChevronRight size={13} />
          </button>
        </div>
      )}

      {!ready && !errMsg && (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center gap-2 text-[12.5px]"
          style={{ background: 'var(--bg-subtle)', color: 'var(--text-tertiary)' }}
        >
          <Loader2 size={15} className="animate-spin" />
          <span>{t('正在解析与渲染 PDF 页面…', 'Rendering PDF pages…')}</span>
        </div>
      )}

      {errMsg && (
        <div className="absolute inset-0 z-10 flex items-center justify-center p-6" style={{ background: 'var(--bg-subtle)' }}>
          <div
            className="flex max-w-md items-start gap-2.5 rounded-xl border p-4 text-[12.5px]"
            style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}
          >
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <span>{errMsg}</span>
          </div>
        </div>
      )}
    </div>
  )
}
