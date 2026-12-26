import { classifyUrl, extractStandaloneExternalUrl, trimTrailingUrlPunctuation } from './link-utils.ts'
import { isImageFile, isPreviewableFileReference } from './file-preview-utils.ts'

export type InlineMarkdownNode =
  | { kind: 'text'; value: string }
  | { kind: 'code'; value: string; externalUrl?: string }
  | { kind: 'link'; label: string; children: InlineMarkdownNode[]; href: string; isFile: boolean }
  | { kind: 'autolink'; display: string; href: string }
  | { kind: 'strong'; children: InlineMarkdownNode[] }
  | { kind: 'del'; children: InlineMarkdownNode[] }
  | { kind: 'em'; children: InlineMarkdownNode[] }

const URL_BODY = `(?:(?!\\*\\*)[^\\s<>"'\`\\u00AB\\u00BB\\u2018-\\u201F\\u2026\\u3000-\\u303F\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\uFF00-\\uFFEF])+`
const MD_LINK_URL = `(?:https?:\\/\\/|file:\\/\\/)[^\\s()]+(?:\\([^\\s()]*\\)[^\\s()]*)*`

const INLINE_TOKEN_RE = new RegExp(
  [
    '`[^`\\n]+`',
    '!\\[[^\\]\\n]{0,300}\\]\\([^()\\n]{1,300}\\)',
    `\\[[^\\]]+\\]\\(${MD_LINK_URL}\\)`,
    '<https?:\\/\\/[^\\s<>]+>',
    `(?<![A-Za-z0-9_])https?:\\/\\/${URL_BODY}`,
    `(?<![A-Za-z0-9_./:-])www\\.${URL_BODY}`,
    '\\*\\*(?:(?!\\*\\*)[\\s\\S])+\\*\\*',
    '__(?:(?!__)[\\s\\S])+__',
    '~~[^~\\n]+~~',
    '(?<![*\\w])\\*[^*\\n]+\\*(?!\\*)',
  ].join('|'),
  'gi',
)

const MD_LINK_EXACT_RE = new RegExp(`^\\[([^\\]]+)\\]\\((${MD_LINK_URL})\\)$`, 'i')
const ANGLE_AUTOLINK_RE = /^<(https?:\/\/[^\s<>]+)>$/i
const BARE_HTTP_RE = /^https?:\/\//i
const BARE_WWW_RE = /^www\./i

function classifyWwwUrl(rawMatch: string): { display: string; href: string } | null {
  const display = trimTrailingUrlPunctuation(rawMatch)
  if (!display || !BARE_WWW_RE.test(display)) return null
  const classified = classifyUrl(`https://${display}`)
  if (!classified) return null
  let hostname: string
  try {
    hostname = new URL(classified.url).hostname
  } catch {
    return null
  }
  const labels = hostname.split('.')
  const tld = labels[labels.length - 1] || ''
  if (labels.length < 3 || !/^[a-z]{2,}$/i.test(tld)) return null
  return { display, href: classified.url }
}

function normalizeExplicitHref(rawHref: string): string {
  try {
    const parsed = new URL(rawHref)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
  } catch {}
  return rawHref
}

