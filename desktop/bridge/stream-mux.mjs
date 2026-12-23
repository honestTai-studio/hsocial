// Long-lived two-way byte streams over one paired connection, next to its request/response calls.
// The side that opens a stream picks the id. What it sends carries the top bit, so both sides may
// open streams on the same connection without their ids clashing.
const UP = 0x80000000

export class StreamMux {
  #send
  #views = new Map()
  #hosts = new Map()
  #next = 1
  closed = false

  constructor(send) {
    this.#send = send
  }

  #handle(map, id, handlers, wire) {
    const entry = {
      id,
      send: (data) => { if (map.get(id) === entry) this.#send(wire, data) },
      close: () => {
        if (map.get(id) !== entry) return
        map.delete(id)
        handlers.onClose?.()
      },
      receive: (data) => handlers.onData?.(data),
    }
    map.set(id, entry)
    return entry
  }

  /** Opens a stream. Pass its `id` to the other side, which accepts it. */
  view(handlers) {
    if (this.closed) throw new Error('连接已断开')
    const id = this.#next++
    return this.#handle(this.#views, id, handlers, (id | UP) >>> 0)
  }

  accept(id, handlers) {
    if (this.closed) throw new Error('连接已断开')
    if (!Number.isInteger(id) || id < 1 || id >= UP) throw new Error('无效的数据流编号')
    this.#hosts.get(id)?.close()
    return this.#handle(this.#hosts, id, handlers, id)
  }

  receive(wire, data) {
    const up = wire >= UP
    ;(up ? this.#hosts.get(wire - UP) : this.#views.get(wire))?.receive(data)
  }

  /** Ends what the other side is watching here, e.g. after its access was withdrawn. */
  closeHosts() {
    for (const s of [...this.#hosts.values()]) s.close()
  }

  close() {
    this.closed = true
    this.closeHosts()
    for (const s of [...this.#views.values()]) s.close()
  }
}
