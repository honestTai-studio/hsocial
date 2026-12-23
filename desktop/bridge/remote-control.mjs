import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { DesktopHost } from './remote-desktop.mjs'

// What a paired phone may do on this computer once "allow remote control" is on
// for that device. Profile import, real-browser connection and anything else
// not listed here stays local. Every call is re-scoped to the project/session
// that owns the resource, so the workbench's own checks still apply.
const ACTIONS = {
  desktop: new Set(['open']),
  terminal: new Set(['list', 'run', 'read', 'input', 'resize', 'take', 'release', 'close']),
  computer: new Set(['status', 'apps', 'windows', 'enable', 'take', 'release', 'extend', 'stop', 'frame', 'click_at', 'scroll', 'key', 'type', 'raise']),
  browser: new Set(['list', 'navigate', 'frame', 'take', 'release', 'close', 'click_at', 'scroll', 'key', 'insert', 'back', 'forward', 'reload', 'switchTab', 'closeTab']),
}
const COMPUTER_INPUT = new Set(['click_at', 'scroll', 'key', 'type', 'raise'])
const BROWSER_VIEW = new Set(['frame', 'take', 'release'])
const MAX_READ_WAIT_MS = 10_000

export const REMOTE_METHODS = ['remote.status', 'remote.terminal', 'remote.computer', 'remote.browser', 'remote.desktop']

const fail = (code, message) => Object.assign(new Error(message), { code })
const pick = (params, keys) => Object.fromEntries(keys.filter((k) => params[k] !== undefined).map((k) => [k, params[k]]))

/** Skip resending a picture the phone already shows. */
function withFrameId(frame, known) {
  if (!frame?.image) return frame
  const frameId = createHash('sha256').update(frame.image).digest('hex').slice(0, 16)
  if (frameId !== known) return { ...frame, frameId }
  const { image: _image, ...rest } = frame
  return { ...rest, frameId, unchanged: true }
}

function frameOptions(params) {
  const maxDim = Number(params.maxDim)
  const quality = Number(params.quality)
  return {
    ...(Number.isFinite(maxDim) ? { maxDim: Math.round(Math.min(Math.max(maxDim, 480), 1920)) } : {}),
    ...(Number.isFinite(quality) ? { quality: Math.round(Math.min(Math.max(quality, 25), 85)) } : {}),
  }
}

export class RemoteControl {
  constructor(tools, options = {}) {
    this.tools = tools
    this.screen = new DesktopHost({ computer: tools.computer, ...options })
  }
  // The window lease a phone started, so revoking that phone also ends it.
  phoneLease = null

  async handle(method, params, { deviceId, check, link }) {
    if (method === 'remote.status') return this.status()
    const kind = method.slice('remote.'.length)
    const action = String(params.action || '')
    if (!ACTIONS[kind]?.has(action)) throw fail('restricted', '手机遥控不支持此操作')
    if (kind === 'desktop') return this.screen.open({ ...link, deviceId, check }, params)
    return this[kind](action, params, { deviceId, check })
  }

  /** Called when a device loses remote access. */
  release(deviceId) {
    this.screen.release(deviceId)
    const own = this.phoneLease
    if (own?.deviceId !== deviceId) return
    this.phoneLease = null
    this.tools.computer.clear((lease) => lease === own.lease)
  }

  _session(id) {
    const s = id && this.tools.host.store.getSession(id)
    return s ? { sessionId: s.id, sessionTitle: String(s.title || '').slice(0, 120), agentId: s.agentId || '' } : {}
  }

  _project(id) {
    const p = id && this.tools.host.workbenchManager?.getProjectSync(id)
    return p ? { projectId: p.id, projectName: p.name } : {}
  }

  // ---------------------------------------------------------------- overview

  async status() {
    const { tools } = this
    const sessions = new Set([
      ...tools.usage.keys(),
      ...[...tools.terminals.sessions.values()].map((r) => r.session),
      ...[...tools.browser.pages.values()].map((p) => p.session),
      tools.computer.lease?.session,
    ])
    const agents = []
    for (const sessionId of sessions) {
      if (!sessionId) continue
      const activity = tools.activity({ sessionId })
      for (const [tool, state] of Object.entries(activity)) {
        if (!state) continue
        const target = tool === 'terminal'
          ? [...tools.terminals.sessions.values()].filter((r) => r.agent && r.session === sessionId)
            .sort((a, b) => Number(b.exitCode === null) - Number(a.exitCode === null))[0]
          : tool === 'browser' ? [...tools.browser.pages.values()].find((p) => p.session === sessionId) : null
        agents.push({ tool, state, ...(target ? { id: target.id } : {}), ...this._session(sessionId) })
      }
    }
    return {
      allowed: true,
      platform: process.platform,
      terminals: this._terminals(),
      computer: this._computer(),
      desktop: { supported: this.screen.supported },
      browsers: await this._browsers(),
      agents,
    }
  }

  // ---------------------------------------------------------------- terminal

  _describeTerminal(rec) {
    return { ...this.tools.terminals.describe(rec), ...this._project(rec.project), ...this._session(rec.session) }
  }

  _terminals() {
    return [...this.tools.terminals.sessions.values()].map((rec) => this._describeTerminal(rec))
  }

