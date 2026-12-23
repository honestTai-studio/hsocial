// 自建私有中继服务器管理 + 本地更新偏好配置（纯本地免登架构，不含云账号体系与官方免费中继）
// 安全边界：
// - 自建中继访问密钥仅保存在 ~/.hsocial/workspace-account.json（0700 目录 / 0600 文件 / O_NOFOLLOW 原子写）；
// - 任何 RPC 返回值、日志或报错均绝不输出明文 accessKey。
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileTransaction, writeFileAtomic } from '../../dist/core/fsutil.js'
import { hsocialHome } from '../../dist/core/paths.js'

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const ACCESS_KEY_RE = /^hrk_[A-Za-z0-9_-]{8,128}$/

function normalizeOriginUrl(raw, { allowHttpLocal = true } = {}) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) throw new Error('地址不能为空')
  if (/[\s\x00-\x1f]/.test(trimmed)) throw new Error('地址包含非法空白或控制字符')
  let u
  try {
    u = new URL(trimmed)
  } catch {
    throw new Error('请输入有效的 http:// 或 https:// 地址')
  }
  if (u.username || u.password) throw new Error('地址中不得包含明文账密')
  const isHttps = u.protocol === 'https:'
  const isHttp = u.protocol === 'http:'
  if (!isHttps && !isHttp) throw new Error('仅支持 https:// 或 http:// 协议')
  if (isHttp && !allowHttpLocal) {
    const h = u.hostname.toLowerCase()
    const isLocal = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(h)
    if (!isLocal) throw new Error('公网地址必须使用 https:// 加密协议')
  }
  return u.origin
}

export function splitRelayUrlAndKey(rawUrl, explicitKey = '') {
  const text = String(rawUrl || '').trim()
  if (!text) throw new Error('请输入中继服务器地址')
  let basePart = text
  let hashKey = ''
  const hashIdx = text.indexOf('#')
  if (hashIdx >= 0) {
    basePart = text.slice(0, hashIdx)
    const params = new URLSearchParams(text.slice(hashIdx + 1))
    hashKey = (params.get('key') || '').trim()
  }
  const origin = normalizeOriginUrl(basePart, { allowHttpLocal: true })
  const key = String(explicitKey || hashKey || '').trim()
  if (key && key.length > 256) throw new Error('访问密钥长度超出限制')
  return { origin, accessKey: key || null }
}

