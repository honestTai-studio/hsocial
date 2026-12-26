export type ThemeMode = 'light' | 'dark' | 'system'

export type NavTab =
  | 'new-session'
  | 'session'
  | 'bots'
  | 'schedules'
  | 'artifacts'
  | 'projects'
  | 'marketplace'
  | 'usage'
  | 'mobile'
  | 'settings'

export interface ArgMeta {
  name: string
  optional: boolean
  summary: string
}

export interface OptionMeta {
  name: string
  flag: string
  kind: 'string' | 'number' | 'boolean' | 'array'
  required: boolean
  defaultValue: unknown
  values: string[] | null
  description: string
}

export interface CommandMeta {
  id?: string
  key?: string
  resource?: string
  action?: string
  summary: string
  note?: string | null
  coverage?: 'full' | 'partial' | 'none' | null
  status: 'implemented' | 'planned'
  extension?: boolean
  auth: 'required' | 'optional' | 'none'
  output?: string
  paged?: boolean
  stream?: boolean
  isWrite: boolean
  requiresConfirm: boolean
  args?: ArgMeta[]
  options?: OptionMeta[]
}

export interface PlatformCapabilities {
  hot: boolean
  search: boolean
  detail: boolean
  comments: boolean
}

export interface QuickCollectTask {
  platformId: string
  taskType: 'hot' | 'search' | 'channel_items' | 'qq_groups' | 'qq_capabilities'
  query?: string
  target?: string
  limit?: number
}

export interface PlatformMeta {
  id: string
  name: string
  aliases: string[]
  item: string
  defaultEndpoint?: 'web' | 'app' | 'pc'
  guest: boolean
  login: {
    methods: string[]
    default?: string
    scopes?: string[]
  } | null
  implementedCount: number
  totalCount: number
  capabilities?: PlatformCapabilities
  capture: {
    loginUrl: string
    scopes: string[]
  } | null
  commands: CommandMeta[]
}

export interface CatalogResponse {
  version: string
  nodeVersion?: string
  platform: string
  arch?: string
  home?: string
  platforms: PlatformMeta[]
}

export interface AccountHealthItem {
  platform: string
  endpoint: string
  account: string
  current: boolean
  method: string | null
  session_isolation: string
  browser_profile: string | null
  label?: string | null
  tags?: string[]
  updated_at?: string | null
  server_url?: string | null
  user: { id: string | null; name?: string | null; url?: string | null; avatar?: string | null } | null
  cookie_count: number
  key_cookies: { present: string[]; missing: string[] }
  expires_at: string | null
  days_until_expiry: number | null
  expired: boolean
  expiring_soon: boolean
  fingerprint: {
    has_browser_fingerprint: boolean
    os?: string | null
    ua?: string | null
    screen?: { width?: number; height?: number } | null
  } | null
  risk_guard: {
    state: 'healthy' | 'cooldown'
    consecutive_hits: number
    cooldown_until: string | null
    last_error_code: string | null
    last_error_at: string | null
  }
  online_status?: {
    logged_in: boolean | null
    error_code: string | null
  }
  status: 'healthy' | 'warning' | 'expired' | 'cooldown'
  recommendations: string[]
}

export interface PlatformAccountGroup {
  platformId: string
  name: string
  isQq: boolean
  supportsChromeCapture: boolean
  scopes: string[]
  accountCount: number
  healthyCount: number
  attentionCount: number
  defaultAccount: string | null
  accounts: AccountHealthItem[]
}

export interface AuthOverviewResponse {
  summary: {
    totalAccounts: number
    configuredPlatforms: number
    totalPlatforms: number
    healthy: number
    warning: number
    expired: number
    cooldown: number
  }
  platforms: PlatformAccountGroup[]
  isolatedProfiles: string[]
}

export interface AuthHealthResponse {
  summary: {
    total: number
    healthy: number
    warning: number
    expired: number
    cooldown: number
  }
  accounts: AccountHealthItem[]
}

export interface CommandRunResult {
  ok: boolean
  dryRun?: boolean
  streaming?: boolean
  streamId?: string
  platform: string
  endpoint: string
  command: string
  account: string | null
  data?: unknown
  page?: { cursor: string | null; has_more: boolean } | null
  durationMs?: number
  needsConfirm?: boolean
  args?: Record<string, unknown>
  options?: Record<string, unknown>
}

export interface DoctorCheck {
  name: string
  ok: boolean
  message: string
}

export interface BrowserSessionInfo {
  session_id: string
  mode: string
  profile?: string | null
  target_count?: number
  active_url?: string | null
  pages?: Array<{ target_id: string; title: string; url: string; active: boolean }>
}

export interface HsocialErrorPayload {
  code: string
  message: string
  hint?: string | null
  detail?: unknown
}

// ==================== Structured Data, Aggregation & Warehouse ====================

export interface HotKeywordItem {
  rank: number
  word: string
  hot: number | string | null
  tag: string | null
  url: string | null
}

export interface HotSnapshot {
  platformId: string
  updatedAt: string
  source: 'acp' | 'cli'
  agentId: string | null
  modelId: string | null
  keywords: HotKeywordItem[]
}

export interface HotCapablePlatform {
  id: string
  name: string
  auth: 'required' | 'optional' | 'none'
  guest: boolean
}

export interface DatasetTopItem {
  rank: number
  id: string
  platformId: string
  title: string
  authorName: string | null
  primaryMetric: string
  likes: number
  comments: number
  collects: number
  score: number
  scoreReason: string | null
  url: string | null
}

export interface DatasetSummary {
  recordKind: string
  totalCount: number
  platforms: Record<string, number>
  totals: {
    likes: number
    comments: number
    collects: number
    shares: number
    views: number
    heat: number
  }
  averages: {
    likes: number
    comments: number
    collects: number
    score: number
  }
  maxScore: number
  topAuthors: Array<{ name: string; count: number; likes: number }>
  topItems: DatasetTopItem[]
}

export interface CollectedDataset {
  id: string
  title: string
  operationLabel?: string
  queryHint: string | null
  platformId: string
  resource?: string
  action?: string
  source: 'acp' | 'cli' | 'routine'
  agentId: string | null
  modelId: string | null
  sessionId: string | null
  routineId?: string | null
  reportMarkdown?: string | null
  createdAt: string
  count: number
  summary?: DatasetSummary
  items: Record<string, unknown>[]
}

export interface GlobalPlatformBreakdown {
  platformId: string
  datasetCount: number
  itemCount: number
  totalLikes: number
  totalComments: number
  totalCollects: number
  avgScore: number
}

export interface GlobalAggregation {
  uniqueItemCount: number
  hotKeywordCount: number
  platformBreakdown: GlobalPlatformBreakdown[]
  topLeaderboard: Record<string, unknown>[]
}

export interface OperationRecord {
  id: string
  at: string
  platformId: string
  operationLabel?: string
  resource?: string
  action?: string
  isWrite: boolean
  ok: boolean
  count: number | null
  durationMs: number
  source: 'acp' | 'cli' | 'routine'
  agentId: string | null
  modelId: string | null
  datasetId: string | null
  summary: string
}

