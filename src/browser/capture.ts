import { checkAccountName, getCurrent, newCredential, readCredential, writeCredential } from '../core/auth-store.js'
import { resolveNetwork } from '../core/config.js'
import { CookieJar } from '../core/cookies.js'
import { HsocialError, toHsocialError } from '../core/errors.js'
import { createLogger } from '../core/log.js'
import { accountUser } from '../core/normalize.js'
import { accountGuard, clearAccountGuard, recordGuardError, runInGuardScope } from '../core/guard.js'
import type { HandlerContext, Platform, PlatformCaptureSpec } from '../core/registry.js'
import type { AuthStatus, Cookie, Credential } from '../core/schemas.js'
import type { SessionIsolation } from '../core/session-lock.js'
import { findPlatform, PLATFORMS } from '../platforms/index.js'
import type { BrowserFingerprint, BrowserManager } from './manager.js'

/**
 * 基于真实 Chrome CDP 的通用登录态与设备指纹采集引擎：
 * - 外部市场插件通过 `platform.hooks.capture` 声明采集域名、登录 Cookie 规则与可选扩展钩子
 * - 通过 CDP Network.getAllCookies + CookieJar URL/域/路径/有效期过滤精确提取目标站点 Cookie（含 HttpOnly）
 * - 校验先于落盘：在线验证通过且账号归属/覆盖确认满足后才原子写入 ~/.hsocial/（0600），绝不混用不同账号的安全材料
 * - 绝不向模型回传明文 Cookie、Token 或私钥
 */

/** 开源核心不包含内置平台规则；各市场插件通过 platform.hooks.capture.spec 动态提供。 */
export const PLATFORM_CAPTURE_SPECS: Record<string, PlatformCaptureSpec> = {}

export function getPlatformCaptureSpec(platformOrId: Platform | string | null | undefined): PlatformCaptureSpec | null {
  if (!platformOrId) return null
  const platform = typeof platformOrId === 'string' ? findPlatform(platformOrId) : platformOrId
  if (!platform) return null
  return platform.hooks?.capture?.spec ?? PLATFORM_CAPTURE_SPECS[platform.id] ?? null
}

export function listCaptureSpecs(): Record<string, PlatformCaptureSpec> {
  const out: Record<string, PlatformCaptureSpec> = { ...PLATFORM_CAPTURE_SPECS }
  for (const p of PLATFORMS) {
    const spec = p.hooks?.capture?.spec
    if (spec) out[p.id] = spec
  }
  return out
}

function domainMatches(cookieDomain: string, allowed: string[]): boolean {
  const d = cookieDomain.toLowerCase().replace(/^\./, '')
  return allowed.some((root) => d === root || d.endsWith(`.${root}`))
}

function hasLoginCookies(cookies: Cookie[], groups: string[][], targetUrl: string): boolean {
  const jar = new CookieJar(cookies)
  const effective = jar.forUrl(targetUrl)
  const names = new Set(effective.filter((c) => c.value).map((c) => c.name))
  return groups.some((group) => group.every((name) => names.has(name)))
}

/**
 * 将真实 Chrome 采集到的设备指纹映射为通用平铺设备档案。
 */
