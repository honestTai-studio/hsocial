// All of Google Workspace behind one small MCP server.
//
// Google's nine official servers offer about a hundred tools. Listing them in every
// session would fill the context of agents that cannot load tools on demand, so
// agents see three: find a tool, read, write. Services are looked up on each call,
// which lets a running conversation continue right after the user signs in.
import { GOOGLE_SERVICES } from './google-auth.mjs'

const VERSION = '2026-07-28'
const CLIENT_INFO = { name: 'hsocial', version: '1.0.0' }
const CALL_MS = 5 * 60_000
const TOOLS_MS = 60 * 60_000
const MAX_FOUND = 6

const fail = (message, code) => Object.assign(new Error(message), { code })
/** Always asked, whatever Google decides. Sending mail is asked by Google with a preview. */
const REMOVES = /^(?:delete|trash|remove|apply_sensitive|mark_\w+_spam|batch_clear)/
const MAIL = new Set(['send_message', 'reply', 'forward'])
const text = (value) => ({ content: [{ type: 'text', text: value }] })
const problem = (value) => ({ ...text(value), isError: true })

const callSchema = {
  type: 'object', required: ['tool'],
  properties: {
    tool: { type: 'string', description: 'Full name from find_tools, e.g. "gmail.search_threads".' },
    arguments: { type: 'object', description: 'Arguments that match the inputSchema returned by find_tools.', additionalProperties: true },
  },
}

const TOOLS = [
  {
    name: 'find_tools',
    title: '查找 Google 工具',
    description: `Find tools of the user's Google account and their input schemas. Call this first. Services: ${GOOGLE_SERVICES.map((s) => s.id).join(', ')}. Search with English keywords such as "gmail search", "calendar create event", "sheets append".`,
    inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  { name: 'read', title: '读取 Google 数据', description: 'Run a read-only Google tool found with find_tools.', inputSchema: callSchema, annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: 'write', title: '修改 Google 数据', description: 'Run a Google tool that creates, changes, sends or deletes something. Google asks the user to confirm when needed; if they decline, stop.', inputSchema: callSchema, annotations: { readOnlyHint: false, openWorldHint: true } },
]

const APPROVAL = { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'DENY_ONCE'] } } }

function describe(input) {
  const lines = Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')
  // Never let someone allow a change without knowing that part of it is missing.
  return lines.length > 6000 ? `${lines.slice(0, 6000)}\n…（共 ${lines.length} 字，后面的内容没有显示）` : lines
}

