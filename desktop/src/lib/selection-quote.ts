export type QuoteSourceKind = 'assistant' | 'artifact' | 'code' | 'diff' | 'tool'

export interface ComposerQuote {
  id: string
  text: string
  sourceLabel: string
  sourceKind: QuoteSourceKind
  sourcePath?: string
}

type QuoteListener = (quote: ComposerQuote) => void

const listeners = new Set<QuoteListener>()
const pendingQueue: ComposerQuote[] = []

export function pushSelectionQuote(input: Omit<ComposerQuote, 'id'>): ComposerQuote {
  const cleanedText = input.text.replace(/\r\n/g, '\n').trim().slice(0, 4000)
  const quote: ComposerQuote = {
    id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    text: cleanedText,
    sourceLabel: (input.sourceLabel || 'AI 内容').trim().slice(0, 96),
    sourceKind: input.sourceKind || 'assistant',
    ...(input.sourcePath ? { sourcePath: input.sourcePath.slice(0, 320) } : {}),
  }
  if (listeners.size === 0) {
    pendingQueue.push(quote)
    if (pendingQueue.length > 6) pendingQueue.shift()
  } else {
    for (const fn of listeners) {
      try {
        fn(quote)
      } catch {}
    }
  }
  return quote
}

export function subscribeSelectionQuotes(fn: QuoteListener): () => void {
  listeners.add(fn)
  if (pendingQueue.length > 0) {
    const queued = pendingQueue.splice(0, pendingQueue.length)
    for (const q of queued) {
      try {
        fn(q)
      } catch {}
    }
  }
  return () => {
    listeners.delete(fn)
  }
}

export function formatQuotedPrompt(quotes: ComposerQuote[], userText: string): string {
  const cleanUser = userText.trim()
  if (!quotes || quotes.length === 0) return cleanUser
  const blocks = quotes.map((q) => {
    const header = q.sourcePath && q.sourcePath !== q.sourceLabel
      ? `> [引用 · ${q.sourceLabel} (${q.sourcePath})]`
      : `> [引用 · ${q.sourceLabel}]`
    const bodyLines = q.text
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    return `${header}\n${bodyLines}`
  })
  const quotedSection = blocks.join('\n\n')
  return cleanUser ? `${quotedSection}\n\n${cleanUser}` : `${quotedSection}\n\n请针对以上引用内容进一步说明或修改。`
}

export interface ParsedUserMessageWithQuotes {
  quotes: Array<{ sourceLabel: string; text: string }>
  body: string
}

/**
 * Parses our structured `> [引用 · ...]` quote blocks at the top of a sent user message
 * so chat bubbles can render them as clean quote cards above the user's reply.
 */
export function parseQuotedUserMessage(raw: string): ParsedUserMessageWithQuotes {
  if (!raw || !raw.startsWith('> [引用 · ')) {
    return { quotes: [], body: raw }
  }
  const lines = raw.split('\n')
  const quotes: Array<{ sourceLabel: string; text: string }> = []
  let i = 0
  while (i < lines.length) {
    const headerMatch = /^> \[引用 · ([^\]]+)\]$/.exec(lines[i])
    if (!headerMatch) break
    const sourceLabel = headerMatch[1].trim()
    i += 1
    const bodyLines: string[] = []
    while (i < lines.length && lines[i].startsWith('>')) {
      bodyLines.push(lines[i].replace(/^> ?/, ''))
      i += 1
    }
    quotes.push({ sourceLabel, text: bodyLines.join('\n').trim() })
    // Skip blank separator lines between quote blocks or before reply body
    while (i < lines.length && lines[i].trim() === '') i += 1
  }
  if (quotes.length === 0) return { quotes: [], body: raw }
  return { quotes, body: lines.slice(i).join('\n').trim() }
}