export interface DashboardStats {
  datasetCount: number
  totalCollectedItems: number
  uniqueStructuredItems?: number
  hotPlatformCount: number
  totalHotKeywords: number
  operationCount: number
}

export interface DashboardSnapshotResponse {
  stats: DashboardStats
  aggregation?: GlobalAggregation
  hotSnapshots: Record<string, HotSnapshot>
  datasets: CollectedDataset[]
  operations: OperationRecord[]
  hotCapablePlatforms: HotCapablePlatform[]
}

export interface CliExecResponse {
  ok: boolean
  platformId?: string
  exitCode: number
  durationMs: number
  datasetIds: string[]
  count?: number
  errorCode?: string | null
  error: string | null
}

export interface QqExecResponse extends CliExecResponse {
  envelope?: Record<string, unknown> | null
}

// ==================== ACP Agent & Per-Model Real Effort Host ====================

export type AcpPermissionMode = 'readonly' | 'confirm_writes' | 'full'

export interface AcpEffortOption {
  id: string
  label: string
  description?: string
}

export interface AcpModelOption {
  id: string
  name: string
  description?: string
  efforts?: string[]
  effortOptions?: AcpEffortOption[]
  defaultEffort?: string | null
}

export type AgentInstallSource = 'managed' | 'system' | 'none'

export interface AgentLifecycleJob {
  jobId: string
  agentId: string
  action: 'install' | 'update'
  trigger?: 'manual' | 'auto'
  status: 'running' | 'done' | 'error' | 'cancelled'
  phase: 'preparing' | 'downloading' | 'installing' | 'verifying' | 'done' | 'error' | 'cancelled'
  progress: number
  message: string
  error?: string | null
  startedAt: string
  updatedAt: string
}

/** How the user wants one agent to behave; null follows the default. */
export interface AgentPrefs { followUp: 'steer' | 'queue' | null; modelId: string | null; effort: string | null }

export interface AgentLifecycleSettings {
  autoUpdateEnabled: boolean
  checkIntervalHours: number
  lastCheckAt: string | null
}

export interface OnboardingState {
  completed: boolean
  dismissed: boolean
  completedAt: string | null
  dismissedAt: string | null
  lastStep: number
}

export interface AcpAgentInfo {
  id: string
  name: string
  vendor?: string
  badge: string
  accent: string
  protocol: 'acp' | 'codex' | 'claude'
  appServer?: boolean
  modelsDeferred?: boolean
  capabilities?: Record<'steering' | 'attachments' | 'mcp' | 'delegation' | 'resume' | 'reasoning', 'supported' | 'partial' | 'unavailable'>
  installed: boolean
  installSource?: AgentInstallSource
  installedVersion?: string | null
  latestVersion?: string | null
  updateAvailable?: boolean
  supportsAutoInstall?: boolean
  prefs?: AgentPrefs
  supportsAutoUpdate?: boolean
  homepage?: string | null
  manualGuide?: { zh: string; en: string } | null
  lastCheckedAt?: string | null
  lastUpdatedAt?: string | null
  job?: AgentLifecycleJob | null
  binary?: string | null
  installCmd?: string
  effortOptionId?: string
  models: AcpModelOption[]
  defaultModel: string
  efforts: string[]
  defaultEffort: string | null
}

export interface AcpAgentsResponse {
  agents: AcpAgentInfo[]
  defaultAgent: string
  agentSettings?: AgentLifecycleSettings
}

export interface PromptAttachment {
  id: string
  name: string
  mime: string
  size: number
  path?: string
  hostId?: string
  sha256?: string
  previewUrl?: string
}

/** Token counts for one turn, exactly as the agent reported them (absent = not reported). */
export interface AgentTurnUsage {
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
  reasoningTokens?: number
  totalTokens?: number
  /** Wall time from prompt to turn end. */
  durationMs?: number
  /** From first streamed output to turn end. */
  genMs?: number
  /** Model API time reported by the agent (Claude Code). */
  apiMs?: number
  ttftMs?: number
  /** outputTokens / (apiMs || genMs); only set when outputTokens was reported. */
  tokPerSec?: number
  cost?: { amount: number; currency: string }
}

/** Session usage as reported by the agent (ACP usage_update, Codex tokenUsage, Claude result). */
export interface AgentSessionUsage {
  source?: 'acp' | 'codex' | 'claude'
  contextUsed?: number
  contextSize?: number
  totalInputTokens?: number
  totalOutputTokens?: number
  totalCachedTokens?: number
  cost?: { amount: number; currency: string }
  lastTurn?: AgentTurnUsage
  updatedAt?: number
}

export interface AgentPlanEntry {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: 'high' | 'low'
}

export interface AgentPlan {
  entries: AgentPlanEntry[]
  explanation?: string
  updatedAt?: number
  turnId?: string
}

