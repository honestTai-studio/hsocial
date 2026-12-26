import rawChangelog from '../../../website/src/changelog.json'
import type { DesktopLang } from './i18n'

export interface CuratedChangelogEntry {
  version: string
  date: string
  title: string
  enTitle: string
  summary: string
  enSummary: string
  items: string[]
  enItems: string[]
}

export type ResolvedChangelogContent =
  | { kind: 'curated'; title: string; summary: string; items: string[] }
  | { kind: 'raw'; notes: string }

const curatedList = rawChangelog as CuratedChangelogEntry[]
const curatedByVersion = new Map<string, CuratedChangelogEntry>(
  curatedList.map((entry) => [normalizeVersion(entry.version), entry]),
)

export function normalizeVersion(version: string): string {
  return String(version || '').trim().replace(/^v/i, '')
}

/**
 * Extract language-specific section when a signed release note embeds explicit
 * bilingual markers (`<!-- lang:zh -->` / `<!-- lang:en -->`).
 */
export function extractLocalizedNotes(notes: string, lang: DesktopLang): string {
  const raw = String(notes || '')
  const markerRe = /<!--\s*lang:(zh|en)\s*-->/gi
  const matches = [...raw.matchAll(markerRe)]
  if (!matches.length) return raw
  const sections: Partial<Record<DesktopLang, string>> = {}
  for (let i = 0; i < matches.length; i++) {
    const code = matches[i][1].toLowerCase() as DesktopLang
    const start = (matches[i].index ?? 0) + matches[i][0].length
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? raw.length) : raw.length
    const chunk = raw.slice(start, end).trim()
    if (chunk && !sections[code]) sections[code] = chunk
  }
  return sections[lang] || sections[lang === 'en' ? 'zh' : 'en'] || raw
}

export function resolveChangelogContent(
  version: string,
  signedNotes: string,
  lang: DesktopLang,
): ResolvedChangelogContent {
  const curated = curatedByVersion.get(normalizeVersion(version))
  if (curated) {
    const isEn = lang === 'en'
    return {
      kind: 'curated',
      title: isEn ? curated.enTitle || curated.title : curated.title,
      summary: isEn ? curated.enSummary || curated.summary : curated.summary,
      items: (isEn ? curated.enItems || curated.items : curated.items) || [],
    }
  }
  return {
    kind: 'raw',
    notes: extractLocalizedNotes(signedNotes, lang),
  }
}
