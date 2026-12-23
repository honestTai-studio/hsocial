import { findPlatform, PLATFORMS } from '../platforms/index.js'
import { ACCOUNT_RE, healthCredentials } from './auth-store.js'
import { HsocialError, EXIT_CODES } from './errors.js'
import { resolveDeviceFingerprint } from './fingerprint.js'
import { accountGuard, RECOVERY_HINT } from './guard.js'
import { redact } from './log.js'
import { ENDPOINTS, type Endpoint, type Platform } from './registry.js'
import type { AuthStatus, Credential } from './schemas.js'
import { getSessionIsolation } from './session-lock.js'

async function verify(platform: Platform, endpoint: Endpoint, account: string) {
  if (platform.hooks?.health?.skipOnlineVerify) return { logged_in: null, error_code: 'UNSUPPORTED' }
  const ep = platform.endpoints[endpoint]
  const command = ep !== 'planned' && ep.commands.get('auth status')
  if (!command || !command.handler) return { logged_in: null, error_code: 'NOT_IMPLEMENTED' }
  try {
    const { invoke } = await import('../cli/exec.js')
    const result = await invoke({
      platform, endpoint, account, command, words: [], given: {}, readOnly: true, allowFileOptions: false,
      signal: AbortSignal.timeout(30_000), log: { debug() {}, info() {}, warn() {} },
    })
    return { logged_in: (result.data as AuthStatus)?.logged_in === true, error_code: null }
  } catch (error) {
    const code = error instanceof HsocialError && Object.hasOwn(EXIT_CODES, error.code) ? error.code : 'ERROR'
    return { logged_in: code === 'AUTH_EXPIRED' || code === 'AUTH_REQUIRED' ? false : null, error_code: code }
  }
}

function publicText(value: string | null | undefined, credential: Credential | null, platform?: Platform) {
  if (!value || !credential) return null
  const containsSecret = (field: unknown): boolean => {
    if (typeof field === 'string') return !!field && (value === field || (field.length >= 4 && value.includes(field)))
    return !!field && typeof field === 'object' && Object.values(field).some(containsSecret)
  }
  for (const scope of Object.values(credential.scopes)) {
    if (scope.cookies.some((cookie) => containsSecret(cookie.value)) || containsSecret(scope.tokens)) return null
  }
  const device = credential.device
  if (containsSecret(device.private_key) || redact(value) !== value) return null
  if (platform?.hooks?.health?.containsPlatformSecret?.(value, credential)) return null
  return value
}

function publicServerUrl(credential: Credential | null, platform?: Platform) {
  const raw = credential?.extra.server_url
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    const clean = url.origin + url.pathname
    if (!publicText(decodeURIComponent(clean), credential, platform)) return null
    return publicText(clean, credential, platform)
  } catch {
    return null
  }
}

