import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { ensureDir, readTextIfExists, withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { hsocialHome } from '../../dist/core/paths.js'

// Switches the API provider an agent CLI uses by editing that CLI's own config,
// the way CC Switch does (https://github.com/farion1231/cc-switch, MIT). Only the
// address, key and model fields change; everything else in the file stays as is.
// Keys are kept in ~/.hsocial/providers (0600) and never returned over RPC.

const OFFICIAL = 'official'
const SLOT = 'hsocial'
const fail = (message) => { throw Object.assign(new Error(message), { code: 'PROVIDER_CONFIG' }) }
const str = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const q = (v) => JSON.stringify(String(v))
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

// ---------- JSON files ----------
function json(text) {
  if (!text?.trim()) return {}
  let value
  try { value = JSON.parse(text) } catch { fail('配置文件不是标准 JSON，没有改动。请先检查文件内容') }
  return isObj(value) ? value : fail('配置文件内容异常，没有改动')
}
const out = (obj) => `${JSON.stringify(obj, null, 2)}\n`
/** obj.a.b = value; undefined removes it along with parents left empty. */
function put(obj, path, value) {
  const [head, ...rest] = path
  if (!rest.length) {
    if (value === undefined) delete obj[head]
    else obj[head] = value
    return
  }
  if (!isObj(obj[head])) {
    if (value === undefined) return
    obj[head] = {}
  }
  put(obj[head], rest, value)
  if (value === undefined && !Object.keys(obj[head]).length) delete obj[head]
}

// ---------- TOML files: edited line by line so comments survive ----------
const TABLE = /^\s*\[\[?\s*([^[\],]+?)\s*\]\]?\s*(?:#.*)?$/
const tableName = (line) => TABLE.exec(line)?.[1].replace(/["'\s]/g, '')
function toml(text) {
  try { return parseToml(text || '') } catch { fail('配置文件不是有效的 TOML，没有改动。请先检查文件内容') }
}
function editToml(text, { top = {}, drop = [], append = '' }) {
  const lines = (text || '').split('\n')
  const first = lines.findIndex((l) => TABLE.test(l))
  const head = first < 0 ? lines : lines.slice(0, first)
  let skipping = false
  const tail = (first < 0 ? [] : lines.slice(first)).filter((line) => {
    const name = tableName(line)
    if (name) skipping = drop.some((d) => name === d || name.startsWith(`${d}.`) || (d.endsWith('/') && name.startsWith(d)))
    return !skipping
  })
  for (const [key, value] of Object.entries(top)) {
    const at = head.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l))
    const line = value ? [`${key} = ${q(value)}`] : []
    if (at >= 0) head.splice(at, 1, ...line)
    else head.unshift(...line)
  }
  const joined = [...head, ...tail].join('\n').trimEnd()
  const next = `${joined}${append ? `${joined ? '\n\n' : ''}${append.trim()}` : ''}\n`
  // Never write a file that would not read back as intended.
  const parsed = toml(next)
  const wrong = Object.entries(top).some(([key, value]) => (parsed[key] || '') !== (value || ''))
  if (wrong || untouched(parsed, top, drop) !== untouched(toml(text), top, drop)) fail('配置文件的写法比较特殊，没有改动')
  return next
}
/** Everything outside the fields we manage, for comparing before and after. */
function untouched(config, top, drop) {
  for (const key of Object.keys(top)) delete config[key]
  for (const path of drop) {
    const [parent, name] = path.split(/\.(.*)/)
    for (const key of Object.keys(config[parent] || {})) if (key === name || (name.endsWith('/') && key.startsWith(name))) delete config[parent][key]
    if (config[parent] && !Object.keys(config[parent]).length) delete config[parent]
  }
  return JSON.stringify(config)
}
const tableText = (text, table) => {
  let keep = false
  return (text || '').split('\n').filter((line) => {
    const name = tableName(line)
    if (name) keep = name === table || name.startsWith(`${table}.`)
    return keep
  }).join('\n').trim()
}

// ---------- One adapter per CLI ----------
// read(texts) -> the provider in use, or null for the official account.
// write(texts, item | null, prev) -> new file texts. keep(texts) -> small values to put back later.
const CLAUDE_KEYS = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_SUBAGENT_MODEL$|CLAUDE_CODE_MAX_CONTEXT_TOKENS$|CLAUDE_CODE_AUTO_COMPACT_WINDOW$)/
const CLAUDE_MODELS = { sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL', opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL', haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' }
const CLAUDE_ALIAS = /^(default|best|sonnet|opus|haiku|fable|opusplan)(\[1m\])?$/

function claudeItem(settings) {
  const env = Object.fromEntries(Object.entries(isObj(settings.env) ? settings.env : {}).filter(([k, v]) => CLAUDE_KEYS.test(k) && typeof v === 'string'))
  const keyField = env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'
  const base = env.ANTHROPIC_BASE_URL || '', key = env[keyField] || ''
  const helper = str(settings.apiKeyHelper)
  if (!base && !key && !helper && !Object.keys(env).some((k) => k.startsWith('CLAUDE_CODE_USE_'))) return null
  const models = Object.fromEntries(Object.entries(CLAUDE_MODELS).map(([role, name]) => [role, env[name] || '']))
  for (const k of ['ANTHROPIC_BASE_URL', keyField, ...Object.values(CLAUDE_MODELS)]) delete env[k]
  const model = str(settings.model)
  return { base, key, keyField, models, extra: { env, ...(helper ? { apiKeyHelper: helper } : {}), ...(model && !CLAUDE_ALIAS.test(model) ? { model } : {}) } }
}

const ADAPTERS = {
  'claude-code': {
    protocol: 'anthropic',
    files: () => [join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')],
    read: ([text]) => claudeItem(json(text)),
    write([text], item) {
      const s = json(text)
      const env = isObj(s.env) ? s.env : {}
      for (const k of Object.keys(env)) if (CLAUDE_KEYS.test(k)) delete env[k]
      delete s.apiKeyHelper
      if (s.model && !CLAUDE_ALIAS.test(s.model)) delete s.model
      if (item) {
        Object.assign(env, item.extra?.env)
        if (item.base) env.ANTHROPIC_BASE_URL = item.base
        if (item.key) env[item.keyField || 'ANTHROPIC_AUTH_TOKEN'] = item.key
        for (const [role, name] of Object.entries(CLAUDE_MODELS)) if (item.models?.[role]) env[name] = item.models[role]
        if (item.models?.opus && !env.ANTHROPIC_DEFAULT_FABLE_MODEL) env.ANTHROPIC_DEFAULT_FABLE_MODEL = item.models.opus
        if (item.extra?.apiKeyHelper) s.apiKeyHelper = item.extra.apiKeyHelper
        if (item.extra?.model) s.model = item.extra.model
      }
      put(s, ['env'], Object.keys(env).length ? env : undefined)
      return [out(s)]
    },
  },

  codex: {
    protocol: 'responses',
    files: () => [join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml')],
    read([text]) {
      const c = toml(text), id = str(c.model_provider)
      if (!id || id === 'openai') return null
      const p = c.model_providers?.[id] || {}
      const item = { name: str(p.name), base: str(p.base_url), key: str(p.experimental_bearer_token), models: str(c.model) }
      // A provider the user wrote under another name stays in the file and is only pointed at.
      return id === 'custom' ? { ...item, extra: { table: tableText(text, 'model_providers.custom') } } : { ...item, extra: { ref: id } }
    },
    keep: ([text]) => ({ model: str(toml(text).model) }),
    write([text], item, prev) {
      const ref = item?.extra?.ref
      if (ref && !toml(text).model_providers?.[ref]) fail(`config.toml 里已经没有 ${ref} 这个供应商`)
      const table = item && !ref && (item.extra?.table || [
        '[model_providers.custom]', `name = ${q(item.name)}`, `base_url = ${q(item.base)}`,
        'wire_api = "responses"', `experimental_bearer_token = ${q(item.key)}`,
      ].join('\n'))
      return [editToml(text, {
        top: { model: item ? item.models : prev?.model, model_provider: item ? ref || 'custom' : '' },
        drop: ['model_providers.custom'],
        append: table || '',
      })]
    },
  },

  kimi: {
    files: () => [join(process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'), 'config.toml')],
    read([text]) {
      const c = toml(text), p = c.providers?.[SLOT]
      if (!p || !str(c.default_model).startsWith(`${SLOT}/`)) return null
      return { base: str(p.base_url), key: str(p.api_key), protocol: str(p.type), models: str(c.models?.[c.default_model]?.model) }
    },
    keep: ([text]) => ({ model: str(toml(text).default_model) }),
    write([text], item, prev) {
      const alias = item && `${SLOT}/${item.models}`
      return [editToml(text, {
        top: { default_model: item ? alias : prev?.model },
        drop: [`providers.${SLOT}`, `models.${SLOT}/`],
        append: item ? [
          `[providers.${SLOT}]`, `type = ${q(item.protocol || 'openai')}`, `display_name = ${q(item.name)}`,
          `base_url = ${q(item.base)}`, `api_key = ${q(item.key)}`, '',
          `[models.${q(alias)}]`, `provider = "${SLOT}"`, `model = ${q(item.models)}`, 'max_context_size = 262144', 'capabilities = ["tool_use"]',
        ].join('\n') : '',
      })]
    },
  },

  gemini: {
    protocol: 'gemini',
    files: () => ['.env', 'settings.json'].map((f) => join(homedir(), '.gemini', f)),
    vars: ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL'],
    read([env]) {
      const get = (k) => new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=\\s*["']?([^"'\\n]*)`, 'm').exec(env || '')?.[1].trim() || ''
      const [base, key, models] = this.vars.map(get)
      return base || key ? { base, key, models } : null
    },
    keep: ([, s]) => ({ auth: json(s).security?.auth?.selectedType }),
    write([env, settings], item, prev) {
      const kept = (env || '').split('\n').filter((l) => !this.vars.some((k) => new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=`).test(l)))
      const values = item ? [item.base, item.key, item.models] : []
      const add = this.vars.flatMap((k, i) => (values[i] ? [`${k}=${values[i]}`] : []))
      const s = json(settings)
      put(s, ['security', 'auth', 'selectedType'], item ? 'gemini-api-key' : prev?.auth || undefined)
      return [`${[kept.join('\n').trimEnd(), ...add].filter(Boolean).join('\n')}\n`, out(s)]
    },
  },

  qwen: {
    protocol: 'openai',
    files: () => [join(homedir(), '.qwen', 'settings.json')],
    envKey: 'HSOCIAL_PROVIDER_KEY',
    read([text]) {
      const s = json(text), p = Array.isArray(s.modelProviders?.openai) ? s.modelProviders.openai.find((x) => x?.envKey === this.envKey) : null
      return p && s.model?.name === p.id ? { base: str(p.baseUrl), key: str(s.env?.[this.envKey]), models: str(p.id) } : null
    },
    keep([text]) { const s = json(text); return { auth: s.security?.auth?.selectedType, model: s.model?.name } },
    write([text], item, prev) {
      const s = json(text)
      const others = (Array.isArray(s.modelProviders?.openai) ? s.modelProviders.openai : []).filter((x) => x?.envKey !== this.envKey)
      const list = item ? [{ id: item.models, name: `${item.models} · ${item.name}`, envKey: this.envKey, baseUrl: item.base }, ...others] : others
      put(s, ['modelProviders', 'openai'], list.length ? list : undefined)
      put(s, ['env', this.envKey], item?.key)
      put(s, ['security', 'auth', 'selectedType'], item ? 'openai' : prev?.auth || undefined)
      put(s, ['model', 'name'], item ? item.models : prev?.model || undefined)
      return [out(s)]
    },
  },

  opencode: {
    protocol: 'openai',
    files: () => [join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'opencode.json')],
    read([text]) {
      const s = json(text), p = s.provider?.[SLOT]
      return p && str(s.model).startsWith(`${SLOT}/`) ? { base: str(p.options?.baseURL), key: str(p.options?.apiKey), models: s.model.slice(SLOT.length + 1) } : null
    },
    keep: ([text]) => ({ model: json(text).model }),
    write([text], item, prev) {
      const s = json(text)
      put(s, ['provider', SLOT], item ? {
        npm: '@ai-sdk/openai-compatible', name: item.name,
        options: { baseURL: item.base, apiKey: item.key }, models: { [item.models]: { name: item.models } },
      } : undefined)
      put(s, ['model'], item ? `${SLOT}/${item.models}` : prev?.model || undefined)
      return [out(s)]
    },
  },
}

const adapter = (agentId) => (Object.hasOwn(ADAPTERS, agentId) ? ADAPTERS[agentId] : fail('这个智能体不支持切换供应商'))
const norm = (url) => str(url).replace(/\/+$/, '')
const same = (a, b) => norm(a.base) === norm(b.base) && a.key === b.key && (a.extra?.ref || '') === (b.extra?.ref || '') &&
  (a.base || a.key ? true : JSON.stringify(a.extra) === JSON.stringify(b.extra))
/** The card in use. Two cards may share an address and key, so the one switched to last wins. */
const inUse = (slot, live) => live && (slot.items.find((x) => x.id === slot.current && same(x, live)) || slot.items.find((x) => same(x, live)))
const hostOf = (base) => { try { return new URL(base).host } catch { return '' } }
const publicItem = ({ key, extra, ...item }) => ({ ...item, keyTail: key ? key.slice(-4) : '', custom: Boolean(extra?.ref || extra?.table || extra?.apiKeyHelper) })

/** Where a provider may list its models: [address the CLI needs, path]. */
function modelAddresses(base, protocol) {
  if (protocol === 'gemini') return [[base, '/v1beta/models']]
  const root = base.replace(/\/v1$/, '')
  // Claude Code adds /v1 by itself; the others expect it in the address.
  if (protocol === 'anthropic') return [[root, '/v1/models']]
  return /\/v\d+\w*$/.test(base) ? [[base, '/models']] : [[base, '/models'], [`${base}/v1`, '/models']]
}

const FAMILY = { codex: /^(?:.*\/)?gpt-(\d+(?:\.\d+)?)(?!.*(?:image|audio|realtime|tts|transcribe|embedding|search))/i, gemini: /^(?:.*\/)?gemini-(\d+(?:\.\d+)?)(?!.*(?:image|tts|embedding|live))/i, kimi: /^(?:.*\/)?k(?:imi-k)?(\d+(?:\.\d+)?)/i, qwen: /^(?:.*\/)?qwen(\d+(?:\.\d+)?)(?!.*(?:image|tts|embedding|vl))/i }
/** The newest model of the agent's own family, otherwise the first one offered. */
export function pickModel(agentId, models) {
  const own = models.map((id) => ({ id, v: Number(FAMILY[agentId]?.exec(id)?.[1]) })).filter((m) => m.v)
  own.sort((a, b) => b.v - a.v || Number(/mini|nano|lite|flash/i.test(a.id)) - Number(/mini|nano|lite|flash/i.test(b.id)) || a.id.length - b.id.length)
  return own[0]?.id ?? models[0] ?? ''
}

/** The model settings of Claude Code beyond its three roles, such as the main model. */
const modelEnv = (env) => Object.fromEntries(Object.entries(isObj(env) ? env : {}).filter(([k, v]) => CLAUDE_KEYS.test(k) && k.endsWith('_MODEL') && typeof v === 'string' && v.length <= 160))

function clean(agentId, input, old) {
  const source = old?.source || (['manual', 'adopted', 'cc-switch'].includes(input.source) ? input.source : 'manual')
  const item = {
    id: old?.id || randomUUID().slice(0, 8),
    source,
    name: str(input.name, 60) || fail('请填写供应商名称'),
    note: str(input.note, 120), web: str(input.web, 300), icon: str(input.icon, 40),
    base: norm(input.base), key: str(input.key) || old?.key || '',
    models: agentId === 'claude-code'
      ? Object.fromEntries(Object.keys(CLAUDE_MODELS).map((r) => [r, str(input.models?.[r], 160)]))
      : str(input.models, 160),
  }
  if (agentId === 'kimi') item.protocol = input.protocol === 'anthropic' ? 'anthropic' : 'openai'
  if (agentId === 'claude-code' && (input.keyField || old?.keyField) === 'ANTHROPIC_API_KEY') item.keyField = 'ANTHROPIC_API_KEY'
  if (item.web && !/^https?:\/\//.test(item.web)) item.web = ''
  // Settings the user added by hand stay with the card for as long as they still apply.
  if (old?.extra && norm(old.base) === item.base) {
    const sameKey = old.key === item.key
    if (sameKey) item.extra = old.extra
    else if (old.extra.env) item.extra = { env: old.extra.env }
    if (item.extra?.env && JSON.stringify(old.models) !== JSON.stringify(item.models)) {
      item.extra = { ...item.extra, env: Object.fromEntries(Object.entries(item.extra.env).filter(([k]) => !k.includes('_MODEL'))) }
    }
  }
  if (!old && agentId === 'claude-code' && Object.keys(modelEnv(input.env)).length) item.extra = { env: modelEnv(input.env) }
  const external = item.extra && (item.extra.ref || item.extra.table || item.extra.apiKeyHelper || Object.keys(item.extra.env || {}).some((k) => k.startsWith('CLAUDE_CODE_USE_')))
  if (!external) {
    if (!/^https?:\/\/[^\s/]+/.test(item.base)) fail('请求地址要以 http:// 或 https:// 开头')
    if (!item.key) fail('请填写 API Key')
  }
  if (/\s/.test(item.key + item.base)) fail('API Key 或地址里有空格或换行')
  if (agentId !== 'claude-code' && !item.models) fail('请填写模型')
  return item
}

export class ProviderSwitch {
  constructor({ dir = join(hsocialHome(), 'providers'), onSwitched = async () => {}, fetchImpl = fetch, ccSwitchDb = join(homedir(), '.cc-switch', 'cc-switch.db') } = {}) {
    Object.assign(this, { dir, onSwitched, fetchImpl, ccSwitchDb })
    this.storeFile = join(dir, 'providers.json')
  }

  async _store() {
    const text = await readTextIfExists(this.storeFile)
    const data = text ? JSON.parse(text) : {}
    return { version: 1, agents: isObj(data.agents) ? data.agents : {} }
  }

  _slot(store, agentId) {
    adapter(agentId)
    const slot = (store.agents[agentId] ??= {})
    if (!Array.isArray(slot.items)) slot.items = []
    return slot
  }

  _tx(work) {
    return withFileTransaction(join(this.dir, '.lock'), async () => {
      const store = await this._store()
      const result = await work(store)
      await writeFileAtomic(this.storeFile, out(store))
      return result
    })
  }

  async _texts(agentId) {
    return Promise.all(adapter(agentId).files().map(async (file) => {
      const stat = await lstat(file).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
      if (stat?.isSymbolicLink()) fail(`${basename(file)} 是符号链接，为避免把 Key 写到别处，没有改动`)
      return stat ? readFile(file, 'utf8') : null
    }))
  }

  async _apply(agentId, slot, item) {
    const ad = adapter(agentId), files = ad.files(), texts = await this._texts(agentId)
    const live = ad.read(texts)
    if (live) this._adopt(slot, live)
    else slot.prev = ad.keep?.(texts) || {}
    const next = ad.write(texts, item, slot.prev)
    await ensureDir(join(this.dir, 'backup'))
    for (const [i, file] of files.entries()) {
      if (next[i] === texts[i] || (texts[i] === null && ['', '{}'].includes(next[i].trim()))) continue
      // The file as it was before hsocial first touched it.
      if (texts[i] !== null) await writeFileAtomic(join(this.dir, 'backup', `${agentId}-${basename(file)}`), texts[i], { overwrite: false }).catch((err) => { if (err.code !== 'EEXIST') throw err })
      await writeFileAtomic(file, next[i])
    }
  }

  /** Keeps a configuration made elsewhere as a card, so switching away never loses it. */
  _adopt(slot, live) {
    const found = slot.items.find((x) => same(x, live))
    if (found) return found
    const item = { id: randomUUID().slice(0, 8), source: 'adopted', note: '', web: '', icon: '', ...live, name: live.name || hostOf(live.base) || '当前配置' }
    slot.items.push(item)
    return item
  }

  async _view(store, agentId) {
    const slot = this._slot(store, agentId), file = adapter(agentId).files()[0].replace(homedir(), '~')
    try {
      const live = adapter(agentId).read(await this._texts(agentId))
      const current = live ? inUse(slot, live)?.id || null : OFFICIAL
      return {
        file,
        current,
        unsaved: live && !current ? live.name || hostOf(live.base) || '当前配置' : null,
        unsavedTail: live && !current && live.key ? live.key.slice(-4) : '',
        unsavedBase: live && !current && live.base ? live.base.replace(/[?#].*$/, '') : '',
        items: slot.items.map(publicItem),
      }
    } catch (err) {
      return { file, current: null, unsaved: null, unsavedTail: '', unsavedBase: '', items: slot.items.map(publicItem), error: err.message }
    }
  }

  async list() {
    const store = await this._store()
    const agents = {}
    for (const id of Object.keys(ADAPTERS)) agents[id] = await this._view(store, id)
    return { agents, ccSwitch: Boolean(await lstat(this.ccSwitchDb).catch(() => null)) }
  }

  /** Whether the agent uses a provider instead of its official account. */
  async active(agentId) {
    return Boolean(adapter(agentId).read(await this._texts(agentId)))
  }

  async save(agentId, input = {}) {
    let applied = false
    await this._tx(async (store) => {
      const slot = this._slot(store, agentId)
      const at = slot.items.findIndex((x) => x.id === input.id)
      if (input.id && at < 0) fail('这个供应商已经被删除')
      const old = slot.items[at], item = clean(agentId, input, old)
      const live = old && adapter(agentId).read(await this._texts(agentId))
      if (old && inUse(slot, live) === old) {
        slot.items[at] = item
        await this._apply(agentId, { ...slot, items: [...slot.items, old] }, item)
        applied = true
      } else if (old) slot.items[at] = item
      else slot.items.push(item)
    })
    if (applied) await this.onSwitched(agentId)
    return this.list()
  }

  async use(agentId, id) {
    await this._tx(async (store) => {
      const slot = this._slot(store, agentId)
      const item = id === OFFICIAL ? null : slot.items.find((x) => x.id === id) || fail('这个供应商已经被删除')
      await this._apply(agentId, slot, item)
      slot.current = item?.id
    })
    await this.onSwitched(agentId)
    return this.list()
  }

  /** Saves the provider currently in the CLI's own config as a card. */
  async adopt(agentId) {
    await this._tx(async (store) => {
      const live = adapter(agentId).read(await this._texts(agentId)) || fail('当前用的是官方账号，没有可以保存的供应商')
      this._adopt(this._slot(store, agentId), live)
    })
    return this.list()
  }

  async remove(agentId, id) {
    await this._tx(async (store) => {
      const slot = this._slot(store, agentId), item = slot.items.find((x) => x.id === id)
      if (!item) return
      const live = adapter(agentId).read(await this._texts(agentId))
      if (inUse(slot, live) === item) fail('正在使用的供应商不能删除，请先切换到别家')
      slot.items = slot.items.filter((x) => x !== item)
    })
    return this.list()
  }

  async move(agentId, id, delta) {
    await this._tx(async (store) => {
      const { items } = this._slot(store, agentId), from = items.findIndex((x) => x.id === id), to = from + Math.sign(delta)
      if (from >= 0 && items[to]) [items[from], items[to]] = [items[to], items[from]]
    })
    return this.list()
  }

  /** Asks the provider for its model list, which also proves the address and key work. */
  async test(agentId, input = {}) {
    const old = input.id ? (await this._store()).agents[agentId]?.items?.find((x) => x.id === input.id) : null
    const base = norm(input.base || old?.base), protocol = adapter(agentId).protocol || input.protocol || old?.protocol || 'openai'
    // A saved key only ever goes to the address it was saved with.
    const key = str(input.key) || (old && norm(old.base) === base ? old.key : '')
    if (!/^https?:\/\/[^\s/]+/.test(base)) fail('请求地址要以 http:// 或 https:// 开头')
    if (!key) fail(old ? '改了地址后，请重新填写 API Key' : '请填写 API Key')
    const headers = protocol === 'gemini' ? { 'x-goog-api-key': key }
      : { authorization: `Bearer ${key}`, ...(protocol === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : {}) }
    const ask = async (url) => {
      const started = Date.now()
      try {
        const res = await this.fetchImpl(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
        const ms = Date.now() - started
        if (res.status === 401 || res.status === 403) return { status: 'auth', ms, models: [] }
        if (!res.ok) return { status: res.status < 500 ? 'reachable' : 'error', code: res.status, ms, models: [] }
        const body = await res.json().catch(() => null)
        const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null
        // A website answers any address with a page. That is not an API.
        if (!list) return { status: 'reachable', code: res.status, ms, models: [] }
        return { status: 'ok', ms, models: [...new Set(list.map((m) => str(m?.id || m?.name, 160).replace(/^models\//, '')).filter(Boolean))].slice(0, 500) }
      } catch {
        return { status: 'unreachable', ms: Date.now() - started, models: [] }
      }
    }
    // Relays are given with or without /v1. Each CLI needs one of the two, so try both and say which one works.
    let best = null
    for (const [at, path] of modelAddresses(base, protocol)) {
      const res = await ask(at + path)
      if (res.status === 'ok') return { ...res, ...(at !== base && { base: at }) }
      if (res.status === 'unreachable') return best ?? res
      if (!best || res.status === 'auth') best = res
    }
    return best
  }

  /** An address and a key are enough: finds the right path and a model, saves the card and switches to it. */
  async connect(agentId, input = {}) {
    const found = await this.test(agentId, input)
    const name = str(input.name, 60) || hostOf(found.base || norm(input.base)).replace(/^(api|www)\./, '') || '中转'
    if (found.status === 'auth') fail(`${name} 不接受这个 Key，请检查是否复制完整`)
    if (found.status === 'unreachable' || found.status === 'error') fail(`连不上 ${name}，请检查地址`)
    const mapped = agentId === 'claude-code', given = mapped ? Object.values(input.models ?? {}).some((m) => str(m)) : str(input.models)
    const models = given ? input.models : mapped ? {} : pickModel(agentId, found.models)
    if (!mapped && !models) fail(`${name} 没有提供模型列表，请填写模型名`)
    const before = new Set((await this._store()).agents[agentId]?.items?.map((x) => x.id))
    const state = await this.save(agentId, { ...input, name, base: found.base || input.base, models })
    const id = input.id || state.agents[agentId].items.find((x) => !before.has(x.id))?.id
    return this.use(agentId, id)
  }

  /** The card with its key, for sending it to another device of the user. Never returned over RPC. */
  async card(agentId, id) {
    // 'live' is what the CLI uses right now, whether or not it was ever saved as a card.
    const item = id === 'live' ? adapter(agentId).read(await this._texts(agentId)) : (await this._store()).agents[agentId]?.items?.find((x) => x.id === id)
    if (!item) fail('这个供应商已经被删除')
    if (!item.base || !item.key) fail('这个供应商依赖这台电脑上的其他配置，不能复制')
    const { id: _id, extra, ...card } = item
    return { ...card, env: modelEnv(extra?.env), name: card.name || hostOf(card.base) }
  }

  async _readCcSwitchRows() {
    const { DatabaseSync } = await import('node:sqlite')
    try {
      const db = new DatabaseSync(this.ccSwitchDb, { readOnly: true })
      try {
        return db.prepare('SELECT rowid, id, app_type, name, settings_config, website_url, category, notes, icon, meta FROM providers ORDER BY sort_index').all()
      } finally {
        db.close()
      }
    } catch { fail('读取 CC Switch 的数据失败') }
  }

  /** Lists CC Switch entries safely (no plaintext keys) so the user can choose which ones to import. */
  async previewCcSwitch() {
    const [store, rows] = await Promise.all([this._store(), this._readCcSwitchRows()])
    const items = []
    for (const row of rows) {
      const agentId = row.app_type === 'claude' ? 'claude-code' : row.app_type
      if (!Object.hasOwn(ADAPTERS, agentId) || row.category === 'official') continue
      const rowId = str(row.id, 120) || String(row.rowid)
      const live = ccSwitchItem(agentId, row)
      const slot = this._slot(store, agentId)
      const compatible = Boolean(live)
      const imported = compatible ? slot.items.some((x) => same(x, live)) : false
      items.push({
        id: rowId,
        agentId,
        name: str(row.name, 60) || (live ? hostOf(live.base) : '') || '未命名配置',
        base: live ? live.base.replace(/[?#].*$/, '') : '',
        keyTail: live?.key ? live.key.slice(-4) : '',
        models: live?.models || (agentId === 'claude-code' ? {} : ''),
        note: str(row.notes, 120),
        compatible,
        imported,
      })
    }
    return { items }
  }

  /** Copies compatible cards out of CC Switch. Ones that need its local routing are skipped. */
  async importCcSwitch(ids = null) {
    const rows = await this._readCcSwitchRows()
    const filter = Array.isArray(ids) ? new Set(ids.map((x) => str(x, 120)).filter(Boolean)) : null
    let added = 0, skipped = 0
    const agentsAdded = new Set()
    await this._tx(async (store) => {
      for (const row of rows) {
        const agentId = row.app_type === 'claude' ? 'claude-code' : row.app_type
        if (!Object.hasOwn(ADAPTERS, agentId) || row.category === 'official') continue
        const rowId = str(row.id, 120) || String(row.rowid)
        if (filter && !filter.has(rowId)) continue
        const live = ccSwitchItem(agentId, row)
        if (!live) { skipped += 1; continue }
        const { items } = this._slot(store, agentId)
        if (items.some((x) => same(x, live))) continue
        items.push({ id: randomUUID().slice(0, 8), source: 'cc-switch', ...live, name: str(row.name, 60) || hostOf(live.base), note: str(row.notes, 120), web: str(row.website_url, 300).replace(/[?#].*$/, ''), icon: str(row.icon, 40) })
        added += 1
        agentsAdded.add(agentId)
      }
    })
    return { added, skipped, agentsAdded: [...agentsAdded], ...(await this.list()) }
  }
}

function ccSwitchItem(agentId, row) {
  try {
    const s = JSON.parse(row.settings_config), meta = JSON.parse(row.meta || '{}')
    if (meta.providerType || meta.authBinding) return null
    let item = null
    if (agentId === 'claude-code' && (!meta.apiFormat || meta.apiFormat === 'anthropic')) item = claudeItem(s)
    if (agentId === 'codex' && meta.apiFormat !== 'openai_chat' && meta.apiFormat !== 'anthropic') {
      item = ADAPTERS.codex.read([s.config])
      if (item) item = { ...item, key: item.key || str(s.auth?.OPENAI_API_KEY), extra: undefined }
    }
    if (agentId === 'gemini') item = { base: str(s.env?.GOOGLE_GEMINI_BASE_URL), key: str(s.env?.GEMINI_API_KEY), models: str(s.env?.GEMINI_MODEL) }
    if (agentId === 'kimi') item = { base: str(s.provider?.base_url), key: str(s.provider?.api_key), protocol: s.provider?.type === 'anthropic' ? 'anthropic' : 'openai', models: str(Object.values(s.models || {})[0]?.model) }
    if (agentId === 'opencode' && /openai-compatible/.test(s.npm || '')) item = { base: str(s.options?.baseURL), key: str(s.options?.apiKey), models: Object.keys(s.models || {})[0] || '' }
    if (!item?.base || !item.key || (agentId !== 'claude-code' && !item.models)) return null
    return JSON.parse(JSON.stringify(item))
  } catch { return null }
}

const RPC = {
  'providers.list': (s) => s.list(),
  'providers.save': (s, p) => s.save(p.agentId, p.provider),
  'providers.connect': (s, p) => s.connect(p.agentId, p.provider),
  'providers.use': (s, p) => s.use(p.agentId, p.id),
  'providers.adopt': (s, p) => s.adopt(p.agentId),
  'providers.remove': (s, p) => s.remove(p.agentId, p.id),
  'providers.move': (s, p) => s.move(p.agentId, p.id, Number(p.delta) || 0),
  'providers.test': (s, p) => s.test(p.agentId, p.provider),
  'providers.previewCcSwitch': (s) => s.previewCcSwitch(),
  'providers.importCcSwitch': (s, p) => s.importCcSwitch(Array.isArray(p.ids) ? p.ids : null),
}
export const PROVIDER_METHODS = Object.keys(RPC)
/** Same entry for the desktop bridge and the headless daemon. */
export const providerRpc = (service, method, params = {}) => RPC[method](service, { ...params, agentId: String(params.agentId || ''), id: String(params.id || '') })
