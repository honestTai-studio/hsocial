import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { arch, homedir, platform, release } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { redact } from '../../dist/core/log.js'
import { readTextIfExists, writeFileAtomic } from '../../dist/core/fsutil.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { appendCrashLine } from './crash-guard.mjs'
import { issueLink, REPO_SLUG } from './issue-link.mjs'

const execFileAsync = promisify(execFile)

function buildGhCliEnv() {
  const home = homedir()
  const existing = String(process.env.PATH || process.env.Path || '')
  const extra = process.platform === 'win32'
    ? [
        join(home, '.local', 'bin'),
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI') : '',
        'C:\\Program Files\\GitHub CLI',
      ]
    : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  const merged = [...new Set([...existing.split(delimiter), ...extra].filter(Boolean))].join(delimiter)
  return {
    ...process.env,
    PATH: merged,
    ...(process.platform === 'win32' ? { Path: merged } : {}),
  }
}

function resolveGhBinary() {
  const home = homedir()
  const names = process.platform === 'win32' ? ['gh.exe', 'gh'] : ['gh']
  const dirs = process.platform === 'win32'
    ? [
        join(home, '.local', 'bin'),
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI') : '',
        'C:\\Program Files\\GitHub CLI',
      ]
    : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  for (const dir of dirs.filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return 'gh'
}

const EXTRA_SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
  /\b(?:cookie|authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*[^\s,;'"`]{6,}/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
]

const PATH_PATTERNS = [
  /\/Users\/[^/\s:'"`)]+/g,
  /\/home\/[^/\s:'"`)]+/g,
  /[A-Za-z]:\\Users\\[^\\\s:'"`)]+/g,
]

function cleanStr(v, max = 500) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : ''
}

/**
 * Strictly redacts secrets, home-directory absolute paths, emails and private IPs before
 * any crash log or diagnostic bundle can be previewed, exported, or posted to a public Issue.
 */
export function sanitizeDiagnosticText(raw, { home = homedir() } = {}) {
  let text = String(redact(String(raw ?? '')))
  let pathsScrubbed = 0
  let secretsScrubbed = 0

  if (home && home.length > 2) {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(escaped, 'g')
    text = text.replace(re, () => {
      pathsScrubbed += 1
      return '<HOME>'
    })
  }
  for (const re of PATH_PATTERNS) {
    text = text.replace(re, () => {
      pathsScrubbed += 1
      return '<HOME>'
    })
  }
  for (const re of EXTRA_SECRET_PATTERNS) {
    text = text.replace(re, (match, proto) => {
      secretsScrubbed += 1
      if (proto && /^https?:\/\//i.test(proto)) return `${proto}[REDACTED]@`
      return '[REDACTED]'
    })
  }
  // Count any redactions core redact() already inserted
  const redMatches = text.match(/\[REDACTED\]|\*\*\*REDACTED\*\*\*/g)
  if (redMatches && secretsScrubbed === 0) secretsScrubbed = redMatches.length

  return { text, stats: { pathsScrubbed, secretsScrubbed } }
}

const KIND_LABELS = {
  bug: { label: 'bug', prefix: '[Bug] ' },
  crash: { label: 'bug,crash', prefix: '[Crash] ' },
  agent: { label: 'bug,agent', prefix: '[Agent] ' },
  feature: { label: 'enhancement', prefix: '[Feature] ' },
}

function parseCrashLines(raw, fallbackLayer) {
  const out = []
  if (!raw) return out
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed[0] === '{') {
      try {
        const obj = JSON.parse(trimmed)
        const at = typeof obj.at === 'string' && !Number.isNaN(Date.parse(obj.at)) ? obj.at : new Date().toISOString()
        const layer = ['ui', 'bridge', 'native'].includes(obj.layer) ? obj.layer : fallbackLayer
        const cleanTitle = sanitizeDiagnosticText(obj.title || obj.message || obj.kind || 'Runtime error').text.slice(0, 180)
        const cleanMsg = sanitizeDiagnosticText(obj.message || '').text.slice(0, 800)
        const cleanStack = sanitizeDiagnosticText(obj.stack || obj.message || '').text.slice(0, 3500)
        out.push({
          id: cleanStr(obj.id, 48) || `cr_${randomUUID().slice(0, 8)}`,
          at,
          layer,
          kind: cleanStr(obj.kind, 48) || 'error',
          title: cleanTitle,
          message: cleanMsg,
          stack: cleanStack,
          ...(obj.route ? { route: cleanStr(obj.route, 64) } : {}),
        })
        continue
      } catch {}
    }
    // Legacy plain-text line format (`2026-... Error...`)
    const m = /^(\d{4}-\d{2}-\d{2}T[^\s]+)\s+([\s\S]+)$/.exec(trimmed)
    const at = m && !Number.isNaN(Date.parse(m[1])) ? m[1] : new Date().toISOString()
    const body = sanitizeDiagnosticText(m ? m[2] : trimmed).text
    const firstLine = body.split('\n')[0].slice(0, 180)
    out.push({
      id: `leg_${Buffer.from(`${at}:${firstLine}`).toString('base64url').slice(0, 12)}`,
      at,
      layer: fallbackLayer,
      kind: 'unhandledRejection',
      title: firstLine || 'Unhandled rejection',
      message: firstLine,
      stack: body.slice(0, 3500),
    })
  }
  return out
}

export class DiagnosticsManager {
  constructor({ homeDir = hsocialHome(), execFileImpl = execFileAsync, spawnImpl = spawn } = {}) {
    this.homeDir = homeDir
    this.crashDir = join(homeDir, 'state', 'crash-reports')
    this.uiFile = join(this.crashDir, 'ui-errors.jsonl')
    this.bridgeFile = join(this.crashDir, 'bridge-crashes.jsonl')
    this.nativeFile = join(this.crashDir, 'native-panics.jsonl')
    this.legacyBridgeFile = join(homeDir, 'state', 'bridge-errors.log')
    this.ackFile = join(homeDir, 'state', 'crash-ack.json')
    this.execFileImpl = execFileImpl
    this.spawnImpl = spawnImpl
    this._lastUiRecordAt = 0
    this._recentUiFingerprints = new Map()
  }

  recordUiError({ kind = 'error', title = '', message = '', stack = '', route = '' } = {}) {
    const now = Date.now()
    // Rate-limit bursty UI render loops so they cannot flood disk.
    if (now - this._lastUiRecordAt < 250) return { recorded: false, throttled: true }
    const rawMsg = cleanStr(message || title, 1000)
    const rawStack = cleanStr(stack || rawMsg, 4000)
    if (!rawMsg && !rawStack) return { recorded: false }

    const fp = `${kind}:${rawMsg.slice(0, 120)}`
    const lastFpAt = this._recentUiFingerprints.get(fp) || 0
    if (now - lastFpAt < 10_000) return { recorded: false, deduplicated: true }
    this._recentUiFingerprints.set(fp, now)
    if (this._recentUiFingerprints.size > 64) {
      const oldest = this._recentUiFingerprints.keys().next().value
      this._recentUiFingerprints.delete(oldest)
    }
    this._lastUiRecordAt = now

    const sTitle = sanitizeDiagnosticText(title || rawMsg.split('\n')[0]).text.slice(0, 180)
    const sMsg = sanitizeDiagnosticText(rawMsg).text.slice(0, 800)
    const sStack = sanitizeDiagnosticText(rawStack).text.slice(0, 3500)
    const entry = {
      id: `ui_${randomUUID().slice(0, 8)}`,
      at: new Date(now).toISOString(),
      layer: 'ui',
      kind: cleanStr(kind, 48) || 'error',
      title: sTitle || 'UI runtime error',
      message: sMsg,
      stack: sStack,
      ...(route ? { route: cleanStr(route, 48) } : {}),
    }
    appendCrashLine(this.uiFile, JSON.stringify(entry))
    return { recorded: true, entry }
  }

  // Typing in the feedback form must not reread, redact and sort every crash.
  // Cache only the sanitized records and recheck all four files on every request.
  #logs = null

  async _readAllLogs() {
    const files = [this.uiFile, this.bridgeFile, this.nativeFile, this.legacyBridgeFile]
    const layers = ['ui', 'bridge', 'native', 'bridge']
    const stamps = await Promise.all(files.map(async (file) => {
      const st = await lstat(file, { bigint: true }).catch(() => null)
      if (!st?.isFile() || st.size > 2 * 1024 * 1024) return null
      return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    }))
    const key = JSON.stringify(stamps)
    if (this.#logs?.key === key) return this.#logs.records
    const records = Promise.all(files.map(async (file, i) => {
      if (!stamps[i]) return []
      const raw = await readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | (constants.O_NOFOLLOW || 0) })
        .catch(() => {
          if (this.#logs?.key === key) this.#logs = null
          return ''
        })
      return parseCrashLines(raw, layers[i])
    })).then((groups) => groups.flat().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)))
    this.#logs = { key, records }
    return records
  }

  async _readAckAt() {
    try {
      const raw = await readTextIfExists(this.ackFile)
      const parsed = raw ? JSON.parse(raw) : null
      return typeof parsed?.ackAt === 'string' ? Date.parse(parsed.ackAt) || 0 : 0
    } catch {
      return 0
    }
  }

  async acknowledgeCrashNotice() {
    const ackAt = new Date().toISOString()
    await mkdir(join(this.homeDir, 'state'), { recursive: true, mode: 0o700 })
    await writeFileAtomic(this.ackFile, `${JSON.stringify({ ackAt }, null, 2)}\n`)
    return { ok: true, ackAt }
  }

  async listCrashLogs({ layer = 'all', page = 1, pageSize = 10 } = {}) {
    const [all, ackMs] = await Promise.all([this._readAllLogs(), this._readAckAt()])
    const counts = { all: all.length, ui: 0, bridge: 0, native: 0 }
    for (const item of all) {
      if (item.layer === 'ui') counts.ui += 1
      else if (item.layer === 'bridge') counts.bridge += 1
      else if (item.layer === 'native') counts.native += 1
    }

    // Highlight an unacknowledged severe crash (native panic / bridge exit / ErrorBoundary / uncaughtException) within the last 72h.
    const recentCutoff = Date.now() - 72 * 3600_000
    const unacknowledgedCrash = all.find((item) => {
      const ts = Date.parse(item.at)
      if (!Number.isFinite(ts) || ts <= ackMs || ts < recentCutoff) return false
      return item.layer === 'native' || item.kind === 'uncaughtException' || item.kind === 'errorBoundary' || item.kind === 'bridge_exit'
    }) || null

    const filtered = ['ui', 'bridge', 'native'].includes(layer) ? all.filter((x) => x.layer === layer) : all
    const size = Math.max(1, Math.min(50, Math.floor(Number(pageSize) || 10)))
    const total = filtered.length
    const totalPages = Math.max(1, Math.ceil(total / size))
    const safePage = Math.max(1, Math.min(totalPages, Math.floor(Number(page) || 1)))
    const offset = (safePage - 1) * size

    return {
      items: filtered.slice(offset, offset + size),
      total,
      page: safePage,
      pageSize: size,
      totalPages,
      counts,
      unacknowledgedCrash,
    }
  }

  async clearCrashLogs() {
    this.#logs = null
    for (const file of [this.uiFile, this.bridgeFile, this.nativeFile, this.legacyBridgeFile]) {
      try {
        const st = await lstat(file)
        if (!st.isSymbolicLink()) await rm(file, { force: true })
      } catch {}
    }
    await this.acknowledgeCrashNotice()
    return { ok: true }
  }

  #ghProbe = null

  getGhStatus() {
    if (!this.#ghProbe || Date.now() >= this.#ghProbe.until) {
      this.#ghProbe = { until: Date.now() + 15_000, result: this.#checkGhStatus() }
    }
    return this.#ghProbe.result
  }

  async #checkGhStatus() {
    try {
      const { stdout, stderr } = await this.execFileImpl(resolveGhBinary(), ['auth', 'status', '--hostname', 'github.com'], {
        timeout: 4000,
        encoding: 'utf8',
        windowsHide: true,
        env: buildGhCliEnv(),
      })
      const combined = `${stdout || ''}\n${stderr || ''}`
      const m = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(combined) || /Logged in to [^\s]+ as ([^\s(]+)/i.exec(combined)
      return {
        installed: true,
        authenticated: true,
        account: m?.[1] ? cleanStr(m[1], 64) : null,
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { installed: false, authenticated: false, account: null }
      }
      return { installed: true, authenticated: false, account: null }
    }
  }

  async buildIssuePreview({
    kind = 'bug',
    title = '',
    description = '',
    includeEnv = true,
    includeCrashes = true,
    includeSession = false,
    includeDoctor = true,
    crashIds = null,
    sessionInfo = null,
    doctorChecks = [],
    appVersion = '0.7.2',
    agents = [],
  } = {}) {
    const meta = KIND_LABELS[kind] || KIND_LABELS.bug
    const sTitle = sanitizeDiagnosticText(cleanStr(title, 140))
    const sDesc = sanitizeDiagnosticText(cleanStr(description, 6000))
    let pathsScrubbed = sTitle.stats.pathsScrubbed + sDesc.stats.pathsScrubbed
    let secretsScrubbed = sTitle.stats.secretsScrubbed + sDesc.stats.secretsScrubbed

    const lines = []
    lines.push('### 现象与复现步骤')
    lines.push(sDesc.text || '（请在此补充复现步骤与预期表现）')

    if (includeEnv) {
      const installedAgents = (Array.isArray(agents) ? agents : [])
        .filter((a) => a?.installed)
        .map((a) => `${cleanStr(a.name || a.id, 32)}${a.installedVersion ? ` ${cleanStr(a.installedVersion, 24)}` : ''}`)
      lines.push('')
      lines.push('### 环境信息（已自动脱敏）')
      lines.push(`- **hsocial 版本**: \`v${cleanStr(appVersion, 32)}\``)
      lines.push(`- **操作系统**: \`${platform()} ${release()} (${arch()})\``)
      lines.push(`- **Node 运行时**: \`${process.version}\``)
      if (installedAgents.length) {
        lines.push(`- **已安装智能体**: ${installedAgents.map((x) => `\`${x}\``).join(', ')}`)
      }
    }

    if (includeSession && sessionInfo && typeof sessionInfo === 'object') {
      const sid = cleanStr(sessionInfo.sessionId, 64)
      const cliId = cleanStr(sessionInfo.remoteSessionId, 96)
      const ag = cleanStr(sessionInfo.agentId, 40)
      const mdl = cleanStr(sessionInfo.modelId, 80)
      if (sid || cliId) {
        lines.push(`- **关联会话 ID（不含对话正文）**: \`${sid || 'n/a'}\`${cliId ? ` / CLI \`${cliId}\`` : ''}${ag ? ` (${ag}${mdl ? ` · ${mdl}` : ''})` : ''}`)
      }
    }

    if (includeDoctor && Array.isArray(doctorChecks) && doctorChecks.length > 0) {
      const summary = doctorChecks
        .slice(0, 12)
        .map((c) => `${cleanStr(c.name, 40)}: ${c.ok ? 'OK' : 'WARN'}`)
        .join(' · ')
      if (summary) lines.push(`- **环境自检 (doctor)**: \`${summary}\``)
    }

    let attachedCrashCount = 0
    if (includeCrashes) {
      const all = await this._readAllLogs()
      const picked = Array.isArray(crashIds) && crashIds.length > 0
        ? all.filter((x) => crashIds.includes(x.id)).slice(0, 6)
        : all.slice(0, 5)
      if (picked.length > 0) {
        attachedCrashCount = picked.length
        lines.push('')
        lines.push(`<details>`)
        lines.push(`<summary>本地崩溃与异常日志（最近 ${picked.length} 条 · 已自动脱敏）</summary>`)
        lines.push('')
        lines.push('```text')
        for (const item of picked) {
          lines.push(`--- [${item.layer.toUpperCase()}] ${item.at} (${item.kind}) ---`)
          lines.push(item.stack || item.message || item.title)
        }
        lines.push('```')
        lines.push('</details>')
      }
    }

    const fullBodyRaw = lines.join('\n')
    const finalSanitized = sanitizeDiagnosticText(fullBodyRaw)
    pathsScrubbed += finalSanitized.stats.pathsScrubbed
    secretsScrubbed += finalSanitized.stats.secretsScrubbed

    const issueTitle = `${meta.prefix}${sTitle.text || '问题反馈'}`.slice(0, 180)
    const body = finalSanitized.text
    return {
      repo: REPO_SLUG,
      title: issueTitle,
      labels: meta.label.split(','),
      body,
      ...issueLink(meta.label, issueTitle, body),
      attachedCrashCount,
      redactionStats: { pathsScrubbed, secretsScrubbed },
    }
  }

  /** Submits a strictly redacted GitHub Issue via local authenticated `gh` CLI (requires explicit confirm). */
  async submitViaGh({ title, body, labels = ['bug'], confirm = false } = {}) {
    if (confirm !== true) {
      throw Object.assign(new Error('提交公开 GitHub Issue 需要用户明确确认'), { code: 'CONFIRM_REQUIRED' })
    }
    const cleanTitle = sanitizeDiagnosticText(cleanStr(title, 180)).text
    const cleanBody = sanitizeDiagnosticText(cleanStr(body, 28_000)).text
    if (!cleanTitle) throw Object.assign(new Error('请填写问题标题'), { code: 'INVALID_INPUT' })
    if (!cleanBody) throw Object.assign(new Error('请填写问题描述'), { code: 'INVALID_INPUT' })

    const safeLabels = (Array.isArray(labels) ? labels : [])
      .map((l) => cleanStr(l, 32))
      .filter((l) => /^[a-z0-9_-]+$/i.test(l))
      .slice(0, 4)

    const runGh = (labelList) => {
      const args = ['issue', 'create', '--repo', REPO_SLUG, '--title', cleanTitle, '--body-file', '-']
      for (const l of labelList) args.push('--label', l)
      return new Promise((resolve, reject) => {
        const child = this.spawnImpl(resolveGhBinary(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: buildGhCliEnv() })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => {
          try { child.kill('SIGTERM') } catch {}
          reject(new Error('调用本机 gh 创建 Issue 超时，请改用浏览器方式提交'))
        }, 20_000)

        child.stdout?.on('data', (d) => { stdout += d.toString('utf8') })
        child.stderr?.on('data', (d) => { stderr += d.toString('utf8') })
        child.on('error', (err) => {
          clearTimeout(timer)
          reject(new Error(err.code === 'ENOENT' ? '本机未安装 gh CLI，请点击「在浏览器打开 GitHub 提交」' : err.message))
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          if (code === 0) {
            resolve(stdout.trim())
          } else {
            const safeErr = sanitizeDiagnosticText(stderr || stdout || `gh 退出码 ${code}`).text.slice(0, 300)
            reject(new Error(safeErr))
          }
        })
        child.stdin?.on('error', () => {})
        child.stdin?.end(cleanBody)
      })
    }

    let out
    try {
      out = await runGh(safeLabels)
    } catch (err) {
      if (safeLabels.length > 0 && /not found|could not add label/i.test(String(err?.message || ''))) {
        out = await runGh([])
      } else {
        throw err
      }
    }

    const urlMatch = /https:\/\/github\.com\/[^\s]+/i.exec(out)
    const url = urlMatch ? urlMatch[0] : `https://github.com/${REPO_SLUG}/issues`
    const numMatch = /\/issues\/(\d+)/.exec(url)
    return {
      ok: true,
      url,
      number: numMatch ? Number(numMatch[1]) : null,
    }
  }
}
