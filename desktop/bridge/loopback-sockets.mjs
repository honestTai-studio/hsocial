import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { upgradeWebSocket } from './relay-server.mjs'

/**
 * WebSockets for this app's own window, on loopback only. The JSON bridge is too slow for live pictures.
 * Each socket needs a one-time ticket handed out over the bridge, so no other page or program can connect.
 */
export class LoopbackSockets {
  #server = null
  #tickets = new Map()
  #sockets = new Set()

  /** `serve(ws, ticket)` attaches its listeners synchronously. */
  constructor(serve) {
    this.serve = serve
  }

  async open(ticket) {
    const port = await this.#listen()
    const token = randomBytes(32).toString('base64url')
    this.#tickets.set(token, ticket)
    setTimeout(() => this.#tickets.delete(token), 15_000).unref()
    return { url: `ws://127.0.0.1:${port}/${token}` }
  }

  #listen() {
    return this.#server ??= new Promise((resolve, reject) => {
      const server = http.createServer((_req, res) => res.writeHead(404).end())
      server.on('upgrade', (req, socket, head) => {
        const token = String(req.url || '').slice(1)
        const ticket = this.#tickets.get(token)
        this.#tickets.delete(token)
        if (!ticket) return socket.destroy()
        const ws = upgradeWebSocket(req, socket)
        if (!ws) return
        this.#sockets.add(ws)
        ws.on('close', () => this.#sockets.delete(ws))
        void this.serve(ws, ticket)
        ws.start(head)
      })
      server.once('error', (err) => { this.#server = null; reject(err) })
      server.listen(0, '127.0.0.1', () => { server.unref(); this.server = server; resolve(server.address().port) })
    })
  }

  dispose() {
    for (const ws of this.#sockets) ws.terminate()
    this.server?.close()
  }
}
