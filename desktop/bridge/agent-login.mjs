import { spawn as nodeSpawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

// Signs an agent in to its own official account with that agent's own command.
// hsocial shows the page and the one-time code; it never sees, copies or stores the resulting
// credentials, which the agent keeps where it always does.
// Adding an agent takes one line here. `remote` is used when the user sits at another device.
const FLOWS = {
  'claude-code': { args: ['auth', 'login', '--claudeai'], paste: true },
  codex: { args: ['login'], remote: ['login', '--device-auth'] },
  kimi: { args: ['login'] },
  antigravity: { args: ['login', '--no-browser'], paste: true },
}
export const canSignIn = (agentId) => Object.hasOwn(FLOWS, agentId)

const LIMIT_MS = 15 * 60_000
const HOSTS = /(^|\.)(claude\.ai|claude\.com|anthropic\.com|openai\.com|chatgpt\.com|kimi\.com|kimi\.ai|moonshot\.cn|google\.com)$/
const fail = (message) => { throw Object.assign(new Error(message), { code: 'AGENT_LOGIN' }) }

/** The sign-in page and one-time code in what the command printed. Only pages of the vendors count. */
export function readPrompt(output) {
  const text = stripVTControlCharacters(output)
  const url = (text.match(/https:\/\/[^\s"'<>]+/g) ?? []).find((raw) => {
    try { return HOSTS.test(new URL(raw).hostname) } catch { return false }
  }) ?? null
  return { url, code: /(?:^|[\s:=])([A-Z0-9]{4}-[A-Z0-9]{4,5})(?=$|[\s&.])/m.exec(text)?.[1] ?? null }
}

export class AgentLogin {
  constructor({ resolveBinary, env = () => process.env, signedIn = async () => null, accountLabel = async () => null, onSignedIn = async () => {}, spawn = nodeSpawn, limitMs = LIMIT_MS }) {
    Object.assign(this, { resolveBinary, env, signedIn, accountLabel, onSignedIn, spawn, limitMs })
    this.jobs = new Map()
  }

  _view(agentId) {
    const job = this.jobs.get(agentId)
    if (!job || job.state === 'idle') return { state: 'idle' }
    const { url, code } = readPrompt(job.output)
    return { state: job.state, url, code, paste: Boolean(FLOWS[agentId].paste), error: job.error ?? null }
  }

  async start(agentId, { remote = false } = {}) {
    if (!canSignIn(agentId)) fail('这个智能体没有可以在这里完成的官方登录，请用 API Key')
    const binary = await this.resolveBinary(agentId)
    if (!binary) fail('这台设备上还没有安装这个智能体')
    this.cancel(agentId)
    const flow = FLOWS[agentId]
    const child = this.spawn(binary, remote ? flow.remote ?? flow.args : flow.args, {
      env: this.env(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    const job = { child, state: 'waiting', output: '', error: null }
    this.jobs.set(agentId, job)
    const read = (chunk) => { job.output = (job.output + chunk).slice(-16_384) }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.stdin.on('error', () => {})
    job.timer = setTimeout(() => this._end(job, 'error', '登录超时，请重新开始'), this.limitMs)
    job.timer.unref?.()
    child.once('error', () => this._end(job, 'error', '登录命令没有启动'))
    child.once('close', async (exit) => {
      if (job.state !== 'waiting') return
      // The exit code alone is not proof: some commands also end with 0 when the user cancels.
      const ok = exit === 0 && await this.signedIn(agentId, { refresh: true }).catch(() => null) !== false
      if (job.state !== 'waiting') return
      if (!ok) return this._end(job, 'error', '没有登录成功，请重试')
      try { await this.onSignedIn(agentId) } catch {}
      this._end(job, 'done')
    })
    // The page is usually there within a second or two.
    for (let i = 0; i < 80 && job.state === 'waiting' && !readPrompt(job.output).url; i++) await new Promise((r) => setTimeout(r, 100))
    return this._view(agentId)
  }

  async status(agentId) {
    const signedIn = await this.signedIn(agentId, { refresh: false }).catch(() => null)
    const account = signedIn ? ((await this.accountLabel(agentId).catch(() => null)) || null) : null
    return { ...this._view(agentId), supported: canSignIn(agentId), signedIn, account }
  }

  /** The one-time code a sign-in page shows at the end, for commands that ask for it. */
  submit(agentId, code) {
    const job = this.jobs.get(agentId), text = String(code ?? '').trim()
    if (job?.state !== 'waiting' || !FLOWS[agentId]?.paste) fail('登录已经结束，请重新开始')
    if (!text || text.length > 2000 || /\s/.test(text)) fail('登录码不完整，请重新复制')
    job.child.stdin.write(`${text}\n`)
    return this._view(agentId)
  }

  cancel(agentId) {
    const job = this.jobs.get(agentId)
    if (job?.state === 'waiting') this._end(job, 'idle')
    return this._view(agentId)
  }

  _end(job, state, error = null) {
    if (job.state !== 'waiting') return
    Object.assign(job, { state, error })
    clearTimeout(job.timer)
    // The page and code are of no use any more.
    job.output = ''
    if (job.child.exitCode === null) { try { job.child.kill() } catch {} }
  }

  dispose() { for (const id of this.jobs.keys()) this.cancel(id) }
}

const RPC = {
  'agentLogin.start': (s, p) => s.start(p.agentId, { remote: p.remote === true }),
  'agentLogin.status': (s, p) => s.status(p.agentId),
  'agentLogin.submit': (s, p) => s.submit(p.agentId, p.code),
  'agentLogin.cancel': (s, p) => s.cancel(p.agentId),
}
export const LOGIN_METHODS = Object.keys(RPC)
export const loginRpc = (service, method, params = {}) => RPC[method](service, { ...params, agentId: String(params.agentId || '') })
