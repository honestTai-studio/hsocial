import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, extname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { inflateRaw } from 'node:zlib'
import { HsocialError } from '../../dist/core/errors.js'
import { hsocialHome } from '../../dist/core/paths.js'

const inflateRawAsync = promisify(inflateRaw)

const MAX_PREVIEW_BYTES = 10 * 1024 * 1024 // 10 MiB raw (< 14 MiB Bridge frame guard)
const MAX_XLSX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024 // 16 MiB total decompressed ZIP budget
const MAX_XLSX_SHEETS = 12
const MAX_XLSX_ROWS = 1500
const MAX_XLSX_COLS = 48
const MAX_XLSX_TOTAL_CELLS = 24_000
const MAX_CELL_CHARS = 400
const MAX_XLSX_JSON_BYTES = 3 * 1024 * 1024 // 3 MiB JSON budget for XLSX payload
const FILE_INDEX_TTL_MS = 1500

export const PREVIEW_EXT_MAP = {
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

const IGNORED_WORKSPACE_NAMES = new Set(['AGENTS.md', 'CLAUDE.md', '.mcp.json', '.DS_Store'])

// One index per set of folders, so a conversation's list never rescans every other project.
const indexes = new Map()

export function invalidatePreviewFileCache() {
  indexes.clear()
}

export function classifyPreviewExtension(fileName) {
  const ext = extname(String(fileName || '')).toLowerCase()
  const info = PREVIEW_EXT_MAP[ext]
  if (!info) return null
  return { ext, kind: info.kind, mime: info.mime }
}

function authorizedRoots(projects = []) {
  const home = hsocialHome()
  return [
    { prefix: 'workspace', dir: join(home, 'workspace') },
    { prefix: 'home-exports', dir: join(home, 'exports') },
    // Only the host's registry can add roots. Never accept a path from the client.
    ...projects.filter((p) => /^prj_[\w-]+$/.test(p.id) && p.path).map((p) => ({
      prefix: `project-exports/${p.id}`, dir: join(p.path, 'exports'), project: p,
    })),
  ]
}

function isInsideRealRoot(targetReal, rootReal) {
  return targetReal === rootReal || targetReal.startsWith(`${rootReal}${sep}`)
}

async function walkAuthorizedRoot(rootEntry, outList) {
  let rootReal
  try {
    if (rootEntry.project && !(await lstat(rootEntry.project.path)).isDirectory()) return
    const st = await lstat(rootEntry.dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return
    rootReal = await realpath(rootEntry.dir)
    if (rootEntry.project && rootReal !== join(await realpath(rootEntry.project.path), 'exports')) return
  } catch {
    return
  }

  const scanDir = async (curDir, curDepth) => {
    if (curDepth > 5) return
    let entries = []
    try {
      entries = await readdir(curDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue
      if (curDepth === 0 && rootEntry.prefix === 'workspace' && IGNORED_WORKSPACE_NAMES.has(entry.name)) {
        continue
      }
      const fullPath = join(curDir, entry.name)
      let st
      try {
        st = await lstat(fullPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        await scanDir(fullPath, curDepth + 1)
        continue
      }
      if (!st.isFile() || (rootEntry.project && st.nlink > 1)) continue
      const cls = classifyPreviewExtension(entry.name)
      if (!cls) continue
      let fileReal
      try {
        fileReal = await realpath(fullPath)
      } catch {
        continue
      }
      if (!isInsideRealRoot(fileReal, rootReal)) continue
      const relInside = relative(rootReal, fileReal).split(sep).join('/')
      const relPath = `${rootEntry.prefix}/${relInside}`
      outList.push({
        id: relPath,
        name: entry.name,
        ...(rootEntry.project && { projectId: rootEntry.project.id, projectName: rootEntry.project.name }),
        relPath,
        realPath: fileReal,
        ext: cls.ext,
        kind: cls.kind,
        mime: cls.mime,
        size: st.size,
        mtimeMs: st.mtimeMs,
        updatedAt: new Date(st.mtimeMs).toISOString(),
      })
    }
  }

  await scanDir(rootReal, 0)
}

/**
 * `scope`: a project id lists that project's exports, null lists the default workspace,
 * and undefined lists everything. `root` narrows it to one canonical prefix.
 */
export async function listPreviewableFiles(options = {}) {
  const { scope, root: only } = options
  const roots = authorizedRoots(options.projects).filter((r) =>
    (scope === undefined || (r.project?.id ?? null) === (scope || null)) && (!only || r.prefix === only))
  const home = JSON.stringify(roots.map(({ prefix, dir, project }) => [prefix, dir, project?.name]))
  const now = Date.now()
  const cached = indexes.get(home)
  if (!options.forceRefresh && cached?.files.length > 0 && now - cached.at < FILE_INDEX_TTL_MS) return cached.files
  const items = []
  for (const root of roots) {
    await walkAuthorizedRoot(root, items)
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const [key, entry] of indexes) if (now - entry.at >= FILE_INDEX_TTL_MS) indexes.delete(key)
  indexes.set(home, { at: now, files: items })
  return items
}

function normalizePosixPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
}

function parseTargetQuery(rawTarget) {
  let s = String(rawTarget || '').trim()
  if (!s) return { query: '', explicitDotWorkspace: false }
  let explicitDotWorkspace = false
  if (/^file:\/\//i.test(s)) {
    try {
      const url = new URL(s)
      if (url.host || url.search || url.hash) throw new Error()
      s = fileURLToPath(url)
    } catch {
      throw new HsocialError('USAGE', '本地预览文件 URL 无效')
    }
  } else if (/^\.[\\/]/.test(s)) {
    explicitDotWorkspace = true
  }
  return {
    query: normalizePosixPath(s),
    explicitDotWorkspace,
  }
}

export async function resolvePreviewTarget(rawTarget, options = {}) {
  const { query: q, explicitDotWorkspace } = parseTargetQuery(rawTarget)
  if (!q) {
    throw new HsocialError('USAGE', '未指定要预览的文件名或路径')
  }
  if (q.split('/').includes('..')) {
    throw new HsocialError('USAGE', '预览文件路径不允许包含上级目录跳转 (..)')
  }

  // A new same-named export can change the preferred result or make an operation ambiguous.
  const fresh = Boolean(options.forceRefresh || options.requireUnique || (!explicitDotWorkspace && !/^(workspace|home-exports)\//.test(q)))
  // A canonical path names its folder: only that one has to be read.
  const root = explicitDotWorkspace ? 'workspace'
    : /^(?:workspace|home-exports|project-exports\/[^/]+)(?=\/)/.exec(q)?.[0]
  let files = await listPreviewableFiles({ projects: options.projects, root, forceRefresh: fresh })
  const findIn = (list) => {
    const caseFold = process.platform === 'win32' || process.platform === 'darwin'

    // 0. Explicit `./...` always refers to the ACP session working directory (`~/.hsocial/workspace/`) (R2-H3)
    if (explicitDotWorkspace) {
      const wsRel = `workspace/${q}`
      const wsExact = list.find((f) =>
        caseFold ? f.relPath.toLowerCase() === wsRel.toLowerCase() : f.relPath === wsRel,
      )
      return wsExact ? { item: wsExact, candidates: [wsExact] } : null
    }

    // 1. Exact canonical relPath match (`workspace/...` or `home-exports/...`)
    const exactRel = list.find((f) => f.relPath === q) ??
      (caseFold && list.find((f) => f.relPath.toLowerCase() === q.toLowerCase()))
    if (exactRel) return { item: exactRel, candidates: [exactRel] }
    // Canonical roots are reserved. A missing canonical file cannot refer to a nested folder of that name.
    if (/^(workspace|home-exports|project-exports)\//.test(caseFold ? q.toLowerCase() : q)) return null

    // 2. Exact realPath match (cross-platform normalized, case-insensitive on win32/darwin)
    const exactReal = list.find((f) => {
      const rp = normalizePosixPath(f.realPath)
      return caseFold ? rp.toLowerCase() === q.toLowerCase() : rp === q
    })
    if (exactReal) return { item: exactReal, candidates: [exactReal] }

    // 3. Explicit sub-path match (contains `/`, e.g. `exports/report.html`): NEVER fall back to bare basename!
    if (q.includes('/')) {
      const candidateRelPaths = [`workspace/${q}`]
      if ((caseFold ? q.toLowerCase() : q).startsWith('exports/')) {
        candidateRelPaths.push(`home-exports/${q.slice('exports/'.length)}`)
      } else {
        candidateRelPaths.push(`home-exports/${q}`)
      }
      const subMatches = []
      const seenRel = new Set()
      for (const expectedRel of candidateRelPaths) {
        for (const f of list) {
          const hit = caseFold
            ? f.relPath.toLowerCase() === expectedRel.toLowerCase()
            : f.relPath === expectedRel
          if (hit && !seenRel.has(f.relPath)) {
            seenRel.add(f.relPath)
            subMatches.push(f)
          }
        }
      }
      if (subMatches.length > 0) {
        return { item: subMatches[0], candidates: subMatches }
      }
      return null
    }

    // 4. Bare filename match (no directory specified)
    const baseMatches = list.filter(
      (f) => !f.projectId && (f.name === q || (caseFold && f.name.toLowerCase() === q.toLowerCase())),
    )
    if (baseMatches.length > 0) {
      return { item: baseMatches[0], candidates: baseMatches }
    }
    return null
  }

  let matched = findIn(files)
  if (!matched && !fresh) {
    // Refresh once in case the file was just created milliseconds ago by an ACP agent
    files = await listPreviewableFiles({ projects: options.projects, root, forceRefresh: true })
    matched = findIn(files)
  }

  if (!matched) {
    throw new HsocialError('USAGE', `未在工作区或导出目录中找到可预览文件：${basename(q)}`, {
      hint: '请将可预览的文档放在工作区或已注册项目的 exports 目录中',
    })
  }

  if (options.requireUnique && matched.candidates.length > 1) {
    throw new HsocialError(
      'USAGE',
      `存在多个同名文件「${matched.item.name}」，请先在右侧文档列表中选择具体目录版本后再执行系统打开`,
      { detail: { candidates: matched.candidates.map((c) => c.relPath) } },
    )
  }

  return matched
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code)
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const n = parseInt(hex, 16)
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''
    })
}

function clampCellTextWithFlag(str) {
  const s = String(str || '')
  if (s.length > MAX_CELL_CHARS) {
    return { text: `${s.slice(0, MAX_CELL_CHARS)}…`, clamped: true }
  }
  return { text: s, clamped: false }
}

async function readZipEntries(buf, wantedEntry = null) {
  const entries = new Map()
  let eocdOffset = -1
  const minPos = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) return { entries, zipTruncated: false }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
    throw new HsocialError('USAGE', '暂不支持超大 ZIP64 格式文档内联解析，请点击「外部打开」查看')
  }

  let remainingDecompressBudget = MAX_XLSX_UNCOMPRESSED_BYTES
  let zipTruncated = false
  let ptr = cdOffset
  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break
    const method = buf.readUInt16LE(ptr + 10)
    const compSize = buf.readUInt32LE(ptr + 20)
    const uncompSize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localHeaderOffset = buf.readUInt32LE(ptr + 42)
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8')
    ptr += 46 + nameLen + extraLen + commentLen

    const isWanted = wantedEntry
      ? wantedEntry(name)
      : name === 'xl/sharedStrings.xml' ||
        name === 'xl/workbook.xml' ||
        name === 'xl/_rels/workbook.xml.rels' ||
        /^xl\/worksheets\/[^/]+\.xml$/i.test(name)
    if (!isWanted) {
      continue
    }

    if (uncompSize > remainingDecompressBudget) {
      zipTruncated = true
      continue
    }
    if (localHeaderOffset + 30 > buf.length) continue
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) continue
    const slice = buf.subarray(dataStart, dataEnd)
    try {
      let outBuf = null
      if (method === 0) {
        if (slice.length > remainingDecompressBudget) {
          zipTruncated = true
          continue
        }
        outBuf = slice
      } else if (method === 8) {
        outBuf = await inflateRawAsync(slice, { maxOutputLength: remainingDecompressBudget })
      }
      if (outBuf) {
        remainingDecompressBudget -= outBuf.length
        entries.set(name, outBuf)
      }
    } catch {
      zipTruncated = true
    }
  }
  return { entries, zipTruncated }
}

