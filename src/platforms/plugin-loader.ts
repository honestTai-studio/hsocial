import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PACKAGE_ROOT, pluginsDir } from '../core/paths.js'
import { installPluginSdk } from '../core/plugin-sdk.js'
import type { Platform } from '../core/registry.js'

export interface InstalledPlatformManifest {
  id: string
  kind?: string
  name?: string
  enName?: string
  version?: string
  entry?: string
  enabled?: boolean
  author?: string
  description?: string
  enDescription?: string
  installedAt?: string
  sha256?: string
  sourceUrl?: string
}

export interface PluginLoadSummary {
  loaded: string[]
  errors: Array<{ id: string; error: string }>
}

let nodePathInitialized = false

function ensureRuntimeNodeModulesOnPath(): void {
  if (nodePathInitialized) return
  nodePathInitialized = true
  const candidates = [
    process.env.HSOCIAL_RUNTIME_DIR ? join(process.env.HSOCIAL_RUNTIME_DIR, 'node_modules') : '',
    join(PACKAGE_ROOT, 'node_modules'),
  ].filter((d) => d && existsSync(d))
  if (candidates.length === 0) return
  const existing = (process.env.NODE_PATH || '').split(delimiter).filter(Boolean)
  let changed = false
  for (const dir of candidates) {
    if (!existing.includes(dir)) {
      existing.push(dir)
      changed = true
    }
  }
  if (changed) {
    process.env.NODE_PATH = existing.join(delimiter)
    const modWithInit = Module as unknown as { _initPaths?: () => void }
    if (typeof modWithInit._initPaths === 'function') {
      modWithInit._initPaths()
    }
  }
}

function isValidPlatformExport(candidate: unknown): candidate is Platform {
  if (!candidate || typeof candidate !== 'object') return false
  const p = candidate as Record<string, unknown>
  return (
    typeof p.id === 'string' &&
    p.id.trim().length > 0 &&
    typeof p.name === 'string' &&
    Array.isArray(p.aliases) &&
    typeof p.defaultEndpoint === 'string' &&
    Boolean(p.endpoints) &&
    typeof p.endpoints === 'object'
  )
}

function isSafeRelativeEntry(entry: string): boolean {
  if (!entry || isAbsolute(entry)) return false
  const normalized = entry.replace(/\\/g, '/')
  if (normalized.startsWith('/') || normalized.includes('..') || normalized.includes('\0')) return false
  return /^[a-zA-Z0-9._/-]+\.(?:cjs|mjs|js)$/.test(normalized)
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const normParent = parentDir.replace(/[\\/]+$/, '')
  const prefix = normParent + (process.platform === 'win32' ? '\\' : '/')
  if (process.platform === 'win32') {
    return targetPath.toLowerCase().startsWith(prefix.toLowerCase())
  }
  return targetPath.startsWith(prefix)
}

export async function loadInstalledPlatformPluginsFromDisk(
  rootDir: string = pluginsDir(),
): Promise<{ platforms: Platform[]; errors: Array<{ id: string; error: string }> }> {
  const platforms: Platform[] = []
  const errors: Array<{ id: string; error: string }> = []
  if (!existsSync(rootDir)) return { platforms, errors }

  let realRoot: string
  try {
    if (lstatSync(rootDir).isSymbolicLink()) return { platforms, errors }
    realRoot = realpathSync(rootDir)
  } catch {
    return { platforms, errors }
  }

  ensureRuntimeNodeModulesOnPath()
  installPluginSdk()

  let entries
  try {
    entries = readdirSync(realRoot, { withFileTypes: true })
  } catch {
    return { platforms, errors }
  }

  for (const dirent of entries) {
    if (dirent.name.startsWith('.') || dirent.isSymbolicLink() || !dirent.isDirectory()) continue
    const pluginDir = join(realRoot, dirent.name)
    let realPluginDir: string
    try {
      if (lstatSync(pluginDir).isSymbolicLink()) continue
      realPluginDir = realpathSync(pluginDir)
      if (!isInsideDir(realRoot, realPluginDir)) continue
    } catch {
      continue
    }

    const manifestPath = join(realPluginDir, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    let manifest: InstalledPlatformManifest
    try {
      if (lstatSync(manifestPath).isSymbolicLink()) continue
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as InstalledPlatformManifest
    } catch (err) {
      errors.push({ id: dirent.name, error: `Invalid manifest.json: ${err instanceof Error ? err.message : String(err)}` })
      continue
    }

    if (manifest.kind && manifest.kind !== 'platform' && manifest.kind !== 'plugin') continue
    if (manifest.enabled === false) continue

    const entryRel = String(manifest.entry || 'index.cjs').trim()
    if (!isSafeRelativeEntry(entryRel)) {
      errors.push({ id: manifest.id || dirent.name, error: `Unsafe plugin entry path: ${entryRel}` })
      continue
    }

    const entryAbs = resolve(realPluginDir, entryRel)
    let realEntry: string
    try {
      if (!existsSync(entryAbs) || lstatSync(entryAbs).isSymbolicLink()) {
        errors.push({ id: manifest.id || dirent.name, error: `Plugin entry missing or symlink: ${entryRel}` })
        continue
      }
      realEntry = realpathSync(entryAbs)
      if (!isInsideDir(realPluginDir, realEntry)) {
        errors.push({ id: manifest.id || dirent.name, error: `Plugin entry escaped plugin dir: ${entryRel}` })
        continue
      }
    } catch (err) {
      errors.push({ id: manifest.id || dirent.name, error: err instanceof Error ? err.message : String(err) })
      continue
    }

    try {
      let mod: unknown
      if (realEntry.endsWith('.cjs')) {
        const req = createRequire(realEntry)
        if (req.cache?.[realEntry]) delete req.cache[realEntry]
        mod = req(realEntry)
      } else {
        const mtime = Math.floor(lstatSync(realEntry).mtimeMs)
        mod = await import(`${pathToFileURL(realEntry).href}?t=${mtime}`)
      }
      const modObj = mod as Record<string, unknown> | null
      const exported = modObj?.default ?? modObj?.platform ?? mod
      if (!isValidPlatformExport(exported)) {
        errors.push({ id: manifest.id || dirent.name, error: 'Plugin entry did not export a valid Platform adapter' })
        continue
      }
      platforms.push(exported)
    } catch (err) {
      errors.push({
        id: manifest.id || dirent.name,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return { platforms, errors }
}
