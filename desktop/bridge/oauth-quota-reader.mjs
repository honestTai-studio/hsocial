// OAuth 订阅账号配额读取器（Codex / Claude Code / Kimi Code / Google Antigravity）
// 安全底线：
// 1. 仅按需读取（绝不在应用启动时自动触发，绝不启动 agy MCP）；
// 2. 令牌仅在进程内存中用于官方配额端点只读查询，绝不写入日志、stdout、stderr 或返回给前端；
// 3. 每个提供商独立超时隔离，单路超时或未登录不影响其他提供商。
import { execFile } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { arch, homedir, hostname, release, type as osType } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { hsocialHome } from '../../dist/core/paths.js'

const execFileAsync = promisify(execFile)
const QUOTA_CACHE_TTL_MS = 45_000
const PROVIDER_TIMEOUT_MS = 8_500

function agySearchDirs(homeDir) {
  const managedBin = join(hsocialHome(), 'agents', 'managed', 'antigravity', 'bin')
  return (process.platform === 'win32'
    ? [
        managedBin,
        join(homeDir, '.local', 'bin'),
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin') : '',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'bin') : '',
        process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '',
      ]
    : [
        managedBin,
        join(homeDir, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/Applications/Antigravity.app/Contents/Resources/app/bin',
      ]
  ).filter(Boolean)
}

function buildCliEnv(homeDir) {
  const existing = String(process.env.PATH || process.env.Path || '')
  const extra = agySearchDirs(homeDir)
  const merged = [...new Set([...existing.split(delimiter), ...extra].filter(Boolean))].join(delimiter)
  return {
    ...process.env,
    PATH: merged,
    ...(process.platform === 'win32' ? { Path: merged } : {}),
    NO_COLOR: '1',
  }
}

function resolveAgyBinary(homeDir, explicitEnv = process.env.HSOCIAL_AGY_BIN) {
  if (explicitEnv && String(explicitEnv).trim()) return String(explicitEnv).trim()
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']
  for (const dir of agySearchDirs(homeDir)) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return 'agy'
}

function clampPercent(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10))
}