export function maskSecretHint(secret) {
  if (!secret || typeof secret !== 'string') return null
  if (secret.length <= 8) return '••••••••'
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`
}

function defaultState() {
  return {
    v: 2,
    relays: [], // [{ id, name, url, accessKey, region, createdAt, updatedAt, lastLatencyMs, lastCheckedAt, lastStatus, lastError }]
    updatePrefs: {
      channel: 'stable', // 'stable' | 'beta'
      autoCheck: true,
      feedNote: '',
    },
  }
}

async function readPrivateJson(filePath) {
  let st
  try {
    st = await lstat(filePath)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('配置文件禁止符号链接')
  }
  const fh = await open(filePath, constants.O_RDONLY | NO_FOLLOW)
  try {
    const raw = await fh.readFile('utf8')
    return JSON.parse(raw)
  } finally {
    await fh.close()
  }
}

export class AccountAndRelayStore {
  constructor({ homeDir = null, fetchImpl = globalThis.fetch } = {}) {
    this.dir = homeDir || hsocialHome()
    this.filePath = join(this.dir, 'workspace-account.json')
    this.lockPath = `${this.filePath}.lock`
    this.fetchImpl = fetchImpl
    this.state = defaultState()
    this._loaded = false
  }

  async _ensureLoaded() {
    if (this._loaded) return this.state
    try {
      const parsed = await readPrivateJson(this.filePath)
      if (parsed && typeof parsed === 'object') {
        const base = defaultState()
        this.state = {
          ...base,
          relays: Array.isArray(parsed.relays) ? parsed.relays : [],
          updatePrefs: {
            ...base.updatePrefs,
            ...(parsed.updatePrefs && typeof parsed.updatePrefs === 'object' ? parsed.updatePrefs : {}),
          },
        }
      }
    } catch {
      this.state = defaultState()
    }
    this._loaded = true
    return this.state
  }

  async _mutate(fn) {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    return withFileTransaction(this.lockPath, async () => {
      this._loaded = false
      await this._ensureLoaded()
      const res = await fn(this.state)
      await writeFileAtomic(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`)
      return res
    })
  }

  // ==================== Custom Self-Hosted Relay Management ====================

  async listRelays(mobileStatus = null) {
    await this._ensureLoaded()
    const activeUrl = String(mobileStatus?.relayUrl || '').trim()
    const relayConn = mobileStatus?.relayConnection || mobileStatus?.connection || 'off'
    const enabled = Boolean(mobileStatus?.enabled)

    const items = this.state.relays.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      region: r.region || '',
      hasAccessKey: Boolean(r.accessKey),
      keyHint: maskSecretHint(r.accessKey),
      isActive: Boolean(enabled && activeUrl && activeUrl === r.url),
      lastLatencyMs: typeof r.lastLatencyMs === 'number' ? r.lastLatencyMs : null,
      lastCheckedAt: r.lastCheckedAt || null,
      lastStatus: r.lastStatus || 'untested',
      lastError: r.lastError || null,
      createdAt: r.createdAt || null,
      updatedAt: r.updatedAt || null,
    }))

    return {
      activeMode: !enabled ? 'off' : !activeUrl ? 'lan' : 'custom',
      activeRelayUrl: activeUrl,
      defaultRelayUrl: '',
      relayConnection: relayConn,
      relays: items,
    }
  }

  async saveRelay({ id = '', name = '', url = '', accessKey = '', clearAccessKey = false, region = '' } = {}) {
    const { origin, accessKey: parsedKey } = splitRelayUrlAndKey(url, accessKey)
    const cleanName = String(name || '').trim().slice(0, 48) || new URL(origin).hostname
    const cleanRegion = String(region || '').trim().slice(0, 32)
    const nowIso = new Date().toISOString()

    return this._mutate((st) => {
      const existingIdx = id ? st.relays.findIndex((r) => r.id === id) : -1
      if (existingIdx >= 0) {
        const cur = st.relays[existingIdx]
        const nextKey = clearAccessKey ? null : parsedKey || cur.accessKey || null
        st.relays[existingIdx] = {
          ...cur,
          name: cleanName,
          url: origin,
          region: cleanRegion,
          accessKey: nextKey,
          updatedAt: nowIso,
        }
        return this._sanitizeRelay(st.relays[existingIdx])
      }
      if (st.relays.length >= 20) throw new Error('最多保存 20 个自定义中继服务器')
      const dupIdx = st.relays.findIndex((r) => r.url === origin)
      if (dupIdx >= 0) {
        const cur = st.relays[dupIdx]
        st.relays[dupIdx] = {
          ...cur,
          name: cleanName,
          region: cleanRegion || cur.region || '',
          accessKey: clearAccessKey ? null : parsedKey || cur.accessKey || null,
          updatedAt: nowIso,
        }
        return this._sanitizeRelay(st.relays[dupIdx])
      }
      const created = {
        id: `relay_${randomUUID().slice(0, 10)}`,
        name: cleanName,
        url: origin,
        region: cleanRegion,
        accessKey: parsedKey,
        lastLatencyMs: null,
        lastCheckedAt: null,
        lastStatus: 'untested',
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      st.relays.unshift(created)
      return this._sanitizeRelay(created)
    })
  }

  async deleteRelay(id) {
    const targetId = String(id || '').trim()
    if (!targetId) throw new Error('缺少中继 ID')
    return this._mutate((st) => {
      const before = st.relays.length
      st.relays = st.relays.filter((r) => r.id !== targetId)
      return { ok: st.relays.length < before, id: targetId }
    })
  }

  /** Bridge-internal helper: returns `origin#key=...` for mobileLink.setEnabled, NEVER returned via RPC. */
  async resolveRelayActivationTarget(id) {
    await this._ensureLoaded()
    const item = this.state.relays.find((r) => r.id === id)
    if (!item) throw new Error('未找到指定的中继服务器配置')
    if (item.accessKey && ACCESS_KEY_RE.test(item.accessKey)) {
      return `${item.url}#key=${item.accessKey}`
    }
    return item.accessKey ? `${item.url}#key=${encodeURIComponent(item.accessKey)}` : item.url
  }

  async testRelay({ id = '', url = '' } = {}) {
    await this._ensureLoaded()
    let targetOrigin = ''
    if (id) {
      const found = this.state.relays.find((r) => r.id === id)
      if (!found) throw new Error('未找到中继配置')
      targetOrigin = found.url
    } else {
      targetOrigin = splitRelayUrlAndKey(url).origin
    }

    const checkedAt = new Date().toISOString()
    const start = Date.now()
    let reachable = false
    let statusCode = null
    let latencyMs = null
    let version = null
    let error = null

    const probeUrls = [`${targetOrigin}/healthz`, `${targetOrigin}/health`, `${targetOrigin}/v1/ping`, targetOrigin]
    for (const probeUrl of probeUrls) {
      try {
        const res = await this.fetchImpl(probeUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(5500),
          headers: { Accept: 'application/json, text/plain, */*' },
        })
        latencyMs = Math.max(1, Date.now() - start)
        statusCode = res.status
        if ((res.status >= 200 && res.status < 400) || res.status === 401 || res.status === 403 || res.status === 426) {
          reachable = true
          try {
            const txt = await res.text()
            if (txt.startsWith('{')) {
              const j = JSON.parse(txt)
              if (typeof j.version === 'string') version = j.version
            }
          } catch {}
          error = null
          break
        }
        error = `HTTP ${res.status}`
      } catch (err) {
        error = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? '连接超时 (5.5s)' : String(err?.message || '无法连接中继')
      }
    }

    if (id) {
      await this._mutate((st) => {
        const found = st.relays.find((r) => r.id === id)
        if (found) {
          found.lastLatencyMs = latencyMs
          found.lastCheckedAt = checkedAt
          found.lastStatus = reachable ? 'ok' : 'error'
          found.lastError = reachable ? null : error
        }
      })
    }

    return {
      ok: reachable,
      reachable,
      url: targetOrigin,
      latencyMs,
      statusCode,
      version,
      checkedAt,
      error: reachable ? null : error,
    }
  }

  _sanitizeRelay(r) {
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      region: r.region || '',
      hasAccessKey: Boolean(r.accessKey),
      keyHint: maskSecretHint(r.accessKey),
      lastLatencyMs: typeof r.lastLatencyMs === 'number' ? r.lastLatencyMs : null,
      lastCheckedAt: r.lastCheckedAt || null,
      lastStatus: r.lastStatus || 'untested',
      lastError: r.lastError || null,
      createdAt: r.createdAt || null,
      updatedAt: r.updatedAt || null,
    }
  }

  // ==================== Local Update Preferences ====================

  async getUpdatePrefs() {
    await this._ensureLoaded()
    return { ...this.state.updatePrefs }
  }

  async setUpdatePrefs({ channel, autoCheck, feedNote } = {}) {
    return this._mutate((st) => {
      if (channel === 'stable' || channel === 'beta') st.updatePrefs.channel = channel
      if (typeof autoCheck === 'boolean') st.updatePrefs.autoCheck = autoCheck
      if (typeof feedNote === 'string') st.updatePrefs.feedNote = feedNote.trim().slice(0, 120)
      return { ...st.updatePrefs }
    })
  }
}
