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

export type ContextCategoryId = 'rules' | 'skills' | 'mcp' | 'messages' | 'tools' | 'cli'

export interface ContextCategoryItem {
  label: string
  enLabel?: string
  tokens: number
}

export interface ContextCategoryBreakdown {
  id: ContextCategoryId
  label: string
  enLabel: string
  summary: string
  enSummary: string
  tokens: number
  color: string
  items: ContextCategoryItem[]
}

export interface SessionTelemetrySnapshot {
  inputTokens: number
  outputTokens: number
  /** Tokens currently occupying the context window. */
  totalTokens: number
  contextWindow: number
  contextPct: number
  turnCount: number
  compactedEntriesCount: number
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
  breakdown: ContextCategoryBreakdown[]
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g
const SKILL_TOOL_RE = /(?:SKILL\.md|read_skill|\/skills\/)/i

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

function extractSkillNameFromTool(command: string, title: string): string {
  const src = `${command} ${title}`
  const m = /skills\/([^/\s"'`]+)/i.exec(src)
  if (m?.[1]) return m[1]
  const m2 = /read_skill[^\w-]*([\w-]+)/i.exec(src)
  if (m2?.[1]) return m2[1]
  return title.slice(0, 40) || 'SKILL.md'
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
  // Find the most recent compaction boundary: entries before it stay visible in the folded archive
  // for the user, while only entries from the boundary onward occupy the live model context.
  let lastCompactIdx = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.kind === 'compaction') {
      lastCompactIdx = i
      break
    }
  }
  const compactedEntriesCount = lastCompactIdx >= 0 ? lastCompactIdx : 0

  // Per-entry assistant telemetry covers ALL entries (so expanded archived replies keep their speed/tokens).
  for (const e of entries) {
    if (e.kind !== 'assistant') continue
    const toks = estimateTokens(e.text)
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
      byEntryId.set(e.id, {
        tokens: toks,
        durationMs: tu?.durationMs ?? entryElapsedMs(e, nowMs),
        tokPerSec: null,
        reported: false,
        ttftMs: tu?.ttftMs,
      })
    }
  }

  // Active context window starts at the latest compaction boundary (if any).
  let userTextTokens = 0
  let assistantTextTokens = 0
  let attachmentTokens = 0
  let attachmentCount = 0
  let summaryTokens = 0
  let thoughtTokens = 0
  let skillReadTokens = 0
  const skillReads: ContextCategoryItem[] = []
  let toolTokens = 0
  let toolCount = 0
  const heavyTools: ContextCategoryItem[] = []
  let lastUserIdx = -1

