export type DetectedLinkKind = 'localhost' | 'github' | 'web'

export interface DetectedLink {
  raw: string
  url: string
  kind: DetectedLinkKind
  isLocal: boolean
  host: string
  port: string | null
  pathLabel: string
  displayLabel: string
}

export interface TextLinkSegment {
  kind: 'text' | 'link'
  value: string
  link?: DetectedLink
}

const URL_MATCH_RE = /https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?)\]}>'"]+$/

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1' || h === '[::1]') return true
  if (h.endsWith('.local')) return true
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true
  return false
}

export function classifyUrl(rawMatch: string): DetectedLink | null {
  let cleaned = rawMatch.replace(TRAILING_PUNCT_RE, '')
  // Balance trailing closing parentheses if URL itself contains balanced parens like Wikipedia
  while (cleaned.endsWith(')') && (cleaned.match(/\(/g)?.length || 0) < (cleaned.match(/\)/g)?.length || 0)) {
    cleaned = cleaned.slice(0, -1)
  }
  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const isLocal = isLocalHostname(parsed.hostname)
  const kind: DetectedLinkKind = isLocal
    ? 'localhost'
    : /(^|\.)github\.com$/i.test(parsed.hostname)
      ? 'github'
      : 'web'
  const host = parsed.host
  const port = parsed.port || null
  const rawPath = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search || ''}${parsed.hash || ''}`
  const pathLabel = rawPath.length > 36 ? `${rawPath.slice(0, 35)}…` : rawPath
  const displayLabel = pathLabel ? `${host}${pathLabel}` : host
  return {
    raw: cleaned,
    url: parsed.href,
    kind,
    isLocal,
    host,
    port,
    pathLabel,
    displayLabel,
  }
}

export function splitTextWithLinks(text: string): TextLinkSegment[] {
  if (!text) return []
  const segments: TextLinkSegment[] = []
  let lastIdx = 0
  URL_MATCH_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_MATCH_RE.exec(text)) !== null) {
    const start = match.index
    const matchedStr = match[0]
    const classified = classifyUrl(matchedStr)
    if (!classified) continue
    const end = start + classified.raw.length
    if (start > lastIdx) {
      segments.push({ kind: 'text', value: text.slice(lastIdx, start) })
    }
    segments.push({ kind: 'link', value: classified.raw, link: classified })
    lastIdx = end
    URL_MATCH_RE.lastIndex = end
  }
  if (lastIdx < text.length) {
    segments.push({ kind: 'text', value: text.slice(lastIdx) })
  }
  return segments
}

export function extractLinksFromText(text: string, maxLinks = 6): DetectedLink[] {
  if (!text) return []
  const seen = new Set<string>()
  const out: DetectedLink[] = []
  for (const seg of splitTextWithLinks(text)) {
    if (seg.kind !== 'link' || !seg.link) continue
    if (seen.has(seg.link.url)) continue
    seen.add(seg.link.url)
    out.push(seg.link)
    if (out.length >= maxLinks) break
  }
  return out
}

export function removeLinkFromText(text: string, rawUrl: string): string {
  if (!text || !rawUrl) return text
  const escaped = rawUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text
    .replace(new RegExp(`\\s*${escaped}\\s*`, 'g'), (m) => (m.includes('\n') ? '\n' : ' '))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^\s+|\s+$/g, '')
}
