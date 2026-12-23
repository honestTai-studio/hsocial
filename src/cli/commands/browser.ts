import { z } from 'zod'
import { capturePlatformSession, getPlatformCaptureSpec, listCaptureSpecs } from '../../browser/capture.js'
import {
  BrowserManager,
  isLocalChromeHttpEndpointReady,
  resolveAutoConnectCdpUrl,
  resolveVaultCdpUrl,
} from '../../browser/manager.js'
import { HsocialError } from '../../core/errors.js'
import { redact } from '../../core/log.js'
import { findPlatform } from '../../platforms/index.js'

export const BROWSER_OPTIONS = {
  browserMode: z
    .enum(['auto', 'desktop', 'isolated'])
    .optional()
    .describe('浏览器连接模式：auto/desktop（默认，直接连接当前已打开的真实 Google Chrome，绝不私自拉起无头或空白浏览器）、isolated（显式拉起独立 Profile）'),
  browserProfile: z.string().min(1).optional().describe('独立模式下的持久化 Chrome Profile 名称，默认 hsocial-vault'),
  siteScope: z.string().min(1).optional().describe('采集子站点 Scope（如 main / creator / pgy），默认 main'),
  cdpUrl: z.string().min(1).optional().describe('可选显式本机 CDP 地址（如 http://127.0.0.1:9222）'),
  openLogin: z.boolean().optional().describe('未检测到登录 Cookie 时自动在当前 Chrome 打开对应平台登录页'),
  overwriteAuth: z.boolean().optional().describe('本地已存在同名账号凭证时允许覆盖'),
}

async function resolveRealDesktopCdpUrl(explicitCdpUrl?: string): Promise<{
  cdpUrl: string
  source: 'explicit' | 'desktop_chrome' | 'port_9222'
}> {
  if (explicitCdpUrl) {
    return { cdpUrl: explicitCdpUrl, source: 'explicit' }
  }
  try {
    const desktop = await resolveAutoConnectCdpUrl()
    return { cdpUrl: desktop.wsUrl, source: 'desktop_chrome' }
  } catch (autoErr) {
    if (await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222')) {
      return { cdpUrl: 'http://127.0.0.1:9222', source: 'port_9222' }
    }
    throw autoErr
  }
}

