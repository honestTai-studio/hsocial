import { ArrowLeft, FileAudio, FileSpreadsheet, FileText, Film, FolderOpen, Image as ImageIcon, LayoutGrid, MessageSquare, Presentation, RefreshCw, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentMark } from '../components/AgentMark'
import { FilePreviewPane } from '../components/FilePreviewPane'
import { rpc } from '../lib/api'
import { parseCsvSheet } from '../lib/file-preview-utils'
import { useDesktopI18n } from '../lib/i18n'
import { formatRelativeTime } from '../lib/platform-meta'

interface GalleryItem {
  target: string
  name: string
  title: string
  kind: string
  ext: string
  size: number
  updatedAt: number
  projectId: string | null
  projectName: string | null
  published: boolean
  sessionId?: string
  sessionTitle?: string
  agentId?: string
}
interface Thumb { html?: string; image?: string; text?: string }
type Group = 'page' | 'doc' | 'sheet' | 'image' | 'media'

const GROUP: Record<string, Group> = {
  html: 'page', pptx: 'doc', docx: 'doc', pdf: 'doc', markdown: 'doc', xlsx: 'sheet', csv: 'sheet', svg: 'image', image: 'image', video: 'media', audio: 'media',
}
const ICON: Record<string, typeof FileText> = { html: LayoutGrid, pptx: Presentation, xlsx: FileSpreadsheet, csv: FileSpreadsheet, svg: ImageIcon, image: ImageIcon, video: Film, audio: FileAudio }
const PAGE_WIDTH = 1200
const PAGE_SIZE = 48

const thumbs = new Map<string, Thumb>()
function remember(key: string, thumb: Thumb) {
  thumbs.set(key, thumb)
  if (thumbs.size > 80) thumbs.delete(thumbs.keys().next().value!)
}

