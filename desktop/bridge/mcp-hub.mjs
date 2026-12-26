// Runs each MCP server once per machine and lets every session use it.
//
// Agents connect to a loopback HTTP endpoint with a token bound to one session.
// The hub keeps the single upstream: a child process or a remote server. Servers
// built into the workbench (Google) answer directly. Questions an upstream asks go
// to the session whose call caused them.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ElicitRequestSchema, ResultSchema } from '@modelcontextprotocol/sdk/types.js'

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const CLIENT_INFO = { name: 'hsocial', version: '1.0.0' }
const MAX_BODY = 40 * 1024 * 1024 // A mail attachment is at most 25 MB before base64.
const START_MS = 45_000
const CALL_MS = 10 * 60_000
const IDLE_MS = 10 * 60_000
const TOOLS_MS = 5 * 60_000
const STATEFUL = /@playwright\/mcp|chrome-devtools-mcp|server-puppeteer|\bmcpbridge\b/
const FORWARDED = new Set([
  'tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'resources/read', 'prompts/list', 'prompts/get', 'completion/complete',
])

const fail = (message, code) => Object.assign(new Error(message), { code })
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true })

/** One child process or remote connection, shared by every session. */
class SharedUpstream {
  #client = null
  #transport = null
  #opening = null
  #idle = null
  #calls = new Map() // call -> session ID

  constructor(spec, { elicit, env, idleMs }) {
    this.spec = spec
    this.elicit = elicit
    this.env = env
    this.idleMs = idleMs
  }