export interface QuestionOption {
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export interface QuestionItem {
  id: string
  header?: string
  prompt: string
  kind: 'single' | 'multi' | 'boolean' | 'text' | 'number'
  required?: boolean
  allowOther?: boolean
  isSecret?: boolean
  options?: QuestionOption[]
  defaultValue?: string | string[] | boolean | number | null
}

export interface AcpQuestionEntry {
  id: string
  kind: 'question'
  title?: string
  message?: string
  questions: QuestionItem[]
  status: 'pending' | 'answered' | 'declined' | 'cancelled'
  answers?: Record<string, unknown>
  at: string
}

export interface AcpCompactionEntry {
  id: string
  kind: 'compaction'
  summary: string
  compactedCount: number
  compactedTurns: number
  tokensBefore: number
  tokensAfter: number
  previousRemoteSessionId?: string
  previousAgentId?: string
  at: string
}

export interface SessionContextMeta {
  preambleTokens: number
  instructionsTokens: number
  memoryCount: number
  memoryTokens: number
  skills: {
    totalCount: number
    indexTokens: number
    names: string[]
  }
  mcps: Array<{
    name: string
    toolCount: number
    schemaTokens: number
  }>
}

export type AcpEntry =
  | {
      id: string
      kind: 'user' | 'thought' | 'assistant' | 'error'
      text: string
      at: string
      streaming?: boolean
      startedAt?: number
      durationMs?: number
      attachments?: PromptAttachment[]
      /** Not typed by the user: continues after an update, or a turn the agent started from a background task. */
      auto?: 'update' | 'background'
      turnUsage?: AgentTurnUsage
    }
  | {
      id: string
      kind: 'tool'
      toolCallId: string
      title: string
      category?: 'collect' | 'analyze' | 'verify' | 'write' | 'task' | 'read' | 'edit' | 'search' | 'mcp' | 'shell'
      command: string
      output?: string
      status: 'running' | 'done' | 'error' | 'cancelled'
      durationMs?: number
      datasetIds?: string[]
      at: string
    }
  | {
      id: string
      kind: 'permission'
      localOnly?: boolean
      onceOnly?: boolean
      command: string
      status: 'pending' | 'approved' | 'rejected' | 'cancelled'
      at: string
    }
  | AcpQuestionEntry
  | AcpCompactionEntry

// ==================== Multi-Agent Swarm Collaboration ====================

export type SwarmMode = 'pipeline' | 'board'
export type SwarmMemberRole = 'coordinator' | 'researcher' | 'analyst' | 'verifier' | 'writer' | 'worker'
export type SwarmMemberState = 'idle' | 'working' | 'done' | 'error' | 'cancelled' | 'retired'

export interface SwarmMemberConfig {
  name: string
  role: SwarmMemberRole
  agentId: string
  modelId: string
  effort: string | null
  responsibility: string
}

export interface SwarmMemberRuntime extends SwarmMemberConfig {
  state: SwarmMemberState
  retired?: boolean
  startedAt: number | null
  endedAt: number | null
  summary: string | null
  datasetIds: string[]
}

export interface SwarmLaneTask {
  id: string
  memberName: string
  agentId: string
  modelId: string
  title: string
  status: 'pending' | 'running' | 'done' | 'error' | 'cancelled'
  startedAt: number
  endedAt: number | null
  handoffTo: string[]
  summary: string | null
  datasetIds: string[]
}

export interface SwarmBoardPost {
  seq: number
  id: string
  from: string
  to: string[]
  kind: 'brief' | 'update' | 'handoff' | 'done' | 'error' | 'user'
  text: string
  at: string
  agentId?: string
  modelId?: string
  datasetIds?: string[]
}

export interface SwarmSessionDetail {
  id: string
  title: string
  goal: string
  mode?: SwarmMode
  maxHops?: number
  hopCount?: number
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled'
  permissionMode: AcpPermissionMode
  createdAt: string
  updatedAt: string
  startedAt: number | null
  endedAt: number | null
  currentRunId?: string | null
  reportRunId?: string | null
  persistWarning?: string | null
  members: SwarmMemberRuntime[]
  lanes: SwarmLaneTask[]
  posts: SwarmBoardPost[]
  finalReport: string
  datasetIds: string[]
  error: string | null
}

export interface SwarmSummary {
  id: string
  title: string
  goal: string
  mode?: SwarmMode
  status: SwarmSessionDetail['status']
  memberCount: number
  activeMemberCount: number
  postCount: number
  createdAt: string
  updatedAt: string
}

export interface SwarmUpdatedEvent {
  channel: 'swarm:updated'
  swarmId: string
  swarms: SwarmSummary[]
  swarm: SwarmSessionDetail | null
  persistWarning?: string
}

export interface AcpSessionSummary {
  pendingCount?: number
  questionCount?: number
  failed?: boolean
  id: string
  title: string
  agentId: string
  modelId: string
  effort: string | null
  permissionMode: AcpPermissionMode
  agentPermissionMode?: string | null
  parentSessionId?: string | null
  delegateRole?: string | null
  origin?: 'user' | 'schedule' | 'bot' | 'delegate'
  scheduleId?: string | null
  scheduleName?: string | null
  scheduleRunId?: string | null
  projectId?: string | null
  projectName?: string | null
  projectPath?: string | null
  pinned?: boolean
  archived?: boolean
  archivedAt?: string | null
  recovered?: boolean
  createdAt: string
  updatedAt: string
  entryCount: number
  plan?: AgentPlan
}

export interface AcpQueuedPrompt {
  id: string
  text: string
  agentId?: string
  modelId?: string
  effort?: string | null
  permissionMode?: AcpPermissionMode
  at: string
}

/** A finished file the agent published to its conversation (see bridge/artifacts.mjs). */
export interface SessionArtifact {
  id: string
  title: string
  kind: string
  /** Relative to the project folder, or to the default workspace without a project. */
  relPath: string
  projectId?: string
  createdAt: number
  updatedAt: number
}

export interface AcpSessionDetail {
  id: string
  retry?: { attempt: number; status?: number }
  title: string
  agentId: string
  modelId: string
  effort: string | null
  fastMode?: boolean
  fastModeState?: 'on' | 'off' | 'cooldown' | null
  fastModeDisabledReason?: string | null
  permissionMode: AcpPermissionMode
  agentPermissionMode?: string | null
  remoteSessionId?: string | null
  lastRemoteAgentId?: string | null
  parentSessionId?: string | null
  delegateRole?: string | null
  origin?: 'user' | 'schedule' | 'bot' | 'delegate'
  scheduleId?: string | null
  scheduleName?: string | null
  scheduleRunId?: string | null
  projectId?: string | null
  projectName?: string | null
  projectPath?: string | null
  pinned?: boolean
  archived?: boolean
  archivedAt?: string | null
  recovered?: boolean
  createdAt: string
  updatedAt: string
  entries: AcpEntry[]
  mcpServerIds?: string[]
  queuedPrompts?: AcpQueuedPrompt[]
  /** Still running after the reply; gone when the agent process ends. */
  background?: Array<{ id: string; kind: 'command' | 'monitor' | 'task'; title: string; canStop: boolean; startedAt: number }>
  watch?: { at: string; prompt: string; sessions: Array<{ id: string; title: string }> }
  usage?: AgentSessionUsage
  contextMeta?: SessionContextMeta | null
  plan?: AgentPlan
  /** Live only, cleared on publish or when the turn ends. */
  artifactPending?: boolean
  /** Latest first. */
  artifacts?: SessionArtifact[]
}

// ==================== Scheduled Collection & Scoring Routines ====================

export interface RoutineScoringRule {
  weights: {
    likes: number
    comments: number
    collects: number
    shares: number
  }
  keywordBoost: number
  recencyBoost: number
  minLikes: number
  minScore: number
  topN: number
  dedupe: boolean
  customRulePrompt: string
}

export interface RoutineTelegramNotifyConfig {
  enabled: boolean
  chatId: string
  topN: number
  lang: 'en' | 'zh'
}

export interface RoutineTelegramPushResult {
  ok: boolean
  skipped?: boolean
  sentChunks?: number
  chatId?: string
  error?: string
}

export interface TelegramNotifySettings {
  enabled: boolean
  configured: boolean
  tokenMasked: string
  defaultChatId: string
  apiBase: string
  lang: 'en' | 'zh'
}

export interface ScheduledRoutine {
  id: string
  name: string
  enabled: boolean
  keywords: string[]
  platforms: string[]
  qqGroups?: string[]
  telegramChannels?: string[]
  includeHot: boolean
  limitPerQuery: number
  scheduleType: 'interval' | 'daily'
  intervalMinutes: number
  dailyTime: string
  agentId: string
  modelId: string
  effort: string | null
  aiAnalysis: boolean
  scoringRule: RoutineScoringRule
  notifyTelegram?: RoutineTelegramNotifyConfig
  createdAt: string
  updatedAt: string
  lastRunAt: string | null
  nextRunAt: string | null
  lastStatus: 'idle' | 'running' | 'ok' | 'error'
  lastDatasetId: string | null
  lastError: string | null
}

export interface RoutineRunRecord {
  id: string
  routineId: string
  routineName: string
  trigger: 'manual' | 'schedule'
  status: 'running' | 'ok' | 'error'
  startedAt: string
  finishedAt: string | null
  durationMs: number
  rawCollectedCount: number
  rankedCount: number
  datasetId: string | null
  agentId: string | null
  modelId: string | null
  effort: string | null
  reportMarkdown: string
  topItems: DatasetTopItem[]
  errors: string[]
  telegramPush?: RoutineTelegramPushResult | null
}

export interface RoutineCapablePlatform {
  id: string
  name: string
  hasItemSearch: boolean
  hasHot: boolean
  guest: boolean
}

export interface RoutinesSnapshotResponse {
  routines: ScheduledRoutine[]
  runs: RoutineRunRecord[]
  runningIds: string[]
  capablePlatforms: RoutineCapablePlatform[]
}

// ==================== Bridge Push Events ====================

export interface StreamEvent {
  type?: 'event'
  channel: 'stream:data' | 'stream:end' | 'stream:error'
  streamId: string
  data?: unknown
  count?: number
  reason?: string
  error?: HsocialErrorPayload
}

export interface DashboardUpdatedEvent {
  channel: 'dashboard:updated'
  reason?: string
  message?: string
  datasetIds?: string[]
  datasetId?: string
}

export interface AcpSessionPushEvent {
  channel: 'acp:session'
  sessionId: string
  running: boolean
  session: AcpSessionDetail
}

export interface AcpSessionDeletedPushEvent {
  channel: 'acp:session:deleted'
  sessionId: string
}

export interface PeerEventPushEvent {
  channel: 'peer:event'
  hostId: string
  event: Record<string, unknown>
}

export interface AcpTurnEventRecord {
  seq: number
  id: string
  type: string
  at: string
  payload: Record<string, unknown>
}

export interface AcpEventPushEvent {
  channel: 'acp:event'
  sessionId: string
  event: AcpTurnEventRecord
}

export interface RoutinesUpdatedEvent extends RoutinesSnapshotResponse {
  channel: 'routines:updated'
  reason?: string
}

// ==================== Unified Scheduler System ====================

export type ScheduleTrigger =
  | { kind: 'cron'; expr: string; timezone: string }
  | {
      kind: 'interval'
      everyMinutes: number
      timezone: string
      activeWindow?: { start: string; end: string; days?: number[] }
    }
  | { kind: 'once'; runAt: string; timezone: string; autoArchive?: boolean }

export type ScheduleExecutor =
  | {
      kind: 'agent_session'
      prompt: string
      projectId: string | null
      agentId: string | null
      agentAuto?: boolean
      modelId?: string
      effort?: string | null
      mcpServerIds?: string[] | null
      sessionPolicy: 'isolated' | 'reuse_dedicated' | 'append_session'
      dedicatedSessionId?: string | null
    }
  | {
      kind: 'bot_task'
      botId: string
      prompt: string
      delivery: 'isolated_job' | 'main_chat'
      legacyRoutineId?: string | null
    }
  | {
      kind: 'shell_command'
      command: string
      projectId: string | null
      escalate?: {
        onNonZeroExit: boolean
        matchRegex?: string
        agentPrompt: string
        agentId?: string | null
        modelId?: string
        effort?: string | null
        permissionMode: 'readonly' | 'confirm_writes'
      }
    }

export interface SchedulePolicy {
  misfire: 'skip' | 'catch_up_window' | 'run_once'
  catchUpWindowSec: number
  overlap: 'skip' | 'queue' | 'cancel_previous'
  timeoutSec: number
  maxRetries: number
  retryBackoffSec: number
  circuitBreakerAfter: number
  notifyOn: 'attention' | 'always' | 'never'
}

export type ScheduleRunStatus =
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'timed_out'
  | 'cancelled'

export interface ScheduleJobState {
  nextRunAt: string | null
  lastRunAt: string | null
  lastStatus: ScheduleRunStatus
  lastSummary: string | null
  lastError: string | null
  lastSessionId: string | null
  lastDurationMs: number | null
  activeRunId: string | null
  activeSessionId: string | null
  queuedTrigger: boolean
  consecutiveFailures: number
  circuitTripped: boolean
  circuitReason: string | null
  totalRuns: number
  succeededRuns: number
  failedRuns: number
}

export interface ScheduleJob {
  id: string
  name: string
  description: string
  enabled: boolean
  tags: string[]
  origin: 'user' | 'bot_tag' | 'mcp' | 'migrated'
  trigger: ScheduleTrigger
  executor: ScheduleExecutor
  permissionMode: AcpPermissionMode
  policy: SchedulePolicy
  state: ScheduleJobState
  scheduleText: string
  scheduleTextEn: string
  running: boolean
  createdAt: string
  updatedAt: string
}

export interface ScheduleRunRecord {
  id: string
  jobId: string
  status: ScheduleRunStatus
  source: string
  attempt?: number
  scheduledFor?: string | null
  startedAt: string
  finishedAt?: string | null
  durationMs?: number | null
  sessionId?: string | null
  escalated?: boolean
  exitCode?: number
  tokens?: number
  artifacts?: string[]
  summary?: string | null
  error?: string | null
}

export interface SchedulesSnapshot {
  hostName: string
  headless: boolean
  timezone: string
  settings: { maxConcurrent: number; pausedAll: boolean }
  counts: { total: number; enabled: number; running: number; attention: number }
  jobs: ScheduleJob[]
}

export interface SchedulesUpdatedEvent extends SchedulesSnapshot {
  channel: 'schedules:updated'
  lastChange?: {
    action: 'created' | 'updated' | 'toggled' | 'deleted'
    job?: ScheduleJob
    jobId?: string
  }
}

export interface ScheduleAttentionEvent {
  channel: 'schedule:attention'
  kind: 'approval' | 'circuit_breaker'
  jobId: string
  jobName: string
  runId: string
  sessionId?: string | null
  reason?: string | null
}

export interface ScheduleRunFinishedEvent {
  channel: 'schedule:runFinished'
  jobId: string
  jobName: string
  run: ScheduleRunRecord
}

export interface ReleaseChangelogEntry {
  version: string
  seq: number
  pubDate: number
  forceUpdate: boolean
  notes: string
}

export interface UpdaterStatusSnapshot {
  workbench?: boolean
  revision: number
  currentVersion: string
  latestVersion?: string
  pubDate?: number
  forceUpdate?: boolean
  phase: 'idle' | 'checking' | 'available' | 'current' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'restarting' | 'manual' | 'error'
  updateAvailable: boolean
  canResume?: boolean
  supported?: boolean
  signatureVerified: boolean
  sha256Verified: boolean
  downloadedBytes: number
  totalBytes: number
  changelog: ReleaseChangelogEntry[]
  error?: string
  manual?: string
}

export interface UpdaterStatusPushEvent {
  channel: 'updater:status'
  status: UpdaterStatusSnapshot
}

export interface AgentLifecyclePushEvent {
  channel: 'agent:lifecycle'
  reason:
    | 'job_started'
    | 'job_progress'
    | 'job_completed'
    | 'job_failed'
    | 'job_cancelled'
    | 'auto_updated'
    | 'updates_checked'
    | 'settings_updated'
    | 'one_click_setup_completed'
  agentId?: string
  installedVersion?: string | null
  lastCheckAt?: string | null
  job?: AgentLifecycleJob | null
  settings?: AgentLifecycleSettings
  installedIds?: string[]
  failedIds?: string[]
}

export type VoicePushEvent =
  | { channel: 'voice:event'; sessionId: string; type: 'ready'; locale: string; onDevice?: boolean }
  | { channel: 'voice:event'; sessionId: string; type: 'level'; level: number; bars: number[] }
  | { channel: 'voice:event'; sessionId: string; type: 'transcript'; text: string; segment: string; isFinal: boolean }
  | { channel: 'voice:event'; sessionId: string; type: 'error'; code: string; message: string }
  | { channel: 'voice:event'; sessionId: string; type: 'stopped' }

export type BridgePushEvent =
  | UpdaterStatusPushEvent
  | WorkbenchUpdatedEvent
  | { channel: 'transfers:changed'; added: boolean; incoming: boolean }
  | { channel: 'phone:screen'; deviceId: string; name: string; active: boolean }
  | { channel: 'desktop:viewers'; viewers: Array<{ id: string; name: string; startedAt: number }> }
  | { channel: 'providers:changed'; agentId?: string; hostId?: string }
  | { channel: 'vps:deploy'; job: unknown }
  | VoicePushEvent
  | AgentLifecyclePushEvent
  | StreamEvent
  | DashboardUpdatedEvent
  | AcpSessionPushEvent
  | AcpSessionDeletedPushEvent
  | AcpEventPushEvent
  | SwarmUpdatedEvent
  | RoutinesUpdatedEvent
  | SchedulesUpdatedEvent
  | ScheduleAttentionEvent
  | ScheduleRunFinishedEvent
  | MobileStatusEvent
  | PeersStatusEvent
  | PeersDiscoveryEvent
  | PeerEventPushEvent
  | BotsUpdatedEvent

// ==================== Mobile & Multi-Device Peer Mesh ====================

export type PeerGrantMode = 'readonly' | 'confirm_writes' | 'full'

export interface MobileDeviceSummary {
  deviceId: string
  name: string
  model: string
  role?: 'mobile' | 'peer'
  platform?: string
  grant?: PeerGrantMode
  /** Name of the paired computer that introduced this device. */
  introducedBy?: string
  /** May use this computer's desktop, terminals and browser. On with full access unless switched off here. */
  remoteControl?: boolean
  pairedAt: string
  lastSeenAt: string | null
  online: boolean
  transport?: 'lan' | 'relay' | null
}

export interface MobilePairingRequest {
  requestId: string
  deviceName: string
  model: string
  role?: 'mobile' | 'peer'
  platform?: string
  canReciprocate?: boolean
  code: string
  expiresAt: number
}

export interface InboundTraceEvent {
  at: string
  transport: string
  remote: string
  stage: string
  detail: string
}

export interface MobileLinkStatus {
  enabled: boolean
  relayUrl: string
  defaultRelayUrl?: string
  relayHasKey: boolean
  connection: 'off' | 'connecting' | 'online' | 'error'
  relayConnection?: 'off' | 'connecting' | 'online' | 'error'
  /** Every relay in use; the fastest one that is online carries the connection. */
  relays?: { url: string; connection: 'off' | 'connecting' | 'online' | 'error'; error: string | null; latencyMs: number | null }[]
  lanListening?: boolean
  lanPort?: number | null
  lanAddresses?: string[]
  hostId: string | null
  hostName: string
  platform?: string
  headless?: boolean
  error: string | null
  devices: MobileDeviceSummary[]
  pairing: { active?: boolean; pairingId?: string; expiresAt: number; hasShortCode?: boolean; shortCode?: string | null; link?: string } | null
  requests: MobilePairingRequest[]
  limits?: { maxMobileDevices: number; maxPeers: number; allowPeerMesh: boolean }
  recentInboundEvents?: InboundTraceEvent[]
}

export interface MobileStatusEvent {
  channel: 'mobile:status'
  status: MobileLinkStatus
}

export interface RemotePeerAgentSummary {
  id: string
  name: string
  defaultModel?: string
  modelCount?: number
}

export type MemoryPressureLevel = 'normal' | 'warn' | 'critical'

export interface SystemMemoryBreakdown {
  appMB: number | null
  wiredMB: number | null
  compressedMB: number | null
  cachedMB: number | null
  freeMB: number | null
}

export interface BridgeSelfMemory {
  bridgePid: number
  parentPid: number | null
  rssMB: number
  heapUsedMB: number
  heapTotalMB: number
  externalMB: number
  arrayBuffersMB: number
}

export interface HsocialProcessItem {
  pid: number
  name: string
  rssMB: number
  cpuPercent: number
}

export interface HsocialProcessBucket {
  count: number
  rssMB: number
  cpuPercent: number
  items: HsocialProcessItem[]
}

export interface HsocialMemoryFootprint {
  totalRssMB: number
  percentOfTotal: number | null
  processCount: number
  bridge: HsocialProcessBucket
  desktop: HsocialProcessBucket
  agents: HsocialProcessBucket
  terminals: HsocialProcessBucket
  browser: HsocialProcessBucket
  mcp: HsocialProcessBucket
}

export interface SystemRuntimeMetrics {
  sessions: number
  activeRuns: number
  terminals: number
  browserPages: number
  mcpUpstreams: number
  connectedPeers: number
  connectedMobiles: number
  eventLoopLagMs: { p50Ms: number; p95Ms: number; maxMs: number } | null
}

export interface SystemTopProcess {
  name: string
  count: number
  rssMB: number
  cpuPercent: number
  isHsocial: boolean
}

export interface RemoteSystemTelemetry {
  osLabel: string
  platform: string
  arch: string
  osRelease: string
  cpuModel: string
  cpuCores: number | null
  /** Percent of all cores in use since the previous reading. Absent from older versions. */
  cpuPercent?: number | null
  totalMemMB: number | null
  freeMemMB: number | null
  memUsedMB?: number | null
  memPercent?: number | null
  memBreakdown?: SystemMemoryBreakdown | null
  swapTotalMB?: number | null
  swapUsedMB?: number | null
  memPressure?: MemoryPressureLevel | null
  appMemory?: BridgeSelfMemory | null
  hsocialMemory?: HsocialMemoryFootprint | null
  runtime?: SystemRuntimeMetrics | null
  topProcesses?: SystemTopProcess[] | null
  sampledAt?: number | null
  loadAvg?: number[] | null
  diskTotalMB?: number | null
  diskFreeMB?: number | null
  diskPercent?: number | null
  osUptimeSec: number | null
  appUptimeSec: number | null
}

/** One reading of a device's live performance, from `system.stats`. */
export interface SystemStats extends RemoteSystemTelemetry {
  hostId?: string | null
  hostName?: string
}

export interface RemoteAccountsSummary {
  total: number
  healthy: number
  attention: number
  platforms: Array<{ id: string; count: number; healthy: number }>
}

export interface RemoteDashboardSummary {
  datasetCount: number
  totalCollectedItems: number
  hotPlatformCount: number
  recentDatasets: Array<{
    id: string
    title: string
    platformId: string
    count: number
    createdAt: string
  }>
}

export interface RemotePeerSummary {
  hostId: string
  deviceId?: string
  name: string
  platform: string
  arch: string
  version: string
  headless: boolean
  grant: PeerGrantMode
  addresses: string[]
  relays: string[]
  pairedAt: string
  lastConnectedAt: string | null
  revoked?: boolean
  state: 'idle' | 'connecting' | 'confirming' | 'connected' | 'reconnecting' | 'offline' | 'closing'
  online: boolean
  viaReverseTunnel?: boolean
  transport: 'lan' | 'relay' | null
  routeLabel: string | null
  latencyMs: number | null
  error: string | null
  agents: RemotePeerAgentSummary[]
  activeSessionCount: number | null
  sessionCount?: number | null
  routineCount: number | null
  enabledRoutineCount?: number | null
  system?: RemoteSystemTelemetry | null
  accounts?: RemoteAccountsSummary | null
  dashboard?: RemoteDashboardSummary | null
}

export interface MeshDiscoveredPeer {
  deviceCode: string
  hostId: string
  name: string
  platform: string
  arch: string
  osLabel: string
  appVersion: string
  headless: boolean
  lanAddresses: string[]
  relays: string[]
  accepting: boolean
  online: boolean
  updatedAt: number
  cardMask: string | null
  lanReachable: boolean
  paired: boolean
  pairedOnline: boolean
  outgoingInviteId: string | null
  outgoingStatus: 'pending' | 'accepted' | 'rejected' | null
  outgoingSasCode: string | null
}

export interface MeshLanPeer {
  hostId: string
  name: string
  platform: string
  arch: string
  addresses: string[]
  lastSeenAt: number
  paired: boolean
  pairedOnline: boolean
}

export interface MeshIncomingInvite {
  inviteId: string
  fromHostId: string
  fromName: string
  fromPlatform: string
  fromOsLabel: string
  offeredGrant: PeerGrantMode
  sasCode: string
  cardMask: string | null
  addresses: string[]
  createdAt: number
  expiresAt: number
  needsLocalRetry?: boolean
  lockedGrant?: PeerGrantMode | null
  rollbackPending?: boolean
}

export interface MeshOutgoingInvite {
  inviteId: string
  toHostId: string
  toName: string
  status: 'pending' | 'accepted' | 'rejected'
  sasCode: string
  grant: PeerGrantMode
  createdAt: number
  expiresAt: number
  needsLocalRetry?: boolean
  lockedGrant?: PeerGrantMode | null
  rollbackPending?: boolean
}

export interface MeshIncomingMobileRequest {
  requestId: string
  deviceId: string
  name: string
  model: string
  platform: string
  code: string
  createdAt: number
  expiresAt: number
  cardMask: string | null
}

export interface MeshDiscoverySnapshot {
  active: boolean
  lastSyncAt: number | null
  lastSyncError: string | null
  sameCardPeers: MeshDiscoveredPeer[]
  lanOnlyPeers: MeshLanPeer[]
  incomingInvites: MeshIncomingInvite[]
  outgoingInvites: MeshOutgoingInvite[]
  incomingMobileRequests?: MeshIncomingMobileRequest[]
}

export interface PeersDiscoveryEvent {
  channel: 'peers:discovery'
  discovery: MeshDiscoverySnapshot
}

export interface OutgoingPeerPairing {
  pairingId?: string
  hostId: string
  hostName: string
  state: string
  code: string | null
  expiresAt: number | null
  transport: 'lan' | 'relay' | null
  routeLabel: string | null
  error: string | null
}

export interface PeerMeshStatus {
  peers: RemotePeerSummary[]
  pairing: OutgoingPeerPairing | null
}

export interface PeersStatusEvent {
  channel: 'peers:status'
  status: PeerMeshStatus
}

export interface RemoteSessionPendingPermission {
  id: string
  command: string
  at: string
  destructive?: boolean
}

export interface RemoteSessionDigest {
  id: string
  title: string
  agentId: string
  modelId: string
  permissionMode: PeerGrantMode
  updatedAt: string
  entryCount: number
  running: boolean
  tone: 'waiting' | 'running' | 'failed' | 'idle'
  line: string
  pending: RemoteSessionPendingPermission[]
}

export interface RemoteRoutineSummary {
  id: string
  name: string
  enabled: boolean
  keywords?: string[]
  platforms?: string[]
  scheduleType?: string
  intervalMinutes?: number | null
  dailyTime?: string | null
  lastStatus?: string | null
  lastRunAt?: string | null
}

export interface MobileDiagnosticCheck {
  id: string
  label: string
  status: 'ok' | 'warn' | 'error'
  detail: string
}

export interface MobileDiagnosticsResponse {
  checkedAt: string
  lanPort: number
  primaryLanAddress: string | null
  hasTailscale: boolean
  firewallStatus: 'ok' | 'warn' | 'unknown' | 'not_applicable'
  firewallCommand: string | null
  relayStatus: 'unconfigured' | 'ok' | 'warn' | 'error'
  relayLatencyMs: number | null
  checks: MobileDiagnosticCheck[]
  recentInboundEvents?: InboundTraceEvent[]
}

export interface LinuxDeploySpecResponse {
  mode: 'docker' | 'systemd'
  hostName: string
  withRelay: boolean
  publicOrigin: string
  lanAdvertiseHost?: string
  envConfig: string | null
  launchCmd: string
  pairGuide: string
}

export interface AgentOneClickSetupResponse {
  ok: boolean
  started?: boolean
  pendingIds?: string[]
  alreadyReadyIds?: string[]
  catalog?: AcpAgentsResponse
  recommendedSelection?: {
    agentId: string
    modelId: string
    effort: string | null
  } | null
}

// ==================== Digital Employee Bots ====================

export type BotMemoryCategory = 'style' | 'lead' | 'rule' | 'fact'

export interface BotMemoryItem {
  id: string
  text: string
  category: BotMemoryCategory
  createdAt: string
}

export interface BotNotice {
  id: string
  kind: 'job_done' | 'error' | 'action' | 'routine'
  title: string
  summary: string
  sessionId?: string | null
  targetHostId?: string | null
  datasetId?: string | null
  artifacts?: string[]
  createdAt: string
}

export interface BotWorkLedgerItem {
  id: string
  kind: 'chat' | 'handoff' | 'routine' | 'queued'
  status: 'queued' | 'running' | 'done' | 'failed' | 'waiting_approval'
  prompt: string
  summary: string
  targetHostId: string
  targetHostName: string
  sessionId: string | null
  fromBotHandle: string | null
  permissionMode?: PeerGrantMode
  artifacts: string[]
  datasetId?: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
  error: string | null
}

export interface BotRateLimits {
  maxActionsPerHour: number
  maxActionsPerDay: number
  cooldownSec: number
}

export interface BotCircuitBreaker {
  tripped: boolean
  reason: string | null
  trippedAt: string | null
}

export interface BotStats {
  totalRuns: number
  todayRuns: number
  hourRuns: number
  hourWindowStart: number
  dayKey: string
  lastRunAt: string | null
}

export interface BotRoutine {
  id: string
  title: string
  prompt: string
  scheduleText: string
  enabled: boolean
}

export interface BotSummary {
  id: string
  handle: string
  name: string
  avatar: string
  accent: string
  templateId: string | null
  description: string
  roleMarkdown: string
  enabled: boolean
  agentId: string
  modelId: string
  effort: string | null
  /** The workbench picks an installed agent with usage left. */
  agentAuto?: boolean
  routines?: BotRoutine[]
  needs?: { kind: 'google'; title: string; sessionId: string }[]
  targetHostId: string
  permissionCeiling: PeerGrantMode
  requireApprovalForWrites: boolean
  allowedPlatforms: string[]
  accountBindings: Record<string, string>
  rateLimits: BotRateLimits
  circuitBreaker: BotCircuitBreaker
  memory: BotMemoryItem[]
  workLedger: BotWorkLedgerItem[]
  stats: BotStats
  mainSessionId: string | null
  mainSessionHostId: string
  mainRunning?: boolean
  lastNotice?: BotNotice | null
  queuedCount: number
  runningCount: number
  pendingDraftsCount: number
  createdAt: string
  updatedAt: string
}

export interface BotTemplate {
  id: string
  handle: string
  name: string
  avatar: string
  accent: string
  description: string
  permissionCeiling: PeerGrantMode
  requireApprovalForWrites: boolean
  targetHostId: string
  allowedPlatforms: string[]
  rateLimits: BotRateLimits
  roleMarkdown: string
}

export interface BotDraftApproval {
  id: string
  botId: string
  botHandle: string
  botName: string
  title: string
  platform: string
  actionType: 'publish' | 'comment' | 'reply_dm' | 'outreach' | 'report' | 'email'
  email?: { to: string[]; cc: string[]; bcc?: string[]; subject: string }
  content: string
  targetUrl: string
  sessionId: string | null
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  resolvedAt: string | null
  resolutionNote: string | null
}

export interface BotsSnapshot {
  bots: BotSummary[]
  drafts: BotDraftApproval[]
  templates: BotTemplate[]
  pendingDraftCount: number
  /** Agents on that server with an account or key. null: cannot be checked. */
  signIns?: Record<string, boolean | null>
}

export interface BotsUpdatedEvent extends BotsSnapshot {
  channel: 'bots:updated'
}

// ==================== Personal Agent Workbench (Projects & Plugins) ====================

export interface WorkbenchProject {
  id: string
  name: string
  path: string
  defaultAgentId: string
  defaultPermission: PeerGrantMode
  shareExports?: boolean
  shareGit?: boolean
  exists?: boolean
  deniedFolder?: 'Documents' | 'Desktop' | 'Downloads'
  isGit?: boolean
  branch?: string | null
  createdAt: string
  updatedAt: string
}

export interface WorkbenchPluginProbe {
  status: 'connected' | 'needs_auth' | 'not_installed' | 'needs_setup' | 'unconfigured' | 'disabled' | string
  cliInstalled?: boolean
  authenticated?: boolean
  python3?: boolean
  node?: boolean
  libreOffice?: boolean
}

export interface McpToolItem {
  name: string
  description: string
}

export interface McpCheckResult {
  status: 'connected' | 'needs_auth' | 'needs_config' | 'error' | 'untested' | string
  checkedAt?: string
  tools: McpToolItem[]
  error?: string | null
  stderrTail?: string
}

export interface GoogleStatus {
  /** This build has a Google client, so sign-in can work. */
  available: boolean
  connected: boolean
  expired: boolean
  signingIn: boolean
  email: string | null
  services: { id: string; name: string; description: string; granted: boolean }[]
}

export type MarketplaceOrigin = 'hsocial' | 'vendor' | 'local'

export interface McpCatalogItem {
  id: string
  name: string
  enName: string
  category: string
  origin?: MarketplaceOrigin
  author?: string
  featured?: boolean
  description: string
  enDescription: string
  transport: 'stdio' | 'http' | string
  url?: string
  command: string
  args: string[]
  requiredEnvKeys: string[]
  installed: boolean
}

export interface MarketplacePlatformItem {
  id: string
  kind: 'plugin' | 'mcp' | 'skill' | 'workflow' | 'platform' | string
  origin?: MarketplaceOrigin
  category: string
  builtin: boolean
  name: string
  enName: string
  author: string
  enAuthor?: string
  version: string | null
  availableVersion?: string | null
  installedVersion?: string | null
  installedSha256?: string | null
  updateAvailable?: boolean
  description: string
  enDescription: string
  icon?: string | null
  featured?: boolean
  tags?: string[]
  installed: boolean
  enabled: boolean
  installedAt?: string | null
  hasRemotePackage: boolean
  downloadUrl?: string | null
  sha256?: string | null
  size?: number | null
  installs?: number
  mcpSpec?: {
    transport?: string
    url?: string
    command?: string
    args?: string[]
    headers?: Record<string, string>
    requiredEnvKeys?: string[]
    env?: Record<string, string>
  } | null
}

export interface MarketplaceSnapshot {
  officialRegistryUrl?: string
  customRegistryUrl?: string
  registryUrl: string
  registryStatus: 'idle' | 'connected' | 'offline' | 'error'
  registryError: string | null
  registryName: string | null
  lastSyncAt: string | null
  autoUpdatePlugins?: boolean
  installedExternalCount: number
  updatablePluginCount?: number
  catalog?: MarketplacePlatformItem[]
  platforms: MarketplacePlatformItem[]
  loadErrors: Array<{ id: string; error: string }>
  updatedAt: string
}

export interface WorkbenchPlugin {
  id: string
  name: string
  enName: string
  category: 'official' | 'productivity' | 'developer' | 'workspace' | 'extension' | string
  description: string
  enDescription: string
  enabled: boolean
  softLinked?: boolean
  agents?: string[] | null
  projects?: string[] | null
  lastCheck?: McpCheckResult | null
  capabilities: string[]
  setupHint: string
  enSetupHint: string
  probe: WorkbenchPluginProbe
}

export interface WorkbenchSkillItem {
  id: string
  slug: string
  name: string
  description: string
  source: 'user' | 'project' | 'workbench' | string
  sourceLabel: string
  path: string
  enabled: boolean
  agents?: string[] | null
}

export interface CustomMcpPlugin {
  id: string
  catalogId?: string | null
  name: string
  description: string
  transport?: 'stdio' | 'http' | string
  url?: string
  command: string
  args: string[]
  envKeys: string[]
  envRefs?: Record<string, string>
  missingEnvKeys?: string[]
  headerKeys?: string[]
  agents?: string[] | null
  projects?: string[] | null
  sourceAgents?: string[]
  disabledTools?: string[]
  lastCheck?: McpCheckResult | null
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface DiscoveredAgentMcpSource {
  agentId: string
  agentName: string
  configPath: string
  disabled?: boolean
}

export interface DiscoveredAgentMcpItem {
  id: string
  name: string
  transport: 'stdio' | 'http' | string
  url: string
  command: string
  args: string[]
  envKeys: string[]
  headerKeys: string[]
  sources: DiscoveredAgentMcpSource[]
  imported: boolean
  managedId: string | null
  isBuiltinHsocial?: boolean
}

export interface UsageBucket {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  requests: number
}

export interface AgentUsageRow extends UsageBucket {
  agentId: string
  /** Part of totalTokens that was estimated because the agent reported no usage. */
  estimatedTokens?: number
}

export interface ModelUsageRow extends UsageBucket {
  agentId: string
  model: string
}

export interface DailyUsageRow extends UsageBucket {
  day: string
  byAgent?: Record<string, number>
}

export interface HourlyUsageRow {
  hour: number
  totalTokens: number
  requests: number
}

export interface OAuthQuotaWindow {
  id: string
  label: string
  enLabel: string
  group?: string
  window?: string | null
  usedPercent: number | null
  remainingPercent: number | null
  resetsAt: string | null
  resetInSeconds: number | null
  used?: number | null
  limit?: number | null
  unit?: string | null
  status: 'ok' | 'warning' | 'exceeded' | 'unknown' | string
}

export interface OAuthProviderQuota {
  agentId: 'antigravity' | 'claude-code' | 'codex' | 'kimi' | string
  name: string
  enName: string
  authMode: 'oauth' | 'relay' | 'none' | 'unknown' | string
  status: 'ok' | 'relay_mode' | 'pending_session' | 'connected_no_window' | 'needs_login' | 'expired' | 'not_installed' | 'unavailable' | 'error' | string
  source?: string
  planLabel: string | null
  activeRelay?: { host: string } | null
  windows: OAuthQuotaWindow[]
  note: string
  enNote: string
  checkedAt: string
}

export interface OAuthQuotasResponse {
  providers: OAuthProviderQuota[]
  checkedAt: string
}

export interface RelayServerProfile {
  id: string
  name: string
  url: string
  region: string
  hasAccessKey: boolean
  keyHint: string | null
  isActive: boolean
  connection?: 'off' | 'connecting' | 'online' | 'error'
  error?: string | null
  lastLatencyMs: number | null
  lastCheckedAt: string | null
  lastStatus: 'untested' | 'ok' | 'error' | string
  lastError: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface RelayListResponse {
  activeMode: 'off' | 'lan' | 'custom'
  activeRelayUrl: string
  defaultRelayUrl: string
  relayConnection: 'off' | 'connecting' | 'online' | 'error' | string
  relays: RelayServerProfile[]
}

export interface RelayTestResponse {
  ok: boolean
  reachable: boolean
  url: string
  latencyMs: number | null
  statusCode: number | null
  version: string | null
  checkedAt: string
  error: string | null
}

export interface AccountUpdatePrefs {
  channel: 'stable' | 'beta'
  autoCheck: boolean
  feedNote: string
}

export type UsageRangeKey = '1d' | '7d' | '30d'

export interface UsageSeriesPoint extends UsageBucket {
  key: string
  label: string
  byAgent: Record<string, number>
}

export interface UsageInsightItem {
  kind: 'success' | 'tip' | 'info'
  title: string
  enTitle: string
  detail: string
  enDetail: string
}

export interface UsageRangeSnapshot {
  range: UsageRangeKey
  bucket: UsageBucket
  previousBucket: UsageBucket
  sessionCount?: number
  byAgent: AgentUsageRow[]
  byModel: ModelUsageRow[]
  series: UsageSeriesPoint[]
  insights: UsageInsightItem[]
}

export interface UsageSessionRow extends UsageBucket {
  sessionKey: string
  agentId: string
  model: string
  models?: string[]
  project: string
  sourceKind: string
  day: string
  startedAt: string
  lastAt: string
  cacheHitRate: number
  estimatedTokens?: number
}

export interface UsageSessionsPage {
  items: UsageSessionRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  scannedAt: string
}

export interface UsageSummarySnapshot {
  today: UsageBucket
  last7d: UsageBucket
  last30d: UsageBucket
  allTime: UsageBucket
  byAgent: AgentUsageRow[]
  byModel: ModelUsageRow[]
  daily: DailyUsageRow[]
  daily30?: DailyUsageRow[]
  hourly?: HourlyUsageRow[]
  ranges?: Record<UsageRangeKey, UsageRangeSnapshot>
  sources: {
    claudeFiles: number
    codexFiles: number
    geminiFiles?: number
    kimiFiles?: number
    qwenFiles?: number
    opencodeFiles?: number
    ledgerRecords: number
  }
  scannedAt: string
}

export interface WorkbenchSnapshot {
  projects: WorkbenchProject[]
  plugins: WorkbenchPlugin[]
  customPlugins: CustomMcpPlugin[]
  discoveredMcps?: DiscoveredAgentMcpItem[]
  mcpCatalog?: McpCatalogItem[]
  skills?: WorkbenchSkillItem[]
  chromeDevtoolsEnabled?: boolean
  updatedAt: string
}

export interface WorkbenchUpdatedEvent extends WorkbenchSnapshot {
  channel: 'workbench:updated'
  changedProjectId?: string
}

export type CrashLogLayer = 'ui' | 'bridge' | 'native'

export interface CrashLogEntry {
  id: string
  at: string
  layer: CrashLogLayer
  kind: string
  title: string
  message: string
  stack: string
  route?: string
}

export interface CrashLogsPage {
  items: CrashLogEntry[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  counts: {
    all: number
    ui: number
    bridge: number
    native: number
  }
  unacknowledgedCrash: CrashLogEntry | null
}

export interface GhAuthStatus {
  installed: boolean
  authenticated: boolean
  account: string | null
}

export interface DiagnosticIssuePreview {
  repo: string
  title: string
  labels: string[]
  body: string
  webUrl: string
  truncatedForUrl: boolean
  attachedCrashCount: number
  redactionStats: {
    pathsScrubbed: number
    secretsScrubbed: number
  }
}
