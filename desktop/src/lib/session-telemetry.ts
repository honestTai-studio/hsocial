import type { AcpSessionDetail, AgentTurnUsage } from '../types'

export interface EntryTelemetry {
  tokens: number
  durationMs: number
  tokPerSec: number | null
  /** true when tokens/speed came from the agent's own usage report. */
  reported: boolean
  inputTokens?: number
  cachedTokens?: number
  reasoningTokens?: number
  ttftMs?: number
  cost?: { amount: number; currency: string }
}

export interface LiveStreamTelemetry {
  active: boolean
  /** Streamed text estimate (agents only report real counts at turn end). */
  outputTokens: number
  elapsedMs: number
  /** Always null while streaming: shown only once the agent reports usage. */
  tokPerSec: number | null
  ttftMs: number | null
  estimated: true
}

export interface SessionTelemetrySnapshot {
  inputTokens: number
  outputTokens: number
  /** Tokens currently occupying the context window. */
  totalTokens: number
  contextWindow: number
  contextPct: number
  turnCount: number
  avgTokPerSec: number | null
  live: LiveStreamTelemetry | null
  byEntryId: Map<string, EntryTelemetry>
  /** Context used/size came from the agent (ACP usage_update, Codex, Claude). */
  contextReported: boolean
  /** Input/output totals came from the agent. */
  tokensReported: boolean
  source: 'acp' | 'codex' | 'claude' | null
  cost: { amount: number; currency: string } | null
  lastTurn: AgentTurnUsage | null
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g

/**
 * Fast, deterministic token estimator tuned for mixed Chinese + English/code text.
 * Used for real-time workspace display when streaming deltas do not yet carry provider usage.
 */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0
  const trimmed = text.trim()
  if (!trimmed) return 0
  const cjkMatches = trimmed.match(CJK_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherChars = Math.max(0, trimmed.length - cjkCount)
  // CJK characters average ~0.72 tokens in modern BPE/SentencePiece tokenizers; Latin/code ~0.27 tok/char
  return Math.max(1, Math.round(cjkCount * 0.72 + otherChars * 0.27))
}

export function inferContextWindow(modelId: string | null | undefined): number {
  const id = (modelId || '').toLowerCase()
  if (!id) return 128_000
  if (id.includes('gemini') || id.includes('neon') || id.includes('helium') || id.includes('carbon')) return 1_000_000
  if (id.includes('claude') || id.includes('sonnet') || id.includes('opus') || id.includes('haiku')) return 200_000
  if (id.includes('gpt-5') || id.includes('codex')) return 272_000
  if (id.includes('kimi') || id.includes('qwen')) return 256_000
  return 128_000
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}K`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(2)}K`
  return String(Math.round(tokens))
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${mins}m ${rem}s`
}

function entryElapsedMs(
  entry: { startedAt?: number; durationMs?: number; streaming?: boolean },
  nowMs: number,
): number {
  if (typeof entry.durationMs === 'number' && entry.durationMs > 0) return entry.durationMs
  // Only a block that is still streaming may be timed against the clock.
  if (entry.streaming && typeof entry.startedAt === 'number' && entry.startedAt > 0) {
    return Math.max(0, nowMs - entry.startedAt)
  }
  return 0
}

export function computeSessionTelemetry(
  session: AcpSessionDetail | null,
  running: boolean,
  nowMs = Date.now(),
): SessionTelemetrySnapshot | null {
  if (!session) return null

  let estInput = 0
  let estOutput = 0
  let turnCount = 0
  const speeds: number[] = []
  const byEntryId = new Map<string, EntryTelemetry>()

  const entries = session.entries ?? []
  let lastUserIdx = -1
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'user') {
      turnCount++
      lastUserIdx = i
      estInput += estimateTokens(e.text)
      if (e.attachments?.length) estInput += e.attachments.length * 180
    } else if (e.kind === 'tool') {
      estInput += estimateTokens(e.output)
      estOutput += estimateTokens(e.command)
    } else if (e.kind === 'assistant' || e.kind === 'thought') {
      const toks = estimateTokens(e.text)
      estOutput += toks
      if (e.kind !== 'assistant') continue
      const tu = e.turnUsage
      if (tu && typeof tu.outputTokens === 'number') {
        byEntryId.set(e.id, {
          tokens: tu.outputTokens,
          durationMs: tu.durationMs ?? entryElapsedMs(e, nowMs),
          tokPerSec: typeof tu.tokPerSec === 'number' ? tu.tokPerSec : null,
          reported: true,
          inputTokens: tu.inputTokens,
          cachedTokens: tu.cachedTokens,
          reasoningTokens: tu.reasoningTokens,
          ttftMs: tu.ttftMs,
          cost: tu.cost,
        })
        if (typeof tu.tokPerSec === 'number' && tu.tokPerSec > 0) speeds.push(tu.tokPerSec)
      } else if (!e.streaming) {
        // Agent did not report usage for this turn: show duration only, no fake speed.
        byEntryId.set(e.id, {
          tokens: toks,
          durationMs: tu?.durationMs ?? entryElapsedMs(e, nowMs),
          tokPerSec: null,
          reported: false,
          ttftMs: tu?.ttftMs,
        })
      }
    }
  }

  let live: LiveStreamTelemetry | null = null
  if (running) {
    const turnStart = lastUserIdx >= 0 ? lastUserIdx + 1 : 0
    const userAtMs = lastUserIdx >= 0 ? Date.parse(entries[lastUserIdx].at) : NaN
    let turnOutToks = 0
    let firstGenAtMs: number | null = null
    for (let i = turnStart; i < entries.length; i++) {
      const e = entries[i]
      if (e.kind === 'assistant' || e.kind === 'thought') {
        const toks = estimateTokens(e.text)
        turnOutToks += toks
        const started = typeof e.startedAt === 'number' && e.startedAt > 0 ? e.startedAt : Date.parse(e.at)
        if (toks > 0 && Number.isFinite(started) && (firstGenAtMs === null || started < firstGenAtMs)) firstGenAtMs = started
      }
    }
    const baseStart = Number.isFinite(userAtMs) ? userAtMs : nowMs
    live = {
      active: true,
      outputTokens: turnOutToks,
      elapsedMs: Math.max(0, nowMs - baseStart),
      tokPerSec: null,
      ttftMs: Number.isFinite(userAtMs) && firstGenAtMs !== null && firstGenAtMs >= userAtMs ? firstGenAtMs - userAtMs : null,
      estimated: true,
    }
  }

  const u = session.usage
  const contextReported = typeof u?.contextUsed === 'number'
  const contextWindow = typeof u?.contextSize === 'number' && u.contextSize > 0 ? u.contextSize : inferContextWindow(session.modelId)
  const totalTokens = contextReported ? (u!.contextUsed as number) : estInput + estOutput
  const tokensReported = typeof u?.totalOutputTokens === 'number'
  const contextPct = contextWindow > 0 ? Math.min(100, Math.round((totalTokens / contextWindow) * 100)) : 0
  const avgTokPerSec = speeds.length ? Number((speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(1)) : null

  return {
    inputTokens: tokensReported ? (u!.totalInputTokens ?? 0) : estInput,
    outputTokens: tokensReported ? (u!.totalOutputTokens as number) : estOutput,
    totalTokens,
    contextWindow,
    contextPct,
    turnCount,
    avgTokPerSec,
    live,
    byEntryId,
    contextReported,
    tokensReported,
    source: u?.source ?? null,
    cost: u?.cost ?? null,
    lastTurn: u?.lastTurn ?? null,
  }
}
