import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ensureDir, readTextIfExists, withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { redact } from '../../dist/core/log.js'
import { hsocialHome } from '../../dist/core/paths.js'

// What every agent on this computer knows about the user. One list, shared by all of them, so a
// preference told to one agent does not have to be repeated to the next. Kept only on this device.
const MAX_ITEMS = 200, MAX_TEXT = 400, MAX_PROMPT = 5000
// Keys as services hand them out (sk-…, ghp_…, AKIA…, tokens), and any long run that mixes letters and digits.
const SECRET = /\b(?:sk|pk|rk|ghp|gho|ghs|glpat|xox[abps]|hrk|npm|AKIA|AIza|ya29|eyJ)[-_.A-Za-z0-9]{12,}|(?=[A-Za-z0-9+/_=-]*\d)(?=[A-Za-z0-9+/_=-]*[A-Za-z])[A-Za-z0-9+/_=-]{36,}/
const fail = (message) => { throw Object.assign(new Error(message), { code: 'MEMORY' }) }
const clean = (text) => String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()

export class MemoryStore {
  constructor({ dir = join(hsocialHome(), 'memory'), onChange = () => {} } = {}) {
    Object.assign(this, { dir, onChange, file: join(dir, 'memory.json'), enabled: true, items: [] })
  }

  async init() {
    try { this._take(await this._read()) } catch { /* unreadable: starts empty, and saving reports the problem */ }
    return this
  }

  async _read() {
    const text = await readTextIfExists(this.file)
    const data = text ? JSON.parse(text) : {}
    return {
      enabled: data.enabled !== false,
      items: (Array.isArray(data.items) ? data.items : []).filter((x) => x?.id && typeof x.text === 'string').slice(0, MAX_ITEMS),
    }
  }

  _take({ enabled, items }) { Object.assign(this, { enabled, items }) }

  async _tx(work) {
    const data = await withFileTransaction(join(this.dir, '.lock'), async () => {
      await ensureDir(this.dir)
      const next = await this._read()
      work(next)
      await writeFileAtomic(this.file, `${JSON.stringify({ v: 1, ...next }, null, 2)}\n`)
      return next
    })
    this._take(data)
    this.onChange(this.list())
    return this.list()
  }

  list() { return { enabled: this.enabled, items: this.items.map((x) => ({ ...x })) } }

  save({ id = null, text, projectId = null, agentId = null } = {}) {
    const value = clean(text)
    if (!value) fail('请写下要记住的内容')
    if (value.length > MAX_TEXT) fail(`一条记忆最多 ${MAX_TEXT} 字，请写得简短一些`)
    if (redact(value) !== value || SECRET.test(value)) fail('这里面像是有密钥或密码，不能存进记忆')
    return this._tx((data) => {
      const at = new Date().toISOString()
      const old = id ? data.items.find((x) => x.id === id) ?? fail('这条记忆已经被删除') : data.items.find((x) => x.text === value && (x.projectId || null) === (projectId || null))
      if (old) { Object.assign(old, { text: value, at }); return }
      if (data.items.length >= MAX_ITEMS) fail(`最多 ${MAX_ITEMS} 条记忆，请先删掉不用的`)
      data.items.unshift({ id: randomUUID().slice(0, 8), text: value, projectId: projectId || null, agentId: agentId || null, at })
    })
  }

  remove(id) { return this._tx((data) => { data.items = data.items.filter((x) => x.id !== id) }) }

  enable(on) { return this._tx((data) => { data.enabled = on === true }) }

  /** The part a new session starts with: what is always true first, then what belongs to its project. */
  forPrompt(projectId = null) {
    if (!this.enabled) return ''
    let left = MAX_PROMPT
    const lines = []
    for (const x of [...this.items.filter((x) => !x.projectId), ...this.items.filter((x) => projectId && x.projectId === projectId)]) {
      if ((left -= x.text.length + 14) < 0) break
      lines.push(`- [${x.id}] ${x.text}`)
    }
    return lines.join('\n')
  }
}

const RPC = {
  'memory.list': (s) => s.list(),
  'memory.save': (s, p) => s.save({ id: p.id ? String(p.id) : null, text: p.text, projectId: p.projectId ? String(p.projectId) : null }),
  'memory.remove': (s, p) => s.remove(String(p.id || '')),
  'memory.enable': (s, p) => s.enable(p.enabled === true),
}
export const MEMORY_METHODS = Object.keys(RPC)
export const memoryRpc = (store, method, params = {}) => RPC[method](store, params)
