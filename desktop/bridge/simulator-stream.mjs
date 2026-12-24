// Runs native/SimulatorStream.m for one booted simulator and shares its picture between every
// panel looking at that device. Agents drive simulators through Xcode's own MCP server instead.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { hsocialHome } from '../../dist/core/paths.js'
import { IS_PACKAGED_RUNTIME } from './cli-runner.mjs'

const run = promisify(execFile)
const FRAMEWORKS = ['Foundation', 'CoreGraphics', 'CoreMedia', 'CoreVideo', 'IOSurface', 'VideoToolbox']
export const SIMULATOR_CLANG_ARGS = ['-fobjc-arc', '-O2', ...FRAMEWORKS.flatMap((name) => ['-framework', name])]
const START_MS = 12_000
const REPLY_MS = 5000
const MAX_PACKET = 64 * 1024 * 1024
/** Pictures on their way to one panel. Two keep it smooth without letting old ones pile up. */
const IN_FLIGHT = 2

/** Packaged apps carry the program. From source it is compiled once per version of the file. */
async function helperPath() {
  if (IS_PACKAGED_RUNTIME) return fileURLToPath(new URL('./simulator-stream', import.meta.url))
  const source = fileURLToPath(new URL('../native/SimulatorStream.m', import.meta.url))
  const dir = join(hsocialHome(), 'cache', 'native')
  const out = join(dir, `simulator-stream-${createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 16)}`)
  if (existsSync(out)) return out
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = `${out}.${process.pid}`
  await run('/usr/bin/xcrun', ['clang', ...SIMULATOR_CLANG_ARGS, source, '-o', temp], { timeout: 60_000 })
  await rename(temp, out)
  return out
}

export async function spawnSimulatorHelper(udid) {
  const [file, { stdout }] = await Promise.all([helperPath(), run('/usr/bin/xcode-select', ['-p'], { timeout: 5000 })])
  return spawn(file, [stdout.trim(), udid], { stdio: ['pipe', 'pipe', 'ignore'] })
}

export class SimulatorStream {
  viewers = new Set()
  input = false
  width = 0
  height = 0
  closed = false
  #child = null
  #chunks = []
  #size = 0
  #ids = 0
  #replies = new Map()
  #last = null
  #owed = 0
  #view = ''

  constructor(udid, spawnHelper = spawnSimulatorHelper, onClose = () => {}) {
    this.udid = udid
    this.onClose = onClose
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('模拟器画面启动超时')), START_MS)
      this.settleReady = (error) => { clearTimeout(timer); error ? reject(error) : resolve(this) }
    })
    this.ready.catch(() => {})
    void spawnHelper(udid).then((child) => {
      if (this.closed) return child.kill()
      this.#child = child
      child.stdout.on('data', (data) => this.#read(data))
      child.stdin.on('error', () => {})
      child.once('error', (err) => this.close(err))
      child.once('exit', () => this.close(new Error('模拟器画面已断开')))
    }).catch((err) => this.close(err))
  }

  #read(data) {
    this.#chunks.push(data)
    this.#size += data.length
    while (this.#size >= 4) {
      if (this.#chunks[0].length < 4) this.#chunks = [Buffer.concat(this.#chunks)]
      const length = this.#chunks[0].readUInt32BE(0)
      if (!length || length > MAX_PACKET) return this.close(new Error('模拟器画面数据无效'))
      if (this.#size < 4 + length) return
      const all = this.#chunks.length > 1 ? Buffer.concat(this.#chunks) : this.#chunks[0]
      this.#chunks = all.length > 4 + length ? [all.subarray(4 + length)] : []
      this.#size -= 4 + length
      this.#packet(all.subarray(4, 4 + length))
    }
  }

  #packet(packet) {
    if (packet[0] === 1) {
      this.#last = packet
      this.#owed++
      for (const viewer of this.viewers) this.#show(viewer)
      this.#ack()
      return
    }
    try {
      const message = JSON.parse(packet.subarray(1).toString('utf8'))
      if (message.type === 'ready') {
        this.input = message.input === true
        this.width = message.width
        this.height = message.height
        this.settleReady()
      } else if (message.type === 'error') this.close(new Error(message.message))
      else if (message.type === 'reply') this.#reply(message.id, message.error)
    } catch (err) { this.close(err) }
  }

  #reply(id, error) {
    const waiting = this.#replies.get(id)
    if (!waiting) return
    this.#replies.delete(id)
    clearTimeout(waiting.timer)
    error ? waiting.reject(new Error(error)) : waiting.resolve()
  }

  /** The packet goes out as it came in: [1][seq][JPEG]. */
  #show(viewer) {
    if (!viewer.on || viewer.pending >= IN_FLIGHT) { viewer.missed = true; return }
    viewer.missed = false
    viewer.pending++
    viewer.send(this.#last)
  }

  /** The next picture is made once somebody can take it, so a slow panel gets fewer, never older ones. */
  #ack() {
    if (this.#owed && [...this.viewers].some((v) => v.on && v.pending < IN_FLIGHT)) {
      for (; this.#owed; this.#owed--) this.tell({ op: 'ack' })
    }
  }

  tell(message) {
    if (!this.closed && this.#child?.stdin.writable) this.#child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  async ask(message) {
    await this.ready
    if (this.closed) throw new Error('模拟器画面已断开')
    const id = ++this.#ids
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#reply(id, '模拟器没有响应'), REPLY_MS)
      this.#replies.set(id, { resolve, reject, timer })
      this.tell({ ...message, id })
    })
  }

  addViewer(send) {
    const viewer = { send, on: false, height: 0, pending: 0, missed: false }
    this.viewers.add(viewer)
    return viewer
  }
  removeViewer(viewer) {
    this.viewers.delete(viewer)
    this.#sync()
  }
  setView(viewer, on, height) {
    if (on && !viewer.on) { viewer.pending = 0; viewer.missed = true }
    viewer.on = on
    if (height) viewer.height = height
    if (on && viewer.missed && this.#last) this.#show(viewer)
    this.#sync()
    this.#ack()
  }
  acked(viewer) {
    viewer.pending = Math.max(0, viewer.pending - 1)
    if (viewer.missed && this.#last) this.#show(viewer)
    this.#ack()
  }
  #sync() {
    const on = [...this.viewers].filter((v) => v.on)
    const view = { op: 'view', on: on.length > 0, height: Math.max(0, ...on.map((v) => v.height)) }
    if (JSON.stringify(view) === this.#view) return
    this.#view = JSON.stringify(view)
    this.#owed = 0
    this.tell(view)
  }
  /** The first `view` may have been sent before the program was running. */
  start() {
    this.#view = ''
    this.#sync()
  }

  close(error = new Error('模拟器画面已关闭')) {
    if (this.closed) return
    this.closed = true
    this.settleReady(error)
    for (const { reject, timer } of this.#replies.values()) { clearTimeout(timer); reject(error) }
    this.#replies.clear()
    // Its input ending lets it lift a finger that is still down.
    this.#child?.stdin.end()
    const child = this.#child
    if (child) setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 1000).unref()
    this.onClose(this, error)
  }
}
