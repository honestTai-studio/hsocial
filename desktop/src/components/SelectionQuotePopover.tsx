import { Check, Copy, CornerDownRight } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDesktopI18n } from '../lib/i18n'
import { pushSelectionQuote, type QuoteSourceKind } from '../lib/selection-quote'

interface FloatingSelectionState {
  text: string
  sourceLabel: string
  sourceKind: QuoteSourceKind
  sourcePath?: string
  top: number
  left: number
  placement: 'above' | 'below'
}

interface SelectionQuotePopoverProps {
  onQuoteAdded?: (sourceLabel: string) => void
}

function isEditableElement(node: Node | null): boolean {
  let cur: Node | null = node
  while (cur) {
    if (cur instanceof HTMLElement) {
      const tag = cur.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || cur.isContentEditable) return true
    }
    const root = cur.getRootNode?.()
    if (cur.parentNode) cur = cur.parentNode
    else if (root instanceof ShadowRoot) cur = root.host
    else break
  }
  return false
}

function findQuotableContainer(node: Node | null): HTMLElement | null {
  let cur: Node | null = node
  while (cur) {
    if (cur instanceof HTMLElement && cur.hasAttribute('data-quotable-source')) {
      return cur
    }
    if (cur.parentNode) {
      cur = cur.parentNode
    } else {
      const root = cur.getRootNode?.()
      if (root instanceof ShadowRoot) cur = root.host
      else break
    }
  }
  return null
}

function getActiveSelectionAcrossShadows(eventTarget?: EventTarget | null): Selection | null {
  // Check if user interacted inside an open ShadowRoot (e.g. Word .docx preview)
  if (eventTarget instanceof Node) {
    const root = eventTarget.getRootNode?.()
    if (root instanceof ShadowRoot) {
      const shadowSel = (root as unknown as { getSelection?: () => Selection | null }).getSelection?.()
      if (shadowSel && !shadowSel.isCollapsed && shadowSel.toString().trim().length >= 2) {
        return shadowSel
      }
    }
  }
  // Also scan any mounted docx/shadow hosts tagged as quotable
  const docSel = window.getSelection()
  if (docSel && !docSel.isCollapsed && docSel.toString().trim().length >= 2) {
    return docSel
  }
  const shadowHosts = document.querySelectorAll<HTMLElement>('[data-quotable-shadow="1"]')
  for (const host of shadowHosts) {
    const sr = host.shadowRoot
    const s = (sr as unknown as { getSelection?: () => Selection | null } | null)?.getSelection?.()
    if (s && !s.isCollapsed && s.toString().trim().length >= 2) {
      return s
    }
  }
  return null
}