function normalizeIsoTime(raw) {
  if (raw == null || raw === '') return null
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  if (typeof raw === 'string') {
    const num = Number(raw)
    if (Number.isFinite(num) && raw.trim() !== '') {
      const ms = num > 1e12 ? num : num * 1000
      const d = new Date(ms)
      return Number.isNaN(d.getTime()) ? null : d.toISOString()
    }
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return null
}

function secondsUntil(iso, now = Date.now()) {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return Math.max(0, Math.round((ms - now) / 1000))
}

function makeWindow({
  id,
  label,
  enLabel,
  group = null,
  window = null,
  usedPercent = null,
  remainingPercent = null,
  resetsAt = null,
  used = null,
  limit = null,
  unit = null,
  status = null,
  now = Date.now(),
}) {
  let u = usedPercent != null ? clampPercent(usedPercent) : null
  let r = remainingPercent != null ? clampPercent(remainingPercent) : null
  if (u === null && r !== null) u = clampPercent(100 - r)
  if (r === null && u !== null) r = clampPercent(100 - u)
  const iso = normalizeIsoTime(resetsAt)
  const resetInSec = secondsUntil(iso, now)
  const derivedStatus =
    status ||
    (r !== null ? (r <= 0 ? 'exceeded' : r <= 15 ? 'warning' : 'ok') : 'unknown')
  return {
    id,
    label,
    enLabel,
    ...(group ? { group } : {}),
    ...(window ? { window } : {}),
    usedPercent: u,
    remainingPercent: r,
    resetsAt: iso,
    resetInSeconds: resetInSec,
    ...(used !== null && used !== undefined ? { used } : {}),
    ...(limit !== null && limit !== undefined ? { limit } : {}),
    ...(unit ? { unit } : {}),
    status: derivedStatus,
  }
}

// ==================== Pure Parsers (exported for unit tests) ====================

export function parseAgyUsageJson(payload, now = Date.now()) {
  const groups = payload?.command?.data?.groups
  if (!Array.isArray(groups)) return []
  const windows = []
  for (const g of groups) {
    const groupName = String(g?.name || '').trim() || 'Antigravity'
    const shortGroup = /gemini/i.test(groupName)
      ? 'Gemini'
      : /claude|gpt/i.test(groupName)
        ? 'Claude / GPT'
        : groupName
    const buckets = Array.isArray(g?.buckets) ? g.buckets : []
    for (const b of buckets) {
      const remFrac = Number(b?.remaining_fraction)
      if (!Number.isFinite(remFrac)) continue
      const remainingPercent = clampPercent(remFrac * 100)
      const is5h = b?.window === '5h' || /five hour/i.test(String(b?.name || ''))
      const isWeekly = b?.window === 'weekly' || /weekly/i.test(String(b?.name || ''))
      windows.push(
        makeWindow({
          id: String(b?.id || `${shortGroup}-${b?.window || windows.length}`),
          group: shortGroup,
          label: is5h ? `${shortGroup} · 5 小时窗口` : isWeekly ? `${shortGroup} · 7 天周期` : `${shortGroup} · ${b?.name || '额度'}`,
          enLabel: is5h ? `${shortGroup} · 5h Window` : isWeekly ? `${shortGroup} · Weekly` : `${shortGroup} · ${b?.name || 'Quota'}`,
          window: is5h ? '5h' : isWeekly ? '7d' : String(b?.window || ''),
          remainingPercent,
          resetsAt: b?.reset_time || null,
          now,
        }),
      )
    }
  }
  return windows
}

export function parseKimiUsagePayload(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object') return { windows: [], extra: null }
  const usages = payload.usages && typeof payload.usages === 'object' ? payload.usages : {}
  const defs = [
    { key: 'limit_5h', id: 'kimi-5h', label: '5 小时限额', enLabel: '5h Window', window: '5h' },
    { key: 'limit_7d', id: 'kimi-7d', label: '7 天限额', enLabel: 'Weekly Limit', window: '7d' },
    { key: 'limit_month_code', id: 'kimi-month-code', label: '月度代码额度', enLabel: 'Monthly Code', window: '30d' },
    { key: 'limit_month_total', id: 'kimi-month-total', label: '月度总配额', enLabel: 'Monthly Total', window: '30d' },
  ]
  const windows = []
  for (const d of defs) {
    const raw = usages[d.key]
    if (!raw || typeof raw !== 'object') continue
    const ratio = Number(raw.used_ratio)
    if (!Number.isFinite(ratio)) continue
    const usedPercent = ratio <= 1 ? ratio * 100 : ratio
    windows.push(
      makeWindow({
        id: d.id,
        label: d.label,
        enLabel: d.enLabel,
        window: d.window,
        usedPercent,
        resetsAt: raw.reset_time || null,
        now,
      }),
    )
  }

  let extra = null
  const bw = payload.boosterWallet
  if (bw && typeof bw === 'object' && bw.balance && bw.balance.type === 'BOOSTER') {
    const total = Number(bw.balance.amount)
    const left = Number(bw.balance.amountLeft)
    if (Number.isFinite(total) && total > 0) {
      const usedRatio = Number.isFinite(left) ? Math.max(0, 1 - left / total) : 0
      extra = makeWindow({
        id: 'kimi-booster',
        label: '加油包余额',
        enLabel: 'Booster Wallet',
        window: 'extra',
        usedPercent: usedRatio * 100,
        now,
      })
      windows.push(extra)
    }
  }
  return { windows, extra }
}

export function parseClaudeQuotaResponse(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return []
  const windows = []
  // Case A: ACP quota/status pools shape ({ pools: [{ poolId, label, meters: [{ meterId, label, usedPercent, resetsAt, status }] }] })
  if (Array.isArray(raw.pools)) {
    for (const pool of raw.pools) {
      for (const m of Array.isArray(pool?.meters) ? pool.meters : []) {
        if (m?.usedPercent == null) continue
        const is5h = m.meterId === 'five_hour' || m.window === 'PT5H'
        const is7d = m.meterId === 'seven_day' || m.window === 'P7D'
        windows.push(
          makeWindow({
            id: `${pool.poolId || 'plan'}:${m.meterId || windows.length}`,
            label: is5h ? '5 小时限额' : is7d ? (pool.poolId === 'plan' ? '7 天周限额' : `${pool.label || '模型'} 7 天限额`) : m.label || m.meterId,
            enLabel: is5h ? '5-Hour Limit' : is7d ? (pool.poolId === 'plan' ? 'Weekly Limit' : `${pool.label || 'Model'} Weekly`) : m.label || m.meterId,
            window: is5h ? '5h' : is7d ? '7d' : m.window || null,
            usedPercent: m.usedPercent,
            resetsAt: m.resetsAt || null,
            used: m.used,
            limit: m.limit,
            unit: m.unit,
            status: m.status,
            now,
          }),
        )
      }
    }
    return windows
  }
  // Case B: Anthropic /api/oauth/usage JSON shape
  const mapDef = [
    { key: 'five_hour', id: 'claude-5h', label: '5 小时限额', enLabel: '5-Hour Limit', window: '5h' },
    { key: 'seven_day', id: 'claude-7d', label: '7 天周限额', enLabel: 'Weekly Limit', window: '7d' },
    { key: 'seven_day_opus', id: 'claude-7d-opus', label: 'Opus 7 天限额', enLabel: 'Opus Weekly', window: '7d' },
    { key: 'seven_day_sonnet', id: 'claude-7d-sonnet', label: 'Sonnet 7 天限额', enLabel: 'Sonnet Weekly', window: '7d' },
  ]
  for (const d of mapDef) {
    const w = raw[d.key]
    if (!w || typeof w !== 'object' || w.utilization == null) continue
    const util = Number(w.utilization_precise ?? w.utilization)
    if (!Number.isFinite(util)) continue
    windows.push(
      makeWindow({
        id: d.id,
        label: d.label,
        enLabel: d.enLabel,
        window: d.window,
        usedPercent: util <= 1 && w.utilization_precise == null && util > 0 && util < 1 ? util * 100 : util,
        resetsAt: w.resets_at || null,
        now,
      }),
    )
  }
  if (raw.extra_usage && typeof raw.extra_usage === 'object' && raw.extra_usage.is_enabled && raw.extra_usage.utilization != null) {
    const used = Number(raw.extra_usage.used_credits)
    const limit = Number(raw.extra_usage.monthly_limit)
    windows.push(
      makeWindow({
        id: 'claude-extra',
        label: '超额付费额度',
        enLabel: 'Extra Usage',
        window: 'monthly',
        usedPercent: Number(raw.extra_usage.utilization),
        resetsAt: raw.extra_usage.resets_at || null,
        used: Number.isFinite(used) ? Math.round(used) / 100 : null,
        limit: Number.isFinite(limit) ? Math.round(limit) / 100 : null,
        unit: String(raw.extra_usage.currency || 'USD').toUpperCase(),
        now,
      }),
    )
  }
  return windows
}

export function parseCodexWhamUsage(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return { windows: [], planType: null }
  const windows = []
  const rl = raw.rate_limit || raw.rateLimit || raw
  const primary = rl?.primary_window || rl?.primary
  const secondary = rl?.secondary_window || rl?.secondary
  if (primary && typeof primary === 'object' && primary.used_percent != null) {
    const secs = Number(primary.limit_window_seconds || primary.window_minutes * 60 || 18000)
    const hours = Math.max(1, Math.round(secs / 3600))
    windows.push(
      makeWindow({
        id: 'codex-primary',
        label: hours <= 24 ? `${hours} 小时限额` : `${Math.round(hours / 24)} 天限额`,
        enLabel: hours <= 24 ? `${hours}h Window` : `${Math.round(hours / 24)}d Window`,
        window: hours <= 24 ? `${hours}h` : `${Math.round(hours / 24)}d`,
        usedPercent: Number(primary.used_percent),
        resetsAt: primary.reset_at ?? primary.resets_at ?? (primary.reset_after_seconds ? now + Number(primary.reset_after_seconds) * 1000 : null),
        now,
      }),
    )
  }
  if (secondary && typeof secondary === 'object' && secondary.used_percent != null) {
    const secs = Number(secondary.limit_window_seconds || secondary.window_minutes * 60 || 604800)
    const days = Math.max(1, Math.round(secs / 86400))
    windows.push(
      makeWindow({
        id: 'codex-secondary',
        label: `${days} 天周限额`,
        enLabel: `${days}d Weekly Limit`,
        window: `${days}d`,
        usedPercent: Number(secondary.used_percent),
        resetsAt: secondary.reset_at ?? secondary.resets_at ?? (secondary.reset_after_seconds ? now + Number(secondary.reset_after_seconds) * 1000 : null),
        now,
      }),
    )
  }
  return {
    windows,
    planType: typeof raw.plan_type === 'string' ? raw.plan_type : typeof rl?.plan_type === 'string' ? rl.plan_type : null,
  }
}

export function parseCodexRateLimitEvent(rl, now = Date.now()) {
  return parseCodexWhamUsage(rl, now)
}

// ==================== Helpers ====================

async function readJsonSafe(filePath) {
  try {
    const txt = await readFile(filePath, 'utf8')
    return JSON.parse(txt)
  } catch {
    return null
  }
}

function parseSimpleTomlKey(toml, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, 'm')
  const m = re.exec(toml)
  return m ? m[1].trim() : null
}

