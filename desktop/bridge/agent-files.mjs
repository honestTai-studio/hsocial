// Preview of files an agent produced outside the export folders. Two kinds of target:
//   project-files/<projectId>/<relative path>   any file of a registered project
//   session-files/<sessionId>/<path>            a file this session's agent wrote or mentioned, or one in the workspace
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, sep } from 'node:path'
import { HsocialError } from '../../dist/core/errors.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { classifyPreviewExtension, openFileInOs, readItemPayload, readPreviewFilePayload, resolvePreviewTarget } from './file-preview.mjs'

const TARGET_RE = /^(project-files|session-files)\/([\w-]{1,80})\/(.+)$/s
const WRITE_TOOL_RE = /^(write|create|edit|multiedit|notebookedit|apply_patch|str_replace_editor)\s/i
// Handing anything else to the OS could run it (scripts, installers, app bundles).
const OPENABLE_EXTS = new Set(['.doc', '.ppt', '.xls', '.key', '.pages', '.numbers', '.heic', '.tiff', '.tif', '.psd'])

export const isAgentFileTarget = (target) => TARGET_RE.test(String(target || ''))

const slashes = (value) => String(value || '').replace(/\\/g, '/')

/** `/a/b.png` must not be matched by a mention of `/a/b.png.key` or `/x/a/b.png`. */
function containsPath(text, path) {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    const before = text[at - 1] || ''
    const after = text.slice(at + path.length, at + path.length + 2)
    if (!/[\p{L}\p{N}_.~-]/u.test(before) && !/^(?:[\p{L}\p{N}_/-]|\.[\p{L}\p{N}_])/u.test(after)) return true
  }
  return false
}

export function sessionMentionsFile(session, path) {
  const wanted = slashes(path)
  const encoded = encodeURI(wanted)
  return (session?.entries || []).some((entry) => {
    if (entry?.kind === 'assistant') {
      // file:///a/b.png: the slash before the path belongs to the URL.
      const text = slashes(entry.text).replace(/file:\/\/(?=\/)/gi, ' ').replace(/file:\/\/\//gi, ' ')
      return containsPath(text, wanted) || (encoded !== wanted && containsPath(text, encoded))
    }
    if (entry?.kind !== 'tool') return false
    const command = slashes(entry.command).trim()
    return (['write', 'edit'].includes(entry.category) || WRITE_TOOL_RE.test(command)) && containsPath(command, wanted)
  })
}

export async function toItem({ id, relPath, realPath, stat, project }) {
  const ext = extname(realPath).toLowerCase()
  const known = classifyPreviewExtension(realPath)
  return {
    id, relPath, realPath, ext, name: basename(realPath),
    kind: known?.kind || 'text', mime: known?.mime || 'text/plain',
    ...(known || OPENABLE_EXTS.has(ext) ? {} : { revealOnly: true }),
    ...(project && { projectId: project.id, projectName: project.name }),
    size: stat.size, mtimeMs: stat.mtimeMs,
  }
}

export async function resolveAgentFile(target, { manager, store, remote }) {
  const [, root, id, given] = TARGET_RE.exec(String(target || '')) || []
  if (!root) throw new HsocialError('USAGE', '预览目标无效')
  if (root === 'project-files') {
    const { project, relPaths, targetReal, lstatInfo } = await manager.resolveProjectFile(id, given)
    const canonical = (rel) => `project-files/${project.id}/${rel}`
    const item = await toItem({ id: canonical(relPaths[0]), relPath: relPaths[0], realPath: targetReal, stat: lstatInfo, project })
    return { item, candidates: relPaths.map((rel) => ({ relPath: canonical(rel) })) }
  }
  const inWorkspace = !given.startsWith('~/') && !isAbsolute(given)
  const path = inWorkspace ? join(hsocialHome(), 'workspace', given.replace(/^workspace\//, ''))
    : given.startsWith('~/') ? join(homedir(), given.slice(2)) : given
  if (slashes(given).split('/').includes('..') || given.includes('\0')) throw new HsocialError('USAGE', '预览文件路径无效')
  // Workspace and exports keep their own identity (list selection, saving a copy).
  const shared = await resolvePreviewTarget(path, { projects: manager.previewProjects(remote) }).catch(() => null)
  if (shared) return { ...shared, shared: true }
  const session = store.getSession(id)
  if (!session || !(inWorkspace || sessionMentionsFile(session, given) || sessionMentionsFile(session, path))) {
    throw new HsocialError('FORBIDDEN', '只能预览本会话中 Agent 生成或提到的文件')
  }
  const stat = await lstat(path).catch(() => null)
  if (!stat?.isFile()) throw new HsocialError('USAGE', `文件 ${basename(path)} 不存在或已被移除`)
  const realPath = await realpath(path)
  const home = await realpath(hsocialHome()).catch(() => hsocialHome())
  // Credentials and state live in the app's own folder; a peer also never sees hidden folders.
  if (realPath.startsWith(home + sep) && !['workspace', 'exports'].some((dir) => realPath.startsWith(join(home, dir) + sep))) {
    throw new HsocialError('FORBIDDEN', '应用数据目录中的文件不支持预览')
  }
  if (inWorkspace && !realPath.startsWith(join(home, 'workspace') + sep)) throw new HsocialError('FORBIDDEN', '文件不在工作区中')
  if (remote && realPath.replace(home + sep, '').split(sep).some((part) => part.startsWith('.'))) {
    throw new HsocialError('FORBIDDEN', '隐藏目录中的文件不支持远程预览')
  }
  return { item: await toItem({ id: target, relPath: slashes(path), realPath, stat }), candidates: [] }
}

export async function readAgentFile(params, context) {
  const { item, candidates, shared } = await resolveAgentFile(params.target, context)
  // The panel polls the open file; an unchanged one is not sent again.
  if (params.known && params.known === `${new Date(item.mtimeMs).toISOString()}:${item.size}`) return { unchanged: true }
  const original = params.original === true
  const stream = params.stream === true && !context.remote
  if (shared) return readPreviewFilePayload(item.relPath, { projects: context.manager.previewProjects(context.remote), original, stream })
  return readItemPayload(item, candidates, { original, stream })
}

export async function openAgentFile(target, reveal, context) {
  const { item } = await resolveAgentFile(target, context)
  if (!reveal && item.revealOnly) throw new HsocialError('USAGE', '此类文件只能在文件夹中定位，不直接打开')
  return openFileInOs(item, reveal)
}
