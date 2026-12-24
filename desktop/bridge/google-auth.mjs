// One Google sign-in for the whole machine. Every assistant and agent uses the
// same grant through the shared MCP connections, so nobody signs in twice.
//
// Desktop sign-in follows Google's installed-app flow: system browser, loopback
// redirect, PKCE. Tokens stay in a 0600 file and never leave through status(),
// logs or errors.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { join } from 'node:path'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { ensureSecurePrivateDir, readPrivateJsonStrict } from './mobile-link.mjs'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const PROFILE_URL = 'https://openidconnect.googleapis.com/v1/userinfo'
const SIGN_IN_MS = 10 * 60_000
const REQUEST_MS = 20_000
/** Renew a little early so a tool call never starts with a token about to expire. */
const EARLY_MS = 2 * 60_000

const scope = (name) => `https://www.googleapis.com/auth/${name}`

/** The generally available Google Workspace MCP servers. `scopes` must all be granted for a server to be offered. */
export const GOOGLE_SERVICES = [
  { id: 'gmail', name: 'Gmail', description: '读邮件、写回信，发送前问你', url: 'https://gmailmcp.googleapis.com/mcp/v1', scopes: ['gmail.modify'] },
  { id: 'calendar', name: 'Google 日历', description: '看日程、约时间', url: 'https://calendarmcp.googleapis.com/mcp/v1', scopes: ['calendar.calendarlist.readonly', 'calendar.events.freebusy', 'calendar.events'] },
  { id: 'drive', name: 'Google 云端硬盘', description: '找文件、读内容、整理文件', url: 'https://drivemcp.googleapis.com/mcp/v1', scopes: ['drive.readonly', 'drive.file'] },
  { id: 'docs', name: 'Google 文档', description: '阅读和编辑文档', url: 'https://docsmcp.googleapis.com/mcp/v1', scopes: ['drive.readonly', 'drive.file', 'documents'] },
  { id: 'sheets', name: 'Google 表格', description: '读取和填写表格', url: 'https://sheetsmcp.googleapis.com/mcp/v1', scopes: ['drive.readonly', 'drive.file', 'spreadsheets'] },
  { id: 'slides', name: 'Google 幻灯片', description: '阅读和修改演示文稿', url: 'https://slidesmcp.googleapis.com/mcp/v1', scopes: ['drive.readonly', 'drive.file', 'presentations'] },
  { id: 'tasks', name: 'Google Tasks', description: '管理待办事项', url: 'https://tasksmcp.googleapis.com/mcp/v1', scopes: ['tasks'] },
  { id: 'people', name: 'Google 通讯录', description: '查找联系人', url: 'https://people.googleapis.com/mcp/v1', scopes: ['contacts.readonly', 'directory.readonly', 'userinfo.profile'] },
  {
    id: 'chat', name: 'Google Chat', description: '查看和发送聊天消息', url: 'https://chatmcp.googleapis.com/mcp/v1',
    scopes: ['chat.spaces.readonly', 'chat.memberships.readonly', 'chat.messages.readonly', 'chat.messages.create', 'chat.users.readstate'],
  },
].map((s) => ({ ...s, scopes: s.scopes.map(scope) }))

export const GOOGLE_SCOPES = ['openid', 'email', ...new Set(GOOGLE_SERVICES.flatMap((s) => s.scopes))]

const fail = (message, code) => Object.assign(new Error(message), { code })
const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))]
  return x.length === y.length && timingSafeEqual(x, y)
}
const b64u = (buf) => Buffer.from(buf).toString('base64url')

function validClient(raw) {
  const c = raw?.installed ?? raw
  const id = String(c?.client_id ?? c?.clientId ?? '').trim()
  const secret = String(c?.client_secret ?? c?.clientSecret ?? '').trim()
  return /^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(id) ? { id, secret: secret.slice(0, 200) } : null
}

