import {
  findPlatform,
  isExternalPlatform,
  PLATFORMS,
  syncInstalledPlatformPlugins,
} from '../../dist/platforms/index.js'

/** Open-source core has no excluded platforms; extra platforms are installed dynamically from the Marketplace. */
export const EXCLUDED_PLATFORM_IDS = new Set()

/** Live active platforms: dynamically installed Marketplace plugins (0 built-in platforms in open-source core). */
export const ACTIVE_PLATFORMS = [...PLATFORMS]

export function getActivePlatforms() {
  return [...PLATFORMS]
}

export async function refreshActivePlatforms(pluginsRootDir) {
  const summary = await syncInstalledPlatformPlugins(pluginsRootDir)
  ACTIVE_PLATFORMS.splice(0, ACTIVE_PLATFORMS.length, ...PLATFORMS)
  return summary
}

export function isExcludedPlatformToken() {
  return false
}

export function findActivePlatform(name) {
  const token = String(name || '').trim().toLowerCase()
  if (!token) return undefined
  return findPlatform(token)
}

export { isExternalPlatform }
