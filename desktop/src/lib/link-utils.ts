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

const URL_MATCH_RE =
  /(?<![A-Za-z0-9_])https?:\/\/(?:(?!\*\*)[^\s<>"'`\u00AB\u00BB\u2018-\u201F\u2026\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF])+/gi
const TEMPLATE_URL_RE = /[\s{}<>*$`"'…\\]|\.{3}|\/:[A-Za-z_]/

function countChar(str: string, ch: string): number {
  let n = 0
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) n++
  }
  return n
}

export function trimTrailingUrlPunctuation(raw: string): string {
  let cleaned = raw
  while (cleaned.length > 0) {
    const stripped = cleaned.replace(/[.,;:!?'"~*]+$/, '')
    if (stripped !== cleaned) {
      cleaned = stripped
      continue
    }
    const last = cleaned[cleaned.length - 1]
    if (last === ')' && countChar(cleaned, '(') < countChar(cleaned, ')')) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    if (last === ']' && countChar(cleaned, '[') < countChar(cleaned, ']')) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    if (last === '}' && countChar(cleaned, '{') < countChar(cleaned, '}')) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    if (last === '>') {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    break
  }
  return cleaned
}

function isValidLinkHostname(hostname: string, port: string): boolean {
  if (!hostname) return false
  if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) return false
  if (hostname === 'localhost' || hostname.startsWith('[')) return true
  if (port) return true
  return hostname.includes('.')
}

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1' || h === '[::1]') return true
  if (h.endsWith('.local')) return true
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true
  return false
}

export function classifyUrl(rawMatch: string): DetectedLink | null {
  const cleaned = trimTrailingUrlPunctuation(rawMatch)
  if (!cleaned) return null
  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!isValidLinkHostname(parsed.hostname, parsed.port)) return null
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

/**
 * Returns a normalized http(s) URL when a code span contains solely a clean,
 * navigable URL (excluding whitespace, template placeholders, and ellipsis).
 */
export function extractStandaloneExternalUrl(raw: string): string | null {
  if (!raw || raw !== raw.trim()) return null
  if (!/^https?:\/\//i.test(raw)) return null
  if (TEMPLATE_URL_RE.test(raw)) return null
  const classified = classifyUrl(raw)
  if (!classified || classified.raw !== raw) return null
  return classified.url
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