export function SelectionQuotePopover({ onQuoteAdded }: SelectionQuotePopoverProps) {
  const { t } = useDesktopI18n()
  const [floating, setFloating] = useState<FloatingSelectionState | null>(null)
  const [copied, setCopied] = useState(false)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const lastSelectionRef = useRef<Selection | null>(null)

  const inspectSelection = useCallback((eventTarget?: EventTarget | null) => {
    const sel = getActiveSelectionAcrossShadows(eventTarget)
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setFloating(null)
      lastSelectionRef.current = null
      return
    }
    const rawText = sel.toString().trim()
    if (rawText.length < 2) {
      setFloating(null)
      lastSelectionRef.current = null
      return
    }
    const anchor = sel.anchorNode
    const focus = sel.focusNode
    if (isEditableElement(anchor) || isEditableElement(focus)) {
      setFloating(null)
      lastSelectionRef.current = null
      return
    }
    const range = sel.getRangeAt(0)
    // Where the selection begins decides. Its end only counts within the conversation: a triple
    // click on a panel title also ends at the start of the content below it.
    const inThread = (node: Node) =>
      Boolean((node instanceof Element ? node : node.parentElement)?.closest('[data-select-scope="thread"]'))
    const container =
      findQuotableContainer(range.startContainer) ||
      (range.endOffset > 0 && inThread(range.startContainer) && inThread(range.endContainer)
        ? findQuotableContainer(range.endContainer)
        : null)
    if (!container) {
      setFloating(null)
      lastSelectionRef.current = null
      return
    }
    let rect = range.getBoundingClientRect()
    if ((!rect || (rect.width === 0 && rect.height === 0)) && range.getClientRects().length > 0) {
      rect = range.getClientRects()[0]
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      setFloating(null)
      return
    }

    const sourceLabel = container.getAttribute('data-quotable-source') || 'AI 回复'
    const kindAttr = container.getAttribute('data-quotable-kind') || 'assistant'
    const sourceKind: QuoteSourceKind =
      kindAttr === 'artifact' || kindAttr === 'code' || kindAttr === 'diff' || kindAttr === 'tool'
        ? kindAttr
        : 'assistant'
    const sourcePath = container.getAttribute('data-quotable-path') || undefined

    const margin = 10
    const placement: 'above' | 'below' = rect.top > 56 ? 'above' : 'below'
    // A long selection can end below the window: keep the buttons in view.
    const top = placement === 'above' ? rect.top - margin : Math.min(window.innerHeight - 56, rect.bottom + margin)
    const centerX = rect.left + rect.width / 2
    const left = Math.max(96, Math.min(window.innerWidth - 96, centerX))

    lastSelectionRef.current = sel
    setCopied(false)
    setFloating({
      text: rawText.slice(0, 4000),
      sourceLabel,
      sourceKind,
      sourcePath,
      top,
      left,
      placement,
    })
  }, [])

  useEffect(() => {
    let raf = 0
    const scheduleInspect = (ev?: Event) => {
      window.cancelAnimationFrame(raf)
      raf = window.requestAnimationFrame(() => inspectSelection(ev?.target))
    }

    const onMouseUp = (ev: MouseEvent) => {
      if (popoverRef.current && ev.target instanceof Node && popoverRef.current.contains(ev.target)) return
      scheduleInspect(ev)
    }
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setFloating(null)
        return
      }
      if (ev.shiftKey || ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
        scheduleInspect(ev)
      }
    }
    const onMouseDown = (ev: MouseEvent) => {
      if (popoverRef.current && ev.target instanceof Node && popoverRef.current.contains(ev.target)) return
      setFloating(null)
    }
    const onScroll = () => setFloating(null)

    const onIframeMessage = (ev: MessageEvent) => {
      const data = ev.data
      if (!data || typeof data !== 'object' || data.type !== 'hsocial-preview-selection') return
      const iframes = document.querySelectorAll<HTMLIFrameElement>('iframe[data-quotable-iframe="1"]')
      let matchedFrame: HTMLIFrameElement | null = null
      for (const fr of iframes) {
        if (fr.contentWindow && fr.contentWindow === ev.source) {
          matchedFrame = fr
          break
        }
      }
      if (!matchedFrame) return
      const rawText = typeof data.text === 'string' ? data.text.trim() : ''
      if (rawText.length < 2) {
        setFloating(null)
        return
      }
      const r = data.rect
      if (!r || typeof r.top !== 'number' || typeof r.left !== 'number') return
      const fRect = matchedFrame.getBoundingClientRect()
      const zoomAttr = Number(matchedFrame.getAttribute('data-quotable-zoom') || '1')
      const scale = Number.isFinite(zoomAttr) && zoomAttr > 0 ? zoomAttr : 1
      const absTop = fRect.top + r.top * scale
      const absBottom = fRect.top + (r.top + (Number(r.height) || 18)) * scale
      const absCenterX = fRect.left + (r.left + (Number(r.width) || 0) / 2) * scale
      const container = findQuotableContainer(matchedFrame)
      const sourceLabel = container?.getAttribute('data-quotable-source') || matchedFrame.title || 'HTML 预览'
      const sourcePath = container?.getAttribute('data-quotable-path') || undefined
      const placement: 'above' | 'below' = absTop > 56 ? 'above' : 'below'
      setCopied(false)
      setFloating({
        text: rawText.slice(0, 4000),
        sourceLabel,
        sourceKind: 'artifact',
        sourcePath,
        top: placement === 'above' ? absTop - 10 : absBottom + 10,
        left: Math.max(96, Math.min(window.innerWidth - 96, absCenterX)),
        placement,
      })
    }

    document.addEventListener('mouseup', onMouseUp, true)
    document.addEventListener('keyup', onKeyUp, true)
    document.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('message', onIframeMessage)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      window.cancelAnimationFrame(raf)
      document.removeEventListener('mouseup', onMouseUp, true)
      document.removeEventListener('keyup', onKeyUp, true)
      document.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('message', onIframeMessage)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [inspectSelection])

  if (!floating) return null

  const handleAddQuote = () => {
    pushSelectionQuote({
      text: floating.text,
      sourceLabel: floating.sourceLabel,
      sourceKind: floating.sourceKind,
      sourcePath: floating.sourcePath,
    })
    onQuoteAdded?.(floating.sourceLabel)
    try {
      lastSelectionRef.current?.removeAllRanges()
      window.getSelection()?.removeAllRanges()
    } catch {}
    setFloating(null)
  }

  const handleCopy = () => {
    void navigator.clipboard.writeText(floating.text).then(() => {
      setCopied(true)
      window.setTimeout(() => setFloating(null), 550)
    })
  }

  return createPortal(
    <div
      ref={popoverRef}
      role="toolbar"
      aria-label={t('选中内容快捷操作', 'Selection actions')}
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-[10060] flex items-center gap-1 rounded-[10px] border px-1.5 py-1 shadow-xl backdrop-blur-md"
      style={{
        top: floating.top,
        left: floating.left,
        transform: floating.placement === 'above' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
        background: 'var(--bg-card)',
        borderColor: 'var(--border-strong)',
        boxShadow: '0 10px 28px -6px rgba(0, 0, 0, 0.24), 0 0 0 0.5px var(--border-default)',
      }}
    >
      <button
        type="button"
        onClick={handleAddQuote}
        className="flex h-7 items-center gap-1.5 rounded-[7px] px-2.5 text-[12px] font-semibold text-white transition hover:brightness-105"
        style={{ background: 'var(--fox)' }}
      >
        <CornerDownRight size={12.5} />
        <span>{t('添加到回复', 'Add to reply')}</span>
      </button>
      <button
        type="button"
        onClick={handleCopy}
        className="flex h-7 items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-medium transition hover:bg-[var(--bg-hover)]"
        style={{ color: 'var(--text-secondary)' }}
        title={t('复制选中文本', 'Copy selection')}
      >
        {copied ? <Check size={12} style={{ color: 'var(--success)' }} /> : <Copy size={12} />}
        <span>{copied ? t('已复制', 'Copied') : t('复制', 'Copy')}</span>
      </button>
    </div>,
    document.body,
  )
}