export function tokenizeInlineMarkdown(
  line: string,
  options: { depth?: number; insideLink?: boolean; stripHeadingPrefix?: boolean } = {},
): InlineMarkdownNode[] {
  if (!line) return []
  const depth = options.depth ?? 0
  const insideLink = Boolean(options.insideLink)
  const stripHeadingPrefix = options.stripHeadingPrefix ?? true
  const cleaned = depth === 0 && stripHeadingPrefix ? line.replace(/^\s*#{1,6}\s+/, '') : line
  if (depth > 4) return [{ kind: 'text', value: cleaned }]

  const nodes: InlineMarkdownNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  const re = new RegExp(INLINE_TOKEN_RE.source, INLINE_TOKEN_RE.flags)

  while ((match = re.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      nodes.push({ kind: 'text', value: cleaned.slice(lastIndex, match.index) })
    }
    const token = match[0]
    let nextIndex = match.index + token.length

    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      const innerCode = token.slice(1, -1)
      const externalUrl = insideLink ? undefined : extractStandaloneExternalUrl(innerCode) ?? undefined
      nodes.push(externalUrl ? { kind: 'code', value: innerCode, externalUrl } : { kind: 'code', value: innerCode })
    } else if (token.startsWith('![')) {
      const cut = token.indexOf('](')
      let href = token.slice(cut + 2, -1).trim()
      if (!/^file:\/\//i.test(href)) {
        try { href = decodeURIComponent(href) } catch {}
      }
      const label = token.slice(2, cut) || href.split(/[\\/]/).pop() || href
      if (!insideLink && isImageFile(href) && isPreviewableFileReference(href)) {
        nodes.push({ kind: 'link', label, children: [{ kind: 'text', value: label }], href, isFile: true })
      } else if (/^https?:\/\//i.test(href)) {
        // Keep external images as links. A reply cannot initiate arbitrary network requests.
        nodes.push(...tokenizeInlineMarkdown(token.slice(1), { depth: depth + 1, insideLink }))
      } else {
        nodes.push({ kind: 'text', value: token })
      }
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(MD_LINK_EXACT_RE)
      if (linkMatch && !insideLink) {
        const [, label, rawHref] = linkMatch
        const isFile = /^file:\/\//i.test(rawHref)
        const href = isFile ? rawHref : normalizeExplicitHref(rawHref)
        nodes.push({
          kind: 'link',
          label,
          children: tokenizeInlineMarkdown(label, { depth: depth + 1, insideLink: true }),
          href,
          isFile,
        })
      } else {
        nodes.push({ kind: 'text', value: token })
      }
    } else if (token.startsWith('<') && token.endsWith('>')) {
      const angleMatch = token.match(ANGLE_AUTOLINK_RE)
      const inner = angleMatch?.[1]
      const classified = !insideLink && inner ? classifyUrl(inner) : null
      if (classified && inner && classified.raw === inner) {
        nodes.push({ kind: 'autolink', display: inner, href: classified.url })
      } else {
        nodes.push({ kind: 'text', value: token })
      }
    } else if (BARE_HTTP_RE.test(token)) {
      if (insideLink) {
        nodes.push({ kind: 'text', value: token })
      } else {
        const classified = classifyUrl(token)
        if (classified) {
          nodes.push({ kind: 'autolink', display: classified.raw, href: classified.url })
          nextIndex = match.index + classified.raw.length
          re.lastIndex = nextIndex
        } else {
          nodes.push({ kind: 'text', value: token })
        }
      }
    } else if (BARE_WWW_RE.test(token)) {
      if (insideLink) {
        nodes.push({ kind: 'text', value: token })
      } else {
        const www = classifyWwwUrl(token)
        if (www) {
          nodes.push({ kind: 'autolink', display: www.display, href: www.href })
          nextIndex = match.index + www.display.length
          re.lastIndex = nextIndex
        } else {
          nodes.push({ kind: 'text', value: token })
        }
      }
    } else if (
      ((token.startsWith('**') && token.endsWith('**')) ||
        (token.startsWith('__') && token.endsWith('__'))) &&
      token.length >= 4
    ) {
      nodes.push({
        kind: 'strong',
        children: tokenizeInlineMarkdown(token.slice(2, -2), { depth: depth + 1, insideLink }),
      })
    } else if (token.startsWith('~~') && token.endsWith('~~') && token.length >= 4) {
      nodes.push({
        kind: 'del',
        children: tokenizeInlineMarkdown(token.slice(2, -2), { depth: depth + 1, insideLink }),
      })
    } else if (token.startsWith('*') && token.endsWith('*') && token.length >= 3) {
      nodes.push({
        kind: 'em',
        children: tokenizeInlineMarkdown(token.slice(1, -1), { depth: depth + 1, insideLink }),
      })
    } else {
      nodes.push({ kind: 'text', value: token })
    }

    lastIndex = nextIndex
  }

  if (lastIndex < cleaned.length) {
    nodes.push({ kind: 'text', value: cleaned.slice(lastIndex) })
  }
  return nodes
}
