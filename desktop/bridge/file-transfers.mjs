import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { link, open, realpath, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { ensureSecureDir, readPrivateText, writeJsonAtomic } from './dashboard-store.mjs'
import { toItem } from './agent-files.mjs'
import { openFileInOs, readItemPayload, resolvePreviewTarget } from './file-preview.mjs'

export const TRANSFER_WRITES = ['transfers.begin', 'transfers.write', 'transfers.finish', 'transfers.cancel', 'transfers.remove']
export const TRANSFER_METHODS = [...TRANSFER_WRITES, 'transfers.list', 'transfers.read', 'transfers.preview', 'transfers.openExport']
const CHUNK = 64 * 1024
const MAX = 64 * 1024 * 1024
export const TRANSFER_PROTOCOL = { version: 1, chunkBytes: CHUNK, maxBytes: MAX, hash: 'sha256' }
const REMOTE_PREVIEW_MAX = 8 * 1024 * 1024 // Same frame budget as other cross-device previews.
const TTL = 30 * 60_000
const FILE_ID = /^ft_[a-f0-9-]{36}$/
const noFollow = constants.O_NOFOLLOW || 0
const fault = (message) => Object.assign(new Error(message), { code: 'TRANSFER' })
const unavailable = () => fault('文件不存在、已变化或当前设备无权访问')
const safeName = (value) => String(value || '').normalize('NFC')
  .replace(/[\x00-\x1f\x7f/\\:*?"<>|\u202a-\u202e\u2066-\u2069]/g, '_').trim().slice(0, 120).replace(/^\.+|[. ]+$/g, '') || 'file'
const safeMime = (value) => typeof value === 'string' && /^[\w.+-]{1,40}\/[\w.+-]{1,80}$/.test(value) ? value : 'application/octet-stream'
const publicFile = ({ id, name, mime, size, sha256, createdAt, sender }) => ({ id, name, mime, size, sha256, createdAt, sender })
const ownerOf = ({ sourceDeviceId, viaDeviceId }) => sourceDeviceId ? `${sourceDeviceId}${viaDeviceId ? `:${viaDeviceId}` : ''}` : 'local'
const dataName = (f) => {
  const ext = extname(f.name).match(/^\.[a-zA-Z0-9]{1,12}$/)?.[0] || '.bin'
  return f.id + (/^\.(part|json)$/i.test(ext) ? '.data' : '') + ext
}
const stamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`

async function checkedFile(path, flags, work) {
  const handle = await open(path, flags | noFollow)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path) throw unavailable()
    return await work(handle, stat)
  } finally { await handle.close() }
}
async function digest(handle, stat) {
  const hash = createHash('sha256')
  const buf = Buffer.alloc(CHUNK)
  for (let offset = 0; offset < stat.size;) {
    const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, stat.size - offset), offset)
    if (!bytesRead) throw unavailable()
    hash.update(buf.subarray(0, bytesRead))
    offset += bytesRead
  }
  if (stamp(await handle.stat()) !== stamp(stat)) throw unavailable()
  return hash.digest('hex')
}

// One private spool per execution host. Serializing spool mutations also makes a
// lost acknowledgement safe to retry. Other session/network RPCs stay independent.
/** Preview target of a file the user attached: `attachment/<transfer id>`. */
export const attachmentTargetId = (target) => /^attachment\/(ft_[a-f0-9-]{36})$/.exec(String(target || ''))?.[1] || null

export class FileTransfers {
  constructor(dir, { validate, projects, recipients, onChange } = {}) {
    this.dir = dir
    this.validate = validate
    this.projects = projects
    this.recipients = recipients
    this.onChange = onChange
    this.files = new Map()
    this.exports = new Map()
    this.tail = Promise.resolve()
  }

  run(operation) {
    const result = this.tail.then(async () => {
      try {
        this.init()
        return await operation()
      } catch (err) {
        if (err.code === 'TRANSFER') throw err
        throw fault('文件不可用，请刷新列表或检查设备存储空间')
      }
    })
    this.tail = result.catch(() => {})
    return result
  }

  init() {
    if (this.root) {
      if (!lstatSync(this.dir).isDirectory() || realpathSync(this.dir) !== this.root) throw unavailable()
      return
    }
    ensureSecureDir(this.dir)
    this.root = realpathSync(this.dir)
    const names = new Set(readdirSync(this.root))
    for (const name of names) {
      // begin() can stop between opening the private file and saving its manifest.
      if (name.endsWith('.part') && FILE_ID.test(name.slice(0, -5)) && !names.has(name.slice(0, -5) + '.json')) {
        const path = join(this.root, name)
        const st = lstatSync(path, { throwIfNoEntry: false })
        if (st?.isFile() && st.nlink === 1 && !st.size) unlinkSync(path)
      }
      if (!name.endsWith('.json') || !FILE_ID.test(name.slice(0, -5))) continue
      try {
        const f = JSON.parse(readPrivateText(join(this.root, name)))
        if (f.id !== name.slice(0, -5) || !Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX || f.name !== safeName(f.name) ||
            typeof f.complete !== 'boolean' || !/^[a-f0-9]{64}$/.test(f.sha256) || typeof f.owner !== 'string' ||
            (f.complete && typeof f.createdAt !== 'string') || f.realPath != null) continue
        let st = lstatSync(this.path(f))
        // finish() links before committing the manifest. On either side of that
        // commit discard only a second link to the very same regular file.
        if (st.isFile() && st.nlink === 2) {
          const extra = this.path({ ...f, complete: !f.complete })
          const other = lstatSync(extra)
          if (other.isFile() && other.dev === st.dev && other.ino === st.ino) {
            unlinkSync(extra)
            st = lstatSync(this.path(f))
          }
        }
        if (st.isFile() && st.nlink === 1 && (f.complete ? st.size === f.size : st.size <= f.size)) {
          f.touched = st.mtimeMs
          this.files.set(f.id, f)
        }
      } catch { /* Ignore invalid local records. Never derive a path from their contents. */ }
    }
    this.sweep()
    this.cleanup = setInterval(() => { void this.run(() => this.sweep()).catch(() => {}) }, 5 * 60_000)
    this.cleanup.unref?.()
  }
  dispose() { clearInterval(this.cleanup); this.exports.clear() }

  path(f) { return join(this.root, f.complete ? dataName(f) : `${f.id}.part`) }
  manifest(f) { return join(this.root, `${f.id}.json`) }
  drop(f) {
    for (const path of [this.path(f), this.manifest(f)]) {
      try { unlinkSync(path) } catch (err) { if (err.code !== 'ENOENT') throw err }
    }
    this.files.delete(f.id)
  }
  sweep() {
    const expired = Date.now() - TTL
    for (const f of this.files.values()) if (!f.complete && f.touched < expired) this.drop(f)
    for (const [id, f] of this.exports) if (f.touched < expired) this.exports.delete(id)
  }
  check(p, write = false) {
    if (!p.sourceDeviceId) return
    const grant = this.validate?.(p.sourceDeviceId)
    if (!grant?.valid || grant.epoch !== p.sourceGrantEpoch || (write && (grant.grant === 'readonly' || p.permissionCeiling === 'readonly'))) {
      throw fault('设备权限已变化，请重新连接')
    }
  }
  visible(f, owner) { return owner === 'local' || owner === f.owner || owner === f.recipient }
  changed(f, added) {
    // A failed notification must never turn a committed transfer into a retry.
    try { this.onChange?.({ added, recipient: f.recipient, incoming: f.owner !== 'local' }) } catch {}
  }
  // Agent inputs are resolved afresh on dequeue. A client path is never accepted.
  attachments(ids, source) {
    return this.run(async () => {
      this.check(source)
      if (!Array.isArray(ids) || ids.length > 6 || new Set(ids).size !== ids.length) throw fault('每次最多附带 6 个文件')
      const result = []
      for (const id of ids) {
        const f = this.files.get(id)
        if (!f?.complete || !this.visible(f, ownerOf(source))) throw unavailable()
        const path = this.path(f)
        await checkedFile(path, constants.O_RDONLY, async (handle, stat) => {
          if (stat.size !== f.size || await digest(handle, stat) !== f.sha256) throw unavailable()
        })
        result.push({ ...publicFile(f), path })
      }
      this.check(source)
      return result
    })
  }

  async previewItem(id, source) {
    const [file] = await this.attachments([id], source)
    const item = await toItem({ id: `attachment/${id}`, relPath: file.name, realPath: file.path, stat: lstatSync(file.path) })
    return { ...item, name: file.name }
  }
  // Parsing stays outside the queue so a large document never holds up a transfer.
  async preview(p) {
    const item = await this.previewItem(p.id, p)
    if (p.sourceDeviceId && item.size > REMOTE_PREVIEW_MAX) throw fault('文件超过跨设备预览上限 8 MB，请保存到本机查看')
    const payload = await readItemPayload(item)
    this.check(p)
    return payload
  }
  async openInOs(id, reveal) {
    const item = await this.previewItem(id, {})
    if (!reveal && item.revealOnly) throw fault('此类文件只能在文件夹中定位，不直接打开')
    return openFileInOs(item, reveal)
  }

  dispatch(method, p = {}) {
    if (method === 'transfers.preview') return this.preview(p)
    return this.run(async () => {
      const write = TRANSFER_WRITES.includes(method)
      this.check(p, write)
      const owner = ownerOf(p)
      if (method === 'transfers.list') {
        this.sweep()
        const files = [...this.files.values()].filter((f) => f.complete && this.visible(f, owner))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((f) => ({ ...publicFile(f), canRemove: owner === 'local' || owner === f.owner }))
        return { ...TRANSFER_PROTOCOL, files,
          ...(owner === 'local' && { recipients: this.recipients?.() || [] }) }
      }
      if (method === 'transfers.begin') return this.begin(p, owner)
      if (method === 'transfers.openExport') return this.openExport(p, owner)
      if (method === 'transfers.read') return this.read(p, owner)
      const f = this.files.get(p.id)
      if (!f || (owner !== f.owner && !(method === 'transfers.remove' && owner === 'local'))) throw unavailable()
      if (method === 'transfers.remove' && f.complete && p.confirmed === true) {
        this.drop(f)
        this.changed(f, false)
        return { ok: true }
      }
      if (method === 'transfers.finish' && f.complete) return publicFile(f)
      if (f.complete || f.epoch !== p.sourceGrantEpoch) throw unavailable()
      if (method === 'transfers.cancel') {
        this.drop(f)
        return { ok: true }
      }
      if (method === 'transfers.write') {
        if (typeof p.data !== 'string' || !p.data.length || p.data.length > 4 * Math.ceil(CHUNK / 3)) throw fault('文件分块大小无效')
        const buf = Buffer.from(p.data, 'base64')
        if (!buf.length || buf.length > CHUNK || buf.toString('base64') !== p.data) throw fault('文件分块编码无效')
        return checkedFile(this.path(f), constants.O_WRONLY, async (handle, stat) => {
          if (p.offset !== stat.size || stat.size + buf.length > f.size) throw fault('传输偏移不一致，请断点续传')
          this.check(p, true)
          for (let written = 0; written < buf.length;) {
            const { bytesWritten } = await handle.write(buf, written, buf.length - written, stat.size + written)
            if (!bytesWritten) throw fault('设备无法保存文件')
            written += bytesWritten
          }
          f.touched = Date.now()
          return { offset: stat.size + buf.length }
        })
      }
      if (method !== 'transfers.finish') throw fault('无效的传输操作')
      const hash = await checkedFile(this.path(f), constants.O_RDONLY, async (handle, stat) => {
        if (stat.size !== f.size) throw fault('文件尚未传完')
        return digest(handle, stat)
      })
      this.check(p, true)
      if (hash !== f.sha256) { this.drop(f); throw fault('文件校验失败，已丢弃临时文件') }
      const done = { ...f, complete: true, createdAt: new Date().toISOString() }
      // Link is atomic and never overwrites an existing destination.
      await link(this.path(f), this.path(done))
      try {
        this.check(p, true)
        writeJsonAtomic(this.manifest(done), done)
      } catch (err) { await unlink(this.path(done)); throw err }
      await unlink(this.path(f))
      this.files.set(f.id, done)
      this.changed(done, true)
      return publicFile(done)
    })
  }

  async begin(p, owner) {
    this.sweep()
    const { size, sha256, requestId } = p
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        typeof requestId !== 'string' || !/^[\w-]{8,96}$/.test(requestId)) throw fault('请检查文件信息，单文件上限为 64 MiB')
    const name = safeName(p.name)
    const recipient = p.recipientDeviceId || null
    if (recipient && (owner !== 'local' || !this.recipients?.().some((d) => d.deviceId === recipient))) throw unavailable()
    const all = [...this.files.values()]
    const prior = all.find((f) => f.owner === owner && f.requestId === requestId)
    if (prior) {
      if (name !== prior.name || size !== prior.size || sha256 !== prior.sha256 || recipient !== prior.recipient || prior.epoch !== p.sourceGrantEpoch) throw fault('文件或授权已改变，请重新传输')
      const offset = await checkedFile(this.path(prior), constants.O_RDONLY, (_, stat) => stat.size)
      return { id: prior.id, offset, chunkBytes: CHUNK, complete: prior.complete }
    }
    const active = all.filter((f) => !f.complete)
    if (active.length >= 12 || active.filter((f) => f.source === (p.sourceDeviceId || 'local')).length >= 3) throw fault('同时传输的文件过多，请稍后重试')
    if (all.length >= 256 || all.reduce((total, f) => total + f.size, size) > 512 * 1024 * 1024) throw fault('收件箱已满，请先清理文件')
    const f = { id: `ft_${randomUUID()}`, owner, recipient, source: p.sourceDeviceId || 'local', epoch: p.sourceGrantEpoch, requestId,
      name, size, sha256, mime: safeMime(p.mime), sender: p.sourceDeviceId ? safeName(p.sourceLabel || '配对设备') : '本机', complete: false, touched: Date.now() }
    const handle = await open(this.path(f), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600)
    await handle.close()
    try { this.check(p, true); writeJsonAtomic(this.manifest(f), f) } catch (err) { await unlink(this.path(f)); throw err }
    this.files.set(f.id, f)
    return { id: f.id, offset: 0, chunkBytes: CHUNK, complete: false }
  }

  async openExport(p, owner) {
    this.sweep()
    if (this.exports.size >= 128) this.exports.delete(this.exports.keys().next().value)
    if (typeof p.target !== 'string' || !/^(workspace|home-exports|project-exports)\//.test(p.target)) throw unavailable()
    const projects = this.projects?.(owner !== 'local') || []
    const { item } = await resolvePreviewTarget(p.target, { projects, forceRefresh: true })
    if (item.relPath !== p.target) throw unavailable()
    const f = await checkedFile(item.realPath, constants.O_RDONLY, async (handle, stat) => {
      if (stat.size > MAX) throw fault('单文件上限为 64 MiB')
      return { ...item, name: safeName(item.name), id: `export_${randomUUID()}`, owner, touched: Date.now(), size: stat.size,
        projectPath: projects.find((prj) => prj.id === item.projectId)?.path, stamp: stamp(stat), sha256: await digest(handle, stat) }
    })
    this.check(p)
    this.exports.set(f.id, f)
    return publicFile(f)
  }

  async read(p, owner) {
    const f = this.files.get(p.id) || this.exports.get(p.id)
    if (!f || !Number.isSafeInteger(p.offset) || p.offset < 0 || p.offset > f.size) throw unavailable()
    if (f.realPath) {
      if (f.owner !== owner || Date.now() - f.touched > TTL || (f.projectId && !this.projects?.(owner !== 'local')
        .some((prj) => prj.id === f.projectId && prj.path === f.projectPath))) throw unavailable()
      f.touched = Date.now()
    } else if (!f.complete || !this.visible(f, owner)) throw unavailable()
    return checkedFile(f.realPath || this.path(f), constants.O_RDONLY, async (handle, stat) => {
      if (stat.size !== f.size || (f.stamp && stamp(stat) !== f.stamp)) throw unavailable()
      const buf = Buffer.alloc(Math.min(CHUNK, f.size - p.offset))
      const { bytesRead } = await handle.read(buf, 0, buf.length, p.offset)
      if (bytesRead !== buf.length) throw unavailable()
      this.check(p)
      return { offset: p.offset + bytesRead, data: buf.toString('base64'), eof: p.offset + bytesRead === f.size }
    })
  }
}

// Delegation copies exactly the user-attached object. The initiating host's
// filesystem path and the local inbox manifest never travel to the other host.
export async function forwardAttachment({ transfers, source, id, hostId, callPeer, check }) {
  const [file] = await transfers.attachments([id], source)
  const rpc = (op, params) => callPeer(hostId, `transfers.${op}`, { expectedHostId: hostId, ...params }, 30_000)
  check()
  const begin = await rpc('begin', { requestId: randomUUID(), name: file.name, mime: file.mime, size: file.size, sha256: file.sha256 })
  if (!FILE_ID.test(begin?.id) || begin.offset !== 0 || begin.chunkBytes !== CHUNK) throw fault('目标设备不支持此传输协议')
  try {
    let offset = 0
    while (offset < file.size) {
      check()
      const part = await transfers.dispatch('transfers.read', { ...source, id, offset })
      check()
      const ack = await rpc('write', { id: begin.id, offset, data: part.data })
      if (ack?.offset !== part.offset) throw fault('目标设备返回了错误的偏移')
      offset = part.offset
    }
    check()
    const done = await rpc('finish', { id: begin.id })
    if (done?.id !== begin.id || done.sha256 !== file.sha256 || done.size !== file.size) throw fault('目标文件校验失败')
    return { id: done.id, name: file.name, size: file.size, host: hostId }
  } catch (err) {
    await rpc('cancel', { id: begin.id }).catch(() => {})
    throw err
  }
}