function excelColToIndex(colLetters) {
  let n = 0
  for (let i = 0; i < colLetters.length; i++) {
    n = n * 26 + (colLetters.charCodeAt(i) - 64)
  }
  return Math.max(0, n - 1)
}

export async function parseXlsxBuffer(buf) {
  const { entries: zip, zipTruncated } = await readZipEntries(buf)
  if (zip.size === 0) return { sheets: [], truncated: zipTruncated }

  // 1. Shared strings
  const sharedStrings = []
  const sstBuf = zip.get('xl/sharedStrings.xml')
  if (sstBuf) {
    const sstXml = sstBuf.toString('utf8')
    const siRe = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g
    let m
    while ((m = siRe.exec(sstXml)) !== null) {
      const inner = m[1] || ''
      const parts = []
      const tRe = /<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g
      let tm
      while ((tm = tRe.exec(inner)) !== null) {
        parts.push(decodeXmlEntities(tm[1]))
      }
      sharedStrings.push(clampCellTextWithFlag(parts.join('')))
    }
  }

  // 2. Workbook sheet names & relationships
  const relMap = new Map()
  const relsBuf = zip.get('xl/_rels/workbook.xml.rels')
  if (relsBuf) {
    const relsXml = relsBuf.toString('utf8')
    const relRe = /<Relationship\b([^>]+?)\/?>/g
    let rm
    while ((rm = relRe.exec(relsXml)) !== null) {
      const attrs = rm[1]
      const id = /\bId="([^"]+)"/.exec(attrs)?.[1]
      const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1]
      if (id && target) {
        const cleanTarget = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
        relMap.set(id, cleanTarget)
      }
    }
  }

  const sheetDefs = []
  const wbBuf = zip.get('xl/workbook.xml')
  if (wbBuf) {
    const wbXml = wbBuf.toString('utf8')
    const shRe = /<sheet\b([^>]+?)\/?>/g
    let sm
    while ((sm = shRe.exec(wbXml)) !== null) {
      const attrs = sm[1]
      const name = decodeXmlEntities(/\bname="([^"]+)"/.exec(attrs)?.[1] || `Sheet${sheetDefs.length + 1}`)
      const rId = /\br:id="([^"]+)"/.exec(attrs)?.[1]
      const entryPath = (rId && relMap.get(rId)) || `xl/worksheets/sheet${sheetDefs.length + 1}.xml`
      sheetDefs.push({ name, entryPath })
    }
  }
  if (sheetDefs.length === 0) {
    for (const key of zip.keys()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(key)) {
        sheetDefs.push({ name: basename(key, '.xml'), entryPath: key })
      }
    }
  }

  // 3. Parse worksheets under strict cell & byte budget
  let workbookTruncated = zipTruncated || sheetDefs.length > MAX_XLSX_SHEETS
  let totalCellsBudget = MAX_XLSX_TOTAL_CELLS
  let jsonBytes = 0
  const sheets = []

  for (const def of sheetDefs.slice(0, MAX_XLSX_SHEETS)) {
    const wsBuf = zip.get(def.entryPath)
    if (!wsBuf) {
      sheets.push({
        name: def.name,
        totalRows: 0,
        totalCols: 0,
        truncated: true,
        rowNumbers: [],
        rows: [],
      })
      workbookTruncated = true
      continue
    }
    const wsXml = wsBuf.toString('utf8')
    const rows = []
    const rowNumbers = []
    let maxCols = 0
    let sheetTruncated = false
    let prevRowNum = 0
    const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g
    let rowMatch

    while ((rowMatch = rowRe.exec(wsXml)) !== null) {
      const rowAttrs = rowMatch[1] || ''
      const rowXml = rowMatch[2]
      const parsedRowNum = Number(/\br="(\d+)"/.exec(rowAttrs)?.[1] || 0)
      const actualRowNum = parsedRowNum > 0 ? parsedRowNum : prevRowNum + 1
      prevRowNum = actualRowNum

      // Self-closing empty row `<row r="1"/>`: advance row counter without swallowing subsequent rows (R2-M3)
      if (rowXml === undefined) {
        continue
      }

      if (rows.length >= MAX_XLSX_ROWS || totalCellsBudget <= 0 || jsonBytes >= MAX_XLSX_JSON_BYTES) {
        sheetTruncated = true
        workbookTruncated = true
        break
      }

      const rowArr = []
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
      let cellMatch
      let nextColIdx = 0
      while ((cellMatch = cellRe.exec(rowXml)) !== null) {
        const attrs = cellMatch[1] || ''
        const inner = cellMatch[2] || ''
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1]
        const colIdx = ref ? excelColToIndex(ref) : nextColIdx
        nextColIdx = colIdx + 1
        if (colIdx >= MAX_XLSX_COLS) {
          sheetTruncated = true
          workbookTruncated = true
          continue
        }

        const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] || ''
        let val = ''
        if (cellType === 'inlineStr') {
          const tParts = []
          const tRe = /<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g
          let tm
          while ((tm = tRe.exec(inner)) !== null) tParts.push(decodeXmlEntities(tm[1]))
          const clamped = clampCellTextWithFlag(tParts.join(''))
          val = clamped.text
          if (clamped.clamped) {
            sheetTruncated = true
            workbookTruncated = true
          }
        } else {
          const rawV = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? ''
          if (cellType === 's') {
            const idx = rawV.trim() ? Number(rawV) : -1
            const entry = Number.isInteger(idx) ? sharedStrings[idx] : undefined
            val = entry ? entry.text : ''
            if (entry?.clamped) {
              sheetTruncated = true
              workbookTruncated = true
            }
          } else if (cellType === 'b') {
            val = rawV === '' ? '' : rawV === '1' ? 'TRUE' : 'FALSE'
          } else {
            const clamped = clampCellTextWithFlag(decodeXmlEntities(rawV))
            val = clamped.text
            if (clamped.clamped) {
              sheetTruncated = true
              workbookTruncated = true
            }
          }
        }
        // Sparse columns materialize as empty strings too. Charge the actual encoded bytes, including escapes.
        const added = Math.max(0, colIdx + 1 - rowArr.length)
        const cost = Buffer.byteLength(JSON.stringify(val)) + 1 + Math.max(0, added - 1) * 3
        if (added > totalCellsBudget || jsonBytes + cost > MAX_XLSX_JSON_BYTES) {
          sheetTruncated = workbookTruncated = true
          break
        }
        while (rowArr.length <= colIdx) rowArr.push('')
        rowArr[colIdx] = val
        totalCellsBudget -= added
        jsonBytes += cost
      }
      if (!rowArr.length) continue
      if (rowArr.length > maxCols) maxCols = rowArr.length
      rowNumbers.push(actualRowNum)
      rows.push(rowArr)
    }

    sheets.push({
      name: def.name,
      totalRows: rows.length,
      totalCols: maxCols,
      truncated: sheetTruncated,
      rowNumbers,
      rows,
    })
  }

  return { sheets, truncated: workbookTruncated }
}

