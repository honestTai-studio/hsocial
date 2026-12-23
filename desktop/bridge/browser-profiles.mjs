import { cp, lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { hsocialHome } from '../../dist/core/paths.js'

// Browser profiles kept by the workbench, and copying one from Chrome, Edge or Brave when the user asks.

const SAFE_PROFILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,36}$/

/** Folder of a kept profile under ~/.hsocial/browser-profiles. */
export const profileDir = (name) => join(hsocialHome(), 'browser-profiles', `ws-${name}`)

export function sanitizeWorkspaceProfile(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'ephemeral') return null
  if (!SAFE_PROFILE_RE.test(trimmed)) throw new Error('浏览器档案名称仅支持字母、数字、点、横线和下划线')
  return trimmed
}

/** Standard local Chromium-family User Data roots (read-only discovery for explicit user import). */
function externalBrowserRoots() {
  const home = homedir()
  if (process.platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    return [
      { id: 'chrome', name: 'Google Chrome', channel: 'stable', root: join(appSupport, 'Google', 'Chrome') },
      { id: 'edge', name: 'Microsoft Edge', channel: 'edge', root: join(appSupport, 'Microsoft Edge') },
      { id: 'brave', name: 'Brave Browser', channel: 'chromium', root: join(appSupport, 'BraveSoftware', 'Brave-Browser') },
      { id: 'arc', name: 'Arc', channel: 'chromium', root: join(appSupport, 'Arc', 'User Data') },
      { id: 'chromium', name: 'Chromium', channel: 'chromium', root: join(appSupport, 'Chromium') },
    ]
  }
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      { id: 'chrome', name: 'Google Chrome', channel: 'stable', root: join(localApp, 'Google', 'Chrome', 'User Data') },
      { id: 'edge', name: 'Microsoft Edge', channel: 'edge', root: join(localApp, 'Microsoft', 'Edge', 'User Data') },
      { id: 'brave', name: 'Brave Browser', channel: 'chromium', root: join(localApp, 'BraveSoftware', 'Brave-Browser', 'User Data') },
      { id: 'chromium', name: 'Chromium', channel: 'chromium', root: join(localApp, 'Chromium', 'User Data') },
    ]
  }
  const cfg = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return [
    { id: 'chrome', name: 'Google Chrome', channel: 'stable', root: join(cfg, 'google-chrome') },
    { id: 'edge', name: 'Microsoft Edge', channel: 'edge', root: join(cfg, 'microsoft-edge') },
    { id: 'brave', name: 'Brave Browser', channel: 'chromium', root: join(cfg, 'BraveSoftware', 'Brave-Browser') },
    { id: 'chromium', name: 'Chromium', channel: 'chromium', root: join(cfg, 'chromium') },
  ]
}

async function isRegularDir(p) {
  try {
    const st = await lstat(p)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

async function isRegularPath(p) {
  try {
    const st = await lstat(p)
    return !st.isSymbolicLink() && (st.isFile() || st.isDirectory())
  } catch {
    return false
  }
}

export async function detectExternalBrowserProfiles() {
  const browsers = []
  for (const spec of externalBrowserRoots()) {
    if (!(await isRegularDir(spec.root))) continue
    let infoCache = {}
    try {
      const localStatePath = join(spec.root, 'Local State')
      if (await isRegularPath(localStatePath)) {
        const parsed = JSON.parse(await readFile(localStatePath, 'utf8'))
        if (parsed?.profile?.info_cache && typeof parsed.profile.info_cache === 'object') {
          infoCache = parsed.profile.info_cache
        }
      }
    } catch {}

    const entries = await readdir(spec.root, { withFileTypes: true }).catch(() => [])
    const profiles = []
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue
      const dirName = ent.name
      if (dirName !== 'Default' && !/^Profile \d+$/.test(dirName)) continue
      const meta = infoCache[dirName] || {}
      const displayName =
        (typeof meta.name === 'string' && meta.name.trim()) ||
        (typeof meta.shortcut_name === 'string' && meta.shortcut_name.trim()) ||
        dirName
      profiles.push({ dirName, displayName })
    }
    profiles.sort((a, b) => (a.dirName === 'Default' ? -1 : b.dirName === 'Default' ? 1 : a.dirName.localeCompare(b.dirName)))
    if (profiles.length > 0) {
      browsers.push({ id: spec.id, name: spec.name, channel: spec.channel, profiles })
    }
  }
  return browsers
}

export async function listWorkspaceProfiles() {
  const base = join(hsocialHome(), 'browser-profiles')
  const entries = await readdir(base, { withFileTypes: true }).catch(() => [])
  const names = []
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue
    if (ent.name.startsWith('ws-')) {
      const name = ent.name.slice(3)
      if (SAFE_PROFILE_RE.test(name)) names.push(name)
    }
  }
  if (!names.includes('default')) names.unshift('default')
  return names
}

export async function clearWorkspaceProfile(name) {
  await rm(profileDir(name), { recursive: true, force: true, maxRetries: 3 })
  return { cleared: true, profile: name, profiles: await listWorkspaceProfiles() }
}

/** Where an import goes, checked before anything is closed or copied. */
export async function planImport(params) {
  const browserSpec = externalBrowserRoots().find((b) => b.id === params.browserId)
  if (!browserSpec) throw new Error('未识别的来源浏览器')
  const srcDirName = String(params.profileDirName || '').trim()
  if (srcDirName !== 'Default' && !/^Profile \d+$/.test(srcDirName)) {
    throw new Error('非法的来源浏览器配置目录')
  }
  const srcProfileDir = join(browserSpec.root, srcDirName)
  if (!(await isRegularDir(srcProfileDir))) throw new Error('未找到来源浏览器配置目录')

  const rawTarget = String(params.targetProfile || `import-${browserSpec.id}`).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 32)
  const targetProfile = sanitizeWorkspaceProfile(rawTarget) || `import-${browserSpec.id}`
  return { srcProfileDir, targetProfile }
}

export async function importProfile({ srcProfileDir, targetProfile }, params) {
  const destDefault = join(profileDir(targetProfile), 'Default')
  await mkdir(destDefault, { recursive: true, mode: 0o700 })

  const items = []
  if (params.includeBookmarks !== false) items.push('Bookmarks')
  if (params.includePreferences !== false) items.push('Preferences')
  if (params.includeStorage !== false) items.push('Local Storage', 'Session Storage')
  if (params.includeCookies !== false) items.push(join('Network', 'Cookies'), 'Cookies')

  const copied = []
  const skipped = []
  for (const rel of items) {
    const src = join(srcProfileDir, rel)
    if (!(await isRegularPath(src))) continue
    const dst = join(destDefault, rel)
    try {
      await mkdir(join(dst, '..'), { recursive: true, mode: 0o700 })
      await cp(src, dst, { recursive: true, force: true, dereference: false })
      copied.push(rel)
    } catch {
      skipped.push(rel)
    }
  }
  return {
    imported: true,
    profile: targetProfile,
    copiedCount: copied.length,
    skippedCount: skipped.length,
    profiles: await listWorkspaceProfiles(),
  }
}
