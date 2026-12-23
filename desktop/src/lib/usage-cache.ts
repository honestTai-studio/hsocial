/**
 * Stale-while-revalidate cache for the Usage & Quotas page.
 *
 * The view unmounts whenever the user switches tabs, which used to throw away
 * the last snapshot and flash skeletons on every return. Snapshots are kept in
 * memory for the session and mirrored to localStorage so even a cold start can
 * paint the previous numbers immediately while a background refresh runs.
 *
 * Only numeric usage/quota data is stored (percentages, reset times, plan
 * labels, token counts) — never credentials.
 */

export interface CachedEntry<T> {
  value: T
  savedAt: number
}

export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const PREFIX = 'hsocial.usage-cache.v1.'
/** Older snapshots are discarded rather than shown as if current. */
export const USAGE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function createUsageCache(
  storage: KeyValueStorage | null = defaultStorage(),
  now: () => number = Date.now,
  maxAgeMs = USAGE_CACHE_MAX_AGE_MS,
) {
  const memory = new Map<string, CachedEntry<unknown>>()

  function peek<T>(key: string): CachedEntry<T> | null {
    let entry = memory.get(key) as CachedEntry<T> | undefined
    if (!entry && storage) {
      try {
        const raw = storage.getItem(PREFIX + key)
        if (raw) {
          const parsed = JSON.parse(raw) as CachedEntry<T>
          if (parsed && typeof parsed.savedAt === 'number' && 'value' in parsed) {
            entry = parsed
            memory.set(key, parsed)
          }
        }
      } catch {
        // Corrupt or inaccessible storage: behave as a cache miss.
      }
    }
    if (!entry) return null
    if (now() - entry.savedAt > maxAgeMs) {
      clear(key)
      return null
    }
    return entry
  }

  function put<T>(key: string, value: T): CachedEntry<T> {
    const entry = { value, savedAt: now() }
    memory.set(key, entry)
    if (storage) {
      try {
        storage.setItem(PREFIX + key, JSON.stringify(entry))
      } catch {
        // Quota exceeded or storage blocked: the in-memory copy still works.
      }
    }
    return entry
  }

  function clear(key: string) {
    memory.delete(key)
    try {
      storage?.removeItem(PREFIX + key)
    } catch {}
  }

  return { peek, put, clear }
}

export const usageCache = createUsageCache()