function extractDrawingParagraphs(xml) {
  const lines = []
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi
  let pm
  while ((pm = pRe.exec(String(xml || ''))) !== null && lines.length < 80) {
    const runs = []
    const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/gi
    let tm
    while ((tm = tRe.exec(pm[1])) !== null) {
      runs.push(decodeXmlEntities(tm[1]))
    }
    const line = runs.join('').replace(/\s+/g, ' ').trim()
    if (line) lines.push(line.slice(0, 600))
  }
  return lines
}

export async function parsePptxBuffer(buf) {
  const { entries, zipTruncated } = await readZipEntries(
    buf,
    (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name) || /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name),
  )
  const slideKeys = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/i.exec(a)?.[1] || 0)
      const nb = Number(/slide(\d+)\.xml$/i.exec(b)?.[1] || 0)
      return na - nb
    })

  const maxSlides = 80
  const slides = []
  for (const key of slideKeys.slice(0, maxSlides)) {
    const num = Number(/slide(\d+)\.xml$/i.exec(key)?.[1] || slides.length + 1)
    const xml = entries.get(key)?.toString('utf8') || ''
    const paragraphs = extractDrawingParagraphs(xml)
    const notesXml = entries.get(`ppt/notesSlides/notesSlide${num}.xml`)?.toString('utf8') || ''
    const notes = extractDrawingParagraphs(notesXml).filter((l) => !/^\d+$/.test(l)).join('\n')
    slides.push({
      index: num,
      title: paragraphs[0] || `Slide ${num}`,
      bullets: paragraphs.slice(1),
      notes: notes.slice(0, 1200),
    })
  }
  return {
    slides,
    totalSlides: slideKeys.length,
    truncated: zipTruncated || slideKeys.length > maxSlides,
  }
}

