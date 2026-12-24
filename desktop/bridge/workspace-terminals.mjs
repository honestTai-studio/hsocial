import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { redact } from '../../dist/core/log.js'
import { buildAgentEnv } from './cli-runner.mjs'

// node-pty ships no Linux binaries, so servers carry the prebuilt edition of the same library.
const loadPty = async () => (await import('node-pty').catch(() => import('@lydell/node-pty')).catch(() => { throw new Error('这台设备缺少终端组件，请更新 hsocial') })).default

const bufferLimit = 512 * 1024
const dimension = (n, fallback) => Number.isInteger(n) && n >= 2 && n <= 600 ? n : fallback

// PTY data stays in memory and is pulled by cursor. Never broadcast command
// output to connected phones or other workspaces on the general event channel.
export class WorkspaceTerminals {
  sessions = new Map()
  closed = false

  describe(record) {
    const { id, name, exitCode, agent, held } = record
    return { id, name, exitCode, agent, held }
  }

  visible(scope, record) {
    if (record.project !== scope.project || record.owner !== scope.owner) return false
    if (scope.agent) return record.agent && !record.held && record.session === scope.session
    return !record.agent || record.session === scope.session
  }

  async call(scope, action, params = {}) {
    if (this.closed) throw new Error('终端服务已关闭')
    if (action === 'list') return { terminals: [...this.sessions.values()]
      .filter((s) => this.visible(scope, s))
      // The command stays on this computer: phones list terminals through describe().
      .map((s) => ({ ...this.describe(s), ...(s.command ? { command: redact(s.command) } : {}), startedAt: s.startedAt })) }
    if (action === 'run') {
      const pty = await loadPty()
      const cwd = await scope.cwd()
      scope.check()
      // A command the user ran from a reply: whole script, own process, shows its exit code.
      const script = !scope.agent && params.command !== undefined ? String(params.command) : ''
      if (!scope.agent && params.command !== undefined &&
          (!script.trim() || script.length > 8000 || /[^\P{Cc}\n\t]|\p{Cf}|[\u2028\u2029]/u.test(script))) throw new Error('这段命令无法直接运行，请复制到终端后检查')
      if (this.sessions.size >= 16) {
        const done = [...this.sessions.values()].find((s) => !s.agent && s.command && s.exitCode !== null)
        if (done) this.stop(done)
      }
      if (this.closed || this.sessions.size >= 16) throw new Error('请先关闭不再使用的终端')
      const id = randomUUID()
      const windows = process.platform === 'win32'
      const shell = windows ? 'powershell.exe' : process.env.SHELL || '/bin/sh'
      const args = windows ? ['-NoLogo'] : ['-l']
      // Agent commands run as one process. Finishing a command must not
      // leave an unattended login shell for future turns to type into.
      if (scope.agent) {
        if (typeof params.command !== 'string' || !params.command.trim() || /[\0\r\n]/.test(params.command) ||
            params.command.length > 200) throw new Error('终端只接受 200 字符以内的单行命令')
        args.push(windows ? '-Command' : '-c', params.command)
      } else if (script) {
        // Interactive, so aliases and version managers set up in the user's shell work.
        args.push(...(windows ? ['-Command', script] : ['-i', '-c', script]))
      }
      const env = buildAgentEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor' })
      for (const key of Object.keys(env)) {
        if (/^(?:HSOCIAL_(?:COLLAB|ACP|CONTROL)|NODE_OPTIONS|NODE_PATH|VSCODE_|ELECTRON_|npm_config_|npm_package_)/i.test(key)) delete env[key]
      }
      const child = pty.spawn(shell, args, {
        name: 'xterm-256color', cwd, env,
        cols: dimension(params.cols, 90), rows: dimension(params.rows, 26),
      })
      const rec = {
        id, child, name: scope.agent ? 'Agent' : script ? redact(script.trim().split('\n')[0]).slice(0, 28) : basename(shell),
        command: scope.agent ? params.command : script, startedAt: Date.now(), project: scope.project,
        // User shells belong to the project and survive turn cancellation and deletion.
        session: scope.agent ? scope.session : null, owner: scope.owner, agent: scope.agent, held: false,
        buffer: '', end: 0, exitCode: null,
      }
      this.sessions.set(id, rec)
      child.onData((data) => {
        rec.buffer = (rec.buffer + data).slice(-bufferLimit)
        rec.end += data.length
      })
      child.onExit(({ exitCode, signal }) => { rec.exitCode = signal ? 128 + signal : exitCode })
      return this.describe(rec)
    }
    const record = this.sessions.get(params.id)
    if (!record || !this.visible(scope, record)) throw new Error('终端不可用或用户已接管')
    const { child } = record
    if (action === 'read') {
      if (scope.agent) {
        const end = Date.now() + Math.min(Math.max(Number(params.waitMs) || 0, 0), 5000)
        while (record.exitCode === null && Date.now() < end && !record.held) await sleep(80)
        scope.check()
        if (!this.visible(scope, record) || !this.sessions.has(record.id)) throw new Error('终端不可用或用户已接管')
        const output = stripVTControlCharacters(record.buffer).slice(-12000)
        return { ...this.describe(record), output: redact(output) }
      }
      const start = record.end - record.buffer.length
      const cursor = Number.isSafeInteger(params.cursor) ? params.cursor : 0
      const reset = cursor < start || cursor > record.end || cursor < 0
      const offset = (reset ? start : cursor) - start
      const output = record.buffer.slice(offset, offset + 65536)
      return { ...this.describe(record), output, reset, cursor: start + offset + output.length, more: offset + output.length < record.buffer.length }
    }
    if (action === 'close') {
      this.stop(record)
      return { closed: true }
    }
    if (scope.agent) throw new Error('请由用户接管终端输入')
    if (action === 'resize') child.resize(dimension(params.cols, 90), dimension(params.rows, 26))
    else if (action === 'input' || action === 'take') {
      if (record.agent) record.held = true
      if (action === 'input') {
        if (typeof params.data !== 'string' || params.data.length > 65536 || record.exitCode !== null) throw new Error('终端输入不可用')
        child.write(params.data)
      }
    } else if (action === 'release') {
      // Hand back: the owning session's agent may read this terminal again.
      record.held = false
    } else throw new Error('未知终端操作')
    return this.describe(record)
  }

  /** What the agent of one session is doing with its own terminals. */
  agentState(session) {
    const own = [...this.sessions.values()].filter((r) => r.agent && r.session === session)
    return {
      running: own.some((r) => !r.held && r.exitCode === null),
      taken: own.some((r) => r.held),
    }
  }

  stop(record) {
    this.sessions.delete(record.id)
    if (record.exitCode === null) {
      try { record.child.kill() } catch {}
      if (process.platform !== 'win32') {
        const timer = setTimeout(() => {
          if (record.exitCode === null) { try { record.child.kill('SIGKILL') } catch {} }
        }, 500)
        timer.unref()
      }
    }
  }

  clear(matches = () => true) {
    for (const rec of this.sessions.values()) if (matches(rec)) this.stop(rec)
  }

  dispose() {
    this.closed = true
    this.clear()
  }
}
