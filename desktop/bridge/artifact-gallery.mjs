// The Artifacts page: every finished file agents made on this computer, across all projects.
// Published artifacts and files in the export folders are one list, keyed by the real file.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { hsocialHome } from '../../dist/core/paths.js'
import { isAgentFileTarget, resolveAgentFile } from './agent-files.mjs'
import { artifactPaths } from './artifact-paths.mjs'
import { sanitizeArtifacts } from './artifacts.mjs'
import { classifyPreviewExtension, listPreviewableFiles, resolvePreviewTarget } from './file-preview.mjs'

const run = promisify(execFile)
/** Data and config files are working material, not something made to be looked at. */
const SHOWN = new Set(['html', 'docx', 'pptx', 'pdf', 'video', 'xlsx', 'csv', 'markdown', 'svg', 'image', 'audio'])
const MAX_ITEMS = 1000
const MAX_HTML_THUMB = 6 * 1024 * 1024
const MAX_IMAGE_THUMB = 6 * 1024 * 1024
const MAX_THUMB_FILES = 400
const WRITE_RE = /^(?:write|create|edit|multiedit)\s+(.+)$/i

const foldCase = process.platform === 'darwin' || process.platform === 'win32'
const pathKey = (path) => (foldCase ? path.toLowerCase() : path)

/** session id -> { stamp, refs: Map<path key, first mention> }. A session is only read again once it changed. */
const mentions = new Map()

function sessionMentions(session) {
  const stamp = `${session.updatedAt}:${session.entries?.length || 0}`
  const cached = mentions.get(session.id)
  if (cached?.stamp === stamp) return cached.refs
  const refs = new Map()
  const base = session.projectId ? session.projectPath : join(hsocialHome(), 'workspace')
  const add = (raw, at) => {
    let path = raw
    if (/^file:\/\//i.test(path)) {
      try { path = fileURLToPath(path) } catch { return }
    } else if (path.startsWith('~/')) path = join(homedir(), path.slice(2))
    if (!classifyPreviewExtension(path) || (!isAbsolute(path) && !base)) return
    const key = pathKey(isAbsolute(path) ? resolve(path) : resolve(base, path))
    if (!refs.has(key)) refs.set(key, at || session.createdAt || '')
  }
  for (const entry of session.entries || []) {
    if (entry.kind === 'assistant') for (const path of artifactPaths(entry.text)) add(path, entry.at)
    else if (entry.kind === 'tool') {
      const written = WRITE_RE.exec(String(entry.command || ''))
      if (written) add(written[1].trim(), entry.at)
    }
  }
  mentions.set(session.id, { stamp, refs })
  return refs
}