function formatPlanLabel(raw) {
  if (!raw) return null
  const s = String(raw).toLowerCase()
  if (s.includes('max_20x')) return 'Claude Max 20x'
  if (s.includes('max_5x')) return 'Claude Max 5x'
  if (s.includes('max')) return 'Claude Max'
  if (s.includes('pro')) return 'Pro'
  if (s.includes('plus')) return 'Plus'
  if (s.includes('team')) return 'Team'
  if (s.includes('enterprise')) return 'Enterprise'
  if (s.includes('free')) return 'Free'
  return String(raw)
}

async function newestCodexRateLimit(codexSessionsDir, now = Date.now()) {
  const files = []
  async function walk(dir, depth) {
    if (depth < 0 || files.length >= 200) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (files.length >= 200) break
      const full = join(dir, e.name)
      if (e.isDirectory() && !e.name.startsWith('.')) await walk(full, depth - 1)
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try {
          const st = await stat(full)
          files.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  await walk(codexSessionsDir, 4)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const f of files.slice(0, 10)) {
    if (f.size === 0 || f.size > 32 * 1024 * 1024) continue
    let best = null
    try {
      const rl = createInterface({ input: createReadStream(f.path, { encoding: 'utf8' }), crlfDelay: Infinity })
      for await (const line of rl) {
        if (!line.includes('rate_limits') || (!line.includes('used_percent') && !line.includes('primary'))) continue
        try {
          const obj = JSON.parse(line)
          const data = obj?.payload?.rate_limits || obj?.rate_limits
          if (data && (data.primary || data.secondary || data.primary_window || data.secondary_window)) {
            best = { data, ts: obj.timestamp || new Date(f.mtimeMs).toISOString() }
          }
        } catch {}
      }
    } catch {}
    if (best) {
      const parsed = parseCodexRateLimitEvent(best.data, now)
      if (parsed.windows.length > 0) return { ...parsed, updatedAt: best.ts }
    }
  }
  return null
}

async function readClaudeKeychainAccessToken() {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 2500, maxBuffer: 256 * 1024 },
    )
    const obj = JSON.parse(String(stdout || '').trim())
    return obj?.claudeAiOauth?.accessToken || obj?.accessToken || null
  } catch {
    return null
  }
}

