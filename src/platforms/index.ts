import type { Platform } from '../core/registry.js'
import { BUILTIN_PLATFORMS } from './builtins.js'
import { loadInstalledPlatformPluginsFromDisk, type PluginLoadSummary } from './plugin-loader.js'

/** 注册表：平台声明只含元数据，handler 按需懒加载。支持运行时热挂载/卸载外部市场插件。 */
export const PLATFORMS: Platform[] = [...BUILTIN_PLATFORMS]

const BUILTIN_IDS = new Set<string>(BUILTIN_PLATFORMS.map((p) => p.id.toLowerCase()))
const EXTERNAL_IDS = new Set<string>()
const byName = new Map<string, Platform>()

function rebuildIndex(): void {
  byName.clear()
  for (const p of PLATFORMS) {
    byName.set(p.id.toLowerCase(), p)
    for (const alias of p.aliases || []) {
      byName.set(String(alias).toLowerCase(), p)
    }
  }
}

rebuildIndex()

/** 按规范 id 或别名查找平台。 */
export function findPlatform(name: string): Platform | undefined {
  return byName.get(String(name || '').toLowerCase())
}

export function isBuiltinPlatform(id: string): boolean {
  return BUILTIN_IDS.has(String(id || '').toLowerCase())
}

export function isExternalPlatform(id: string): boolean {
  return EXTERNAL_IDS.has(String(id || '').toLowerCase())
}

export function registerExternalPlatform(platform: Platform): void {
  const id = platform.id.toLowerCase()
  const idx = PLATFORMS.findIndex((p) => p.id.toLowerCase() === id)
  if (idx >= 0) {
    PLATFORMS[idx] = platform
  } else {
    PLATFORMS.push(platform)
  }
  if (!BUILTIN_IDS.has(id)) {
    EXTERNAL_IDS.add(id)
  }
  rebuildIndex()
}

export function unregisterExternalPlatform(platformId: string): boolean {
  const id = String(platformId || '').toLowerCase()
  if (BUILTIN_IDS.has(id)) return false
  const idx = PLATFORMS.findIndex((p) => p.id.toLowerCase() === id)
  if (idx >= 0) {
    PLATFORMS.splice(idx, 1)
  }
  const removed = EXTERNAL_IDS.delete(id)
  rebuildIndex()
  return removed || idx >= 0
}

/** 扫描 ~/.hsocial/plugins 并热同步所有已安装的外部平台插件。 */
export async function syncInstalledPlatformPlugins(rootDir?: string): Promise<PluginLoadSummary> {
  const { platforms, errors } = await loadInstalledPlatformPluginsFromDisk(rootDir)
  const nextExternalIds = new Set<string>()
  const loaded: string[] = []

  for (const p of platforms) {
    const id = p.id.toLowerCase()
    registerExternalPlatform(p)
    if (!BUILTIN_IDS.has(id)) nextExternalIds.add(id)
    loaded.push(p.id)
  }

  for (const oldId of [...EXTERNAL_IDS]) {
    if (!nextExternalIds.has(oldId)) {
      unregisterExternalPlatform(oldId)
    }
  }

  return { loaded, errors }
}