export async function listGallery({ manager, store, forceRefresh = false }) {
  const sessions = store.state.acpSessions || []
  const items = new Map()
  for (const file of await listPreviewableFiles({ projects: manager.projects, forceRefresh })) {
    if (!SHOWN.has(file.kind)) continue
    items.set(pathKey(file.realPath), {
      target: file.relPath, name: file.name, title: file.name, kind: file.kind, ext: file.ext, size: file.size,
      updatedAt: file.mtimeMs, projectId: file.projectId ?? null, projectName: file.projectName ?? null, published: false,
    })
  }

  for (const session of sessions) {
    for (const artifact of sanitizeArtifacts(session.artifacts)) {
      const target = artifact.projectId
        ? `project-files/${artifact.projectId}/${artifact.relPath}` : `session-files/${session.id}/${artifact.relPath}`
      const found = await resolveAgentFile(target, { manager, store }).catch(() => null)
      if (!found) continue
      const key = pathKey(found.item.realPath)
      const item = items.get(key) || {
        target, name: found.item.name, kind: artifact.kind, ext: found.item.ext, size: found.item.size,
        updatedAt: found.item.mtimeMs, projectId: artifact.projectId ?? null, projectName: found.item.projectName ?? null,
      }
      // The same file can be published from several conversations: the latest one names it.
      if (item.published && item.publishedAt >= artifact.updatedAt) continue
      items.set(key, {
        ...item, title: artifact.title, published: true, publishedAt: artifact.updatedAt,
        sessionId: session.id, sessionTitle: session.title, agentId: session.agentId,
      })
    }
  }

  // An export that was never published still belongs to the conversation that first mentioned it.
  const live = new Set(sessions.map((s) => s.id))
  for (const id of mentions.keys()) if (!live.has(id)) mentions.delete(id)
  const first = new Map()
  for (const session of sessions) {
    for (const [key, at] of sessionMentions(session)) {
      if (!first.has(key) || at < first.get(key).at) first.set(key, { at, session })
    }
  }
  for (const [key, item] of items) {
    const source = !item.sessionId && first.get(key)?.session
    if (source) Object.assign(item, { sessionId: source.id, sessionTitle: source.title, agentId: source.agentId })
  }
  const all = [...items.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  return {
    total: all.length,
    items: all.slice(0, MAX_ITEMS).map(({ publishedAt, sessionTitle, ...item }) => ({
      ...item, ...(sessionTitle ? { sessionTitle: String(sessionTitle).split('\n')[0].slice(0, 80) } : {}),
    })),
  }
}

export async function resolveAnyTarget(target, { manager, store }) {
  return isAgentFileTarget(target)
    ? resolveAgentFile(target, { manager, store })
    : resolvePreviewTarget(target, { projects: manager.projects })
}

/** Which of these preview targets exist, so a reply never offers a file that is not there. */
export async function probeTargets(targets, context) {
  const list = (Array.isArray(targets) ? targets : []).slice(0, 60).map(String)
  const found = await Promise.all(list.map((target) => resolveAnyTarget(target, context).then(() => true, () => false)))
  return { missing: list.filter((_, i) => !found[i]) }
}

async function readHead(item, limit) {
  const handle = await open(item.realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile()) return null
    const buf = Buffer.alloc(Math.min(info.size, limit))
    let offset = 0
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    return buf.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

let queue = Promise.resolve()

/** macOS renders the first page or frame of almost anything. One at a time, cached per file version. */
async function quickLook(item) {
  const dir = join(hsocialHome(), 'cache', 'thumbs')
  const info = await lstat(item.realPath)
  const file = join(dir, `${createHash('sha256').update(`${item.realPath}:${info.mtimeMs}:${info.size}`).digest('hex').slice(0, 32)}.png`)
  const cached = async () => ((await lstat(file).catch(() => null))?.isFile() ? readHead({ realPath: file }, MAX_IMAGE_THUMB) : null)
  const ready = await cached()
  if (ready) return ready
  const job = queue.then(async () => {
    const again = await cached()
    if (again) return again
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temp = await mkdtemp(join(dir, 'tmp-'))
    try {
      await run('/usr/bin/qlmanage', ['-t', '-s', '640', '-o', temp, item.realPath], { timeout: 12_000 })
      const [made] = (await readdir(temp)).filter((name) => name.endsWith('.png'))
      if (!made) return null
      await rename(join(temp, made), file)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    const names = (await readdir(dir)).filter((name) => name.endsWith('.png'))
    if (names.length > MAX_THUMB_FILES) {
      const aged = await Promise.all(names.map(async (name) => ({ name, at: (await stat(join(dir, name)).catch(() => null))?.mtimeMs || 0 })))
      aged.sort((a, b) => a.at - b.at)
      await Promise.all(aged.slice(0, names.length - MAX_THUMB_FILES).map(({ name }) => unlink(join(dir, name)).catch(() => {})))
    }
    return cached()
  })
  queue = job.catch(() => {})
  return job.catch(() => null)
}

/** What a card shows: a page to render, a picture, or the first lines. Empty means a plain type tile. */
export async function galleryThumb(target, context) {
  const { item } = await resolveAnyTarget(String(target || ''), context)
  const info = await lstat(item.realPath)
  if (item.kind === 'html') return info.size <= MAX_HTML_THUMB ? { html: (await readHead(item, MAX_HTML_THUMB)).toString('utf8') } : {}
  if (item.kind === 'markdown' || item.kind === 'csv') return { text: (await readHead(item, 1800)).toString('utf8').replace(/\uFFFD+$/, '') }
  if (item.kind === 'svg') {
    return info.size <= 1024 * 1024 ? { image: `data:image/svg+xml;base64,${(await readHead(item, 1024 * 1024)).toString('base64')}` } : {}
  }
  if (item.kind === 'audio') return {}
  if (process.platform === 'darwin') {
    const png = await quickLook(item)
    if (png) return { image: `data:image/png;base64,${png.toString('base64')}` }
  }
  if (item.kind === 'image' && info.size <= MAX_IMAGE_THUMB) {
    return { image: `data:${classifyPreviewExtension(`x${extname(item.realPath)}`).mime};base64,${(await readHead(item, MAX_IMAGE_THUMB)).toString('base64')}` }
  }
  return {}
}