/** Files too big for one message. The panel reads them in pieces and plays them from memory. */
const STREAM_KINDS = new Set(['video', 'audio', 'image', 'pdf', 'docx'])
/** Tables and text are useful from the top, so a big one shows its beginning. */
const HEAD_KINDS = new Set(['csv', 'text', 'markdown', 'json'])
const MAX_STREAM_BYTES = 256 * 1024 * 1024
const HEAD_BYTES = 2 * 1024 * 1024
export const PREVIEW_CHUNK_BYTES = 4 * 1024 * 1024

/** One piece of an already authorized file. `version` is the file the first piece came from. */
export async function readItemChunk(item, offset, version) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HsocialError('USAGE', '读取位置无效')
  const handle = await open(item.realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_STREAM_BYTES || offset >= stat.size || (await realpath(item.realPath)) !== item.realPath ||
        version !== `${new Date(stat.mtimeMs).toISOString()}:${stat.size}`) {
      throw new HsocialError('USAGE', '预览文件已变更，请刷新后重试')
    }
    const buf = Buffer.alloc(Math.min(PREVIEW_CHUNK_BYTES, stat.size - offset))
    let read = 0
    while (read < buf.length) {
      const { bytesRead } = await handle.read(buf, read, buf.length - read, offset + read)
      if (!bytesRead) throw new HsocialError('USAGE', '预览文件读取不完整，请刷新后重试')
      read += bytesRead
    }
    return { offset, data: buf.toString('base64') }
  } finally {
    await handle.close()
  }
}