const page = (title, text) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{font:16px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;display:grid;place-content:center;min-height:100vh;margin:0;text-align:center;color-scheme:light dark}h1{font-size:22px;margin:0 0 4px}p{margin:0;opacity:.7}</style><h1>${title}</h1><p>${text}</p></html>`

export class GoogleAuth {
  #tokens = null
  #refreshing = null
  #flow = null
  #client = null
  #receiver = null

  constructor({ homeDir, client = null, borrowsClient = false, fetchImpl = globalThis.fetch, onChange = () => {}, now = Date.now } = {}) {
    this.dir = homeDir
    this.builtInClient = validClient(client)
    this.borrowsClient = borrowsClient
    this.fetchImpl = fetchImpl
    this.onChange = onChange
    this.now = now
    this.disposed = false
  }

  get files() {
    return { lock: join(this.dir, '.google.lock'), tokens: join(this.dir, 'tokens.json'), client: join(this.dir, 'client.json') }
  }

  async init() {
    await ensureSecurePrivateDir(this.dir)
    // A client file the user placed here wins over the one shipped with the app.
    this.#client = validClient(await readPrivateJsonStrict(this.files.client).catch(() => null)) ?? this.builtInClient
    const saved = await readPrivateJsonStrict(this.files.tokens).catch(() => null)
    if (typeof saved?.refreshToken === 'string' && saved.refreshToken) this.#tokens = saved
    return this.status()
  }

  /** Agents may use Google here: this computer can sign in, or a paired one signs in for it (a server). */
  get offered() {
    return Boolean(this.#client || this.#tokens || this.borrowsClient)
  }

  /** Safe to show and to send to paired devices. */
  status() {
    const granted = new Set(this.#tokens?.scopes ?? [])
    return {
      available: Boolean(this.#client),
      connected: Boolean(this.#tokens && !this.#tokens.expired),
      expired: Boolean(this.#tokens?.expired),
      signingIn: Boolean(this.#flow),
      email: this.#tokens?.email ?? null,
      services: GOOGLE_SERVICES.map(({ id, name, description, scopes }) => ({
        id, name, description, granted: Boolean(this.#tokens && !this.#tokens.expired) && scopes.every((s) => granted.has(s)),
      })),
    }
  }

  grantedServices() {
    const ids = new Set(this.status().services.filter((s) => s.granted).map((s) => s.id))
    return GOOGLE_SERVICES.filter((s) => ids.has(s.id))
  }

  /**
   * First half of a sign-in. The browser may run on another computer: it sends the
   * one-time code back to finish(), and the tokens never leave this machine.
   * That computer also sends its client, for a server that was installed without one.
   */
  async begin({ redirectUri, client } = {}) {
    if (this.disposed) throw fail('服务已关闭', 'DISPOSED')
    const using = this.#client ?? validClient(client)
    if (!using) throw fail('这个版本还没有配置 Google 登录', 'GOOGLE_NOT_CONFIGURED')
    if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(String(redirectUri))) throw fail('无效的登录返回地址', 'USAGE')
    this.cancelSignIn()
    const flow = { client: using, redirectUri, state: b64u(randomBytes(24)), verifier: b64u(randomBytes(48)) }
    flow.timer = setTimeout(() => { if (this.#flow === flow) this.cancelSignIn() }, SIGN_IN_MS)
    flow.timer.unref()
    this.#flow = flow
    this.#changed()
    const params = new URLSearchParams({
      client_id: flow.client.id, redirect_uri: redirectUri, response_type: 'code', scope: GOOGLE_SCOPES.join(' '),
      code_challenge: b64u(createHash('sha256').update(flow.verifier).digest()), code_challenge_method: 'S256', state: flow.state,
      access_type: 'offline', prompt: 'consent',
    })
    return { url: `${AUTH_URL}?${params}` }
  }

  async finish({ state, code } = {}) {
    const flow = this.#flow
    // Any page can call the return address. Without our state it changes nothing.
    if (!flow || !same(state, flow.state)) throw fail('登录已失效，请重新点登录', 'GOOGLE_STATE')
    this.#endFlow()
    try {
      if (code) await this.#exchange(flow.client, String(code), flow.verifier, flow.redirectUri)
    } finally { this.#changed() }
    return this.status()
  }

  /** Returns the page to open in the system browser. A second click starts over. */
  async signIn(target = this) {
    this.#receiver?.close()
    const receiver = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const answer = (status, title, text) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' })
        res.end(page(title, text))
      }
      if (req.method !== 'GET' || url.pathname !== '/') return answer(404, '页面不存在', '')
      const code = url.searchParams.get('code')
      Promise.resolve(target.finish({ state: url.searchParams.get('state') ?? '', code }))
        .then(() => {
          receiver.close()
          return code ? answer(200, '已登录', '可以关闭这个页面，回到 hsocial。') : answer(200, '没有登录', '可以关闭这个页面。')
        })
        .catch((err) => answer(err.code === 'GOOGLE_STATE' ? 400 : 200, '登录没有完成', err.code?.startsWith?.('GOOGLE') ? err.message : '请回到 hsocial 重试。'))
    })
    this.#receiver = receiver
    try {
      await new Promise((resolve, reject) => {
        receiver.once('error', reject)
        receiver.listen(0, '127.0.0.1', resolve)
      })
      receiver.unref()
      setTimeout(() => receiver.close(), SIGN_IN_MS).unref()
      return await target.begin({
        redirectUri: `http://127.0.0.1:${receiver.address().port}`,
        ...(target !== this && this.#client && { client: { client_id: this.#client.id, client_secret: this.#client.secret } }),
      })
    } catch (err) {
      receiver.close()
      throw err
    }
  }

  cancelSignIn() {
    if (!this.#flow) return
    this.#endFlow()
    this.#changed()
  }

  #endFlow() {
    clearTimeout(this.#flow?.timer)
    this.#flow = null
  }

  async #post(url, body) {
    let res
    try {
      res = await this.fetchImpl(url, { method: 'POST', body: new URLSearchParams(body), redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS) })
    } catch { throw fail('连不上 Google，请检查网络或代理', 'GOOGLE_NETWORK') }
    const data = await res.json().catch(() => ({}))
    // Google's error text can repeat request values. Only the fixed code is used.
    if (!res.ok) throw Object.assign(fail('Google 没有接受这次登录', 'GOOGLE_AUTH'), { reason: String(data?.error ?? '').slice(0, 60), status: res.status })
    return data
  }

  async #exchange(client, code, verifier, redirectUri) {
    const data = await this.#post(TOKEN_URL, {
      client_id: client.id, ...(client.secret && { client_secret: client.secret }), code, code_verifier: verifier,
      grant_type: 'authorization_code', redirect_uri: redirectUri,
    })
    if (!data.access_token || !data.refresh_token) throw fail('Google 没有返回长期授权，请重试', 'GOOGLE_AUTH')
    const profile = await this.fetchImpl(PROFILE_URL, { headers: { authorization: `Bearer ${data.access_token}` }, redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null)
    await this.#save({
      refreshToken: data.refresh_token, accessToken: data.access_token, expiresAt: this.now() + Number(data.expires_in || 3600) * 1000,
      scopes: String(data.scope ?? '').split(' ').filter(Boolean), email: typeof profile?.email === 'string' ? profile.email.slice(0, 200) : null,
      clientId: client.id, ...(client !== this.#client && { client }),
    })
  }

  async #save(tokens) {
    await withFileTransaction(this.files.lock, () => writeFileAtomic(this.files.tokens, `${JSON.stringify(tokens ?? {}, null, 2)}\n`))
    this.#tokens = tokens
  }

  /** A usable access token, renewed when needed. Callers share one renewal. */
  async accessToken({ force = false } = {}) {
    const held = this.#tokens
    if (!held || held.expired) throw fail('请先登录 Google', 'GOOGLE_SIGN_IN')
    if (!force && held.accessToken && held.expiresAt - EARLY_MS > this.now()) return held.accessToken
    this.#refreshing ??= this.#refresh(held).finally(() => { this.#refreshing = null })
    return this.#refreshing
  }

  async #refresh(held) {
    const client = this.#client?.id === held.clientId ? this.#client : validClient(held.client?.id && { clientId: held.client.id, clientSecret: held.client.secret })
    if (!client || client.id !== held.clientId) throw fail('请重新登录 Google', 'GOOGLE_SIGN_IN')
    try {
      const data = await this.#post(TOKEN_URL, {
        client_id: client.id, ...(client.secret && { client_secret: client.secret }), refresh_token: held.refreshToken, grant_type: 'refresh_token',
      })
      if (!data.access_token) throw fail('Google 没有返回授权', 'GOOGLE_AUTH')
      // Signed out or signed in again while waiting: this answer is for the old account.
      if (this.#tokens !== held) throw fail('Google 账号已变更，请重试', 'GOOGLE_SIGN_IN')
      await this.#save({
        ...held, accessToken: data.access_token, expiresAt: this.now() + Number(data.expires_in || 3600) * 1000,
        ...(data.refresh_token && { refreshToken: data.refresh_token }), ...(data.scope && { scopes: data.scope.split(' ').filter(Boolean) }),
      })
      return data.access_token
    } catch (err) {
      if (err.reason === 'invalid_grant' && this.#tokens === held) {
        await this.#save({ ...held, accessToken: null, expired: true })
        this.#changed()
        throw fail('Google 登录已过期，请重新登录', 'GOOGLE_SIGN_IN')
      }
      throw err
    }
  }

  async signOut() {
    this.cancelSignIn()
    const token = this.#tokens?.refreshToken
    await this.#save(null)
    this.#changed()
    // The local copy is gone either way. Telling Google can fail offline.
    if (token) await this.#post(REVOKE_URL, { token }).catch(() => {})
    return this.status()
  }

  #changed() {
    if (this.disposed) return
    try { this.onChange(this.status()) } catch {}
  }

  dispose() {
    this.disposed = true
    this.#endFlow()
    this.#receiver?.close()
  }
}