export class OAuthQuotaReader {
  constructor({ homeDir = homedir(), acpHost = null, fetchImpl = globalThis.fetch } = {}) {
    this.homeDir = homeDir
    this.acpHost = acpHost
    this.fetchImpl = fetchImpl
    this.cache = null
    this.cacheAt = 0
    this._agyCache = null
    this._agyCacheAt = 0
    this._agyInflight = null
  }

  invalidate() {
    this.cache = null
    this.cacheAt = 0
    this._agyCache = null
    this._agyCacheAt = 0
  }

  async readAntigravity({ forceRefresh = false } = {}) {
    const now = Date.now()
    if (!forceRefresh) {
      if (this.cache && now - this.cacheAt < QUOTA_CACHE_TTL_MS) {
        const cached = this.cache.providers?.find((p) => p.agentId === 'antigravity')
        if (cached) return cached
      }
      if (this._agyCache && now - this._agyCacheAt < QUOTA_CACHE_TTL_MS) {
        return this._agyCache
      }
    }
    if (this._agyInflight && !forceRefresh) return this._agyInflight
    const run = this._readAntigravity(now).then((res) => {
      this._agyCache = res
      this._agyCacheAt = Date.now()
      if (this.cache?.providers) {
        this.cache = {
          ...this.cache,
          providers: this.cache.providers.map((p) => (p.agentId === 'antigravity' ? res : p)),
        }
      }
      return res
    }).finally(() => {
      if (this._agyInflight === run) this._agyInflight = null
    })
    this._agyInflight = run
    return run
  }

  async getAll({ forceRefresh = false } = {}) {
    const now = Date.now()
    if (!forceRefresh && this.cache && now - this.cacheAt < QUOTA_CACHE_TTL_MS) {
      // Recalculate countdown seconds dynamically from cached ISO resetsAt
      return {
        ...this.cache,
        providers: this.cache.providers.map((p) => ({
          ...p,
          windows: p.windows.map((w) => ({
            ...w,
            resetInSeconds: secondsUntil(w.resetsAt, now),
          })),
        })),
      }
    }

    const settled = await Promise.allSettled([
      this._readAntigravity(now),
      this._readClaude(now),
      this._readCodex(now),
      this._readKimi(now),
    ])

    const fallbacks = [
      { agentId: 'antigravity', name: 'Antigravity', enName: 'Antigravity' },
      { agentId: 'claude-code', name: 'Claude Code', enName: 'Claude Code' },
      { agentId: 'codex', name: 'Codex', enName: 'Codex' },
      { agentId: 'kimi', name: 'Kimi Code', enName: 'Kimi Code' },
    ]

    const providers = settled.map((res, idx) => {
      if (res.status === 'fulfilled' && res.value) return res.value
      const fb = fallbacks[idx]
      return {
        agentId: fb.agentId,
        name: fb.name,
        enName: fb.enName,
        authMode: 'unknown',
        status: 'error',
        planLabel: null,
        windows: [],
        note: '读取配额超时或不可用',
        enNote: 'Quota read timed out or unavailable',
        checkedAt: new Date(now).toISOString(),
      }
    })

    const result = {
      providers,
      checkedAt: new Date(now).toISOString(),
    }
    this.cache = result
    this.cacheAt = now
    return result
  }