export function buildDeviceProfileFromFingerprint(fp: BrowserFingerprint): Record<string, any> {
  const base: Record<string, any> = {}
  if (fp.ua) base.ua = fp.ua
  if (fp.platform) base.platform = fp.platform
  if (fp.language) base.language = fp.language
  if (fp.languages?.length) base.languages = fp.languages
  if (fp.vendor) base.vendor = fp.vendor
  if (fp.timezone) base.timezone = fp.timezone
  if (fp.locale) base.locale = fp.locale
  if (typeof fp.cpu === 'number' && Number.isFinite(fp.cpu) && fp.cpu > 0) base.hardware_concurrency = fp.cpu
  if (typeof fp.memory === 'number' && Number.isFinite(fp.memory) && fp.memory > 0) base.device_memory = fp.memory
  if (typeof fp.maxTouchPoints === 'number' && Number.isFinite(fp.maxTouchPoints) && fp.maxTouchPoints >= 0) {
    base.max_touch_points = fp.maxTouchPoints
  }
  if (fp.screen) {
    if (fp.screen.width > 0) base.screen_width = fp.screen.width
    if (fp.screen.height > 0) base.screen_height = fp.screen.height
    if (fp.screen.availWidth > 0) base.avail_width = fp.screen.availWidth
    if (fp.screen.availHeight > 0) base.avail_height = fp.screen.availHeight
    if (typeof fp.screen.availLeft === 'number') base.avail_left = fp.screen.availLeft
    if (typeof fp.screen.availTop === 'number') base.avail_top = fp.screen.availTop
    if (fp.screen.colorDepth > 0) base.color_depth = fp.screen.colorDepth
    if (fp.screen.pixelDepth > 0) base.pixel_depth = fp.screen.pixelDepth
  }
  if (fp.window && typeof fp.window.dpr === 'number' && Number.isFinite(fp.window.dpr) && fp.window.dpr > 0) {
    base.device_pixel_ratio = fp.window.dpr
  }
  return base
}

function toHsocialCookies(
  raw: { name: string; value: string; domain: string; path: string; expires: number }[],
  domains: string[],
): Cookie[] {
  const nowSec = Math.floor(Date.now() / 1000)
  const dedup = new Map<string, Cookie>()
  for (const c of raw) {
    if (!c.name || !domainMatches(c.domain, domains)) continue
    const expires = typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : null
    if (expires !== null && expires <= nowSec) continue
    const path = c.path || '/'
    const key = `${c.domain}::${path}::${c.name}`
    dedup.set(key, { name: c.name, value: c.value, domain: c.domain, path, expires })
  }
  return [...dedup.values()]
}

async function verifyCredentialInMemory(
  platform: NonNullable<ReturnType<typeof findPlatform>>,
  credential: Credential,
  scopeName: string,
  callerSignal?: AbortSignal,
): Promise<{ ok: boolean; status: unknown; user: Credential['user'] }> {
  const endpoint = platform.defaultEndpoint
  const ep = platform.endpoints[endpoint]
  if (ep === 'planned') return { ok: false, status: { logged_in: false, error: '平台端未实现' }, user: null }
  const network = await resolveNetwork(platform.id, undefined, credential.account)
  const log = createLogger({ quiet: true })

  const verifySignal = callerSignal ?? new AbortController().signal
  const makeCtx = (): HandlerContext => ({
    platform,
    endpoint,
    resource: 'auth',
    action: 'status',
    args: {},
    options: {},
    account: credential.account,
    credential,
    readOnly: true,
    saveCredential: async () => {},
    config: network,
    log,
    raw: false,
    cursor: null,
    signal: verifySignal,
  })

  try {
    return await runInGuardScope(platform.id, credential.account, verifySignal, async () => {
      if (scopeName !== 'main' && platform.hooks?.capture?.verifyScope) {
        const custom = await platform.hooks.capture.verifyScope(makeCtx(), credential, scopeName)
        if (custom) return custom
      }
      const statusCmd = ep.commands.get('auth status')
      if (!statusCmd?.handler) return { ok: false, status: { logged_in: false, code: 'UNSUPPORTED' }, user: null }
      const handler = await statusCmd.handler()
      const status = (await handler(makeCtx())) as AuthStatus
      const loggedIn = Boolean(status?.logged_in)
      const user = loggedIn ? accountUser(status.user) : null
      if (loggedIn && user?.id && platform.hooks?.capture?.afterVerify) {
        await platform.hooks.capture.afterVerify(makeCtx(), credential, scopeName).catch(() => {})
      }
      return { ok: Boolean(loggedIn && user?.id), status: { logged_in: loggedIn, user }, user }
    })
  } catch (err) {
    const he = toHsocialError(err)
    const detail = (he.detail && typeof he.detail === 'object' ? he.detail : null) as Record<string, unknown> | null
    let guardRecorded = true
    try {
      await recordGuardError(accountGuard(platform.id, credential.account), he)
    } catch {
      guardRecorded = false
    }
    return {
      ok: false,
      status: {
        logged_in: false,
        code: he.code,
        ...(typeof detail?.kind === 'string' ? { kind: detail.kind } : {}),
        ...(typeof detail?.retry_after === 'number' ? { retry_after: detail.retry_after } : {}),
        ...(typeof he.hint === 'string' && he.hint ? { hint: he.hint } : {}),
        ...(!guardRecorded || detail?.guard_warning ? { guard_warning: '风控状态持久化失败' } : {}),
        ...(detail?.guard_state === 'cooldown' || detail?.guard_state === 'healthy' ? { guard_state: detail.guard_state } : {}),
        ...(typeof detail?.cooldown_until === 'string' ? { cooldown_until: detail.cooldown_until } : {}),
        message: he.message,
      },
      user: null,
    }
  }
}