  async terminal(action, params, { check }) {
    const { terminals } = this.tools
    if (action === 'list') return { terminals: this._terminals() }
    if (action === 'run') {
      const { id } = await this.tools.call('terminal', { action, projectId: params.projectId || null, ...pick(params, ['cols', 'rows']) })
      return this._describeTerminal(terminals.sessions.get(id))
    }
    const rec = terminals.sessions.get(String(params.id || ''))
    if (!rec) throw fail('not_found', '终端已关闭')
    if (rec.agent && !rec.held && ['input', 'resize', 'close'].includes(action)) {
      throw fail('needs_takeover', '智能体正在使用这个终端，请先接管')
    }
    const call = (extra) => this.tools.call('terminal', { action, id: rec.id, projectId: rec.project, sessionId: rec.session, ...extra })
    if (action !== 'read') {
      const result = await call(pick(params, ['data', 'cols', 'rows']))
      return action === 'close' ? result : this._describeTerminal(rec)
    }
    const { held } = rec
    const cursor = Number(params.cursor) || 0
    const deadline = Date.now() + Math.min(Math.max(Number(params.waitMs) || 0, 0), MAX_READ_WAIT_MS)
    while (Date.now() < deadline && terminals.sessions.get(rec.id) === rec &&
        rec.end === cursor && rec.exitCode === null && rec.held === held) {
      await sleep(50)
      check()
    }
    const result = await call({ cursor })
    // Never split an emoji between two reads: strict JSON decoders reject half of one.
    if (result.more && /[\uD800-\uDBFF]$/.test(result.output)) {
      result.output = result.output.slice(0, -1)
      result.cursor -= 1
    }
    result.output = result.output.toWellFormed()
    return result
  }

  // ---------------------------------------------------------------- window

  _computer() {
    const { supported, active } = this.tools.computer.status()
    if (!active) return { supported, active: null }
    const { session, ...window } = active
    return { supported, active: { ...window, shared: !!session, ...this._session(session) } }
  }

  async computer(action, params, { deviceId, check }) {
    const { computer } = this.tools
    if (action === 'status') return this._computer()
    if (action === 'stop') {
      computer.stop()
      return this._computer()
    }
    if (action === 'apps' || action === 'windows') return this.tools.call('computer', { action, pid: params.pid })
    if (action === 'enable') {
      const inUse = () => computer.lease?.session && !computer.lease.held && params.replace !== true
      if (inUse()) throw fail('needs_takeover', `切换窗口会结束智能体对「${computer.lease.app?.name || '这台电脑'}」的使用`)
      await this.tools.call('computer', { action, standalone: true, ...pick(params, ['pid', 'window', 'title']) })
      this.phoneLease = { deviceId, lease: computer.lease }
      try {
        check()
      } catch (err) {
        this.release(deviceId)
        throw err
      }
      return this._computer()
    }
    const { lease } = computer
    if (!lease) throw fail('not_found', '还没有选择要操作的窗口')
    if (COMPUTER_INPUT.has(action) && lease.session && !lease.held) {
      throw fail('needs_takeover', '智能体正在使用这个窗口，请先接管')
    }
    const call = (extra) => this.tools.call('computer', { action, projectId: lease.project, sessionId: lease.session, ...extra })
    if (action === 'frame') return withFrameId(await call(frameOptions(params)), params.frameId)
    await call(pick(params, ['x', 'y', 'button', 'clicks', 'deltaX', 'deltaY', 'key', 'modifiers', 'text', 'submit']))
    return this._computer()
  }

  // ---------------------------------------------------------------- browser

  async _browsers() {
    return Promise.all([...this.tools.browser.pages.values()].map(async (page) => {
      const tabs = page.busy ? [] : await this.tools.browser._listPageTabs(page).catch(() => [])
      const active = tabs.find((t) => t.active) || tabs[0]
      return {
        id: page.id, mode: page.mode, held: page.held, agentUsed: !!page.agentUsed, tabCount: tabs.length,
        title: active?.title || '', url: active?.url || '',
        ...this._project(page.project), ...this._session(page.session),
      }
    }))
  }

  async browser(action, params) {
    if (action === 'list') return { browsers: await this._browsers() }
    const pages = () => [...this.tools.browser.pages.values()]
    // Without an id, "navigate" opens (or reuses) the phone's own page.
    if (!params.id && action === 'navigate') {
      await this.tools.call('browser', { action, url: params.url })
      const own = pages().find((p) => !p.session && !p.project)
      return { id: own?.id, open: !!own }
    }
    const page = pages().find((p) => p.id === String(params.id || ''))
    if (!page) throw fail('not_found', '网页已关闭')
    if (page.session && !page.held && !BROWSER_VIEW.has(action)) {
      throw fail('needs_takeover', '智能体正在使用这个网页，请先接管')
    }
    const { project: projectId, session: sessionId } = page
    const result = await this.tools.call('browser', {
      action, projectId, sessionId, ...(action === 'frame' ? { quality: frameOptions(params).quality } : {}),
      ...pick(params, ['url', 'x', 'y', 'button', 'clicks', 'delta', 'key', 'text', 'targetId']),
    })
    if (action === 'frame') return { id: page.id, ...withFrameId(result, params.frameId) }
    // Moving to another origin can replace the page, and with it the id.
    return { ...result, id: pages().find((p) => p.project === projectId && p.session === sessionId)?.id }
  }
}