export async function runBrowserCommand(
  action: string | null,
  words: string[],
  options: Record<string, unknown>,
  accountName = 'default',
): Promise<unknown> {
  const parsed = z.object(BROWSER_OPTIONS).strict().safeParse(options)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new HsocialError('USAGE', `browser 选项不合法：${issue?.message ?? '参数错误'}`, {
      hint: 'hsocial browser --help',
    })
  }
  const opts = parsed.data
  const profile = opts.browserProfile || 'hsocial-vault'

  if (!action || action === 'status') {
    let desktopReady = false
    let desktopDir: string | null = null
    let desktopNote: string | null = null
    try {
      const found = await resolveAutoConnectCdpUrl()
      desktopReady = true
      desktopDir = found.userDataDir
    } catch (err) {
      desktopNote = err instanceof Error ? err.message : String(err)
    }
    const vault = await resolveVaultCdpUrl({ profile })
    const port9222 = await isLocalChromeHttpEndpointReady('http://127.0.0.1:9222')
    return {
      ready: desktopReady || port9222,
      active_source: desktopReady
        ? 'desktop_chrome'
        : port9222
          ? 'port_9222'
          : 'desktop_chrome_unconnected',
      desktop_chrome_ready: desktopReady || port9222,
      desktop_user_data_dir: desktopDir,
      desktop_note: desktopReady || port9222 ? null : desktopNote,
      vault_chrome_running: Boolean(vault),
      vault_profile: profile,
      collection_mode_after_bind: 'headless_http_background',
      capture_platforms: Object.keys(listCaptureSpecs()),
    }
  }

  if (action === 'capture') {
    const targetPlatformRaw = words[0]
    if (!targetPlatformRaw) {
      throw new HsocialError('USAGE', '请指定要采集绑定的平台 ID（例如：hsocial browser capture <platform>）')
    }
    const found = findPlatform(targetPlatformRaw)
    const foundSpec = getPlatformCaptureSpec(found)
    if (!found || !foundSpec) {
      const supported = Object.keys(listCaptureSpecs())
      throw new HsocialError(
        'USAGE',
        supported.length > 0
          ? `平台 ${targetPlatformRaw} 不支持 Chrome Cookie 采集（支持：${supported.join(', ')}）`
          : `平台 ${targetPlatformRaw} 未安装或不支持 Chrome Cookie 采集，请先安装对应平台插件`,
      )
    }

    const mode = opts.browserMode ?? 'desktop'
    const manager = new BrowserManager()
    const sessionId = 'cli-bind'
    let launchedManaged = false
    let browserSource = 'desktop_chrome'

    try {
      if (mode === 'isolated') {
        const liveVault = await resolveVaultCdpUrl({ profile })
        if (liveVault) {
          await manager.connect({
            sessionId,
            autoConnect: false,
            cdpUrl: liveVault.wsUrl,
            newTab: Boolean(opts.openLogin),
          })
          browserSource = 'hsocial_vault'
        } else {
          await manager.launch({
            sessionId,
            profile,
            url: foundSpec.loginUrl,
            headless: false,
          })
          launchedManaged = true
          browserSource = 'hsocial_vault'
        }
      } else {
        // 默认直连当前已打开的真实 Google Chrome，绝不私自拉起新的无头或空浏览器
        const realChrome = await resolveRealDesktopCdpUrl(opts.cdpUrl)
        await manager.connect({
          sessionId,
          autoConnect: false,
          cdpUrl: realChrome.cdpUrl,
          newTab: false,
        })
        browserSource = realChrome.source
      }

      const res = await capturePlatformSession(manager, {
        sessionId,
        platform: found.id,
        account: accountName || 'default',
        scope: opts.siteScope || 'main',
        openLoginIfNeeded: opts.openLogin ?? true,
        verify: true,
        overwrite: Boolean(opts.overwriteAuth),
        confirm: true,
      })
      return {
        ...(redact(res) as Record<string, unknown>),
        browser_source: browserSource,
      }
    } finally {
      if (launchedManaged) {
        manager.detachKeepAlive(sessionId)
      } else {
        await manager.close(sessionId).catch(() => {})
      }
    }
  }

  if (action === 'auto-bind') {
    const specs = listCaptureSpecs()
    const requested = words.length > 0
      ? words.map((w) => findPlatform(w)?.id || w.toLowerCase())
      : Object.keys(specs)

    const validPlatforms = [...new Set(requested)].filter((id) => Boolean(specs[id]))
    if (validPlatforms.length === 0) {
      throw new HsocialError('USAGE', '未匹配到任何可采集的平台')
    }

    const mode = opts.browserMode ?? 'desktop'
    const manager = new BrowserManager()
    const sessionId = 'cli-autobind'
    const bound: Record<string, unknown>[] = []
    const skipped: { platform: string; reason: string }[] = []
    let launchedManaged = false
    let keepWindowOpen = false
    let browserSource = 'desktop_chrome'

    try {
      if (mode === 'isolated') {
        const liveVault = await resolveVaultCdpUrl({ profile })
        if (liveVault) {
          await manager.connect({
            sessionId,
            autoConnect: false,
            cdpUrl: liveVault.wsUrl,
            newTab: false,
          })
          browserSource = 'hsocial_vault'
        } else {
          await manager.launch({
            sessionId,
            profile,
            headless: false,
          })
          launchedManaged = true
          keepWindowOpen = true
          browserSource = 'hsocial_vault'
        }
      } else {
        // 默认直连用户当前正在使用的真实 Google Chrome，绝不偷偷拉起无头或空白 Chrome
        const realChrome = await resolveRealDesktopCdpUrl(opts.cdpUrl)
        await manager.connect({
          sessionId,
          autoConnect: false,
          cdpUrl: realChrome.cdpUrl,
          newTab: false,
        })
        browserSource = realChrome.source
      }

      for (const pid of validPlatforms) {
        try {
          const res = await capturePlatformSession(manager, {
            sessionId,
            platform: pid,
            account: accountName || 'default',
            scope: opts.siteScope || 'main',
            openLoginIfNeeded: Boolean(opts.openLogin),
            verify: true,
            overwrite: Boolean(opts.overwriteAuth),
            confirm: true,
          })
          if (res.status === 'saved') {
            bound.push(redact(res) as Record<string, unknown>)
          } else {
            skipped.push({ platform: pid, reason: String(res.status || '未检测到有效登录 Cookie') })
          }
        } catch (err) {
          skipped.push({
            platform: pid,
            reason: String(redact(err instanceof Error ? err.message : String(err))),
          })
        }
      }

      return {
        mode: browserSource,
        account: accountName || 'default',
        scanned_count: validPlatforms.length,
        bound_count: bound.length,
        bound,
        skipped,
      }
    } finally {
      if (launchedManaged && keepWindowOpen) {
        manager.detachKeepAlive(sessionId)
      } else {
        await manager.close(sessionId).catch(() => {})
      }
    }
  }

  throw new HsocialError('USAGE', `未知的 browser 子命令：${action}`, {
    hint: '支持 hsocial browser status、hsocial browser capture <platform> 与 hsocial browser auto-bind [platforms...]',
  })
}
