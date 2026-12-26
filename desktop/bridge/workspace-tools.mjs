import { ensureIsolatedAgentWorkspace } from './cli-runner.mjs'
import { WorkspaceTerminals } from './workspace-terminals.mjs'
import { WorkspaceComputer } from './workspace-computer.mjs'
import { WorkspaceBrowser } from './workspace-browser.mjs'
import { WorkspaceSimulator } from './workspace-simulator.mjs'

// An agent drives a tool through short calls; keep "in use" lit between them.
const AGENT_USE_LINGER_MS = 6000
const PASSIVE_ACTIONS = new Set(['list', 'status'])

export class WorkspaceTools {
  // session id -> tool -> { inflight, waiting, at }. Real calls only, never guessed from tool names.
  usage = new Map()
  terminals = new WorkspaceTerminals()
  computer = new WorkspaceComputer()
  simulator = new WorkspaceSimulator()
  closed = false
  constructor(host, reservedPorts, browserOptions) {
    this.host = host
    this.browser = new WorkspaceBrowser(reservedPorts, browserOptions)
  }

  _usage(session, kind) {
    let tools = this.usage.get(session)
    if (!tools) this.usage.set(session, (tools = {}))
    return (tools[kind] ??= { inflight: 0, waiting: 0, at: 0 })
  }

  async call(kind, params, execution = null) {
    if (!execution || PASSIVE_ACTIONS.has(params.action)) return this._call(kind, params, execution)
    const use = this._usage(execution.session.id, kind)
    use.inflight++
    try {
      const result = await this._call(kind, params, execution, use)
      use.at = Date.now()
      return result
    } finally {
      use.inflight--
    }
  }

  /** Which tools this session's agent is using now, and which ones the user took from it. */
  activity({ sessionId } = {}) {
    this.host._assertAuthorized()
    const session = sessionId && this.host.store.getSession(sessionId)
    if (!session) return { browser: null, terminal: null, computer: null }
    const uses = this.usage.get(sessionId) || {}
    const busy = (kind) => {
      const u = uses[kind]
      // Waiting for the user's approval is not operating the tool.
      return !!u && (u.inflight > u.waiting || Date.now() - u.at < AGENT_USE_LINGER_MS)
    }
    const state = (using, taken) => (taken ? 'taken' : using ? 'using' : null)
    const page = this.browser.pages.get(JSON.stringify(['local', session.projectId || null, sessionId]))
    const terminal = this.terminals.agentState(sessionId)
    if (page) this.browser.sync(page, this.host.activeRuns?.get(sessionId) || null)
    const lease = this.computer.leaseFor?.(sessionId) ?? (this.computer.lease?.session === sessionId ? this.computer.lease : null)
    return {
      browser: page ? state(busy('browser'), page.held && page.agentUsed) : null,
      // A running command outranks an older terminal the user is still holding.
      terminal: terminal.running ? 'using' : state(busy('terminal'), terminal.taken),
      computer: lease ? state(busy('computer'), lease.held) : null,
      // A step only the user can do, such as signing in. The window brings the browser up for it.
      ...(page?.ask?.open ? { ask: page.ask.text } : {}),
    }
  }

  async _call(kind, params, execution, use = null) {
    const agent = !!execution
    if (params.host || params.sourceDeviceId || (params.hostId && params.hostId !== 'local')) throw new Error('请在执行设备本机使用工作台工具')
    const session = agent ? execution.session.id : params.sessionId || null
    const current = session && this.host.store.getSession(session)
    const project = agent ? current?.projectId || null : params.projectId || null
    const check = () => {
      this.host._assertAuthorized()
      if (this.closed || (session && (!current || this.host.store.getSession(session) !== current || (current.projectId || null) !== project))) throw new Error('会话或项目已变更')
      if (project && !this.host.workbenchManager.getProjectSync(project)) throw new Error('未找到该项目')
      if (agent) execution.check()
    }
    const permissionMode = agent
      ? this.host._effectiveTurnPermission(current, execution.permissionMode || null)
      : 'full'
    const scope = {
      owner: 'local', project, session, agent, permissionMode, check,
      cwd: async () => {
        if (!project) return ensureIsolatedAgentWorkspace()
        const resolved = await this.host.workbenchManager.resolveProjectDir(project)
        if (!resolved) throw new Error('项目目录不存在')
        return resolved.dir
      },
      isRunning: (id) => Boolean(this.host.activeRuns?.has(id)),
      /** The turn this session is running now, if any. */
      run: () => (session && this.host.activeRuns?.get(session)) || null,
      /** Waiting for the user is not operating the tool. */
      wait: async (fn) => {
        if (use) use.waiting++
        this.computer.unlock?.()
        try { return await fn() } finally { if (use) use.waiting-- }
      },
      approve: async (description, { explicit = false } = {}) => {
        check()
        const decision = await scope.wait(() => this.host._promptUserPermission(current, description, { onceOnly: true, explicitOnly: explicit }))
        check()
        if (!['allow_once', 'allow_always'].includes(decision)) throw new Error('用户拒绝了本次操作')
      },
    }
    check()
    const { action } = params
    if (kind === 'terminal') {
      if (agent && action === 'run') {
        if (typeof params.command !== 'string' || !params.command.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(params.command) || params.command.length > 200) throw new Error('请输入不超过 200 字符的单行命令')
        if (permissionMode !== 'full') await scope.approve(`在本机终端运行（独立于 Agent 沙盒） ${params.command}`)
      }
      return this.terminals.call(scope, action, params)
    }
    if (kind === 'computer') return this.computer.call(scope, action, params)
    if (kind === 'browser') return this.browser.call(scope, action, params)
    if (kind === 'simulator') return this.simulator.call(scope, action, params)
    throw new Error('未知工作台工具')
  }

  clear(matches) {
    for (const [session, tools] of this.usage) {
      const idle = Object.values(tools).every((u) => !u.inflight)
      if (idle && !this.host.store.getSession(session)) this.usage.delete(session)
      // A cancelled turn is no longer using anything.
      else if (matches({ session, held: false })) for (const u of Object.values(tools)) u.at = 0
    }
    this.computer.clear(matches)
    this.terminals.clear(matches)
    this.browser.clear(matches)
  }
  async dispose() {
    this.closed = true
    await (this.computer.dispose ? this.computer.dispose() : this.computer.clear())
    this.terminals.dispose()
    await this.browser.dispose()
    await this.simulator.dispose()
  }
}
