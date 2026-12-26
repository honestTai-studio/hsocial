import { artifactPaths } from '../../bridge/artifact-paths.mjs'

export type PreviewFileKind =
  | 'html'
  | 'docx'
  | 'pptx'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'xlsx'
  | 'csv'
  | 'markdown'
  | 'json'
  | 'svg'
  | 'image'
  | 'text'
  | 'binary'

export interface PptxSlideData {
  index: number
  title: string
  bullets: string[]
  notes?: string
}

export const PREVIEW_EXT_MAP: Record<string, { kind: PreviewFileKind; mime: string }> = {
  '.html': { kind: 'html', mime: 'text/html' },
  '.htm': { kind: 'html', mime: 'text/html' },
  '.docx': {
    kind: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  '.pptx': {
    kind: 'pptx',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.xlsx': {
    kind: 'xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  '.csv': { kind: 'csv', mime: 'text/csv' },
  '.tsv': { kind: 'csv', mime: 'text/tab-separated-values' },
  '.md': { kind: 'markdown', mime: 'text/markdown' },
  '.markdown': { kind: 'markdown', mime: 'text/markdown' },
  '.json': { kind: 'json', mime: 'application/json' },
  '.svg': { kind: 'svg', mime: 'image/svg+xml' },
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.avif': { kind: 'image', mime: 'image/avif' },
  '.bmp': { kind: 'image', mime: 'image/bmp' },
  '.ico': { kind: 'image', mime: 'image/x-icon' },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
  '.txt': { kind: 'text', mime: 'text/plain' },
  '.xml': { kind: 'text', mime: 'application/xml' },
  '.yaml': { kind: 'text', mime: 'text/yaml' },
  '.yml': { kind: 'text', mime: 'text/yaml' },
}

/** Source files: clickable in replies, shown as text. */
const SOURCE_EXTS = new Set(('ts tsx js jsx mjs cjs css scss less vue svelte py rb go rs java kt swift c h cc cpp hpp cs php lua dart '
  + 'sh bash zsh ps1 bat sql graphql proto toml ini conf log diff patch jsonl').split(' ').map((ext) => `.${ext}`))

const CLI_COMMAND_PREFIX_RE =
  /^(?:hsocial|npm|npx|pnpm|yarn|node|python3?|pip3?|git|curl|wget|cd|ls|cat|rm|cp|mv|mkdir|chmod|open|explorer|cargo|rustc|sh|bash|zsh)\s+/i

const PATH_SEGMENT_RE =
  /^(?:\.{1,2}|[\p{L}\p{N}_.\-()[\]+@]+(?: [\p{L}\p{N}_.\-()[\]+@]+)*)$/u

function extractLowerExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot).toLowerCase()
}

export function classifyExtFrontend(extRaw: string): { kind: PreviewFileKind; mime: string } {
  const normalized = extRaw.startsWith('.') ? extRaw.toLowerCase() : `.${extRaw.toLowerCase()}`
  return PREVIEW_EXT_MAP[normalized] ?? { kind: 'text', mime: 'text/plain' }
}

export function isImageFile(path: string): boolean {
  const kind = PREVIEW_EXT_MAP[extractLowerExtension(path)]?.kind
  return kind === 'image' || kind === 'svg'
}

/**
 * Checks whether a backticked token or `file://` URL in chat prose refers to a
 * previewable document (supports Chinese directory names, spaces in filenames,
 * Windows `C:\...` paths, and validates extensions on `file://` URLs).
 */
