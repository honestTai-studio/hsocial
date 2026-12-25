import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'

// App-server's display values may be an array of localized rows. Only take
// known target fields from the structured arguments, never the arbitrary text.
export function mcpApprovalLabel({ server, tool, args }) {
  const fields = Object.entries(args ?? {})
    .filter(([key, value]) => /^(?:platform|account|account_id|action|target|host|name|title|project_id|resource|path)$/i.test(key) &&
      ['string', 'number'].includes(typeof value))
    .map(([key, value]) => `${key}=${String(value).slice(0, 60)}`)
  return [`MCP · ${server} / ${tool}`, ...fields].join(' · ')
}

// Keep the native CLI as the owner of model configuration, sandbox and history.
// One stdio connection belongs to exactly one workbench turn. Never replay a
// failed turn through another transport: it may already have edited the project.
export function runCodexServer(child, {
  cwd, threadId, model, effort, serviceTier = null, sandbox, prompt, onEvent, approve, askUserInput, abortCallbacks, onSteerable,
}) {
  return new Promise((resolve, reject) => {
    let finished = false
    let turnId = null
    let stage = 'initialize'
    let retries = 0
    let lastError = ''
    const messages = new Map()
    const pending = new Map()
    const edits = new Map()
    const beforeTurn = []
    /** request id -> resolve, for messages sent into the running turn */
    const steers = new Map()
    let steerId = 100
    const startup = setTimeout(() => finish(new Error('Codex startup timeout')), 45_000)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const send = (data) => {
      if (!finished && child.stdin.writable) child.stdin.write(JSON.stringify(data) + '\n')
    }
    const request = (id, method, params) => {
      stage = id
      send({ id, method, params })
    }
    function finish(error) {
      if (finished) return
      finished = true
      clearTimeout(startup)
      for (const controller of pending.values()) controller.abort()
      pending.clear()
      // An accepted message is answered before the turn ends, so an unanswered one never got in.
      for (const done of steers.values()) done(error ? 'error' : 'deferred')
      steers.clear()
      lines.close()
      child.stdin.end()
      const alive = () => child.exitCode === null && !child.signalCode
      const reap = setTimeout(() => {
        if (!alive()) return
        child.kill('SIGTERM')
        setTimeout(() => { if (alive()) child.kill('SIGKILL') }, 2_000).unref()
      }, 900)
      reap.unref()
      if (error) reject(error)
      else resolve()
    }
    abortCallbacks.push(() => {
      if (threadId && turnId) send({ id: 4, method: 'turn/interrupt', params: { threadId, turnId } })
      finish()
    })
    child.stdin.on('error', finish)
    child.stderr.resume()
    child.on('error', finish)
    const disconnected = () => finish(new Error(lastError || 'Codex disconnected'))
    child.on('close', disconnected)
    lines.on('error', finish)
    lines.on('close', disconnected)

    async function handleApproval(id, method, p) {
      const mcp = method === 'mcpServer/elicitation/request'
      const command = method === 'item/commandExecution/requestApproval'
      const file = method === 'item/fileChange/requestApproval'
      if (method === 'item/permissions/requestApproval') return send({ id, result: { permissions: {} } })
      if (method === 'item/tool/requestUserInput') {
        if (typeof askUserInput !== 'function' || !Array.isArray(p?.questions) || p.questions.length === 0) {
          return send({ id, result: { answers: {} } })
        }
        if (pending.has(id)) return
        const controller = new AbortController()
        pending.set(id, controller)
        const matches = () => !finished && !controller.signal.aborted && turnId &&
          p.threadId === threadId && p.turnId === turnId
        let answers = {}
        try {
          if (matches()) {
            const res = await askUserInput(p, controller.signal)
            if (res && typeof res === 'object' && !Array.isArray(res)) answers = res
          }
        } catch {
          answers = {}
        } finally {
          pending.delete(id)
        }
        if (controller.signal.aborted) return
        return send({ id, result: { answers: matches() ? answers : {} } })
      }
      if (!mcp && !command && !file) return send({ id, error: { code: -32601, message: 'Unsupported request' } })
      if (pending.has(id)) return
      const controller = new AbortController()
      pending.set(id, controller)
      const matches = () => !finished && !controller.signal.aborted && turnId &&
        p.threadId === threadId && p.turnId === turnId
      let allow = false
      try {
        let action
        if (mcp && p.mode === 'form' && p._meta?.codex_approval_kind === 'mcp_tool_call' &&
            p.requestedSchema?.type === 'object' && !Object.keys(p.requestedSchema.properties || {}).length &&
            !p.requestedSchema.required?.length &&
            typeof p.serverName === 'string' && /^[\w.-]{1,128}$/.test(p.serverName) &&
            typeof p._meta.tool_name === 'string' && /^[\w.-]{1,128}$/.test(p._meta.tool_name)) {
          action = { server: p.serverName, tool: p._meta.tool_name, args: p._meta.tool_params ?? p._meta.tool_params_display }
        } else if (command && (!p.kind || p.kind === 'command') && typeof p.command === 'string' && p.command) {
          action = { command: p.command, cwd: p.cwd, host: p.networkApprovalContext?.host }
        } else if (file && !p.grantRoot && edits.get(p.itemId)?.length) {
          action = { files: edits.get(p.itemId) }
        }
        if (action && sandbox !== 'read-only' && matches()) allow = await approve(action, controller.signal)
      } catch {
        allow = false
      } finally {
        pending.delete(id)
      }
      if (controller.signal.aborted) return
      const accepted = Boolean(allow && matches())
      const decision = accepted ? 'accept' : 'decline'
      send({ id, result: mcp ? { action: decision, content: accepted ? {} : null } : { decision } })
    }

    /** Adds a message to the running turn: 'accepted', 'deferred' (too late, or an older Codex) or 'error'. */
    const steer = (text) => {
      if (finished || stage !== 'running') return Promise.resolve('deferred')
      const id = ++steerId
      return new Promise((done) => {
        steers.set(id, done)
        send({ id, method: 'turn/steer', params: { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] } })
      })
    }

    function handleResponse(id, result, error) {
      const steered = steers.get(id)
      if (steered) {
        steers.delete(id)
        return steered(error ? 'deferred' : 'accepted')
      }
      if (id !== stage) return
      if (error) return finish(new Error(String(error.message || 'Codex request failed')))
      if (id === 1) {
        send({ method: 'initialized', params: {} })
        request(2, threadId ? 'thread/resume' : 'thread/start', {
          ...(threadId ? { threadId, excludeTurns: true } : {}),
          cwd, sandbox, ...(model ? { model } : {}),
          ...(serviceTier ? { serviceTier } : {}),
          approvalPolicy: sandbox === 'danger-full-access' ? 'never' : 'on-request',
          approvalsReviewer: 'user',
        })
      } else if (id === 2) {
        const expectedMode = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
        if (typeof result?.thread?.id !== 'string' || !result.thread.id || (threadId && result.thread.id !== threadId) ||
            realpathSync(result.cwd) !== realpathSync(cwd) || result.sandbox?.type !== expectedMode[sandbox] ||
            (sandbox !== 'danger-full-access' && (result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user'))) {
          return finish(new Error('Codex workspace or permission denied'))
        }
        threadId = result.thread.id
        onEvent({ type: 'thread.started', thread_id: threadId })
        if (typeof result?.serviceTier === 'string') {
          onEvent({ type: 'service.tier', serviceTier: result.serviceTier })
        }
        request(3, 'turn/start', {
          threadId,
          ...(effort ? { effort } : {}),
          ...(serviceTier ? { serviceTier } : {}),
          input: [{ type: 'text', text: prompt }],
        })
      } else if (id === 3) {
        if (typeof result?.turn?.id !== 'string' || !result.turn.id) return finish(new Error('Missing Codex turn'))
        turnId = result.turn.id
        stage = 'running'
        clearTimeout(startup)
        onSteerable?.(steer)
        for (const message of beforeTurn.splice(0)) handleMessage(message)
      }
    }

    function handleMessage({ id, method, params: p = {}, result, error }) {
      if (finished) return
      // A fast tool may start before the RPC response. Wait for its owner to be
      // confirmed by turn/start, never infer the turn from an incoming request.
      if (stage === 3 && method && p?.threadId === threadId) {
        if (beforeTurn.length >= 256) return finish(new Error('Codex turn startup overflow'))
        beforeTurn.push({ id, method, params: p })
        return
      }
      if (id != null && method) return void handleApproval(id, method, p ?? {}).catch(finish)
      if (id != null) return handleResponse(id, result, error)
      if (!threadId || p.threadId !== threadId) return
      if (method === 'serverRequest/resolved') return pending.get(p.requestId)?.abort()
      if (!turnId || (method === 'turn/completed' ? p.turn?.id : p.turnId) !== turnId) return
      if (method === 'turn/completed' && p.turn?.id === turnId) {
        if (p.turn.status !== 'completed') return finish(new Error(p.turn.error?.message || lastError || 'Codex turn failed'))
        onEvent({ type: 'turn.completed' })
        finish()
      } else if (method === 'error') {
        lastError = p.error?.message || 'Codex error'
        if (p.willRetry) onEvent({ type: 'error', message: `Reconnecting... ${++retries}/?`, attempt: retries })
      } else if (method === 'thread/tokenUsage/updated') {
        onEvent({ type: 'token.usage', params: p })
      } else if (method === 'turn/plan/updated') {
        onEvent({ type: 'plan.updated', params: p })
      } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        if (!p.itemId || typeof p.delta !== 'string') return
        const key = `r:${p.itemId}`
        const text = (messages.get(key) || '') + p.delta
        messages.set(key, text)
        onEvent({ type: 'item.updated', item: { id: p.itemId, type: 'reasoning', text } })
      } else if (method === 'item/agentMessage/delta') {
        if (!p.itemId || typeof p.delta !== 'string') return
        const text = (messages.get(p.itemId) || '') + p.delta
        messages.set(p.itemId, text)
        onEvent({ type: 'item.updated', item: { id: p.itemId, type: 'agent_message', text } })
      } else if (method === 'item/commandExecution/outputDelta') {
        if (!p.itemId || typeof p.delta !== 'string') return
        const key = `cmd:${p.itemId}`
        const text = ((messages.get(key) || '') + p.delta).slice(-65536)
        messages.set(key, text)
        onEvent({ type: 'item.updated', item: { id: p.itemId, type: 'command_execution', aggregated_output: text } })
      } else if (method === 'item/started' || method === 'item/completed') {
        const it = p.item
        if (!it?.id) return
        const item = { id: it.id, status: it.status }
        if (it.type === 'agentMessage') {
          item.type = 'agent_message'
          item.text = it.text || messages.get(it.id)
          if (method === 'item/completed') messages.delete(it.id)
        } else if (it.type === 'reasoning') {
          item.type = 'reasoning'
          item.text = it.summary?.join('\n') || messages.get(`r:${it.id}`)
          if (method === 'item/completed') messages.delete(`r:${it.id}`)
        } else if (it.type === 'commandExecution') {
          const streamed = messages.get(`cmd:${it.id}`)
          if (method === 'item/completed') messages.delete(`cmd:${it.id}`)
          Object.assign(item, {
            type: 'command_execution',
            command: it.command,
            aggregated_output: it.aggregatedOutput ?? streamed,
            exit_code: it.exitCode,
          })
        } else if (it.type === 'fileChange') {
          item.type = 'file_change'
          item.changes = it.changes
          if (it.status === 'declined') item.status = 'failed'
          if (method === 'item/started') edits.set(it.id, it.changes?.map((c) => c.path))
          else edits.delete(it.id)
        } else if (it.type === 'mcpToolCall') {
          Object.assign(item, { type: 'mcp_tool_call', server: it.server, tool: it.tool, error: it.error || it.status === 'failed' })
        } else return
        onEvent({ type: method === 'item/completed' ? 'item.completed' : 'item.started', item })
      }
    }
    lines.on('line', (line) => {
      try { handleMessage(JSON.parse(line)) } catch (error) { finish(error) }
    })
    request(1, 'initialize', { clientInfo: { name: 'hsocial-desktop', title: 'hsocial', version: '0.5.0' } })
  })
}
