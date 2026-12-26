// An ACP server can start its own stdio MCPs even for session/new with
// mcpServers: []. Closing only the server leaves these helpers behind with the
// macOS privacy identity of the old app. Only signal groups we created.
export class AgentProcesses {
  #children = new Map()
  #closing = false

  start(spawn, binary, args, options) {
    if (this.#closing) throw new Error('Agent host is closing')
    const grouped = process.platform !== 'win32'
    const child = spawn(binary, args, { ...options, detached: grouped })
    if (!child.pid) return child
    const group = grouped && child.pid > 1 ? -child.pid : null
    const signal = (name) => {
      try {
        if (group) return process.kill(group, name)
        return child.exitCode === null && !child.signalCode && child.kill(name)
      } catch { return false }
    }
    const entry = { signal, stopped: null }
    this.#children.set(child, entry)
    // Descendants may still hold the stdout pipe, so don't wait for 'close'.
    child.once('exit', () => this.stop(child))
    return child
  }

  stop(child) {
    const entry = this.#children.get(child)
    if (!entry) return
    if (entry.stopped) return entry.stopped
    if (!entry.signal('SIGTERM')) {
      this.#children.delete(child)
      return
    }
    entry.stopped = new Promise((resolve) => {
      const reap = setInterval(() => {
        if (Date.now() >= deadline) entry.signal('SIGKILL')
        else if (entry.signal(0)) return
        clearInterval(reap)
        this.#children.delete(child)
        resolve()
      }, 40)
      const deadline = Date.now() + 400
    })
    return entry.stopped
  }

  pids() {
    const out = []
    for (const child of this.#children.keys()) {
      if (Number.isInteger(child?.pid) && child.pid > 1 && child.exitCode === null && !child.signalCode) {
        out.push(child.pid)
      }
    }
    return out
  }

  async dispose() {
    this.#closing = true
    await Promise.all([...this.#children.keys()].map((child) => this.stop(child)))
  }
}