export function isPreviewableFileReference(raw: string): boolean {
  const s = String(raw || '').trim()
  if (!s || s.length > 300 || /[\r\n`<>|"?*]/.test(s)) return false
  if (/^https?:\/\//i.test(s) || CLI_COMMAND_PREFIX_RE.test(s)) return false

  let normalizedPath = s
  if (/^file:\/\//i.test(s)) {
    try {
      const parsed = new URL(s)
      if (parsed.protocol !== 'file:' || parsed.host || parsed.search || parsed.hash) return false
      normalizedPath = decodeURIComponent(parsed.pathname || '')
    } catch {
      return false
    }
  }

  // Normalize Windows backslashes and strip optional Windows drive prefix.
  normalizedPath = normalizedPath.replace(/\\/g, '/')
  if (normalizedPath.startsWith('~/')) normalizedPath = normalizedPath.slice(1)
  if (/^\/[a-zA-Z]:\//.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(3)
  } else if (/^[a-zA-Z]:\//.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(2)
  }

  const rawSegments = normalizedPath.split('/')
  const segments = normalizedPath.startsWith('/') ? rawSegments.slice(1) : rawSegments
  if (segments.length === 0) return false

  const fileName = segments[segments.length - 1]
  if (!fileName || fileName === '.' || fileName === '..' || fileName.startsWith('.')) return false

  const ext = extractLowerExtension(fileName)
  if (!ext || !(ext in PREVIEW_EXT_MAP || SOURCE_EXTS.has(ext))) return false
  // `Node.js`, `Next.js`: a product name unless a folder says otherwise.
  if (ext === '.js' && segments.length === 1 && /^[A-Z]|^node\./.test(fileName)) return false

  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx]
    if (!seg || seg === '..' || !PATH_SEGMENT_RE.test(seg)) return false
    // Skip hidden dot-directories (e.g. .claude/settings.json, .git/..., .hsocial/...)
    if (seg.startsWith('.') && seg !== '.') return false
  }
  return true
}

const DELIVERABLE_RICH_EXTS = new Set([
  '.pptx', '.pdf', '.docx', '.xlsx', '.csv', '.tsv', '.html', '.htm', '.svg',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.ico', '.mp4', '.webm', '.mov', '.mp3', '.m4a', '.wav',
])

/**
 * Returns true only for genuine deliverable artifacts suitable for the bottom
 * "右侧栏预览" card strip under an assistant reply (exports/, workspace/, or
 * rich media/office deliverables). Keeps ordinary repo config/doc mentions like
 * `package.json`, `README.md`, or `~/.claude/settings.json` out of the bottom strip.
 */
export function isDeliverableArtifactReference(raw: string): boolean {
  if (!isPreviewableFileReference(raw)) return false
  const norm = String(raw || '')
    .trim()
    .replace(/^file:\/\//i, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
  const lower = norm.toLowerCase()
  if (/^(?:exports|workspace|home-exports|project-exports)\//.test(lower) || /\/exports\//.test(lower)) {
    return true
  }
  const ext = extractLowerExtension(lower.split('/').pop() || '')
  return DELIVERABLE_RICH_EXTS.has(ext)
}

export function extractPreviewableFilesFromText(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  // Code samples (including a fence still streaming) must not trigger automatic image reads.
  const prose = text.replace(/^[ \t]*```[^\n]*\n[\s\S]*?(?:^[ \t]*```[ \t]*$|(?![\s\S]))/gm, '')
  for (const candidate of artifactPaths(prose)) {
    if (!isDeliverableArtifactReference(candidate)) continue
    const key = candidate.replace(/\\/g, '/').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    found.push(candidate)
    if (found.length >= 12) break
  }
  return found
}

/** Files outside the export folders, read through `files.readAgent` (see bridge/agent-files.mjs). */
export const isAgentFileTarget = (target: string) => /^(?:project-files|session-files)\//.test(target)

/** A file the user attached, read from the device inbox through `transfers.preview`. */
export const attachmentTargetId = (target?: string | null) => /^attachment\/(ft_[a-f0-9-]{36})$/.exec(target || '')?.[1] ?? null
export const attachmentTarget = (file: { id: string; path?: string }) =>
  attachmentTargetId(`attachment/${file.id}`) ? `attachment/${file.id}` : file.path || null

/**
 * Preview target of a published artifact. Without full access to the host only shared folders
 * can be read, so an artifact stored elsewhere has no target there.
 */
export function artifactTarget(
  artifact: { relPath: string; projectId?: string }, sessionId: string, fullAccess = true,
): string | null {
  const { relPath, projectId } = artifact
  if (fullAccess) return projectId ? `project-files/${projectId}/${relPath}` : `session-files/${sessionId}/${relPath}`
  if (!projectId) return `workspace/${relPath}`
  return relPath.startsWith('exports/') ? `project-exports/${projectId}/${relPath.slice('exports/'.length)}` : null
}

/** Rendered in the preview panel; every other project file opens as source. */
export function rendersInPreview(path: string): boolean {
  const ext = extractLowerExtension(path.split('/').pop() || '')
  return DELIVERABLE_RICH_EXTS.has(ext) || ext === '.md' || ext === '.markdown'
}

/**
 * Resolves a clicked file reference (from TurnFilesCard, inline link, or code span)
 * into either a project source file (opened in ProjectInspectorPane) or anything
 * that renders (opened in FilePreviewPane).
 */
export function resolveChatFileTarget(
  rawTarget: string,
  activeProject: { id: string; path?: string | null } | null,
  sessionId?: string | null,
): { mode: 'project'; projectId: string; relPath: string } | { mode: 'preview'; target: string } {
  let clean = String(rawTarget || '').trim()
  if (/^file:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean)
      if (parsed.protocol === 'file:' && !parsed.host) {
        clean = decodeURIComponent(parsed.pathname || '')
      }
    } catch {}
  }
  const norm = clean.replace(/\\/g, '/').replace(/^\.\//, '')
  const lower = norm.toLowerCase()
  if (isAgentFileTarget(norm) || attachmentTargetId(norm)) return { mode: 'preview', target: norm }

  const isAbs = norm.startsWith('/') || norm.startsWith('~/') || /^[a-zA-Z]:\//.test(norm)
  const projectId = activeProject?.id || ''
  // The workspace index lists documents only: source files there are read directly.
  if (sessionId && !isAbs && !(extractLowerExtension(lower.split('/').pop() || '') in PREVIEW_EXT_MAP)
    && (lower.startsWith('workspace/') || !projectId)) {
    return { mode: 'preview', target: `session-files/${sessionId}/${norm}` }
  }

  // Explicit canonical preview roots always go to FilePreviewPane
  if (/^(?:workspace|home-exports|project-exports)\//.test(lower)) {
    return { mode: 'preview', target: norm }
  }

  const projectPath = String(activeProject?.path || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')

  if (projectId && lower.startsWith('exports/')) {
    return { mode: 'preview', target: `project-exports/${projectId}/${norm.slice('exports/'.length)}` }
  }

  const projectFile = (relPath: string) => rendersInPreview(relPath)
    ? { mode: 'preview' as const, target: `project-files/${projectId}/${relPath}` }
    : { mode: 'project' as const, projectId, relPath }

  // Absolute path inside the active project
  if (projectId && projectPath) {
    const prefix = `${projectPath}/`
    const matchesPrefix =
      norm.startsWith(prefix) || norm.toLowerCase().startsWith(prefix.toLowerCase())
    if (matchesPrefix) {
      const relPath = norm.slice(prefix.length)
      if (relPath.toLowerCase().startsWith('exports/')) {
        return { mode: 'preview', target: `project-exports/${projectId}/${relPath.slice('exports/'.length)}` }
      }
      if (relPath && !relPath.split('/').includes('..')) {
        return projectFile(relPath)
      }
    }
  }

  // Relative project file path (not starting with `/`, `~/`, or a Windows drive)
  if (projectId && !isAbs && norm && !norm.split('/').includes('..') && !lower.startsWith('exports/')) {
    return projectFile(norm)
  }

  // Written elsewhere (a temp folder, another project): allowed because this session refers to it.
  if (sessionId && isAbs) {
    return { mode: 'preview', target: `session-files/${sessionId}/${norm.replace(/^\/(?=[a-zA-Z]:\/)/, '')}` }
  }

  return { mode: 'preview', target: rawTarget }
}

/** One entry per real file: a link and a code span often name the same one in different ways. */
export function uniqueFileTargets(
  refs: readonly string[], project: { id: string; path?: string | null } | null, sessionId?: string | null, listed: readonly string[] = [],
): Array<{ ref: string; target: string }> {
  const targetOf = (ref: string) => {
    const r = resolveChatFileTarget(ref, project, sessionId)
    return r.mode === 'project' ? `project-files/${r.projectId}/${r.relPath}` : r.target
  }
  // `exports/a.html` has two names: its own root and a path inside the project.
  const keyOf = (target: string) => target.replace(/^project-files\/([^/]+)\/exports\//, 'project-exports/$1/').toLowerCase()
  const seen = new Set(listed.map((ref) => keyOf(targetOf(ref))))
  const out: Array<{ ref: string; target: string }> = []
  for (const ref of refs) {
    const target = targetOf(ref)
    if (seen.has(keyOf(target))) continue
    seen.add(keyOf(target))
    out.push({ ref, target })
  }
  return out
}

export interface XlsxSheetData {
  name: string
  totalRows: number
  totalCols: number
  truncated?: boolean
  rowNumbers?: number[]
  rows: string[][]
}

export const MAX_CSV_ROWS = 1500
export const MAX_CSV_COLS = 48
export const MAX_CSV_TOTAL_CELLS = 24_000
export const MAX_CELL_CHARS = 400

export function parseCsvSheet(name: string, text: string, delimiter = ','): XlsxSheetData {
  const rows: string[][] = []
  const rowNumbers: number[] = []
  let row: string[] = []
  let cur = ''
  let inQuotes = false
  let truncated = false
  let hitRowOrCellLimit = false
  let cellCount = 0
  let maxCols = 0
  let sourceRowNum = 1

  const pushCell = (rawVal: string) => {
    if (row.length < MAX_CSV_COLS && cellCount < MAX_CSV_TOTAL_CELLS) {
      if (rawVal.length > MAX_CELL_CHARS) {
        truncated = true
        row.push(`${rawVal.slice(0, MAX_CELL_CHARS)}…`)
      } else {
        row.push(rawVal)
      }
      cellCount++
    } else {
      truncated = true
    }
  }

  const pushRow = () => {
    if (row.length > maxCols) maxCols = row.length
    rows.push(row)
    rowNumbers.push(sourceRowNum)
    sourceRowNum++
    row = []
  }

  const s = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inQuotes) {
      if (ch === '"' && s[i + 1] === '"') {
        if (cur.length <= MAX_CELL_CHARS) cur += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        if (cur.length <= MAX_CELL_CHARS) cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      pushCell(cur)
      cur = ''
    } else if (ch === '\n') {
      pushCell(cur)
      cur = ''
      pushRow()
      if (rows.length >= MAX_CSV_ROWS || cellCount >= MAX_CSV_TOTAL_CELLS) {
        hitRowOrCellLimit = true
        if (i + 1 < s.length) truncated = true
        break
      }
    } else if (cur.length <= MAX_CELL_CHARS) {
      cur += ch
    }
  }

  if (!hitRowOrCellLimit && s.length > 0 && !s.endsWith('\n')) {
    pushCell(cur)
    pushRow()
  }

  return {
    name,
    totalRows: rows.length,
    totalCols: maxCols,
    truncated,
    rowNumbers,
    rows,
  }
}

export const MAX_SINGLE_CANVAS_PIXELS = 3_600_000
const MAX_CANVAS_SIDE = 8192

export function pdfCanvasSize(width: number, height: number, requestedScale: number) {
  if (![width, height, requestedScale].every((v) => Number.isFinite(v) && v > 0)) {
    throw new Error('PDF 页面尺寸无效')
  }
  const scale = Math.min(
    requestedScale,
    Math.sqrt(MAX_SINGLE_CANVAS_PIXELS / width / height),
    MAX_CANVAS_SIDE / Math.max(width, height),
  )
  if (!scale) throw new Error('PDF 页面尺寸超出支持范围')
  const pixelsWide = Math.max(1, Math.floor(width * scale))
  const pixelsHigh = Math.max(1, Math.min(Math.floor(height * scale), Math.floor(MAX_SINGLE_CANVAS_PIXELS / pixelsWide)))
  return { scale, pixelsWide, pixelsHigh }
}
