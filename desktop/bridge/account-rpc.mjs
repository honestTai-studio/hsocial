// Platform account management shared by the desktop bridge and headless nodes.
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { getPlatformCaptureSpec } from '../../dist/browser/capture.js'
import { allAccounts } from '../../dist/cli/commands/auth.js'
import { invoke } from '../../dist/cli/exec.js'
import { checkAccountName, listAccounts, updateCredentialMeta } from '../../dist/core/auth-store.js'
import { HsocialError } from '../../dist/core/errors.js'
import { accountGuard } from '../../dist/core/guard.js'
import { inspectAuthHealth } from '../../dist/core/health.js'
import { hsocialHome } from '../../dist/core/paths.js'
import { ENDPOINTS } from '../../dist/core/registry.js'
import { ACTIVE_PLATFORMS, EXCLUDED_PLATFORM_IDS, findActivePlatform } from './pack-filter.mjs'
import { publicText, sanitizePublicBusinessError } from './structured-data.mjs'

async function listIsolatedProfiles() {
  const root = join(hsocialHome(), 'browser-profiles')
  try {
    if (!(await lstat(root)).isDirectory()) return []
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function publicHealthAccount(account) {
  return {
    ...account,
    user: account.user ? {
      id: publicText(account.user.id) || null,
      name: publicText(account.user.name) || null,
      avatar: publicText(account.user.avatar) || null,
    } : null,
    browser_profile: publicText(account.browser_profile) || null,
    label: publicText(account.label) || null,
    tags: account.tags.map(publicText).filter(Boolean),
    recommendations: account.recommendations.map((text) => sanitizePublicBusinessError(text, '请在账号管理中检查登录状态')),
  }
}

async function authOverview(verifyOnline) {
  const summary = {
    totalAccounts: 0, configuredPlatforms: 0, totalPlatforms: ACTIVE_PLATFORMS.length,
    healthy: 0, warning: 0, expired: 0, cooldown: 0,
  }
  const platforms = []
  for (const platform of ACTIVE_PLATFORMS) {
    const { accounts, summary: counts } = await inspectAuthHealth({ platform: platform.id, verifyOnline })
    accounts.sort((a, b) => Number(b.current) - Number(a.current))
    summary.totalAccounts += accounts.length
    if (accounts.length) summary.configuredPlatforms++
    for (const key of ['healthy', 'warning', 'expired', 'cooldown']) summary[key] += counts[key]
    const spec = getPlatformCaptureSpec(platform)
    platforms.push({
      platformId: platform.id, name: platform.name, isQq: false,
      supportsChromeCapture: !!spec, scopes: spec ? ['main', ...Object.keys(spec.scopeUrls ?? {})] : [],
      accountCount: accounts.length, healthyCount: counts.healthy, attentionCount: accounts.length - counts.healthy,
      defaultAccount: accounts.find((a) => a.current && a.endpoint === platform.defaultEndpoint)?.account
        ?? accounts.find((a) => a.current)?.account ?? null,
      accounts: accounts.map(publicHealthAccount),
    })
  }
  platforms.sort((a, b) => Number(!a.accountCount) - Number(!b.accountCount))
  return { summary, platforms, isolatedProfiles: await listIsolatedProfiles() }
}

export async function accountRpc(method, params, { log }) {
  switch (method) {
    case 'auth.list': {
      if (!params.platform) {
        const list = await allAccounts()
        return { accounts: list.filter((a) => !EXCLUDED_PLATFORM_IDS.has(a.platform)) }
      }
      const found = findActivePlatform(String(params.platform))
      if (!found) throw new HsocialError('USAGE', `未知平台：${params.platform}`)
      return { platform: found.id, endpoint: found.defaultEndpoint, accounts: await listAccounts(found.id, found.defaultEndpoint) }
    }
    case 'auth.overview':
      return authOverview(params.verifyOnline === true)
    case 'auth.updateMeta': {
      if (params.confirm !== true) throw new HsocialError('CONFIRM_REQUIRED', '修改账号信息需要确认')
      const platform = findActivePlatform(params.platform)
      if (!platform) throw new HsocialError('USAGE', '未知平台')
      const endpoint = params.endpoint ?? platform.defaultEndpoint
      if (!ENDPOINTS.includes(endpoint)) throw new HsocialError('USAGE', '未知端点')
      const account = checkAccountName(String(params.account ?? '').trim())
      return updateCredentialMeta(platform.id, endpoint, account, {
        label: params.label, tags: params.tags, setCurrent: params.setCurrent,
      })
    }
    case 'auth.health': {
      if (params.platform && !findActivePlatform(String(params.platform))) {
        throw new HsocialError('USAGE', `未知平台：${params.platform}`)
      }
      const rawHealth = await inspectAuthHealth({
        platform: params.platform ? String(params.platform) : undefined,
        account: params.account ? String(params.account) : undefined,
        verifyOnline: Boolean(params.verifyOnline),
      })
      const filteredAccounts = (rawHealth.accounts || []).filter((a) => !EXCLUDED_PLATFORM_IDS.has(a.platform))
      const summary = { total: 0, healthy: 0, warning: 0, expired: 0, cooldown: 0 }
      for (const acc of filteredAccounts) {
        summary.total++
        if (acc.status in summary) summary[acc.status]++
      }
      return { summary, accounts: filteredAccounts.map(publicHealthAccount) }
    }
    case 'auth.status': {
      const platform = findActivePlatform(String(params.platform || ''))
      if (!platform) throw new HsocialError('USAGE', `未知平台：${params.platform}`)
      const ep = platform.endpoints[platform.defaultEndpoint]
      if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
      const cmd = ep.commands.get('auth status')
      if (!cmd) throw new HsocialError('UNSUPPORTED', '该平台暂不支持在线校验')
      try {
        const res = await invoke({
          platform,
          endpoint: platform.defaultEndpoint,
          command: cmd,
          words: [],
          given: {},
          account: params.account ? String(params.account) : undefined,
          allowFileOptions: false,
          log,
          signal: new AbortController().signal,
        })
        const user = res.data?.user
        return { platform: platform.id, account: res.account, status: {
          logged_in: res.data?.logged_in === true,
          user: user ? { id: publicText(String(user.id ?? '')), name: publicText(user.name), avatar: publicText(user.avatar) } : null,
        } }
      } catch (error) {
        if (error?.code !== 'RISK_CONTROL' || !params.account) throw error
        const detail = { ...error.detail }
        try {
          const risk = await accountGuard(platform.id, String(params.account)).inspect()
          detail.guard_state = risk.state
          detail.cooldown_until = risk.cooldown_until
        } catch {
          detail.guard_warning ||= '风控状态读取失败'
        }
        throw new HsocialError('RISK_CONTROL', error.message, { detail })
      }
    }
    case 'auth.login': {
      if (!params.confirm) throw new HsocialError('CONFIRM_REQUIRED', '手动导入账号凭证需要确认')
      const platform = findActivePlatform(String(params.platform || ''))
      if (!platform) throw new HsocialError('USAGE', `未知平台：${params.platform}`)
      const ep = platform.endpoints[platform.defaultEndpoint]
      if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
      const cmd = ep.commands.get('auth login')
      if (!cmd) throw new HsocialError('UNSUPPORTED', `${platform.id} 暂不支持手动 Cookie 导入`)
      const cookie = String(params.cookie || '').trim()
      if (!cookie) throw new HsocialError('USAGE', '请粘贴完整的浏览器 Cookie 字符串')
      const account = params.account ? checkAccountName(String(params.account).trim()) : undefined
      const res = await invoke({
        platform,
        endpoint: platform.defaultEndpoint,
        command: cmd,
        words: [],
        given: { cookie },
        account,
        allowFileOptions: false,
        log,
        signal: new AbortController().signal,
      })
      return {
        ok: true,
        platform: platform.id,
        account: res.account,
        logged_in: res.data?.logged_in !== false,
      }
    }
    case 'auth.use': {
      if (!params.confirm) throw new HsocialError('CONFIRM_REQUIRED', '切换当前活跃账号需要确认')
      const platform = findActivePlatform(String(params.platform || ''))
      if (!platform) throw new HsocialError('USAGE', `未知平台：${params.platform}`)
      const ep = platform.endpoints[platform.defaultEndpoint]
      if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
      const cmd = ep.commands.get('auth use')
      const res = await invoke({
        platform,
        endpoint: platform.defaultEndpoint,
        command: cmd,
        words: [String(params.account || '')],
        given: {},
        allowFileOptions: false,
        log,
        signal: new AbortController().signal,
      })
      return { platform: platform.id, result: res.data }
    }
    case 'auth.logout': {
      if (!params.confirm) throw new HsocialError('CONFIRM_REQUIRED', '注销并删除本地账号凭证属于高危操作，请确认')
      const platform = findActivePlatform(String(params.platform || ''))
      if (!platform) throw new HsocialError('USAGE', `未知平台：${params.platform}`)
      const ep = platform.endpoints[platform.defaultEndpoint]
      if (ep === 'planned') throw new HsocialError('NOT_IMPLEMENTED', `${platform.id} 尚未实现`)
      const cmd = ep.commands.get('auth logout')
      const res = await invoke({
        platform,
        endpoint: platform.defaultEndpoint,
        command: cmd,
        words: [],
        given: { yes: true },
        account: params.account ? String(params.account) : undefined,
        allowFileOptions: false,
        log,
        signal: new AbortController().signal,
      })
      return { platform: platform.id, account: res.account, result: res.data }
    }
    default:
      throw new HsocialError('USAGE', `未知 Bridge 方法：${method}`)
  }
}