  const activeStart = lastCompactIdx >= 0 ? lastCompactIdx : 0
  for (let i = activeStart; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'compaction') {
      const st = estimateTokens(e.summary)
      summaryTokens += st
      estInput += st
    } else if (e.kind === 'user') {
      turnCount++
      lastUserIdx = i
      const t = estimateTokens(e.text)
      userTextTokens += t
      estInput += t
      if (e.attachments?.length) {
        const at = e.attachments.length * 240
        attachmentCount += e.attachments.length
        attachmentTokens += at
        estInput += at
      }
    } else if (e.kind === 'tool') {
      const cmdToks = estimateTokens(e.command)
      const outToks = estimateTokens(e.output)
      const totalTool = cmdToks + outToks
      estInput += outToks
      estOutput += cmdToks
      if (SKILL_TOOL_RE.test(`${e.command || ''} ${e.title || ''}`)) {
        skillReadTokens += totalTool
        skillReads.push({
          label: `已读正文：${extractSkillNameFromTool(e.command || '', e.title || '')}`,
          enLabel: `Loaded: ${extractSkillNameFromTool(e.command || '', e.title || '')}`,
          tokens: totalTool,
        })
      } else {
        toolCount++
        toolTokens += totalTool
        if (totalTool > 0) {
          heavyTools.push({
            label: (e.title || e.command || 'tool').slice(0, 48),
            tokens: totalTool,
          })
        }
      }
    } else if (e.kind === 'assistant') {
      const toks = estimateTokens(e.text)
      assistantTextTokens += toks
      estOutput += toks
    } else if (e.kind === 'thought') {
      const toks = estimateTokens(e.text)
      thoughtTokens += toks
      estOutput += toks
    }
  }

  let live: LiveStreamTelemetry | null = null
  if (running) {
    const turnStart = lastUserIdx >= 0 ? lastUserIdx + 1 : activeStart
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

  // ---- 6-category real context composition ----
  const meta = session.contextMeta
  const preambleTokens = meta?.preambleTokens ?? 0
  const instructionsTokens = meta?.instructionsTokens ?? 0
  const memoryTokens = meta?.memoryTokens ?? 0
  const memoryCount = meta?.memoryCount ?? 0
  const rulesTokens = preambleTokens + instructionsTokens + memoryTokens

  const skillIndexTokens = meta?.skills?.indexTokens ?? 0
  const skillIndexCount = meta?.skills?.totalCount ?? 0
  const skillsTotal = skillIndexTokens + skillReadTokens

  const mcpList = meta?.mcps ?? []
  const mcpTotal = mcpList.reduce((sum, m) => sum + (m.schemaTokens || 0), 0)
  const mcpToolSum = mcpList.reduce((sum, m) => sum + (m.toolCount || 0), 0)

  const messagesTotal = summaryTokens + userTextTokens + assistantTextTokens + attachmentTokens
  const knownEstimated = rulesTokens + skillsTotal + mcpTotal + messagesTotal + toolTokens + thoughtTokens

  const u = session.usage
  const contextReported = typeof u?.contextUsed === 'number'
  const contextWindow = typeof u?.contextSize === 'number' && u.contextSize > 0 ? u.contextSize : inferContextWindow(session.modelId)
  const totalTokens = contextReported ? (u!.contextUsed as number) : Math.max(estInput + estOutput, knownEstimated)
  const tokensReported = typeof u?.totalOutputTokens === 'number'
  const contextPct = contextWindow > 0 ? Math.min(100, Math.round((totalTokens / contextWindow) * 100)) : 0
  const avgTokPerSec = speeds.length ? Number((speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(1)) : null

  // Reconcile any difference between Agent-reported contextUsed and locally observable pieces transparently.
  const cliOverhead = contextReported ? Math.max(0, totalTokens - knownEstimated) : 0
  const cliTotal = thoughtTokens + cliOverhead

  const rawBreakdown: ContextCategoryBreakdown[] = [
    {
      id: 'rules',
      label: '工作台规则与记忆',
      enLabel: 'Rules & memory',
      summary: memoryCount > 0 ? `系统前缀 · ${memoryCount} 条记忆` : '系统前缀与工作区规则',
      enSummary: memoryCount > 0 ? `Preamble · ${memoryCount} memories` : 'System preamble & workspace',
      tokens: rulesTokens,
      color: 'var(--ctx-rules)',
      items: [
        ...(preambleTokens > 0 ? [{ label: '工作台系统前缀与权限说明', enLabel: 'Workbench system preamble', tokens: preambleTokens }] : []),
        ...(instructionsTokens > 0 ? [{ label: '个人指令（设置）', enLabel: 'Personal instructions', tokens: instructionsTokens }] : []),
        ...(memoryTokens > 0 ? [{ label: `命中长期记忆（${memoryCount} 条）`, enLabel: `Active memory (${memoryCount})`, tokens: memoryTokens }] : []),
      ],
    },
    {
      id: 'skills',
      label: 'Skills 技能',
      enLabel: 'Skills',
      summary: `${skillIndexCount} 个索引${skillReads.length > 0 ? ` · ${skillReads.length} 个已读正文` : ''}`,
      enSummary: `${skillIndexCount} indexed${skillReads.length > 0 ? ` · ${skillReads.length} loaded` : ''}`,
      tokens: skillsTotal,
      color: 'var(--ctx-skills)',
      items: [
        ...(skillIndexTokens > 0
          ? [{
              label: `已启用技能索引（${skillIndexCount} 个${meta?.skills?.names?.length ? `：${meta.skills.names.slice(0, 4).join('、')}${skillIndexCount > 4 ? '…' : ''}` : ''}）`,
              enLabel: `Skill index (${skillIndexCount} active)`,
              tokens: skillIndexTokens,
            }]
          : []),
        ...skillReads.slice(0, 6),
      ],
    },
    {
      id: 'mcp',
      label: 'MCP 工具定义',
      enLabel: 'MCP schemas',
      summary: mcpList.length > 0 ? `${mcpList.length} 个服务 · ${mcpToolSum} 工具` : '无额外 MCP',
      enSummary: mcpList.length > 0 ? `${mcpList.length} servers · ${mcpToolSum} tools` : 'No MCP servers',
      tokens: mcpTotal,
      color: 'var(--ctx-mcp)',
      items: mcpList.slice(0, 8).map((m) => ({
        label: `${m.name}（${m.toolCount} 工具）`,
        enLabel: `${m.name} (${m.toolCount} tools)`,
        tokens: m.schemaTokens,
      })),
    },
    {
      id: 'messages',
      label: '对话文字与附件',
      enLabel: 'Messages & files',
      summary: `${turnCount} 轮${attachmentCount > 0 ? ` · ${attachmentCount} 附件` : ''}`,
      enSummary: `${turnCount} turns${attachmentCount > 0 ? ` · ${attachmentCount} files` : ''}`,
      tokens: messagesTotal,
      color: 'var(--ctx-messages)',
      items: [
        ...(summaryTokens > 0 ? [{ label: '已压缩前序摘要', enLabel: 'Compacted history summary', tokens: summaryTokens }] : []),
        ...(userTextTokens > 0 ? [{ label: '用户输入文字', enLabel: 'User messages', tokens: userTextTokens }] : []),
        ...(assistantTextTokens > 0 ? [{ label: '助手正文回复', enLabel: 'Assistant replies', tokens: assistantTextTokens }] : []),
        ...(attachmentTokens > 0 ? [{ label: `附件元数据（${attachmentCount} 个）`, enLabel: `Attachments (${attachmentCount})`, tokens: attachmentTokens }] : []),
      ],
    },
    {
      id: 'tools',
      label: '工具调用与输出',
      enLabel: 'Tool calls & output',
      summary: `${toolCount} 次调用`,
      enSummary: `${toolCount} calls`,
      tokens: toolTokens,
      color: 'var(--ctx-tools)',
      items: [...heavyTools].sort((a, b) => b.tokens - a.tokens).slice(0, 4),
    },
    {
      id: 'cli',
      label: '推理思考与 CLI 开销',
      enLabel: 'Reasoning & CLI',
      summary: contextReported ? '对齐 Agent 实报差值' : '仅本地推理估算',
      enSummary: contextReported ? 'Aligned with agent report' : 'Local thought estimate',
      tokens: cliTotal,
      color: 'var(--ctx-cli)',
      items: [
        ...(thoughtTokens > 0 ? [{ label: '推理过程（thought）', enLabel: 'Thinking / reasoning', tokens: thoughtTokens }] : []),
        ...(cliOverhead > 0 ? [{ label: 'CLI 内置提示词、文件缓存与未细分上下文', enLabel: 'CLI system prompt & unattributed context', tokens: cliOverhead }] : []),
      ],
    },
  ]
  const breakdown = rawBreakdown.filter((c) => c.tokens > 0 || (c.id === 'skills' && skillIndexCount > 0) || (c.id === 'mcp' && mcpList.length > 0))

  return {
    inputTokens: tokensReported ? (u!.totalInputTokens ?? 0) : estInput,
    outputTokens: tokensReported ? (u!.totalOutputTokens as number) : estOutput,
    totalTokens,
    contextWindow,
    contextPct,
    turnCount,
    compactedEntriesCount,
    avgTokPerSec,
    live,
    byEntryId,
    contextReported,
    tokensReported,
    source: u?.source ?? null,
    cost: u?.cost ?? null,
    lastTurn: u?.lastTurn ?? null,
    breakdown,
  }
}