/** Best matches first. A service name counts for all of its tools. */
export function searchTools(tools, query) {
  const words = String(query ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []
  return tools
    .map((t) => {
      const name = t.name.toLowerCase()
      const about = `${t.title ?? ''} ${t.description ?? ''}`.toLowerCase()
      return { t, score: words.reduce((n, w) => n + (name.startsWith(`${w}.`) ? 4 : name.includes(w) ? 3 : about.includes(w) ? 1 : 0), 0) }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_FOUND)
    .map((x) => x.t)
}

export class GoogleMcp {
  #tools = new Map() // service ID -> { at, tools }

  /**
   * `auth` is the shared GoogleAuth. `elicit(sessionId, { server, params }, signal)` asks the user.
   * `needsSignIn(sessionId)` shows a sign-in card where the session can be seen.
   * `outbox(sessionId, mail)` may take a mail over as a card the user can edit and send; it returns false if not.
   * `askFirst(sessionId)` is true when every change needs the user's yes.
   */
  constructor({ auth, elicit = async () => ({ action: 'decline' }), needsSignIn = () => {}, outbox = null, askFirst = () => false, fetchImpl = globalThis.fetch }) {
    Object.assign(this, { auth, elicit, needsSignIn, outbox, askFirst, fetchImpl })
  }

  info() {
    return { capabilities: { tools: {} }, serverInfo: { name: 'google', version: '1.0.0' }, instructions: "Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts and Chat of the user's Google account. Start with find_tools." }
  }

  listTools() {
    return TOOLS
  }

  services() {
    return this.auth.grantedServices()
  }

  async #post(service, method, params, signal) {
    const send = async (force) => this.fetchImpl(service.url, {
      method: 'POST', redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(CALL_MS), ...(signal ? [signal] : [])]),
      headers: {
        authorization: `Bearer ${await this.auth.accessToken({ force })}`,
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': VERSION,
            'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
          },
        },
      }),
    })
    let res = await send(false)
    if (res.status === 401) res = await send(true)
    const body = await res.text()
    const events = body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).reverse()
    let data = null
    for (const part of events.length ? events : [body]) {
      try { data = JSON.parse(part) } catch { continue }
      if (data?.result || data?.error) break
    }
    if (data?.error) throw fail(`${service.name}：${String(data.error.message || '返回了错误').slice(0, 500)}`, 'UPSTREAM')
    if (!data?.result) throw fail(`${service.name} 暂时不可用（${res.status}）`, 'UPSTREAM')
    return data.result
  }

  async #serviceTools(service, signal) {
    const held = this.#tools.get(service.id)
    if (held && Date.now() - held.at < TOOLS_MS) return held.tools
    const tools = []
    let cursor
    do {
      const page = await this.#post(service, 'tools/list', cursor ? { cursor } : {}, signal)
      tools.push(...(page.tools ?? []).map((t) => ({ ...t, name: `${service.id}.${t.name}` })))
      cursor = page.nextCursor
    } while (cursor && tools.length < 500)
    this.#tools.set(service.id, { at: Date.now(), tools })
    return tools
  }

  async #find(query, signal) {
    const services = this.services()
    const lists = await Promise.allSettled(services.map((s) => this.#serviceTools(s, signal)))
    const tools = lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []))
    if (!tools.length) throw lists.find((l) => l.status === 'rejected')?.reason ?? fail('没有可用的 Google 服务', 'UPSTREAM')
    const found = searchTools(tools, query)
    if (!found.length) return text(`No match. Available tools:\n${tools.map((t) => t.name).join('\n')}`)
    return text(JSON.stringify(found.map(({ name, description, inputSchema, annotations }) => ({
      name, use: annotations?.readOnlyHint === true ? 'read' : 'write', description, inputSchema,
    }))))
  }

  /** Ask, then repeat the identical call with the answer. */
  async #run(sessionId, service, name, args, signal, approved) {
    const params = { name, arguments: args }
    let result = await this.#post(service, 'tools/call', params, signal)
    for (let round = 0; result.resultType === 'input_required' && round < 3; round++) {
      const inputResponses = {}
      for (const [key, ask] of Object.entries(result.inputRequests ?? {})) {
        const choices = ask.params?.requestedSchema?.properties?.approval_choice?.enum
        inputResponses[key] = approved && choices?.includes('ALLOW_ONCE')
          ? { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } }
          : await this.elicit(sessionId, { server: service.name, params: ask.params ?? {} }, signal)
      }
      result = await this.#post(service, 'tools/call', { ...params, requestState: result.requestState, inputResponses }, signal)
    }
    if (result.resultType === 'input_required') return problem('操作没有得到确认，未执行。')
    const { resultType: _r, _meta, ...rest } = result
    return rest
  }

  /** What will be sent and to whom. Null when that cannot be shown: Google then asks with its own preview. */
  async #mail(service, tool, input, signal) {
    const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String)
    const body = String(input.body ?? input.forwardText ?? '') || String(input.htmlBody ?? '').replace(/<(?:br|\/p|\/div)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '').trim()
    if (!body && tool !== 'forward') return null
    let [to, cc, subject] = [list(input.to), list(input.cc), String(input.subject ?? '')]
    if (input.draftId) return null
    if (tool !== 'send_message') {
      const original = await this.#run(null, service, 'get_message', { messageId: input.messageId, messageFormat: 'MINIMAL' }, signal, false)
        .then((r) => r.structuredContent ?? JSON.parse(r.content[0].text)).catch(() => null)
      if (!original?.sender) return null
      subject = `${tool === 'reply' ? '回复' : '转发'}：${original.subject ?? ''}`
      if (tool === 'reply') {
        if (input.replyAll) cc = [...new Set([...list(original.toRecipients), ...list(original.ccRecipients), ...cc])]
        to = [original.sender, ...to]
      }
    }
    if (!to.length && !cc.length) return null
    return { tool, input, to, cc, bcc: list(input.bcc), subject, body }
  }

  #service(id) {
    const service = this.services().find((s) => s.id === id)
    if (!service) throw fail(`没有开启这个 Google 服务：${String(id).slice(0, 40)}`, 'USAGE')
    return service
  }

  async callTool(sessionId, { name, arguments: args = {} } = {}, signal, { readonly = false } = {}) {
    if (!this.auth.offered) return problem('Google sign-in is not set up in this version of hsocial. Tell the user, then stop.')
    if (!this.auth.status().connected) {
      this.needsSignIn(sessionId)
      return problem('The user is not signed in to Google. A sign-in card is now shown to them. Tell them in one short sentence to sign in, then stop. You will be asked to continue after they sign in.')
    }
    if (name === 'find_tools') return this.#find(args.query, signal)
    if (name !== 'read' && name !== 'write') return problem(`Unknown tool: ${String(name).slice(0, 80)}`)
    const [id, tool] = String(args.tool ?? '').split(/\.(.*)/s)
    if (!id || !tool) return problem('Use the full tool name returned by find_tools, e.g. "gmail.search_threads".')
    const service = this.#service(id)
    const known = (await this.#serviceTools(service, signal)).find((t) => t.name === `${id}.${tool}`)
    if (!known) return problem(`Unknown tool: ${id}.${tool.slice(0, 80)}. Search again with find_tools.`)
    const reads = known.annotations?.readOnlyHint === true
    // The agent's own approval saw "read". Never let that cover a change.
    if (name === 'read' && !reads) return problem(`${known.name} changes data. Use the write tool.`)
    if (readonly && !reads) return problem('当前会话是只读模式，不能执行这个操作。')
    const input = args.arguments ?? {}
    if (id === 'gmail' && MAIL.has(tool) && this.outbox && !input.attachments?.length) {
      const mail = await this.#mail(service, tool, input, signal)
      if (mail && await this.outbox(sessionId, mail)) {
        return text('The mail is NOT sent yet. The user now sees it as a card and can edit, send or discard it. Do not send it again and do not repeat its text; just say it is ready.')
      }
    }
    let approved = false
    if (!reads && (REMOVES.test(tool) || (!MAIL.has(tool) && this.askFirst(sessionId)))) {
      const answer = await this.elicit(sessionId, { server: service.name, params: { mode: 'form', message: `${known.title || tool}\n\n${describe(input)}`, requestedSchema: APPROVAL } }, signal)
      if (answer?.action !== 'accept' || answer.content?.approval_choice !== 'ALLOW_ONCE') return problem('The user did not allow this. Stop and ask what they want instead.')
      approved = true
    }
    return this.#run(sessionId, service, tool, input, signal, approved)
  }

  /** A call the workbench makes itself, after the user agreed to exactly this action. */
  async callApproved(serviceId, tool, args, { signal } = {}) {
    if (!this.auth.status().connected) throw fail('请先登录 Google', 'GOOGLE_SIGN_IN')
    const result = await this.#run(null, this.#service(serviceId), tool, args, signal, true)
    if (result.isError) {
      throw fail((result.content ?? []).map((c) => c.text ?? '').join(' ').trim().slice(0, 300) || '操作没有完成', 'UPSTREAM')
    }
    return result
  }
}