/** Loaded once the card is near the screen. A page stops running as soon as it scrolls away. */
function CardThumb({ item }: { item: GalleryItem }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const key = `${item.target}:${item.updatedAt}`
  const [near, setNear] = useState(false)
  const [width, setWidth] = useState(0)
  const [thumb, setThumb] = useState<Thumb | null>(() => thumbs.get(key) ?? null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const seen = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { rootMargin: '200px' })
    const sized = new ResizeObserver(() => setWidth(el.clientWidth))
    seen.observe(el)
    sized.observe(el)
    return () => { seen.disconnect(); sized.disconnect() }
  }, [])
  useEffect(() => {
    const cached = thumbs.get(key)
    setThumb(cached ?? null)
    if (!near || cached) return
    let live = true
    rpc<Thumb>('artifacts.thumb', { target: item.target })
      .catch(() => ({}))
      .then((res) => { remember(key, res); if (live) setThumb(res) })
    return () => { live = false }
  }, [key, near, item.target])
  const Icon = ICON[item.kind] ?? FileText
  const scale = width / PAGE_WIDTH
  return (
    <div ref={ref} className="relative aspect-[16/10] overflow-hidden" style={{ background: thumb?.html ? '#fff' : 'var(--bg-subtle)' }}>
      {near && thumb?.html && width > 0 ? (
        <iframe
          title={item.title}
          aria-hidden="true"
          tabIndex={-1}
          sandbox="allow-scripts"
          srcDoc={thumb.html}
          className="pointer-events-none absolute top-0 left-0 border-0"
          style={{ width: PAGE_WIDTH, height: PAGE_WIDTH * 0.625, transform: `scale(${scale})`, transformOrigin: '0 0' }}
        />
      ) : thumb?.image ? (
        <img src={thumb.image} alt="" className={`h-full w-full ${item.kind === 'svg' ? 'object-contain p-4' : 'object-cover object-top'}`} />
      ) : thumb?.text && item.kind === 'csv' ? (
        <table className="w-max text-[10.5px]" style={{ background: 'var(--bg-card)', color: 'var(--text-secondary)' }}>
          <tbody>
            {parseCsvSheet(item.name, thumb.text, item.ext === '.tsv' ? '\t' : ',').rows.slice(0, 9).map((row, r) => (
              <tr key={r} style={{ fontWeight: r === 0 ? 600 : 400, background: r === 0 ? 'var(--bg-subtle)' : undefined }}>
                {row.slice(0, 6).map((cell, c) => <td key={c} className="max-w-[110px] truncate border-r border-b px-2 py-1" style={{ borderColor: 'var(--border-subtle)' }}>{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      ) : thumb?.text ? (
        <div className="h-full overflow-hidden whitespace-pre-wrap break-words px-4 py-3 text-[10.5px] leading-[1.65]" style={{ color: 'var(--text-secondary)', background: 'var(--bg-card)' }}>
          {thumb.text.replace(/^#+\s*/gm, '').replace(/\*\*|`/g, '')}
        </div>
      ) : (
        <div className="flex h-full items-center justify-center"><Icon size={26} style={{ color: 'var(--text-tertiary)' }} /></div>
      )}
    </div>
  )
}

export function ArtifactsView({ onOpenSession, onToast }: {
  onOpenSession: (sessionId: string) => void
  onToast: (kind: 'success' | 'error' | 'info', title: string, detail?: string) => void
}) {
  const { t } = useDesktopI18n()
  const [items, setItems] = useState<GalleryItem[] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState<Group | 'all'>('all')
  const [project, setProject] = useState('all')
  const [shown, setShown] = useState(PAGE_SIZE)
  const [selected, setSelected] = useState<GalleryItem | null>(null)

  const load = useCallback(async (forceRefresh = false) => {
    setLoading(true)
    try {
      setItems((await rpc<{ items: GalleryItem[] }>('artifacts.list', { forceRefresh })).items)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => {
    void load()
    const onFocus = () => void load()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])
  useEffect(() => setShown(PAGE_SIZE), [query, group, project])
  useEffect(() => {
    if (!selected) return
    // The full-screen preview closes first: it stops the key before it gets here.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) setSelected(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected])

  const workspace = t('默认工作区', 'Default workspace')
  const projects = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items ?? []) map.set(item.projectId ?? '', item.projectName || workspace)
    return [...map]
  }, [items, workspace])
  const scoped = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (items ?? []).filter((item) => (project === 'all' || (item.projectId ?? '') === project) &&
      (!q || `${item.title}\n${item.name}\n${item.sessionTitle ?? ''}\n${item.projectName ?? ''}`.toLowerCase().includes(q)))
  }, [items, query, project])
  const visible = group === 'all' ? scoped : scoped.filter((item) => GROUP[item.kind] === group)
  const tabs: [Group | 'all', string][] = [
    ['all', t('全部', 'All')], ['page', t('网页与设计', 'Pages')], ['doc', t('文档', 'Documents')], ['sheet', t('表格', 'Sheets')], ['image', t('图片', 'Images')], ['media', t('音视频', 'Media')],
  ]

  if (selected) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2" style={{ borderColor: 'var(--border-subtle)' }}>
          <button type="button" onClick={() => setSelected(null)} className="hs-btn-surface flex h-8 shrink-0 items-center gap-1.5 px-3 text-[12.5px]">
            <ArrowLeft size={14} />{t('返回', 'Back')}
          </button>
          <div className="min-w-0 flex-1 truncate text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>{selected.title}</div>
          {selected.sessionId && (
            <button type="button" title={selected.sessionTitle} onClick={() => onOpenSession(selected.sessionId!)} className="hs-btn-surface flex h-8 shrink-0 items-center gap-1.5 px-3 text-[12.5px]">
              <MessageSquare size={13.5} />{t('打开所在会话', 'Open conversation')}
            </button>
          )}
        </div>
        <FilePreviewPane
          previewTarget={selected.target}
          projectId={selected.projectId}
          onSelectPreviewTarget={(target) => {
            const next = items?.find((item) => item.target === target)
            setSelected(next ?? { ...selected, target, title: target.split('/').pop() || target, sessionId: undefined })
          }}
          onToast={onToast}
        />
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-[1160px]">
        <div className="flex flex-wrap items-center gap-3">
          <div className="mr-auto flex flex-wrap gap-1">
            {tabs.map(([id, label]) => {
              const count = id === 'all' ? scoped.length : scoped.filter((item) => GROUP[item.kind] === id).length
              if (!count && id !== 'all' && id !== group) return null
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={group === id}
                  onClick={() => setGroup(id)}
                  className="flex h-7 items-center gap-1.5 rounded-[8px] px-2.5 text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ background: group === id ? 'var(--bg-selected)' : undefined, color: group === id ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                >
                  {label}<span className="tabular text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{count}</span>
                </button>
              )
            })}
          </div>
          <label className="relative">
            <Search size={13.5} className="absolute top-1/2 left-2.5 -translate-y-1/2" style={{ color: 'var(--text-tertiary)' }} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('搜索名称、会话或项目', 'Search name, conversation or project')}
              aria-label={t('搜索 Artifact', 'Search artifacts')}
              className="hs-input h-8 w-[230px] !pl-8 text-[12.5px]"
            />
          </label>
          {projects.length > 1 && (
            <select value={project} onChange={(e) => setProject(e.target.value)} aria-label={t('项目', 'Project')} className="hs-input h-8 max-w-[180px] px-2 text-[12.5px]">
              <option value="all">{t('所有项目', 'All projects')}</option>
              {projects.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          <button type="button" onClick={() => void load(true)} disabled={loading} title={t('刷新', 'Refresh')} aria-label={t('刷新', 'Refresh')} className="hs-icon-btn !h-8 !w-8">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
        {error ? (
          <div className="mt-6 rounded-[11px] border px-4 py-3 text-[12.5px]" style={{ borderColor: 'var(--danger-border)', background: 'var(--danger-tint)', color: 'var(--danger)' }}>{error}</div>
        ) : items && visible.length === 0 ? (
          <div className="flex flex-col items-center py-24 text-center">
            <div className="hs-empty-tile mb-3"><LayoutGrid size={19} /></div>
            <div className="text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>{items.length ? t('没有符合条件的内容', 'Nothing matches') : t('还没有 Artifact', 'No artifacts yet')}</div>
            {!items.length && <p className="mt-1 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>{t('让 Agent 做网页、报告、表格或视频，完成后都会出现在这里。', 'Ask an agent for a page, report, sheet or video. Finished work shows up here.')}</p>}
          </div>
        ) : (
          <div className="mt-4 grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }}>
            {visible.slice(0, shown).map((item) => (
              <article
                key={item.target}
                className="group/card relative overflow-hidden rounded-[13px] border transition-colors focus-within:border-[var(--border-strong)] hover:border-[var(--border-strong)]"
                style={{ background: 'var(--bg-card)', borderColor: 'var(--border-default)' }}
              >
                <button type="button" onClick={() => setSelected(item)} title={item.name} className="block w-full cursor-pointer text-left">
                  <CardThumb item={item} />
                  <div className="border-t px-3 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>{item.title}</div>
                    <div className="mt-1 flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                      {item.agentId && <AgentMark agentId={item.agentId} size={12} />}
                      <span className="font-mono-code shrink-0 text-[10px] font-semibold uppercase">{item.ext.replace('.', '')}</span>
                      <span className="min-w-0 truncate">{item.projectName || workspace}</span>
                      <span className="ml-auto shrink-0">{formatRelativeTime(new Date(item.updatedAt).toISOString())}</span>
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  title={t('在文件夹中显示', 'Show in folder')}
                  aria-label={t('在文件夹中显示', 'Show in folder')}
                  onClick={() => void rpc('files.reveal', { target: item.target }).catch((err) => onToast('error', t('定位文件失败', 'Could not show the file'), String(err instanceof Error ? err.message : err)))}
                  className="hs-btn-surface absolute top-2 right-2 flex h-7 w-7 items-center justify-center opacity-0 transition-opacity group-hover/card:opacity-100 focus-visible:opacity-100"
                >
                  <FolderOpen size={13} />
                </button>
              </article>
            ))}
          </div>
        )}
        {visible.length > shown && (
          <div className="mt-5 flex justify-center">
            <button type="button" onClick={() => setShown(shown + PAGE_SIZE)} className="hs-btn-surface h-8 px-4 text-[12.5px]">{t(`再显示 ${Math.min(PAGE_SIZE, visible.length - shown)} 个`, `Show ${Math.min(PAGE_SIZE, visible.length - shown)} more`)}</button>
          </div>
        )}
      </div>
    </div>
  )
}