async function inspect(platform: Platform, endpoint: Endpoint, item: {
  account: string; current: boolean; credential: Credential | null; primary: boolean
}, online: boolean) {
  const { account, current, credential, primary } = item
  const main = credential?.scopes.main
  const cookies = main?.cookies ?? []
  const required = platform.hooks?.health?.keyCookies ?? []
  const known = cookies.filter((cookie) => cookie.value && required.includes(cookie.name))
  const present = required.filter((key) => known.some((cookie) => cookie.name === key))
  const missing = required.filter((key) => !present.includes(key))
  const deadlines = known.flatMap(({ expires }) => expires != null && expires >= 0 && expires <= 8640000000000 ? [expires * 1000] : [])
  const expiry = deadlines.length ? deadlines.reduce((first, date) => Math.min(first, date)) : null
  const remaining = expiry === null ? null : expiry - Date.now()
  const expired = remaining !== null && remaining <= 0
  const expiring = remaining !== null && remaining > 0 && remaining <= 7 * 86400000
  const fp = credential && resolveDeviceFingerprint(credential)
  const initialRisk = await accountGuard(platform.id, account).inspect()
  // Never fire an online verification request while the account is already in risk cooldown!
  const onlineStatus = online && credential
    ? initialRisk.state === 'cooldown'
      ? { logged_in: null, error_code: 'RISK_CONTROL' }
      : primary ? await verify(platform, endpoint, account) : { logged_in: null, error_code: 'UNSUPPORTED' }
    : null
  const risk =
    online && credential && initialRisk.state !== 'cooldown'
      ? await accountGuard(platform.id, account).inspect()
      : initialRisk
  const isolation = credential ? getSessionIsolation(credential) : 'unknown'
  const profile = credential?.extra.browser_profile
  const { label, tags } = credential?.extra ?? {}
  const recommendations: string[] = []
  if (risk.state === 'cooldown' || onlineStatus?.error_code === 'RISK_CONTROL') recommendations.push(RECOVERY_HINT)
  if (!credential) recommendations.push('无法读取凭证，请重新登录')
  else if (missing.length) recommendations.push(`缺少关键 Cookie（${missing.join('、')}），请确认登录状态`)
  if (expired || expiring) recommendations.push(expired ? '关键 Cookie 已过期，请重新登录' : '关键 Cookie 将在七天内过期，请及时刷新')
  if (onlineStatus?.logged_in === false) {
    recommendations.push('在线校验未登录，请重新登录')
    if (isolation === 'shared_desktop') {
      recommendations.push('建议通过独立浏览器登录并保存账号，避免与桌面浏览器的登录状态冲突')
    }
  }
  else if (onlineStatus?.error_code && onlineStatus.error_code !== 'RISK_CONTROL') recommendations.push('无法确认在线状态，请稍后检查')
  const status = risk.state === 'cooldown' ? 'cooldown' : expired ? 'expired' : recommendations.length ? 'warning' : 'healthy'
  const extraSecKey = platform.hooks?.health?.securityKey
  const extraSec = extraSecKey && platform.hooks?.health?.securitySummary
    ? { [extraSecKey]: platform.hooks.health.securitySummary(credential) }
    : {}
  return {
    platform: platform.id, endpoint, account, current, method: credential?.method ?? null,
    session_isolation: isolation, browser_profile: publicText(typeof profile === 'string' ? profile : null, credential, platform),
    label: publicText(typeof label === 'string' ? label : null, credential, platform),
    tags: Array.isArray(tags) ? tags.flatMap((tag): string[] =>
      typeof tag === 'string' && publicText(tag, credential, platform) ? [tag] : []).slice(0, 8) : [],
    updated_at: publicText(credential?.updated_at, credential, platform),
    server_url: publicServerUrl(credential, platform),
    user: credential?.user ? {
      id: publicText(credential.user.id, credential, platform), name: publicText(credential.user.name, credential, platform),
      avatar: publicText(credential.user.avatar, credential, platform),
    } : null,
    cookie_count: cookies.length, key_cookies: { present, missing },
    expires_at: expiry === null ? null : new Date(expiry).toISOString(),
    days_until_expiry: remaining === null ? null : Math.floor(remaining / 86400000),
    expired, expiring_soon: expiring,
    fingerprint: {
      has_browser_fingerprint: !!fp, os: fp?.os ?? null, ua: publicText(fp?.ua, credential, platform),
      screen: fp?.screen ?? null, cpu: fp?.cpu ?? null, memory: fp?.memory ?? null,
    },
    ...extraSec,
    risk_guard: risk,
    ...(online && { online_status: onlineStatus ?? { logged_in: null, error_code: 'ERROR' } }),
    status, recommendations,
  } as const
}

export async function inspectAuthHealth(opts: { platform?: string; account?: string; verifyOnline?: boolean } = {}) {
  const selected = opts.platform === undefined ? null : findPlatform(opts.platform)
  if (opts.platform !== undefined && !selected) throw new HsocialError('USAGE', '未知平台')
  if (opts.account !== undefined && !ACCOUNT_RE.test(opts.account)) throw new HsocialError('USAGE', '账号名不合法')
  const summary = { total: 0, healthy: 0, warning: 0, expired: 0, cooldown: 0 }
  const accounts: Awaited<ReturnType<typeof inspect>>[] = []
  for (const platform of selected ? [selected] : PLATFORMS) {
    for (const endpoint of ENDPOINTS) {
      for await (const item of healthCredentials(platform.id, endpoint, opts.account)) {
        const report = await inspect(platform, endpoint, item, opts.verifyOnline === true)
        accounts.push(report)
        summary.total++
        summary[report.status]++
      }
    }
  }
  return { summary, accounts }
}