export interface CaptureSessionOptions {
  sessionId?: string
  platform: string
  account?: string
  scope?: string
  openLoginIfNeeded?: boolean
  verify?: boolean
  /** 覆盖本地已有同名账号或切换当前活跃账号时需显式确认。 */
  overwrite?: boolean
  confirm?: boolean
  signal?: AbortSignal
  /** 是否同时将该账号设为平台当前活跃账号（默认仅在尚无 _current 时自动设置）。 */
  setCurrent?: boolean
}

export async function capturePlatformSession(manager: BrowserManager, opts: CaptureSessionOptions) {
  opts.signal?.throwIfAborted()
  const platform = findPlatform(opts.platform)
  if (!platform) throw new HsocialError('USAGE', `未知平台：${opts.platform}`)
  const spec = getPlatformCaptureSpec(platform)
  if (!spec) {
    throw new HsocialError('UNSUPPORTED', `平台 ${platform.id} 不支持浏览器 Cookie 采集`, {
      hint: `请使用 hsocial ${platform.id} auth login 或检查该平台插件的采集配置`,
    })
  }

  const sessionId = opts.sessionId?.trim() || 'default'
  const account = checkAccountName(opts.account?.trim() || 'default')
  const endpoint = platform.defaultEndpoint
  const scopeName = opts.scope?.trim() || 'main'
  if (scopeName !== 'main' && (!spec.scopeUrls || !Object.hasOwn(spec.scopeUrls, scopeName))) {
    throw new HsocialError('USAGE', `平台 ${platform.id} 不支持 scope：${scopeName}`, {
      hint: spec.scopeUrls ? `支持的 scope：main、${Object.keys(spec.scopeUrls).join('、')}` : '该平台仅支持 main',
    })
  }
  const targetUrl = (scopeName !== 'main' && spec.scopeUrls?.[scopeName]) || spec.loginUrl
  const target = new URL(targetUrl)
  if (opts.verify === false) throw new HsocialError('USAGE', '采集凭证必须在线验收')
  const existing = await readCredential(platform.id, endpoint, account)
  if ((existing && !(opts.overwrite && opts.confirm)) || (opts.setCurrent === true && !opts.confirm)) {
    throw new HsocialError('CONFIRM_REQUIRED', '覆盖凭证需要 overwrite=true 和 confirm=true，切换默认账号需要 confirm=true')
  }

  const session = manager.getSession(sessionId)
  const sessionIsolation: SessionIsolation = session.mode === 'managed' ? 'dedicated' : 'shared_desktop'
  const needsOriginStorage = Boolean(platform.hooks?.capture?.needsOriginStorage)

  let bgCaptureTab: { targetId: string; prevTargetId: string; token?: symbol } | null = null
  try {
    const mgrWithHelpers = manager as BrowserManager & {
      attachMatchingPageQuietly?: (sid: string, domains: string[], preferredOrigin?: string) => Promise<boolean>
      openBackgroundCapturePage?: (
        sid: string,
        url: string,
      ) => Promise<{ targetId: string; prevTargetId: string; token?: symbol } | null>
      restoreAndCloseBackgroundPage?: (
        sid: string,
        bgTargetId: string,
        prevTargetId: string,
        ownerToken?: symbol,
      ) => Promise<void>
    }
    await mgrWithHelpers.attachMatchingPageQuietly?.(sessionId, spec.domains, target.origin).catch(() => false)

    const currentUrl = await manager.evaluate<string>(sessionId, 'location.href').catch(() => 'about:blank')
    let currentOrigin = ''
    try {
      currentOrigin = new URL(currentUrl).origin
    } catch {}

    const initialMatched = toHsocialCookies(await manager.getAllCookies(sessionId), spec.domains)
    const initialHasLogin = hasLoginCookies(initialMatched, spec.loginCookieGroups, targetUrl)

    if (currentOrigin !== target.origin) {
      if (opts.openLoginIfNeeded !== false) {
        if (session.mode === 'connected' && session.cdp && currentUrl && currentUrl !== 'about:blank') {
          await manager.newPage(sessionId, targetUrl)
        } else {
          await manager.navigate(sessionId, targetUrl, 2000)
        }
      } else if (initialHasLogin && needsOriginStorage && typeof mgrWithHelpers.openBackgroundCapturePage === 'function') {
        bgCaptureTab = await mgrWithHelpers.openBackgroundCapturePage(sessionId, targetUrl)
      }
    }

    const pin = await manager.pinPage(sessionId, bgCaptureTab?.token)
    if (manager.getSession(sessionId) !== session) throw new HsocialError('ERROR', '采集期间浏览器会话已变化，请重新采集')
    const matched = toHsocialCookies(await manager.getAllCookies(sessionId), spec.domains)
    let pinOrigin = ''
    try {
      pinOrigin = new URL(pin.url).origin
    } catch {}
    const onTargetDomain =
      pinOrigin === target.origin ||
      (() => {
        try {
          const h = new URL(pin.url).hostname.toLowerCase()
          return spec.domains.some((d) => h === d.toLowerCase() || h.endsWith(`.${d.toLowerCase()}`))
        } catch {
          return false
        }
      })()

    const allowCookieOnlyVerify = opts.openLoginIfNeeded === false
    if ((!onTargetDomain && !allowCookieOnlyVerify) || !hasLoginCookies(matched, spec.loginCookieGroups, targetUrl)) {
      return {
        status: 'waiting_for_user_login' as const,
        platform: platform.id,
        account,
        scope: scopeName,
        session_id: sessionId,
        session_isolation: sessionIsolation,
        login_url: targetUrl,
        cookie_count: matched.length,
        message: `当前 Chrome 会话尚未检测到 ${platform.name}（${scopeName}）有效登录态。请在打开的 Chrome 窗口中完成登录或人机验证，完成后再次同步账号即可自动校验并入库。`,
      }
    }

    const fingerprint = await manager.getFingerprint(sessionId)
    const credential = newCredential({ platform: platform.id, endpoint, account, method: 'cookie' })
    const capturedScope = scopeName === 'main'
      ? new CookieJar(matched).forUrl(targetUrl)
      : matched.filter((cookie) => {
          const domain = cookie.domain.toLowerCase()
          return domain === target.hostname || (domain.startsWith('.') && domainMatches(target.hostname, [domain.slice(1)]))
        })
    credential.scopes[scopeName] = { cookies: capturedScope, tokens: {} }
    credential.device[scopeName === 'main' ? 'browser_fingerprint' : `${scopeName}_browser_fingerprint`] = fingerprint
    credential.extra = { captured_via: 'chrome_cdp', captured_at: new Date().toISOString() }
    if (!existing || scopeName === 'main') {
      credential.extra.session_isolation = sessionIsolation
      if (session.mode === 'managed' && session.profile) credential.extra.browser_profile = session.profile
    }

    if (platform.hooks?.capture?.enrichCredential) {
      await platform.hooks.capture.enrichCredential({
        manager,
        sessionId,
        scopeName,
        targetUrl,
        onTargetDomain,
        matchedCookies: matched,
        fingerprint: fingerprint as unknown as Record<string, unknown>,
        credential,
      })
    }

    await pin.assertUnchanged()
    const existingRisk = await accountGuard(platform.id, account).inspect()
    const identityNamesPre = new Set(spec.loginCookieGroups.flat())
    const loginSig = (cookies: typeof matched) =>
      JSON.stringify(
        cookies
          .filter((c) => identityNamesPre.has(c.name))
          .map((c) => `${c.domain}::${c.path}::${c.name}=${c.value}`)
          .sort(),
      )
    const unchangedDuringCooldown =
      existingRisk.state === 'cooldown' &&
      Boolean(existing?.scopes?.[scopeName]?.cookies?.length) &&
      loginSig(matched) === loginSig(existing!.scopes[scopeName]!.cookies)
    const verified = unchangedDuringCooldown
      ? {
          ok: false,
          status: {
            logged_in: false,
            code: 'RISK_CONTROL',
            kind: 'cooldown',
            message: '当前账号正处于风控冷却期且浏览器登录态未更新，已跳过在线校验，请先在真实浏览器完成验证或重新登录后再试',
          },
          user: null,
        }
      : await verifyCredentialInMemory(platform, credential, scopeName, opts.signal)
    opts.signal?.throwIfAborted()
    if (!verified.ok || !verified.user) {
      const vStatus = (verified.status && typeof verified.status === 'object' ? verified.status : {}) as Record<string, unknown>
      const isRisk = vStatus.code === 'RISK_CONTROL'
      const verifyGuardWarning = typeof vStatus.guard_warning === 'string' && vStatus.guard_warning ? vStatus.guard_warning : undefined
      let persistedGuard: Awaited<ReturnType<ReturnType<typeof accountGuard>['inspect']>> | null = null
      let inspectWarning: string | undefined
      if (isRisk) {
        try {
          persistedGuard = await accountGuard(platform.id, account).inspect()
        } catch {
          inspectWarning = '风控状态读取失败'
        }
      }
      const guardState = persistedGuard?.state ?? vStatus.guard_state
      const cooldownUntil = persistedGuard ? persistedGuard.cooldown_until : vStatus.cooldown_until ?? null
      const guardFields = guardState ? { guard_state: guardState, cooldown_until: cooldownUntil } : {}
      const inCooldown = guardState === 'cooldown'
      const guardWarning = verifyGuardWarning ?? inspectWarning
      const riskDetail = vStatus.kind === 'rate_limit' ? '请求过于频繁，请暂停操作' : '请在浏览器中按平台提示完成人工验证'
      return {
        status: 'verification_failed' as const,
        platform: platform.id,
        endpoint,
        account,
        scope: scopeName,
        session_isolation: sessionIsolation,
        cookie_count: matched.length,
        ...(guardWarning ? { guard_warning: guardWarning } : {}),
        ...guardFields,
        auth_status: {
          logged_in: false,
          ...(typeof vStatus.code === 'string' ? { error_code: vStatus.code } : {}),
          ...(typeof vStatus.kind === 'string' ? { risk_kind: vStatus.kind } : {}),
          ...(guardWarning ? { guard_warning: guardWarning } : {}),
          ...guardFields,
        },
        message: isRisk
          ? inCooldown
            ? `${platform.name}（${scopeName}）在线校验触发平台风控/人机验证，已进入冷却暂停${cooldownUntil ? `（至 ${cooldownUntil}）` : ''}，请勿连续重试：${riskDetail}`
            : guardWarning
              ? `${platform.name}（${scopeName}）在线校验触发平台风控/人机验证（${guardWarning}，请手动暂停重试）：${riskDetail}`
              : `${platform.name}（${scopeName}）在线校验触发平台风控/人机验证，已记录风险计数，请先在浏览器中处理后重试：${riskDetail}`
          : `${platform.name}（${scopeName}）在线登录态校验未通过。请在 Chrome 中确认登录完成后重试。`,
      }
    }
    if (existing && scopeName !== 'main') {
      if (!existing.user?.id || existing.user.id !== verified.user.id) {
        throw new HsocialError('USAGE', '采集到的子站身份与已有账号不一致，请使用独立账号')
      }
      credential.scopes = { ...existing.scopes, [scopeName]: credential.scopes[scopeName]! }
      credential.device = { ...existing.device, ...credential.device }
      credential.extra = { ...existing.extra, ...credential.extra }
      credential.created_at = existing.created_at
    }
    credential.user = verified.user
    const latestCookies = toHsocialCookies(await manager.getAllCookies(sessionId), spec.domains)
    const identityNames = new Set(spec.loginCookieGroups.flat())
    const identitySnapshot = (cookies: typeof matched) =>
      JSON.stringify(
        cookies
          .filter((cookie) => identityNames.has(cookie.name))
          .map((cookie) => `${cookie.domain}::${cookie.path}::${cookie.name}=${cookie.value}`)
          .sort(),
      )
    if (identitySnapshot(latestCookies) !== identitySnapshot(matched)) {
      throw new HsocialError('ERROR', '在线校验期间浏览器登录身份 Cookie 已变化，请重新采集')
    }
    await pin.assertUnchanged()
    const currentAccount = await getCurrent(platform.id, endpoint)
    opts.signal?.throwIfAborted()
    const saved = await writeCredential(credential, {
      expected: existing ? JSON.stringify(existing) : null,
      current: opts.setCurrent === true ? 'always' : opts.setCurrent !== false ? 'if-empty' : undefined,
    })
    if (!saved.written) throw new HsocialError('ERROR', '账号凭证已在采集期间变更，请重新采集')
    await clearAccountGuard(platform.id, account)

    return {
      status: 'saved' as const,
      platform: platform.id,
      endpoint,
      account,
      scope: scopeName,
      session_isolation: sessionIsolation,
      switched_current: saved.current && currentAccount !== account,
      cookie_count: credential.scopes[scopeName]?.cookies.length ?? matched.length,
      scopes_saved: [scopeName],
      ...(platform.hooks?.health?.securityKey && platform.hooks?.health?.securitySummary
        ? { [platform.hooks.health.securityKey]: platform.hooks.health.securitySummary(credential) }
        : {}),
      fingerprint_summary: {
        ua: fingerprint.ua,
        platform: fingerprint.platform,
        languages: fingerprint.languages,
        screen: `${fingerprint.screen.width}x${fingerprint.screen.height}`,
        cpu: fingerprint.cpu,
        memory: fingerprint.memory,
      },
      auth_status: { logged_in: true, user: verified.user },
      message: '登录状态与浏览器设备信息已校验并安全保存在本机',
    }
  } finally {
    if (bgCaptureTab) {
      const mgrWithHelpers = manager as BrowserManager & {
        restoreAndCloseBackgroundPage?: (
          sid: string,
          bgTargetId: string,
          prevTargetId: string,
          ownerToken?: symbol,
        ) => Promise<void>
      }
      await mgrWithHelpers
        .restoreAndCloseBackgroundPage?.(sessionId, bgCaptureTab.targetId, bgCaptureTab.prevTargetId, bgCaptureTab.token)
        .catch(() => {})
    }
  }
}