export async function readPreviewFilePayload(rawTarget, options = {}) {
  const { item, candidates } = await resolvePreviewTarget(rawTarget, {
    projects: options.projects,
    forceRefresh: Boolean(options.forceRefresh),
  })
  return readItemPayload(item, candidates, options)
}

/** Reads an already authorized file into the shape the preview panel renders. */
export async function readItemPayload(item, candidates = [], options = {}) {
  const liveStat = await lstat(item.realPath).catch(() => null)
  if (!liveStat || !liveStat.isFile() || liveStat.isSymbolicLink()) {
    throw new HsocialError('USAGE', `文件 ${item.name} 已被移除或不可读取，请刷新列表后重试`)
  }
  const publicMeta = {
    id: item.id,
    name: item.name,
    ...(item.projectId && { projectId: item.projectId, projectName: item.projectName }),
    relPath: item.relPath,
    ext: item.ext,
    kind: item.kind,
    mime: item.mime,
    ...(item.revealOnly && { revealOnly: true }),
    size: liveStat.size,
    updatedAt: new Date(liveStat.mtimeMs).toISOString(),
    ambiguousCandidates: candidates.length > 1 ? candidates.map((c) => c.relPath) : undefined,
  }

  const oversized = liveStat.size > MAX_PREVIEW_BYTES
  if (oversized && options.stream && STREAM_KINDS.has(item.kind) && liveStat.size <= MAX_STREAM_BYTES) {
    return { file: publicMeta, encoding: 'stream' }
  }
  const headOnly = oversized && HEAD_KINDS.has(item.kind)
  if (oversized && !headOnly) {
    throw new HsocialError(
      'USAGE',
      `文件 ${item.name} 体积 (${(liveStat.size / 1024 / 1024).toFixed(1)} MB) 超过右侧栏内联预览上限 (10 MB)，可点击右上角「外部打开」查看`,
      { detail: { file: publicMeta } },
    )
  }

  // A cached index may outlive a directory rename or a file replacement.
  const handle = await open(item.realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let buf
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || (item.relPath.startsWith('project-exports/') && stat.nlink > 1) || stat.dev !== liveStat.dev || stat.ino !== liveStat.ino ||
        stat.size !== liveStat.size || (await realpath(item.realPath)) !== item.realPath) {
      throw new HsocialError('USAGE', '预览文件已变更，请刷新后重试')
    }
    buf = Buffer.alloc(headOnly ? HEAD_BYTES : stat.size)
    let offset = 0
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset)
      if (!bytesRead) throw new HsocialError('USAGE', '预览文件读取不完整，请刷新后重试')
      offset += bytesRead
    }
  } finally {
    await handle.close()
  }

  // Fetch office originals on demand, separately from parsed slides and tables.
  if (options.original && (item.kind === 'pptx' || item.kind === 'xlsx')) {
    return { file: publicMeta, encoding: 'base64', base64: buf.toString('base64') }
  }

  if (item.kind === 'xlsx') {
    const parsed = await parseXlsxBuffer(buf)
    return {
      file: publicMeta,
      encoding: 'xlsx',
      sheets: parsed.sheets,
      truncated: parsed.truncated,
    }
  }

  if (item.kind === 'pptx') {
    const parsed = await parsePptxBuffer(buf)
    return {
      file: publicMeta,
      encoding: 'pptx',
      slides: parsed.slides,
      totalSlides: parsed.totalSlides,
      truncated: parsed.truncated,
    }
  }

  if (item.kind === 'docx' || item.kind === 'pdf' || item.kind === 'image' || item.kind === 'video' || item.kind === 'audio') {
    return {
      file: publicMeta,
      encoding: 'base64',
      base64: buf.toString('base64'),
    }
  }

  if (buf.includes(0)) return { file: { ...publicMeta, kind: 'binary' }, encoding: 'binary' }

  return {
    file: publicMeta,
    encoding: 'utf8',
    // The cut can fall inside a line or a character.
    text: headOnly ? buf.toString('utf8', 0, buf.lastIndexOf(10) + 1 || buf.length) : buf.toString('utf8'),
    ...(headOnly && { truncated: true }),
  }
}