  async _readAntigravity(now) {
    const base = {
      agentId: 'antigravity',
      name: 'Antigravity',
      enName: 'Antigravity',
      authMode: 'oauth',
      status: 'unavailable',
      planLabel: 'Google OAuth',
      windows: [],
      note: '',
      enNote: '',
      checkedAt: new Date(now).toISOString(),
    }
    const agyBin = resolveAgyBinary(this.homeDir)
    const needsCmdShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(agyBin)
    try {
      const { stdout } = await execFileAsync(agyBin, ['usage', '--json'], {
        timeout: PROVIDER_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        ...(needsCmdShell ? { shell: true } : {}),
        env: buildCliEnv(this.homeDir),
      })
      const text = String(stdout || '').trim()
      const jsonStart = text.indexOf('{')
      if (jsonStart < 0) {
        return {
          ...base,
          status: 'needs_login',
          note: '未获取到 Antigravity 配额，请先运行 agy login 登录 Google 账号',
          enNote: 'Run `agy login` to authenticate your Google account.',
        }
      }
      const parsed = JSON.parse(text.slice(jsonStart))
      const windows = parseAgyUsageJson(parsed, now)
      if (windows.length === 0) {
        return {
          ...base,
          status: 'needs_login',
          note: '当前尚未登录 Antigravity 或暂无配额窗口数据',
          enNote: 'Sign in to Antigravity to view live quota windows.',
        }
      }
      return {
        ...base,
        status: 'ok',
        source: 'agy_cli',
        windows,
        note: '按模型分组实时读取 5 小时与 7 天配额窗口',
        enNote: 'Live 5-hour & weekly quota windows grouped by model family.',
      }
    } catch (err) {
      const code = err?.code
      if (code === 'ENOENT') {
        return {
          ...base,
          authMode: 'none',
          status: 'not_installed',
          note: '本机未安装 agy CLI',
          enNote: 'Antigravity CLI (`agy`) not installed.',
        }
      }
      return {
        ...base,
        status: 'needs_login',
        note: '读取 agy 配额失败，可能未登录或网络不可达',
        enNote: 'Could not query `agy usage`; check login or network.',
      }
    }
  }

  async _readClaude(now = Date.now()) {
    const claudeJson = await readJsonSafe(join(this.homeDir, '.claude.json'))
    const settingsJson = await readJsonSafe(join(this.homeDir, '.claude', 'settings.json'))
    const oauthAccount = claudeJson?.oauthAccount || null
    const baseUrl = settingsJson?.env?.ANTHROPIC_BASE_URL || ''
    const hasRelayOverride = Boolean(baseUrl && !/api\.anthropic\.com/i.test(baseUrl))
    let relayHost = null
    if (hasRelayOverride) {
      try { relayHost = new URL(baseUrl).host } catch { relayHost = baseUrl }
    }
    const planLabel = formatPlanLabel(oauthAccount?.organizationRateLimitTier || oauthAccount?.organizationType)

    // 1. Live ACP pushed quota from an active @agentclientprotocol/claude-agent-acp session
    const liveQuota = this.acpHost?.getLiveQuota?.('claude-code') || null
    if (liveQuota?.data) {
      const liveWindows = parseClaudeQuotaResponse(liveQuota.data, now)
      if (liveWindows.length > 0) {
        return {
          agentId: 'claude-code',
          name: 'Claude Code',
          enName: 'Claude Code',
          authMode: hasRelayOverride ? 'relay' : 'oauth',
          status: 'ok',
          source: 'acp_live',
          ...(relayHost ? { activeRelay: { host: relayHost } } : {}),
          planLabel: planLabel || (hasRelayOverride ? 'Custom Relay' : 'Claude OAuth'),
          windows: liveWindows,
          note: hasRelayOverride
            ? `当前对话路由指向中转 ${relayHost}（以下为最近官方配额快照）`
            : '来自活跃 Claude Code ACP 会话的实时配额快照',
          enNote: hasRelayOverride
            ? `Active chat routes via ${relayHost} (showing latest official quota snapshot).`
            : 'Live quota snapshot from active Claude Code ACP session.',
          checkedAt: new Date(liveQuota.updatedAt || now).toISOString(),
        }
      }
    }

    // 2. Official Claude OAuth token in ~/.claude/.credentials.json or macOS Keychain
    let accessToken = null
    const credFile = await readJsonSafe(join(this.homeDir, '.claude', '.credentials.json'))
    accessToken = credFile?.claudeAiOauth?.accessToken || credFile?.accessToken || null
    if (!accessToken) {
      accessToken = await readClaudeKeychainAccessToken()
    }

    if (accessToken && this.fetchImpl) {
      try {
        const res = await this.fetchImpl('https://api.anthropic.com/api/oauth/usage', {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'anthropic-beta': 'oauth-2025-04-20',
            Accept: 'application/json',
            'User-Agent': 'claude-code/2.1.0',
          },
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        })
        if (res.ok) {
          const data = await res.json()
          const windows = parseClaudeQuotaResponse(data, now)
          if (windows.length > 0) {
            return {
              agentId: 'claude-code',
              name: 'Claude Code',
              enName: 'Claude Code',
              authMode: hasRelayOverride ? 'relay' : 'oauth',
              status: 'ok',
              source: 'oauth_api',
              ...(relayHost ? { activeRelay: { host: relayHost } } : {}),
              planLabel: planLabel || 'Claude Subscription',
              windows,
              note: hasRelayOverride
                ? `已读取官方 OAuth 订阅配额（当前对话路由指向中转 ${relayHost}）`
                : '实时读取 Anthropic OAuth 5 小时与 7 天配额窗口',
              enNote: hasRelayOverride
                ? `Official OAuth subscription quota (active chat routes via ${relayHost}).`
                : 'Live Anthropic OAuth 5-hour & weekly quota windows.',
              checkedAt: new Date(now).toISOString(),
            }
          }
        }
      } catch {}
    }

