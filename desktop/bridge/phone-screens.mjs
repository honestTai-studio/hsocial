// Phones showing their screen on this computer. The user starts it on the phone and picks the computer
// there; nothing here can start it. iOS lets no other device touch the phone, so this is view only.
// The phone sends the packets of native/README.md and gets the viewer's commands back.
const JSON_PACKET = 2
const MAX_PACKET = 4 * 1024 * 1024
export const PHONE = 'phone:'

const fail = (code, message) => Object.assign(new Error(message), { code })
const packet = (value) => Buffer.concat([Buffer.from([JSON_PACKET]), Buffer.from(JSON.stringify(value))])

/** The few things a viewer may ask of a phone. */
function phoneCommand(data) {
  try {
    const o = JSON.parse(data.toString('utf8'))
    if (o.op === 'ack') return { op: 'ack', seq: Number(o.seq) >>> 0 }
    if (o.op === 'keyframe') return { op: 'keyframe' }
    if (o.op === 'configure' && ['auto', 'sharp', 'smooth'].includes(o.quality)) return { op: 'configure', quality: o.quality }
  } catch {}
  return null
}

export class PhoneScreens {
  #shares = new Map()

  constructor({ onChange = () => {} } = {}) {
    this.onChange = onChange
  }

  /** A phone starts sharing. A phone that reconnects replaces the stream it lost. */
  accept({ deviceId, name, mux, streamId }) {
    this.#shares.get(deviceId)?.end()
    const share = { deviceId, name: String(name || 'iPhone'), viewer: null, info: null }
    const wire = mux.accept(streamId, {
      onData: (data) => {
        if (!data.length || data.length > MAX_PACKET) return
        // Kept for a viewer that opens later: how the picture is turned.
        if (data[0] === JSON_PACKET) share.info = data
        share.viewer?.onData(data)
      },
      onClose: () => share.end(),
    })
    share.tell = (command) => wire.send(Buffer.from(JSON.stringify(command)))
    share.end = () => {
      if (this.#shares.get(deviceId) !== share) return
      this.#shares.delete(deviceId)
      const { viewer } = share
      share.viewer = null
      viewer?.onData(packet({ type: 'ended', code: 'stopped', message: '手机已停止投屏' }))
      viewer?.onClose()
      wire.close()
      this.onChange({ deviceId, name: share.name, active: false })
    }
    this.#shares.set(deviceId, share)
    this.onChange({ deviceId, name: share.name, active: true })
    return { ok: true }
  }

  /** The window opens the picture. The phone only sends while someone watches. */
  connect(hostId, { quality } = {}, handlers) {
    const share = this.#shares.get(String(hostId).slice(PHONE.length))
    if (!share) throw fail('stopped', '手机已停止投屏')
    share.viewer?.onClose()
    share.viewer = handlers
    if (share.info) handlers.onData(share.info)
    share.tell({ op: 'start', ...(['sharp', 'smooth'].includes(quality) ? { quality } : {}) })
    return {
      send: (data) => {
        const command = share.viewer === handlers && phoneCommand(data)
        if (command) share.tell(command)
      },
      close: () => {
        if (share.viewer !== handlers) return
        share.viewer = null
        // Closing the window ends it on the phone too, so it does not go on recording for nobody.
        share.tell({ op: 'stop' })
        handlers.onClose()
      },
    }
  }

  dispose() {
    for (const share of [...this.#shares.values()]) share.end()
  }
}