function spawnDetachedAndVerify(command, args, options = {}) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    let settled = false
    let graceTimer = null
    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: true,
      ...options,
    })
    const finish = (err) => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      if (err) {
        rejectSpawn(new HsocialError('ERROR', `调用系统打开文件失败：${err.message}`))
      } else {
        child.unref()
        resolveSpawn()
      }
    }
    child.once('error', (err) => finish(err))
    child.once('exit', (code) => {
      if (code && code !== 0) {
        finish(new Error(`${command} 退出码 ${code}`))
      } else {
        finish(null)
      }
    })
    child.once('spawn', () => {
      graceTimer = setTimeout(() => finish(null), 180)
    })
  })
}

export async function openPreviewFileInOs(rawTarget, reveal = false, projects = []) {
  const { item } = await resolvePreviewTarget(rawTarget, { requireUnique: true, projects })
  return openFileInOs(item, reveal)
}

export async function openFileInOs(item, reveal = false) {
  if (process.platform === 'darwin') {
    const args = reveal ? ['-R', item.realPath] : [item.realPath]
    await spawnDetachedAndVerify('open', args)
    return { ok: true, name: item.name, relPath: item.relPath }
  }
  if (process.platform === 'win32') {
    if (reveal) {
      await spawnDetachedAndVerify('explorer.exe', [`/select,${item.realPath}`], { windowsHide: true })
    } else {
      await spawnDetachedAndVerify('rundll32.exe', ['url.dll,FileProtocolHandler', item.realPath], {
        windowsHide: true,
      })
    }
    return { ok: true, name: item.name, relPath: item.relPath }
  }
  await spawnDetachedAndVerify('xdg-open', [reveal ? join(item.realPath, '..') : item.realPath])
  return { ok: true, name: item.name, relPath: item.relPath }
}