    // 3. Honest fallback reflecting real config state
    if (hasRelayOverride) {
      const hostLabel = relayHost || baseUrl
      return {
        agentId: 'claude-code',
        name: 'Claude Code',
        enName: 'Claude Code',
        authMode: 'relay',
        status: 'relay_mode',
        ...(relayHost ? { activeRelay: { host: relayHost } } : {}),
        planLabel: planLabel ? `${planLabel} · 中转` : `API 中转 (${hostLabel})`,
        windows: [],
        note: `当前通过 ${hostLabel} 路由（非官方 OAuth 直连），订阅配额窗口仅在官方 OAuth 会话中下发`,
        enNote: `Routed via ${hostLabel}. Official 5h/7d windows appear when authenticated with Claude OAuth.`,
        checkedAt: new Date(now).toISOString(),
      }
    }

    if (oauthAccount) {
      return {
        agentId: 'claude-code',
        name: 'Claude Code',
        enName: 'Claude Code',
        authMode: 'oauth',
        status: 'pending_session',
        planLabel: planLabel || 'Claude OAuth',
        windows: [],
        note: '已检测到 Claude 订阅账号，发起一次 Claude Code 会话后自动同步 5h / 7d 实时配额',
        enNote: 'Claude subscription detected; starts syncing 5h/7d quota on the next Claude Code turn.',
        checkedAt: new Date(now).toISOString(),
      }
    }