  get connected() {
    return Boolean(this.#client)
  }

  get pid() {
    const p = this.#transport?.pid
    return Number.isInteger(p) && p > 1 ? p : null
  }

  async #open(transport) {
    const client = new Client(CLIENT_INFO, { capabilities: { elicitation: { form: {} } } })
    client.setRequestHandler(ElicitRequestSchema, async ({ params }, { signal }) => {
      // An upstream does not say which call its question belongs to. Never show
      // one session's question in another.
      const sessions = new Set(this.#calls.values())
      if (sessions.size !== 1) return { action: 'decline' }
      return this.elicit([...sessions][0], { server: this.spec.displayName || this.spec.name, params }, signal)
    })
    client.onclose = () => {
      if (this.#client === client) {
        this.#client = null
        this.#transport = null
      }
    }
    try {
      await client.connect(transport, { timeout: START_MS })
      this.#transport = transport
      return client
    } catch (err) {
      await client.close().catch(() => {})
      throw err
    }
  }

  async #start() {
    const { spec } = this
    if (spec.transport === 'http' && spec.url) {
      try {
        return await this.#open(new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: spec.headers || {} } }))
      } catch (err) {
        // A server that wants an account: mcp-remote signs in once for the whole machine.
        if (!spec.command || Object.keys(spec.headers ?? {}).length || !(err?.code === 401 || err?.code === 403)) throw err
      }
    }
    return this.#open(new StdioClientTransport({
      command: spec.command, args: spec.args || [], cwd: spec.cwd, stderr: 'ignore', env: { ...getDefaultEnvironment(), ...this.env(), ...spec.env },
    }))
  }

  async #connect() {
    if (this.#client) return this.#client
    this.#opening ??= this.#start()
      .then((client) => (this.#client = client))
      .finally(() => { this.#opening = null })
    return this.#opening
  }

  async #use(sessionId, run) {
    const call = Symbol('call')
    this.#calls.set(call, sessionId)
    clearTimeout(this.#idle)
    try {
      return await run(await this.#connect())
    } finally {
      this.#calls.delete(call)
      if (!this.#calls.size) {
        this.#idle = setTimeout(() => { if (!this.#calls.size) void this.close() }, this.idleMs)
        this.#idle.unref()
      }
    }
  }

  info(sessionId) {
    return this.#use(sessionId, async (client) => ({
      capabilities: client.getServerCapabilities() ?? {}, serverInfo: client.getServerVersion(), instructions: client.getInstructions(),
    }))
  }

  request(sessionId, method, params, signal) {
    return this.#use(sessionId, (client) => client.request({ method, params }, ResultSchema, { signal, timeout: CALL_MS, maxTotalTimeout: CALL_MS }))
  }

  async close() {
    clearTimeout(this.#idle)
    const client = this.#client
    this.#client = null
    this.#transport = null
    await client?.close().catch(() => {})
  }
}

export class McpHub {
  #server = null
  #starting = null
  #tokens = new Map() // session ID -> token
  #scopes = new Map() // session ID -> Map(server ID -> spec)
  #upstreams = new Map() // key -> upstream
  #tools = new Map() // key -> { at, tools }
  #running = new Map() // `${session}:${server}:${request ID}` -> AbortController

  /**
   * `elicit(sessionId, { server, params }, signal)` shows a question and resolves to an MCP elicitation result.
   * `mode(sessionId)` is the session's current permission. `local` maps a server ID to an object with
   * info(), listTools() and callTool(sessionId, params, signal, { readonly }).
   */
  constructor({ local = {}, elicit = async () => ({ action: 'decline' }), mode = () => 'confirm_writes', env = () => ({}), idleMs = IDLE_MS } = {}) {
    Object.assign(this, { local, elicit, mode, env, idleMs })
    this.disposed = false
  }

  async #listen() {
    if (this.#server) return this.#server.address().port
    this.#starting ??= (async () => {
      const server = http.createServer((req, res) => void this.#serve(req, res).catch(() => res.destroy()))
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      server.unref()
      this.#server = server
      return server.address().port
    })().finally(() => { this.#starting = null })
    return this.#starting
  }

  /** Endpoints for one session. The same session keeps its token; its set of servers is replaced. */
  async connect(sessionId, specs) {
    if (this.disposed) throw fail('服务已关闭', 'DISPOSED')
    const port = await this.#listen()
    let token = this.#tokens.get(sessionId)
    if (!token) this.#tokens.set(sessionId, (token = randomBytes(32).toString('hex')))
    this.#scopes.set(sessionId, new Map(specs.map((s) => [s.id, s])))
    return { token, servers: specs.map((s) => ({ id: s.id, name: s.name, url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(s.id)}` })) }
  }

  release(sessionId) {
    this.#tokens.delete(sessionId)
    this.#scopes.delete(sessionId)
    for (const [key, run] of this.#running) if (key.startsWith(`${sessionId}:`)) run.abort()
    for (const [key, upstream] of this.#upstreams) {
      if (JSON.parse(key)[0] !== sessionId) continue
      this.#upstreams.delete(key)
      this.#tools.delete(key)
      void upstream.close()
    }
  }

  /** Browsers and simulators hold a page or device: two conversations must not steer the same one. */
  #key(spec, sessionId) {
    // Changed settings start a new upstream. The old one closes when idle.
    return JSON.stringify([STATEFUL.test([spec.command, ...(spec.args ?? [])].join(' ')) ? sessionId : null, spec.id, spec.url ?? '', spec.command ?? '', spec.args ?? [], spec.env ?? {}, spec.headers ?? {}, spec.cwd ?? ''])
  }

  #upstream(spec, sessionId) {
    const key = this.#key(spec, sessionId)
    let upstream = this.#upstreams.get(key)
    if (!upstream) {
      upstream = new SharedUpstream(spec, { elicit: this.elicit, env: this.env, idleMs: this.idleMs })
      this.#upstreams.set(key, upstream)
    }
    return upstream
  }

  async #toolList(sessionId, spec, signal) {
    if (this.local[spec.id]) return this.local[spec.id].listTools()
    const key = this.#key(spec, sessionId)
    const held = this.#tools.get(key)
    if (held && Date.now() - held.at < TOOLS_MS) return held.tools
    const tools = []
    let cursor
    do {
      const page = await this.#upstream(spec, sessionId).request(sessionId, 'tools/list', cursor ? { cursor } : {}, signal)
      tools.push(...(page.tools ?? []))
      cursor = page.nextCursor
    } while (cursor && tools.length < 2000)
    this.#tools.set(key, { at: Date.now(), tools })
    return tools
  }

  async #callTool(sessionId, spec, params, signal) {
    if (spec.disabledTools?.includes(params?.name)) return toolError('这个工具已停用。')
    const readonly = this.mode(sessionId) === 'readonly'
    if (this.local[spec.id]) return this.local[spec.id].callTool(sessionId, params, signal, { readonly })
    if (readonly) {
      const tool = (await this.#toolList(sessionId, spec, signal)).find((t) => t.name === params?.name)
      if (tool?.annotations?.readOnlyHint === false || tool?.annotations?.destructiveHint === true) return toolError('当前会话是只读模式，不能执行这个操作。')
    }
    return this.#upstream(spec, sessionId).request(sessionId, 'tools/call', params, signal)
  }

  async #answer(sessionId, spec, { method, params }, signal) {
    if (method === 'initialize') {
      const info = await (this.local[spec.id] ?? this.#upstream(spec, sessionId)).info(sessionId)
      const { tools, resources, prompts, completions } = info.capabilities
      return {
        protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[1],
        // Responses are plain JSON: there is no channel for change notices.
        capabilities: { ...(tools && { tools: {} }), ...(resources && { resources: {} }), ...(prompts && { prompts: {} }), ...(completions && { completions: {} }) },
        serverInfo: info.serverInfo ?? { name: spec.name, version: '1' },
        ...(info.instructions && { instructions: info.instructions }),
      }
    }
    if (method === 'ping') return {}
    if (method === 'tools/list') {
      const tools = await this.#toolList(sessionId, spec, signal)
      return { tools: tools.filter((t) => !spec.disabledTools?.includes(t.name)) }
    }
    if (method === 'tools/call') return this.#callTool(sessionId, spec, params, signal)
    if (FORWARDED.has(method) && !this.local[spec.id]) return this.#upstream(spec, sessionId).request(sessionId, method, params ?? {}, signal)
    throw fail(`Method not found: ${method}`, -32601)
  }

  #session(req) {
    const got = Buffer.from(String(req.headers.authorization || ''))
    for (const [sessionId, token] of this.#tokens) {
      const want = Buffer.from(`Bearer ${token}`)
      if (got.length === want.length && timingSafeEqual(got, want)) return sessionId
    }
    return null
  }

  async #serve(req, res) {
    const end = (status, data) => {
      res.writeHead(status, data === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' })
      res.end(data === undefined ? undefined : JSON.stringify(data))
    }
    // A web page can reach loopback addresses but always sends its origin.
    if (req.headers.origin) return end(403)
    const sessionId = this.#session(req)
    if (!sessionId) return end(401)
    const id = decodeURIComponent(/^\/mcp\/([^/?]+)$/.exec(req.url)?.[1] ?? '')
    const spec = this.#scopes.get(sessionId)?.get(id)
    if (!spec) return end(404)
    if (req.method !== 'POST') return end(405)

    const chunks = []
    let size = 0
    for await (const chunk of req) {
      if ((size += chunk.length) > MAX_BODY) return end(413)
      chunks.push(chunk)
    }
    let message
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return end(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
    if (!message || typeof message.method !== 'string') return end(202)
    const runKey = (requestId) => `${sessionId}:${id}:${JSON.stringify(requestId)}`
    if (message.id === undefined || message.id === null) {
      if (message.method === 'notifications/cancelled') this.#running.get(runKey(message.params?.requestId))?.abort()
      return end(202)
    }

    const run = new AbortController()
    const key = runKey(message.id)
    this.#running.set(key, run)
    res.on('close', () => { if (!res.writableFinished) run.abort() })
    try {
      const result = await this.#answer(sessionId, spec, message, run.signal)
      end(200, { jsonrpc: '2.0', id: message.id, result })
    } catch (err) {
      if (res.destroyed) return
      const text = err?.code === 'ENOENT' ? `没有找到启动命令 ${spec.command}` : String(err?.message || err).slice(0, 500)
      // A failed call is an answer the agent can read. Anything else is a protocol error.
      if (message.method === 'tools/call') return end(200, { jsonrpc: '2.0', id: message.id, result: toolError(text) })
      end(200, { jsonrpc: '2.0', id: message.id, error: { code: Number.isInteger(err?.code) ? err.code : -32603, message: text } })
    } finally {
      if (this.#running.get(key) === run) this.#running.delete(key)
    }
  }

  runtimeStats() {
    const pids = []
    let connected = 0
    for (const u of this.#upstreams.values()) {
      if (u.connected) connected += 1
      if (u.pid) pids.push(u.pid)
    }
    return {
      upstreams: this.#upstreams.size,
      connected,
      pids,
    }
  }

  async dispose() {
    this.disposed = true
    for (const run of this.#running.values()) run.abort()
    this.#tokens.clear()
    this.#scopes.clear()
    this.#server?.close()
    this.#server?.closeAllConnections?.()
    this.#server = null
    await Promise.all([...this.#upstreams.values()].map((u) => u.close()))
    this.#upstreams.clear()
  }
}
