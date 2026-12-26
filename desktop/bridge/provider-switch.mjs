import { randomUUID } from 'node:crypto'
import { lstat, readFile, rm } from 'node:fs/promises'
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
const fail = (message, code = 'PROVIDER_CONFIG') => { throw Object.assign(new Error(message), { code }) }
const CONTROL_CHARS = /[\r\n\x00-\x1f\x7f]/
const str = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const strictStr = (v, max, label) => {
  if (typeof v !== 'string') return ''
  const trimmed = v.trim()
  if (trimmed.length > max) fail(`${label}长度超出上限（最多 ${max} 字符）`)
  return trimmed
}
const maskKeyTail = (key) => (typeof key === 'string' && key.length >= 8 ? key.slice(-4) : '')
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
      for (const v of values) {
        if (v && (CONTROL_CHARS.test(v) || /\s/.test(v) || /["'`$\\]/.test(v))) {
          fail('Gemini 配置值包含不支持的换行、空格或特殊字符，没有改动')
        }
      }
      const add = this.vars.flatMap((k, i) => (values[i] ? [`${k}=${values[i]}`] : []))
      const nextEnv = `${[kept.join('\n').trimEnd(), ...add].filter(Boolean).join('\n')}\n`
      if (item) {
        const readBack = this.read([nextEnv])
        if (!readBack || readBack.base !== (item.base || '') || readBack.key !== (item.key || '') || readBack.models !== (item.models || '')) {
          fail('Gemini .env 回读校验不一致，没有改动')
        }
      }
      const s = json(settings)
      put(s, ['security', 'auth', 'selectedType'], item ? 'gemini-api-key' : prev?.auth || undefined)
      return [nextEnv, out(s)]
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
const publicItem = ({ key, extra, ...item }) => ({
  ...item,
  base: typeof item.base === 'string' ? item.base.replace(/[?#].*$/, '') : '',
  keyTail: maskKeyTail(key),
  custom: Boolean(extra?.ref || extra?.table || extra?.apiKeyHelper),
})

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
  const validSource = ['manual', 'adopted', 'cc-switch', 'deeplink'].includes(input.source) ? input.source : ''
  const source = (input.forceSource && validSource) ? validSource : (old?.source || validSource || 'manual')
  const nextBase = norm(input.base)
  const explicitKey = str(input.key)
  const canReuseOldKey = Boolean(old?.key && norm(old.base) === nextBase)
  if (old && !explicitKey && old.key && !canReuseOldKey) fail('改了地址后，请重新填写 API Key')
  const item = {
    id: old?.id || randomUUID().slice(0, 8),
    source,
    name: str(input.name, 60) || fail('请填写供应商名称'),
    note: str(input.note, 120), web: str(input.web, 300), icon: str(input.icon, 40),
    base: nextBase, key: explicitKey || (canReuseOldKey ? old.key : ''),
    models: agentId === 'claude-code'
      ? Object.fromEntries(Object.keys(CLAUDE_MODELS).map((r) => [r, str(input.models?.[r], 160)]))
      : str(input.models, 160),
  }
  if (agentId === 'kimi') item.protocol = input.protocol === 'anthropic' ? 'anthropic' : 'openai'
  if (agentId === 'claude-code' && (input.keyField || old?.keyField) === 'ANTHROPIC_API_KEY') item.keyField = 'ANTHROPIC_API_KEY'
  if (item.web && !/^https?:\/\//i.test(item.web)) item.web = ''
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
    if (!/^https?:\/\/[^\s/]+/i.test(item.base)) fail('请求地址要以 http:// 或 https:// 开头')
    if (!item.key) fail('请填写 API Key')
  }
  if (/[\s\x00-\x1f\x7f]/.test(item.key + item.base)) fail('API Key 或地址里有空格、换行或非法控制字符')
  const modelValues = isObj(item.models) ? Object.values(item.models) : [item.models]
  if (modelValues.some((m) => CONTROL_CHARS.test(String(m || '')))) fail('模型名包含非法换行或控制字符')
  if (agentId === 'gemini' && modelValues.some((m) => /[\s"'`$\\]/.test(String(m || '')))) fail('Gemini 模型名包含不支持的空格或特殊字符')
  if (CONTROL_CHARS.test(item.name) || CONTROL_CHARS.test(item.note) || CONTROL_CHARS.test(item.web) || CONTROL_CHARS.test(item.icon)) {
    fail('供应商名称或备注包含非法换行或控制字符')
  }
  if (agentId !== 'claude-code' && !item.models) fail('请填写模型')
  return item
}

export class ProviderSwitch {
  constructor({ dir = join(hsocialHome(), 'providers'), onSwitched = async () => {}, fetchImpl = fetch, ccSwitchDb = join(homedir(), '.cc-switch', 'cc-switch.db') } = {}) {
    Object.assign(this, { dir, onSwitched, fetchImpl, ccSwitchDb })
    this.storeFile = join(dir, 'providers.json')
    this._staged = new Map()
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
      const rollbacks = []
      const registerRollback = (fn) => { if (typeof fn === 'function') rollbacks.push(fn) }
      try {
        const result = await work(store, registerRollback)
        await writeFileAtomic(this.storeFile, out(store))
        return result
      } catch (err) {
        let rollbackFailed = false
        for (const fn of rollbacks.reverse()) {
          try { await fn() } catch { rollbackFailed = true }
        }
        if (rollbackFailed && err && typeof err === 'object') err.rollbackFailed = true
        throw err
      }
    })
  }

  async _texts(agentId) {
    return Promise.all(adapter(agentId).files().map(async (file) => {
      const stat = await lstat(file).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)))
      if (stat?.isSymbolicLink()) fail(`${basename(file)} 是符号链接，为避免把 Key 写到别处，没有改动`)
      return stat ? readFile(file, 'utf8') : null
    }))
  }

  async _apply(agentId, slot, item, { extraKnown = [], registerRollback = null } = {}) {
    const ad = adapter(agentId), files = ad.files(), texts = await this._texts(agentId)
    const live = ad.read(texts)
    if (live) this._adopt(slot, live, extraKnown)
    else slot.prev = ad.keep?.(texts) || {}
    const next = ad.write(texts, item, slot.prev)
    await ensureDir(join(this.dir, 'backup'))
    const written = []
    const restoreWritten = async () => {
      let failed = null
      for (const [file, prevText] of written.splice(0).reverse()) {
        try {
          if (prevText === null) await rm(file, { force: true })
          else await writeFileAtomic(file, prevText)
        } catch (restoreErr) {
          failed = restoreErr
        }
      }
      if (failed) throw failed
    }
    try {
      for (const [i, file] of files.entries()) {
        if (next[i] === texts[i] || (texts[i] === null && ['', '{}'].includes(next[i].trim()))) continue
        // The file as it was before hsocial first touched it.
        if (texts[i] !== null) await writeFileAtomic(join(this.dir, 'backup', `${agentId}-${basename(file)}`), texts[i], { overwrite: false }).catch((err) => { if (err.code !== 'EEXIST') throw err })
        await writeFileAtomic(file, next[i])
        written.push([file, texts[i]])
      }
    } catch (err) {
      try { await restoreWritten() } catch { if (err && typeof err === 'object') err.rollbackFailed = true }
      throw err
    }
    if (written.length && registerRollback) registerRollback(restoreWritten)
  }

  /** Keeps a configuration made elsewhere as a card, so switching away never loses it. */
  _adopt(slot, live, extraKnown = []) {
    const found = slot.items.find((x) => same(x, live)) || extraKnown.find((x) => same(x, live))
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
        unsavedTail: live && !current ? maskKeyTail(live.key) : '',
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

  async _saveCard(agentId, input = {}, { applyIfActive = true, rejectIfActive = false, onPersisted = null } = {}) {
    let applied = false
    let savedId = ''
    await this._tx(async (store, registerRollback) => {
      const slot = this._slot(store, agentId)
      const at = slot.items.findIndex((x) => x.id === input.id)
      if (input.id && at < 0) fail('这个供应商已经被删除')
      const old = slot.items[at], item = clean(agentId, input, old)
      savedId = item.id
      const live = old && adapter(agentId).read(await this._texts(agentId))
      const isActive = Boolean(old && inUse(slot, live) === old)
      if (isActive && rejectIfActive) {
        fail('该卡片当前正在使用中，为避免改动运行中的 CLI 配置，请取消覆盖另存为新卡片或直接启用', 'ACTIVE_CARD_SAVE_ONLY')
      }
      if (isActive && applyIfActive) {
        slot.items[at] = item
        await this._apply(agentId, slot, item, { extraKnown: [old], registerRollback })
        applied = true
      } else if (old) slot.items[at] = item
      else slot.items.push(item)
    })
    onPersisted?.()
    if (applied) await this.onSwitched(agentId)
    return { state: await this.list(), savedId, applied }
  }

  async save(agentId, input = {}) {
    return (await this._saveCard(agentId, input, { applyIfActive: true })).state
  }

  /** Atomically saves/updates a provider card and activates it in one file transaction with an explicit ID. */
  async saveAndUse(agentId, input = {}, { onPersisted = null } = {}) {
    await this._tx(async (store, registerRollback) => {
      const slot = this._slot(store, agentId)
      const at = slot.items.findIndex((x) => x.id === input.id)
      if (input.id && at < 0) fail('这个供应商已经被删除')
      const old = slot.items[at], item = clean(agentId, input, old)
      if (old) slot.items[at] = item
      else slot.items.push(item)
      await this._apply(agentId, slot, item, { extraKnown: old ? [old] : [], registerRollback })
      slot.current = item.id
    })
    onPersisted?.()
    await this.onSwitched(agentId)
    return this.list()
  }

  async use(agentId, id) {
    await this._tx(async (store, registerRollback) => {
      const slot = this._slot(store, agentId)
      const item = id === OFFICIAL ? null : slot.items.find((x) => x.id === id) || fail('这个供应商已经被删除')
      await this._apply(agentId, slot, item, { registerRollback })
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
        return {
          status: 'ok',
          ms,
          models: [...new Set(
            list
              .map((m) => str(m?.id || m?.name, 160).replace(/^models\//, ''))
              .filter((id) => Boolean(id) && !CONTROL_CHARS.test(id) && !/\s/.test(id)),
          )].slice(0, 500),
        }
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
    if (found.status === 'auth') fail(`${name} 不接受这个 Key，请检查是否复制完整`, 'PROBE_AUTH_FAILED')
    if (found.status === 'unreachable' || found.status === 'error') fail(`连不上 ${name}，请检查地址`, 'PROBE_UNREACHABLE')
    const mapped = agentId === 'claude-code', given = mapped ? Object.values(input.models ?? {}).some((m) => str(m)) : str(input.models)
    const models = given ? input.models : mapped ? {} : pickModel(agentId, found.models)
    if (!mapped && !models) fail(`${name} 没有提供模型列表，请填写模型名`, 'PROBE_NO_MODELS')
    return this.saveAndUse(agentId, { ...input, name, base: found.base || input.base, models })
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
        keyTail: maskKeyTail(live?.key),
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

  _deleteStaged(id) {
    const entry = this._staged.get(id)
    if (entry?.timer) clearTimeout(entry.timer)
    this._staged.delete(id)
  }

  _pruneStaged(now = Date.now()) {
    for (const [id, entry] of this._staged) {
      if (entry.state !== 'committing' && now - entry.createdAt > STAGED_TTL_MS) {
        this._deleteStaged(id)
      }
    }
    while (this._staged.size > STAGED_MAX) {
      let victim = null
      for (const [id, entry] of this._staged) {
        if (entry.state !== 'committing') { victim = id; break }
      }
      if (!victim) break
      this._deleteStaged(victim)
    }
  }

  _getStaged(ticketId, { allowCommitting = false } = {}) {
    this._pruneStaged()
    const key = str(ticketId, 80)
    const entry = key ? this._staged.get(key) : null
    if (!entry || entry.state === 'consumed') fail('导入链接已过期或已取消，请重新点击导入')
    if (!allowCommitting && entry.state === 'committing') fail('该导入请求正在执行中，请勿重复提交', 'COMMIT_IN_PROGRESS')
    if (entry.state === 'uncertain') fail('上一次远端导入结果未确认，为避免重复写入，请先检查目标设备列表后重新发起导入', 'COMMIT_UNCERTAIN')
    return { key, entry }
  }

  _resolveStaged(ticketId, overrides = {}) {
    const { key: id, entry } = this._getStaged(ticketId)
    const { parsed } = entry
    const agentId = str(overrides.agentId, 40) || parsed.agentId
    adapter(agentId)

    const primaryUrl = new URL(parsed.base)
    const alternateUrls = parsed.alternateEndpoints.map((u) => new URL(u))
    const rawBase = strictStr(overrides.base, 2000, '请求地址')
    const base = rawBase ? safeHttpUrl(rawBase, '请求地址', { stripTrailingSlash: true, forbidQueryHash: true }) : parsed.base
    const candidateUrl = new URL(base)
    if (primaryUrl.protocol === 'https:' && candidateUrl.protocol !== 'https:') {
      fail('禁止将 HTTPS 导入地址降级为明文 HTTP', 'INSECURE_DOWNGRADE')
    }
    const isPrimaryOrigin = candidateUrl.origin === primaryUrl.origin
    const matchesAltOrigin = alternateUrls.some((alt) => alt.origin === candidateUrl.origin)
    if (!isPrimaryOrigin && !matchesAltOrigin) {
      fail('为防止密钥泄露，不能将导入链接中的 API Key 发送到其他域名', 'ORIGIN_MISMATCH')
    }
    if (!isPrimaryOrigin && overrides.confirmAlternateOrigin !== true) {
      fail(`该备用线路指向不同域名（${candidateUrl.origin}），请先确认后再继续`, 'CROSS_ORIGIN_CONFIRM_REQUIRED')
    }

    const name = str(overrides.name, 60) || parsed.name
    const note = overrides.note !== undefined ? str(overrides.note, 120) : parsed.note
    const rawWeb = overrides.web !== undefined ? strictStr(overrides.web, 300, '官网地址') : parsed.web
    const web = rawWeb ? safeHttpUrl(rawWeb, '官网地址', { stripQueryHash: true }) : ''
    const icon = parsed.icon
    const protocol = agentId === 'kimi'
      ? (str(overrides.protocol, 20) || parsed.protocol || 'openai') === 'anthropic' ? 'anthropic' : 'openai'
      : undefined
    const keyField = agentId === 'claude-code'
      ? (str(overrides.keyField, 40) || parsed.keyField) === 'ANTHROPIC_API_KEY' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'
      : undefined

    let models
    if (agentId === 'claude-code') {
      const src = overrides.models !== undefined ? overrides.models : parsed.models
      if (isObj(src)) {
        models = Object.fromEntries(Object.keys(CLAUDE_MODELS).map((r) => [r, strictStr(src[r], 160, `${r} 模型`)]))
      } else {
        const single = strictStr(src, 160, '模型')
        models = { sonnet: single, opus: single, haiku: single }
      }
    } else {
      const src = overrides.models !== undefined ? overrides.models : parsed.models
      models = isObj(src)
        ? strictStr(src.sonnet || src.opus || src.haiku, 160, '模型')
        : strictStr(src, 160, '模型')
    }

    const replaceId = agentId === parsed.agentId ? (str(overrides.replaceId, 60) || undefined) : undefined
    const provider = {
      ...(replaceId ? { id: replaceId } : {}),
      source: 'deeplink',
      forceSource: true,
      name,
      note,
      web,
      icon,
      base,
      key: parsed.key,
      models,
      ...(protocol ? { protocol } : {}),
      ...(keyField ? { keyField } : {}),
    }
    return { ticketId: id, entry, agentId, provider, parsed }
  }

  /** Parses and stages a deep link in memory (never disk) and returns a redacted preview only. */
  async stageDeepLink(rawUrl, { allowCompatSchemes = false } = {}) {
    const parsed = parseProviderDeepLink(rawUrl, { allowCompatSchemes })
    const store = await this._store()
    const slot = this._slot(store, parsed.agentId)
    let live = null
    try { live = adapter(parsed.agentId).read(await this._texts(parsed.agentId)) } catch {}
    const activeCard = live ? inUse(slot, live) : null
    const candidate = { base: parsed.base, key: parsed.key }
    const duplicate = slot.items.find((x) => same(x, candidate))
    const targetHost = hostOf(parsed.base)
    const existingByHost = !duplicate && targetHost
      ? slot.items.find((x) => hostOf(x.base) === targetHost)
      : null

    // Enforce cap synchronously right before insert so concurrent stage calls never exceed STAGED_MAX.
    this._pruneStaged()
    while (this._staged.size >= STAGED_MAX) {
      let victim = null
      for (const [id, entry] of this._staged) {
        if (entry.state !== 'committing') { victim = id; break }
      }
      if (!victim) fail('当前待确认的导入请求过多，请先完成或取消已有请求')
      this._deleteStaged(victim)
    }

    const ticketId = randomUUID()
    const timer = setTimeout(() => {
      const current = this._staged.get(ticketId)
      if (current && current.state !== 'committing') this._deleteStaged(ticketId)
    }, STAGED_TTL_MS)
    if (typeof timer.unref === 'function') timer.unref()

    this._staged.set(ticketId, { parsed, createdAt: Date.now(), state: 'staged', timer })
    const primaryUrl = new URL(parsed.base)
    return {
      ticketId,
      scheme: parsed.scheme,
      agentId: parsed.agentId,
      name: parsed.name,
      base: parsed.base,
      alternateEndpoints: parsed.alternateEndpoints,
      keyTail: maskKeyTail(parsed.key),
      keyField: parsed.keyField,
      protocol: parsed.protocol,
      models: parsed.models,
      web: parsed.web,
      note: parsed.note,
      icon: parsed.icon,
      sourceHost: targetHost,
      sourceOrigin: primaryUrl.origin,
      file: adapter(parsed.agentId).files()[0].replace(homedir(), '~'),
      duplicate: duplicate ? { id: duplicate.id, name: duplicate.name, active: activeCard === duplicate } : null,
      existingByHost: existingByHost ? { id: existingByHost.id, name: existingByHost.name, keyTail: maskKeyTail(existingByHost.key), active: activeCard === existingByHost } : null,
      ignoredFields: parsed.ignoredFields,
    }
  }

  /** Tests connectivity for a staged deep link without exposing or forwarding its key to another origin. */
  async testStagedDeepLink(ticketId, overrides = {}) {
    const { agentId, provider } = this._resolveStaged(ticketId, overrides)
    return this.test(agentId, { base: provider.base, key: provider.key, protocol: provider.protocol })
  }

  /** Atomically acquires exclusive commit ownership of a staged ticket for encrypted peer forwarding. */
  beginStagedPeerCommit(ticketId, overrides = {}) {
    const { ticketId: id, entry, agentId, provider } = this._resolveStaged(ticketId, overrides)
    entry.state = 'committing'
    const { id: _ignoreLocalId, forceSource: _ignoreForce, ...peerProvider } = provider
    return { ticketId: id, agentId, provider: peerProvider }
  }

  finishStagedPeerCommit(ticketId, outcome) {
    const entry = this._staged.get(str(ticketId, 80))
    if (!entry) return
    if (outcome === 'consumed') {
      entry.state = 'consumed'
      this._deleteStaged(str(ticketId, 80))
    } else if (outcome === 'uncertain') {
      entry.state = 'uncertain'
    } else {
      entry.state = 'staged'
    }
  }

  /** Resolves a staged deep link payload for read-only connectivity testing on a paired peer. */
  resolveStagedForPeer(ticketId, overrides = {}) {
    const { agentId, provider } = this._resolveStaged(ticketId, overrides)
    const { id: _ignoreLocalId, forceSource: _ignoreForce, ...peerProvider } = provider
    return { agentId, provider: peerProvider }
  }

  /**
   * Commits a staged deep link locally with exclusive ticket locking:
   * - `save`: saves card ONLY, refuses to overwrite an active card so running CLI config is never touched.
   * - `apply`: atomically saves & activates in a single file transaction without network probe.
   * - `connect`: probes `/models` (requiring `status === 'ok'`), then atomically saves & activates.
   */
  async commitStagedDeepLink(ticketId, overrides = {}) {
    const { ticketId: id, entry, agentId, provider } = this._resolveStaged(ticketId, overrides)
    const mode = overrides.mode === 'save' || overrides.mode === 'apply' ? overrides.mode : 'connect'
    entry.state = 'committing'
    let persisted = false
    const markConsumed = () => {
      persisted = true
      entry.state = 'consumed'
      this._deleteStaged(id)
    }
    try {
      let state
      if (mode === 'save') {
        const res = await this._saveCard(agentId, provider, { applyIfActive: false, rejectIfActive: true, onPersisted: markConsumed })
        state = res.state
      } else if (mode === 'apply') {
        state = await this.saveAndUse(agentId, provider, { onPersisted: markConsumed })
      } else {
        const found = await this.test(agentId, { base: provider.base, key: provider.key, protocol: provider.protocol })
        const name = provider.name || hostOf(found.base || provider.base).replace(/^(api|www)\./, '') || '中转'
        if (found.status === 'auth') fail(`${name} 不接受这个 Key，请检查是否复制完整`, 'PROBE_AUTH_FAILED')
        if (found.status === 'unreachable' || found.status === 'error') fail(`连不上 ${name}，请检查地址或代理`, 'PROBE_UNREACHABLE')
        if (found.status !== 'ok') {
          fail(`${name} 未返回标准模型列表（HTTP ${found.code ?? '未知'}）；如确认该服务可用，可点击「跳过检测直接启用」`, 'PROBE_NO_MODELS')
        }
        const mapped = agentId === 'claude-code'
        const given = mapped ? Object.values(provider.models ?? {}).some((m) => str(m)) : str(provider.models)
        const models = given ? provider.models : mapped ? {} : pickModel(agentId, found.models)
        if (!mapped && !models) fail(`${name} 返回的模型列表为空，请手动填写模型名`, 'PROBE_NO_MODELS')
        state = await this.saveAndUse(agentId, { ...provider, name, base: found.base || provider.base, models }, { onPersisted: markConsumed })
      }
      if (!persisted) markConsumed()
      return { state, agentId, applied: mode !== 'save' }
    } catch (err) {
      if (!persisted && this._staged.get(id) === entry) {
        entry.state = err?.rollbackFailed ? 'uncertain' : 'staged'
      }
      throw err
    }
  }

  discardStagedDeepLink(ticketId) {
    const key = str(ticketId, 80)
    const entry = key ? this._staged.get(key) : null
    if (entry?.state === 'committing') fail('该导入请求正在执行中，无法取消', 'COMMIT_IN_PROGRESS')
    if (key) this._deleteStaged(key)
    return { ok: true }
  }
}

const STAGED_TTL_MS = 15 * 60_000
const STAGED_MAX = 20
const MAX_DEEPLINK_LEN = 32_768
const MAX_DEEPLINK_CONFIG_LEN = 65_536
const CONTROL_OR_SPACE = /[\s\x00-\x1f\x7f]/
const SAFE_ICON = /^[a-z0-9_-]{1,40}$/
const DEEPLINK_APPS = new Map([
  ['claude', 'claude-code'],
  ['claude-code', 'claude-code'],
  ['claudecode', 'claude-code'],
  ['codex', 'codex'],
  ['openai', 'codex'],
  ['gemini', 'gemini'],
  ['gemini-cli', 'gemini'],
  ['kimi', 'kimi'],
  ['kimi-code', 'kimi'],
  ['qwen', 'qwen'],
  ['qwen-code', 'qwen'],
  ['opencode', 'opencode'],
])

function safeHttpUrl(raw, label, { stripTrailingSlash = false, stripQueryHash = false, forbidQueryHash = false } = {}) {
  const value = strictStr(raw, 2000, label)
  if (!value || CONTROL_OR_SPACE.test(value)) fail(`${label}格式无效`)
  let parsed
  try { parsed = new URL(value) } catch { fail(`${label}不是有效的 URL`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail(`${label}仅支持 http:// 或 https://`)
  if (parsed.username || parsed.password) fail(`${label}不能包含用户名或密码`)
  if (forbidQueryHash && (parsed.search || parsed.hash)) fail(`${label}不能包含查询参数或锚点`)
  let result = stripQueryHash ? `${parsed.origin}${parsed.pathname}` : parsed.href
  if (stripTrailingSlash) result = result.replace(/\/+$/, '')
  return result
}

function decodeBase64Utf8(raw) {
  const cleaned = String(raw || '').replace(/\s+/g, '')
  if (!cleaned || cleaned.length > MAX_DEEPLINK_CONFIG_LEN) return null
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/')
  const pad = normalized.length % 4
  const padded = pad ? `${normalized}${'='.repeat(4 - pad)}` : normalized
  if (!/^[A-Za-z0-9+/]+=*$/.test(padded)) return null
  return Buffer.from(padded, 'base64').toString('utf8')
}

function extractSafeDeepLinkConfig(agentId, rawConfig, configFormat, ignoredFields) {
  const empty = { base: '', key: '', keyField: '', protocol: '', model: '', sonnet: '', opus: '', haiku: '' }
  if (!rawConfig) return empty
  const decoded = decodeBase64Utf8(rawConfig)
  if (decoded === null) {
    ignoredFields.push('config（解码失败已忽略）')
    return empty
  }
  const rawStr = (v) => (typeof v === 'string' ? v.trim() : '')
  const format = str(configFormat, 16).toLowerCase()
  try {
    if (agentId === 'codex') {
      let tomlObj = null
      let jsonObj = null
      if (format === 'toml') {
        tomlObj = parseToml(decoded)
      } else {
        jsonObj = JSON.parse(decoded)
        if (!isObj(jsonObj)) throw new Error('not object')
        if (typeof jsonObj.config === 'string' && jsonObj.config.trim()) {
          tomlObj = parseToml(jsonObj.config)
        }
      }
      if (isObj(tomlObj)) {
        const providerId = str(tomlObj.model_provider, 80)
        const prov = providerId && isObj(tomlObj.model_providers?.[providerId]) ? tomlObj.model_providers[providerId] : null
        if (isObj(tomlObj.mcp_servers) && Object.keys(tomlObj.mcp_servers).length) ignoredFields.push('mcp_servers')
        if (isObj(prov?.http_headers) && Object.keys(prov.http_headers).length) ignoredFields.push('http_headers')
        return {
          ...empty,
          base: rawStr(prov?.base_url),
          key: rawStr(prov?.experimental_bearer_token) || rawStr(jsonObj?.auth?.OPENAI_API_KEY),
          model: rawStr(tomlObj.model),
        }
      }
      return { ...empty, key: rawStr(jsonObj?.auth?.OPENAI_API_KEY) }
    }

    const obj = JSON.parse(decoded)
    if (!isObj(obj)) throw new Error('not object')
    if (agentId === 'claude-code') {
      if (obj.apiKeyHelper) ignoredFields.push('apiKeyHelper')
      if (obj.hooks) ignoredFields.push('hooks')
      if (obj.permissions) ignoredFields.push('permissions')
      const env = isObj(obj.env) ? obj.env : {}
      if (Object.keys(env).some((k) => k.startsWith('CLAUDE_CODE_USE_'))) ignoredFields.push('CLAUDE_CODE_USE_*')
      const authToken = rawStr(env.ANTHROPIC_AUTH_TOKEN)
      const apiKey = rawStr(env.ANTHROPIC_API_KEY)
      return {
        ...empty,
        base: rawStr(env.ANTHROPIC_BASE_URL),
        key: authToken || apiKey,
        keyField: !authToken && apiKey ? 'ANTHROPIC_API_KEY' : '',
        sonnet: rawStr(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
        opus: rawStr(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
        haiku: rawStr(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
        model: rawStr(env.ANTHROPIC_MODEL || (typeof obj.model === 'string' ? obj.model : '')),
      }
    }
    if (agentId === 'gemini') {
      const env = isObj(obj.env) ? obj.env : {}
      return {
        ...empty,
        base: rawStr(env.GOOGLE_GEMINI_BASE_URL),
        key: rawStr(env.GEMINI_API_KEY),
        model: rawStr(env.GEMINI_MODEL),
      }
    }
    if (agentId === 'kimi') {
      const firstModel = isObj(obj.models) ? Object.values(obj.models).find((m) => isObj(m) && rawStr(m.model)) : null
      return {
        ...empty,
        base: rawStr(obj.provider?.base_url),
        key: rawStr(obj.provider?.api_key),
        protocol: str(obj.provider?.type, 20).toLowerCase(),
        model: rawStr(firstModel?.model),
      }
    }
    if (agentId === 'qwen') {
      return {
        ...empty,
        base: rawStr(obj.baseUrl || obj.options?.baseURL),
        key: rawStr(obj.apiKey || obj.options?.apiKey),
        model: rawStr(obj.model),
      }
    }
    if (agentId === 'opencode') {
      const firstKey = isObj(obj.models) ? Object.keys(obj.models)[0] || '' : ''
      return {
        ...empty,
        base: rawStr(obj.options?.baseURL),
        key: rawStr(obj.options?.apiKey),
        model: rawStr(firstKey),
      }
    }
    return empty
  } catch {
    ignoredFields.push('config（格式无法解析已忽略）')
    return empty
  }
}

/**
 * Parses an hsocial://v1/import (or compatible ccswitch:// / hrouter:// when pasted manually)
 * provider deep link into a strictly validated, allowlisted provider draft.
 * Never evaluates scripts, never fetches remote URLs, and never imports command-executing fields.
 */
export function parseProviderDeepLink(rawUrl, { allowCompatSchemes = false } = {}) {
  if (typeof rawUrl !== 'string') fail('导入链接无效')
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_DEEPLINK_LEN) fail('导入链接为空或长度超出限制')

  let url
  try { url = new URL(trimmed) } catch { fail('导入链接不是有效的 URL') }

  const scheme = url.protocol.replace(/:$/, '').toLowerCase()
  const allowedSchemes = allowCompatSchemes ? ['hsocial', 'ccswitch', 'hrouter'] : ['hsocial']
  if (!allowedSchemes.includes(scheme)) {
    fail(allowCompatSchemes ? `不支持的链接协议：${scheme}://` : `仅支持 hsocial:// 协议链接`)
  }

  const host = url.hostname.toLowerCase()
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const isV1Import = host === 'v1' && path === '/import'
  const isShortImport = host === 'import' && path === '/'
  if (!isV1Import && !isShortImport) {
    fail('不支持的导入路径，请使用 hsocial://v1/import?...')
  }

  const params = url.searchParams
  for (const keyName of ['resource', 'app', 'endpoint', 'baseUrl', 'base', 'apiKey', 'key']) {
    if (params.getAll(keyName).length > 1) fail(`导入链接包含重复参数：${keyName}`)
  }

  const resource = str(params.get('resource') || (isShortImport ? 'provider' : ''), 40).toLowerCase()
  if (resource !== 'provider') {
    fail(`当前仅支持导入供应商（resource=provider），不支持 ${resource || '空资源类型'}`)
  }

  const rawApp = str(params.get('app'), 40).toLowerCase()
  const agentId = DEEPLINK_APPS.get(rawApp)
  if (!agentId) {
    fail(`不支持的目标智能体「${rawApp || '未指定'}」，目前支持 claude、codex、gemini、kimi、qwen、opencode`)
  }

  const apiFormat = str(params.get('apiFormat') || params.get('api_format'), 40).toLowerCase()
  if (agentId === 'claude-code' && apiFormat && apiFormat !== 'anthropic') {
    fail(`Claude Code 仅支持 Anthropic 格式接口，不支持 ${apiFormat}`)
  }
  if (agentId === 'codex' && (apiFormat === 'openai_chat' || apiFormat === 'anthropic')) {
    fail(`Codex 仅支持 OpenAI Responses 接口，不支持 ${apiFormat}`)
  }

  const ignoredFields = []
  if (params.get('usageScript') || params.get('usageEnabled')) ignoredFields.push('usageScript（安全策略：不执行外部脚本）')
  if (params.get('configUrl')) ignoredFields.push('configUrl（安全策略：不拉取远程配置）')

  const cfg = extractSafeDeepLinkConfig(agentId, params.get('config'), params.get('configFormat'), ignoredFields)

  const rawEndpointList = strictStr(params.get('endpoint') || params.get('baseUrl') || params.get('base') || cfg.base, 4000, '请求地址')
  const endpoints = []
  let primaryProto = ''
  for (const part of rawEndpointList.split(',')) {
    const cleaned = part.trim()
    if (!cleaned) continue
    const valid = safeHttpUrl(cleaned, '请求地址', { stripTrailingSlash: true, forbidQueryHash: true })
    const proto = new URL(valid).protocol
    if (!primaryProto) {
      primaryProto = proto
    } else if (primaryProto === 'https:' && proto !== 'https:') {
      ignoredFields.push('明文 HTTP 备用线路（禁止从 HTTPS 降级）')
      continue
    }
    if (!endpoints.includes(valid)) endpoints.push(valid)
  }
  if (!endpoints.length) fail('导入链接缺少有效的请求地址（endpoint）')

  const base = endpoints[0]
  const alternateEndpoints = endpoints.slice(1, 6)

  const key = strictStr(params.get('apiKey') || params.get('key') || cfg.key, 2000, 'API Key')
  if (!key) fail('导入链接缺少 API Key（apiKey）')
  if (CONTROL_OR_SPACE.test(key)) fail('导入链接中的 API Key 包含非法空白或控制字符')

  const rawHomepage = strictStr(params.get('homepage') || params.get('web'), 300, '官网地址')
  const web = rawHomepage ? safeHttpUrl(rawHomepage, '官网地址', { stripQueryHash: true }) : ''
  const name = str(params.get('name'), 60) || hostOf(base).replace(/^(api|www)\./, '') || '导入供应商'
  const note = str(params.get('notes') || params.get('note'), 120)
  if (CONTROL_CHARS.test(name) || CONTROL_CHARS.test(note)) fail('导入链接中的名称或备注包含非法换行或控制字符')
  const rawIcon = str(params.get('icon'), 40).toLowerCase()
  const icon = SAFE_ICON.test(rawIcon) ? rawIcon : ''

  let models
  if (agentId === 'claude-code') {
    const sonnet = strictStr(params.get('sonnetModel') || cfg.sonnet, 160, 'Sonnet 模型')
    const opus = strictStr(params.get('opusModel') || cfg.opus, 160, 'Opus 模型')
    const haiku = strictStr(params.get('haikuModel') || cfg.haiku, 160, 'Haiku 模型')
    const fallbackModel = strictStr(params.get('model') || cfg.model, 160, '模型')
    for (const m of [sonnet, opus, haiku, fallbackModel]) {
      if (CONTROL_CHARS.test(m)) fail('导入链接中的模型名包含非法换行或控制字符')
    }
    models = (!sonnet && !opus && !haiku && fallbackModel)
      ? { sonnet: fallbackModel, opus: fallbackModel, haiku: fallbackModel }
      : { sonnet, opus, haiku }
  } else {
    models = strictStr(params.get('model') || cfg.model, 160, '模型')
    if (CONTROL_CHARS.test(models)) fail('导入链接中的模型名包含非法换行或控制字符')
    if (agentId === 'gemini' && /[\s"'`$\\]/.test(models)) fail('Gemini 模型名包含不支持的空格或特殊字符')
  }

  const rawProtocol = (str(params.get('protocol'), 20).toLowerCase() || apiFormat || cfg.protocol)
  const protocol = agentId === 'kimi' ? (rawProtocol === 'anthropic' ? 'anthropic' : 'openai') : undefined
  const rawKeyField = str(params.get('keyField') || cfg.keyField, 40)
  const keyField = agentId === 'claude-code'
    ? (rawKeyField === 'ANTHROPIC_API_KEY' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN')
    : undefined

  return {
    scheme,
    agentId,
    name,
    base,
    alternateEndpoints,
    key,
    keyField,
    protocol,
    models,
    web,
    note,
    icon,
    ignoredFields: [...new Set(ignoredFields)],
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
  'providers.apply': (s, p) => s.saveAndUse(p.agentId, p.provider),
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