    return {
      agentId: 'claude-code',
      name: 'Claude Code',
      enName: 'Claude Code',
      authMode: 'none',
      status: 'needs_login',
      planLabel: null,
      windows: [],
      note: '尚未检测到 Claude OAuth 登录态，请在终端执行 claude login',
      enNote: 'Not signed in to Claude OAuth. Run `claude login` to enable quota tracking.',
      checkedAt: new Date(now).toISOString(),
    }
  }

  async _readCodex(now = Date.now()) {
    const codexDir = join(this.homeDir, '.codex')
    let configToml = ''
    try {
      configToml = await readFile(join(codexDir, 'config.toml'), 'utf8')
    } catch {}
    let parsedToml = null
    try {
      if (configToml.trim()) parsedToml = parseToml(configToml)
    } catch {}
    const provider = (typeof parsedToml?.model_provider === 'string' && parsedToml.model_provider.trim()) || parseSimpleTomlKey(configToml, 'model_provider')
    const baseUrl = (typeof parsedToml?.openai_base_url === 'string' && parsedToml.openai_base_url.trim()) || parseSimpleTomlKey(configToml, 'openai_base_url')
    const authJson = await readJsonSafe(join(codexDir, 'auth.json'))
    const accessToken = authJson?.tokens?.access_token || null
    const accountId = authJson?.tokens?.account_id || null
    const isCustomGateway = Boolean(
      (provider && !['openai', 'chatgpt'].includes(provider.toLowerCase())) ||
        (baseUrl && !/api\.openai\.com|chatgpt\.com/i.test(baseUrl)),
    )
    const activeProviderEntry = provider && parsedToml?.model_providers && typeof parsedToml.model_providers === 'object'
      ? parsedToml.model_providers[provider]
      : null
    const customBaseUrl =
      (typeof activeProviderEntry?.base_url === 'string' && activeProviderEntry.base_url.trim()) ||
      baseUrl ||
      (!parsedToml ? parseSimpleTomlKey(configToml, 'base_url') : null)
    const relayHost = isCustomGateway
      ? (() => {
          try { return customBaseUrl ? new URL(customBaseUrl).host : (provider || 'Custom Gateway') } catch { return provider || 'Custom Gateway' }
        })()
      : null

    // 1. Live official ChatGPT OAuth wham/usage endpoint when ~/.codex/auth.json has OAuth tokens
    if (accessToken && this.fetchImpl) {
      try {
        const headers = {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'User-Agent': 'codex-cli/1.0',
        }
        if (accountId) headers['ChatGPT-Account-Id'] = String(accountId)
        const res = await this.fetchImpl('https://chatgpt.com/backend-api/wham/usage', {
          headers,
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        })
        if (res.ok) {
          const data = await res.json()
          const { windows, planType } = parseCodexWhamUsage(data, now)
          if (windows.length > 0) {
            return {
              agentId: 'codex',
              name: 'Codex',
              enName: 'Codex',
              authMode: isCustomGateway ? 'relay' : 'oauth',
              status: 'ok',
              source: 'chatgpt_oauth',
              ...(relayHost ? { activeRelay: { host: relayHost } } : {}),
              planLabel: formatPlanLabel(planType) || 'ChatGPT OAuth',
              windows,
              note: isCustomGateway
                ? `已读取官方 ChatGPT 订阅配额（当前对话路由指向中转 ${relayHost}）`
                : '实时读取 ChatGPT OAuth 5 小时与 7 天配额窗口',
              enNote: isCustomGateway
                ? `Official ChatGPT quota (active chat routes via ${relayHost}).`
                : 'Live ChatGPT OAuth 5-hour & weekly quota windows.',
              checkedAt: new Date(now).toISOString(),
            }
          }
        }
      } catch {}
    }

    // 2. Fallback: latest non-null rate_limits from ~/.codex/sessions/**/*.jsonl
    const sessionRl = await newestCodexRateLimit(join(codexDir, 'sessions'), now)
    if (sessionRl && sessionRl.windows.length > 0) {
      return {
        agentId: 'codex',
        name: 'Codex',
        enName: 'Codex',
        authMode: isCustomGateway ? 'relay' : 'oauth',
        status: 'ok',
        source: 'codex_session',
        ...(relayHost ? { activeRelay: { host: relayHost } } : {}),
        planLabel: formatPlanLabel(sessionRl.planType) || 'Codex OAuth',
        windows: sessionRl.windows,
        note: isCustomGateway
          ? `当前对话路由指向中转 ${relayHost}（以下为最近官方限额快照）`
          : '来自最近一次 Codex 会话上报的限额快照',
        enNote: isCustomGateway
          ? `Active chat routes via ${relayHost} (showing latest official rate-limit snapshot).`
          : 'From latest Codex session rate-limit telemetry.',
        checkedAt: sessionRl.updatedAt || new Date(now).toISOString(),
      }
    }

    // 3. Honest status when routed through custom gateway/API or not signed in
    if (isCustomGateway) {
      const gwLabel = relayHost || provider || 'Custom Gateway'
      return {
        agentId: 'codex',
        name: 'Codex',
        enName: 'Codex',
        authMode: 'relay',
        status: 'relay_mode',
        ...(relayHost ? { activeRelay: { host: relayHost } } : {}),
        planLabel: `自定义网关 (${gwLabel})`,
        windows: [],
        note: `当前通过 ${gwLabel} 运行（未使用官方 ChatGPT OAuth 登录），无官方 5h/7d 配额窗口；下方仍完整统计本地 Token 消耗`,
        enNote: `Routed via ${gwLabel} instead of ChatGPT OAuth; local token usage is tracked below.`,
        checkedAt: new Date(now).toISOString(),
      }
    }

    return {
      agentId: 'codex',
      name: 'Codex',
      enName: 'Codex',
      authMode: 'none',
      status: 'needs_login',
      planLabel: null,
      windows: [],
      note: '未检测到 ChatGPT OAuth 登录态，运行 codex login 登录后自动显示 5h / 7d 剩余与重置时间',
      enNote: 'Run `codex login` with ChatGPT OAuth to view 5h/7d remaining & reset countdown.',
      checkedAt: new Date(now).toISOString(),
    }
  }

  async _readKimi(now) {
    const kimiHome = process.env.KIMI_CODE_HOME || join(this.homeDir, '.kimi-code')
    const cred = await readJsonSafe(join(kimiHome, 'credentials', 'kimi-code.json'))
    let configToml = ''
    try {
      configToml = await readFile(join(kimiHome, 'config.toml'), 'utf8')
    } catch {}
    const baseUrl = (parseSimpleTomlKey(configToml, 'base_url') || 'https://api.kimi.com/coding/v1').replace(/\/+$/, '')
    const accessToken = cred?.access_token || null

    if (!accessToken) {
      return {
        agentId: 'kimi',
        name: 'Kimi Code',
        enName: 'Kimi Code',
        authMode: 'none',
        status: 'needs_login',
        planLabel: null,
        windows: [],
        note: '尚未检测到 Kimi Code OAuth 凭证，请运行 kimi login 登录',
        enNote: 'No Kimi Code OAuth credential found. Run `kimi login`.',
        checkedAt: new Date(now).toISOString(),
      }
    }

    const expiresMs = cred?.expires_at ? (Number(cred.expires_at) > 1e12 ? Number(cred.expires_at) : Number(cred.expires_at) * 1000) : null
    if (expiresMs && expiresMs < now) {
      return {
        agentId: 'kimi',
        name: 'Kimi Code',
        enName: 'Kimi Code',
        authMode: 'oauth',
        status: 'expired',
        planLabel: 'Kimi Code OAuth',
        windows: [],
        note: 'Kimi OAuth 访问令牌已过期，使用一次 kimi 或重新 kimi login 后自动续期',
        enNote: 'Kimi OAuth token expired; run a Kimi turn or `kimi login` to refresh.',
        checkedAt: new Date(now).toISOString(),
      }
    }

    let deviceId = 'unknown'
    try {
      deviceId = (await readFile(join(kimiHome, 'device_id'), 'utf8')).trim() || 'unknown'
    } catch {}

    if (this.fetchImpl) {
      try {
        const res = await this.fetchImpl(`${baseUrl}/usages`, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
            'User-Agent': 'KimiCLI/2.0.0',
            'X-Msh-Platform': 'kimi_cli',
            'X-Msh-Version': '2.0.0',
            'X-Msh-Device-Name': hostname().replace(/[^\x20-\x7e]/g, '') || 'desktop',
            'X-Msh-Device-Model': `${osType()} ${release()} ${arch()}`.replace(/[^\x20-\x7e]/g, ''),
            'X-Msh-Os-Version': release().replace(/[^\x20-\x7e]/g, ''),
            'X-Msh-Device-Id': deviceId.replace(/[^\x20-\x7e]/g, '') || 'unknown',
          },
          signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        })
        if (res.status === 401) {
          return {
            agentId: 'kimi',
            name: 'Kimi Code',
            enName: 'Kimi Code',
            authMode: 'oauth',
            status: 'expired',
            planLabel: 'Kimi Code OAuth',
            windows: [],
            note: 'Kimi 令牌认证已失效，请重新运行 kimi login',
            enNote: 'Kimi OAuth token rejected (401); run `kimi login` to refresh.',
            checkedAt: new Date(now).toISOString(),
          }
        }
        if (res.ok) {
          const data = await res.json()
          const { windows } = parseKimiUsagePayload(data, now)
          if (windows.length > 0) {
            return {
              agentId: 'kimi',
              name: 'Kimi Code',
              enName: 'Kimi Code',
              authMode: 'oauth',
              status: 'ok',
              source: 'kimi_api',
              planLabel: 'Kimi Code OAuth',
              windows,
              note: '实时读取 Kimi Code 5 小时 / 7 天 / 月度配额',
              enNote: 'Live Kimi Code 5h / weekly / monthly quota windows.',
              checkedAt: new Date(now).toISOString(),
            }
          }
          return {
            agentId: 'kimi',
            name: 'Kimi Code',
            enName: 'Kimi Code',
            authMode: 'oauth',
            status: 'connected_no_window',
            source: 'kimi_api',
            planLabel: 'Kimi Code OAuth',
            windows: [],
            note: '已连接 Kimi OAuth 账号（当前套餐未返回固定周期配额窗口）',
            enNote: 'Connected to Kimi OAuth (account currently reports no fixed-window caps).',
            checkedAt: new Date(now).toISOString(),
          }
        }
      } catch {}
    }

    return {
      agentId: 'kimi',
      name: 'Kimi Code',
      enName: 'Kimi Code',
      authMode: 'oauth',
      status: 'error',
      planLabel: 'Kimi Code OAuth',
      windows: [],
      note: '连接 Kimi 配额接口超时，请检查网络或代理设置',
      enNote: 'Timed out reaching Kimi quota endpoint.',
      checkedAt: new Date(now).toISOString(),
    }
  }
}
