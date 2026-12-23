import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { buildDeviceProfileFromFingerprint, capturePlatformSession } from '../src/browser/capture.js'
import { CdpClient } from '../src/browser/cdp.js'
import {
  type BrowserFingerprint,
  BrowserManager,
  type BrowserSession,
  parseDevToolsActivePortText,
  readAuthorizedDesktopChromeCdp,
  resolveAutoConnectCdpUrl,
  sanitizeDisplayUrl,
  saveAuthorizedDesktopChromeCdp,
  validateCdpUrl,
  validateNavUrl,
} from '../src/browser/manager.js'
import { newCredential, readCredential, setCurrent, writeCredential } from '../src/core/auth-store.js'
import { HsocialError } from '../src/core/errors.js'
import { fakeResponse, mockSender } from '../src/core/http.js'
import { PACKAGE_ROOT } from '../src/core/paths.js'
import { PLATFORMS } from '../src/platforms/index.js'
import { installMcpConfig } from '../src/mcp/install.js'
import { createHsocialMcpServer } from '../src/mcp/server.js'
import { cli, createTestLink, useTempHome } from './helpers.js'

const FAKE_FP: BrowserFingerprint = {
  ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  platform: 'MacIntel',
  languages: ['zh-CN', 'zh', 'en'],
  language: 'zh-CN',
  cpu: 10,
  memory: 8,
  maxTouchPoints: 0,
  vendor: 'Google Inc.',
  timezone: 'Asia/Shanghai',
  locale: 'zh-CN',
  screen: { width: 1728, height: 1117, availWidth: 1728, availHeight: 1080, availLeft: 0, availTop: 0, colorDepth: 30, pixelDepth: 30 },
  window: { innerWidth: 1360, innerHeight: 860, outerWidth: 1360, outerHeight: 920, dpr: 2 },
  webgl: { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M3 Pro, OpenGL 4.1)' },
  uaData: { platform: 'macOS', mobile: false, brands: [{ brand: 'Google Chrome', version: '135' }] },
}

function fakeBrowser(opts: {
  url: string
  profile?: string
  cookies: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean }[]
}): BrowserManager {
  const manager = new BrowserManager()
  const session = { mode: opts.profile ? 'managed' : 'connected', profile: opts.profile ?? null } as BrowserSession
  manager.getSession = () => session
  let currentUrl = opts.url
  ;(manager as any).navigate = async (_sid: string, url: string) => {
    currentUrl = url
    return { session_id: _sid, url, title: 'fake' }
  }
  ;(manager as any).evaluate = async (_sid: string, expr: string) => {
    if (expr === 'location.href') return currentUrl
    return null
  }
  ;(manager as any).getAllCookies = async () => opts.cookies
  ;(manager as any).getFingerprint = async () => FAKE_FP
  ;(manager as any).pinPage = async () => ({ url: currentUrl, assertUnchanged: async () => {} })
  return manager
}

async function connectMcp(deps: Parameters<typeof createHsocialMcpServer>[0] = {}) {
  const ctx = createHsocialMcpServer(deps)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await ctx.server.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(clientTransport)
  return {
    client,
    ctx,
    async close() {
      await client.close()
      await ctx.dispose()
      await ctx.server.close()
    },
  }
}

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): any {
  const content = result.content as { type: string; text?: string }[]
  const text = content.find((c) => c.type === 'text')?.text ?? '{}'
  return JSON.parse(text)
}

describe('hsocial MCP 服务与 Chrome 采集', () => {
  const home = useTempHome({ mockPlatforms: true })

  it('暴露 26 个开源核心 MCP 工具，并验证真实 stdio 子进程握手与 stdout 纯净性', async () => {
    const { client, close } = await connectMcp()
    try {
      const { tools } = await client.listTools()
      const names = tools.map((t) => t.name)
      expect(names.length).toBe(26)
      for (const expected of [
        'hsocial_platforms',
        'hsocial_run',
        'hsocial_auth_list',
        'hsocial_auth_health',
        'hsocial_auth_status',
        'hsocial_auth_use',
        'hsocial_auth_logout',
        'hsocial_config',
        'hsocial_doctor',
        'browser_launch',
        'browser_capture_session',
      ]) {
        expect(names).toContain(expected)
      }

      // browser_launch 不允许模型传入 executable
      const launchTool = tools.find((t) => t.name === 'browser_launch')!
      expect(Object.keys((launchTool.inputSchema as any).properties ?? {})).not.toContain('executable')

      const all = parseToolJson(await client.callTool({ name: 'hsocial_platforms', arguments: {} }))
      expect(all.count).toBe(PLATFORMS.length)

      const xMeta = parseToolJson(await client.callTool({ name: 'hsocial_platforms', arguments: { platform: 'x' } }))
      const xKeys = xMeta.commands.map((c: any) => `${c.resource} ${c.action}`)
      expect(xKeys).toContain('item search')
      expect(xKeys).toContain('auth status')

      const doc = parseToolJson(await client.callTool({ name: 'hsocial_doctor', arguments: {} }))
      expect(Array.isArray(doc.checks)).toBe(true)
      expect(doc.mcp_runtime.stdio).toBe(true)
    } finally {
      await close()
    }

    // 真实 stdio 子进程握手测试（编译产物 dist/cli/main.js）
    const initReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vitest-stdio', version: '1.0' } },
    })
    const initNotif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const callReq = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hsocial_platforms', arguments: {} } })
    const proc = spawnSync(process.execPath, [join(PACKAGE_ROOT, 'dist', 'cli', 'main.js'), 'mcp'], {
      encoding: 'utf8',
      input: `${initReq}\n${initNotif}\n${listReq}\n${callReq}\n`,
      timeout: 15_000,
      env: { ...process.env, HSOCIAL_HOME: home.dir },
    })
    expect(proc.status).toBe(0)
    const lines = proc.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const msgs = lines.map((l) => JSON.parse(l))
    expect(msgs.find((m) => m.id === 2)?.result?.tools?.length).toBe(26)
    const callPayload = JSON.parse(msgs.find((m) => m.id === 3)?.result?.content?.[0]?.text ?? '{}')
    expect(callPayload.count).toBe(PLATFORMS.length)
    const invalid = await cli('mcp', 'serve', '--unsupported-option')
    expect(invalid.code).toBe(2)
    expect(invalid.stdout).toBe('')
    expect(invalid.stderr).not.toBe('')
  })

  it('MCP 安全门禁：拦截写操作/切号/登出/登录、阻止 dry_run 读本地文件、前置校验 fields、默认禁用 browser_evaluate', async () => {
    const secretFile = join(home.dir, 'secret-note.txt')
    await writeFile(secretFile, 'SUPER_SECRET_FILE_CONTENT_12345', 'utf8')
    const cred = newCredential({ platform: 'x', endpoint: 'web', account: 'default', method: 'cookie' })
    await writeCredential(cred)
    await setCurrent('x', 'web', 'default')

    const { client, close } = await connectMcp()
    try {
      // 1. 写操作确认门禁返回 isError=true + CONFIRM_REQUIRED
      const blockedWrite = await client.callTool({
        name: 'hsocial_run',
        arguments: { platform: 'x', resource: 'item', action: 'publish', options: { text: 'hello' } },
      })
      expect(blockedWrite.isError).toBe(true)
      expect(parseToolJson(blockedWrite).error.code).toBe('CONFIRM_REQUIRED')

      // 2. auth logout / auth use 也受确认门禁保护
      const blockedLogout = await client.callTool({
        name: 'hsocial_run',
        arguments: { platform: 'x', resource: 'auth', action: 'logout' },
      })
      expect(blockedLogout.isError).toBe(true)
      expect(parseToolJson(blockedLogout).error.code).toBe('CONFIRM_REQUIRED')

      const blockedUse = await client.callTool({ name: 'hsocial_auth_use', arguments: { platform: 'x', account: 'default' } })
      expect(blockedUse.isError).toBe(true)
      expect(parseToolJson(blockedUse).error.code).toBe('CONFIRM_REQUIRED')

      const blockedAuthLogoutTool = await client.callTool({ name: 'hsocial_auth_logout', arguments: { platform: 'x' } })
      expect(blockedAuthLogoutTool.isError).toBe(true)
      expect(parseToolJson(blockedAuthLogoutTool).error.code).toBe('CONFIRM_REQUIRED')

      const blockedConfigSet = await client.callTool({ name: 'hsocial_config', arguments: { action: 'set', key: 'timeout', value: '60' } })
      expect(blockedConfigSet.isError).toBe(true)
      expect(parseToolJson(blockedConfigSet).error.code).toBe('CONFIRM_REQUIRED')

      // 3. auth login 在 MCP 中禁止执行（避免 stdin 冲突与明文凭证）
      const blockedLogin = await client.callTool({
        name: 'hsocial_run',
        arguments: { platform: 'x', resource: 'auth', action: 'login', confirm: true },
      })
      expect(blockedLogin.isError).toBe(true)
      expect(parseToolJson(blockedLogin).error.code).toBe('USAGE')

      // 4. dry_run 严禁展开 @文件 读取本地文件
      const blockedFileRead = await client.callTool({
        name: 'hsocial_run',
        arguments: {
          platform: 'x',
          resource: 'item',
          action: 'publish',
          options: { text: `@${secretFile}` },
          dry_run: true,
        },
      })
      expect(blockedFileRead.isError).toBe(true)
      const errText = JSON.stringify(blockedFileRead)
      expect(errText).not.toContain('SUPER_SECRET_FILE_CONTENT_12345')
      expect(parseToolJson(blockedFileRead).error.code).toBe('USAGE')

      // 5. 非法 fields 在执行前即被拒绝
      const badFields = await client.callTool({
        name: 'hsocial_run',
        arguments: { platform: 'x', resource: 'item', action: 'search', args: ['ai'], fields: ',,,' },
      })
      expect(badFields.isError).toBe(true)
      expect(parseToolJson(badFields).error.code).toBe('USAGE')

      // 6. browser_evaluate 默认禁用
      const evalDenied = await client.callTool({
        name: 'browser_evaluate',
        arguments: { expression: 'document.cookie' },
      })
      expect(evalDenied.isError).toBe(true)
      expect(parseToolJson(evalDenied).error.code).toBe('UNSUPPORTED')
    } finally {
      await close()
    }
  })

  it('Chrome 安全边界：URL 校验、回环 CDP 限定、URL 脱敏、截图路径限制与 CdpClient null 帧容错', async () => {
    expect(validateNavUrl('https://x.com/')).toBe('https://x.com/')
    expect(validateNavUrl('about:blank')).toBe('about:blank')
    expect(() => validateNavUrl('--load-extension=/tmp/evil')).toThrow(HsocialError)
    expect(() => validateNavUrl('file:///etc/passwd')).toThrow(HsocialError)
    expect(() => validateNavUrl('javascript:alert(1)')).toThrow(HsocialError)

    expect(validateCdpUrl('http://127.0.0.1:9222', {}).hostname).toBe('127.0.0.1')
    expect(() => validateCdpUrl('http://10.0.0.8:9222', {})).toThrow(HsocialError)
    expect(() => validateCdpUrl('ws://user:pass@127.0.0.1:9222/devtools/browser/1', {})).toThrow(HsocialError)
    expect(validateCdpUrl('http://10.0.0.8:9222', { HSOCIAL_ALLOW_REMOTE_CDP: '1' }).hostname).toBe('10.0.0.8')

    const clean = sanitizeDisplayUrl('https://alice:pw123@example.com/cb?code=ABC999&token=TOK1&page=2#access_token=XYZ')
    expect(clean).not.toContain('pw123')
    expect(clean).not.toContain('ABC999')
    expect(clean).not.toContain('TOK1')
    expect(clean).not.toContain('XYZ')
    expect(clean).toBe('https://example.com')

    const cdp = new CdpClient('ws://127.0.0.1:1/devtools/browser/test')
    expect(() => (cdp as any).onMessage('null')).not.toThrow()
    expect(() => (cdp as any).onMessage('123')).not.toThrow()
    expect(() => (cdp as any).onMessage('[]')).not.toThrow()

    const fakeShotManager = new BrowserManager()
    ;(fakeShotManager as any).sessions.set('default', {
      id: 'default',
      mode: 'connected',
      profile: null,
      profile_dir: null,
      cdp_url: 'ws://127.0.0.1:9222/devtools/browser/1',
      cdp: { closed: false, send: async () => ({ data: Buffer.from('png').toString('base64') }), close() {} },
      process: null,
      target_id: 't1',
      cdp_session_id: 's1',
      network_logs: [],
      unsub_network: [],
      created_at: new Date().toISOString(),
    })
    await expect(fakeShotManager.screenshot('default', { savePath: '/tmp/evil.png' })).rejects.toThrow(HsocialError)
    await expect(fakeShotManager.screenshot('default', { savePath: '../escape.png' })).rejects.toThrow(HsocialError)
    const okShot = await fakeShotManager.screenshot('default', { savePath: 'safe-shot.png' })
    expect(okShot.saved_path).toBe('safe-shot.png')
    await expect(fakeShotManager.screenshot('default', { savePath: 'safe-shot.png' })).rejects.toThrow(/已存在/)

    const profile = buildDeviceProfileFromFingerprint(FAKE_FP)
    expect(profile.hardware_concurrency).toBe(10)
    expect(profile.device_memory).toBe(8)
  })

  it('切页期间拒绝并发创建、关闭、重载和无主恢复，失败后释放互斥锁', async () => {
    const manager = new BrowserManager()
    const calls: string[] = []
    let resume!: () => void
    const pending = new Promise<void>((resolve) => { resume = resolve })
    const session = {
      target_id: 'current',
      cdp: {
        closed: false,
        async send(method: string) {
          calls.push(method)
          if (method === 'Target.activateTarget') await pending
          if (method === 'Target.attachToTarget') throw new Error('attach failed')
          return {}
        },
      },
    } as unknown as BrowserSession
    ;(manager as any).sessions.set('tabs', session)
    const selecting = manager.selectPage('tabs', 'next')
    try {
      await expect(manager.newPage('tabs')).rejects.toThrow(HsocialError)
      await expect(manager.closePage('tabs', 'current')).rejects.toThrow(HsocialError)
      await expect(manager.reload('tabs')).rejects.toThrow(HsocialError)
      await expect(manager.navigate('tabs', 'about:blank')).rejects.toThrow(HsocialError)
      await manager.restoreAndCloseBackgroundPage('tabs', 'current', 'other')
      await manager.restoreAndCloseBackgroundPage('tabs', 'current', 'other', Symbol('stale'))
      await expect(manager.selectPage('tabs', 'current')).rejects.toThrow(HsocialError)
      expect(calls).toEqual(['Target.activateTarget'])
    } finally {
      resume()
    }
    await expect(selecting).rejects.toThrow('attach failed')
    await expect(manager.selectPage('tabs', 'current')).resolves.toMatchObject({ target_id: 'current' })
  })

  it('browser_capture_session：X Cookie 采集、429 记账失败与校验先于落盘', async () => {
    const browser = fakeBrowser({
      url: 'https://x.com/home',
      cookies: [
        { name: 'auth_token', value: 'SECRET_AUTH_TOKEN', domain: '.x.com', path: '/', expires: 1999999999, httpOnly: true, secure: true },
        { name: 'ct0', value: 'SECRET_CT0', domain: '.x.com', path: '/', expires: 1999999999, httpOnly: false, secure: true },
      ],
    })
    const restore429 = mockSender(async () => {
      await mkdir(join(home.dir, 'state', 'risk-guard.sqlite'), { recursive: true })
      return fakeResponse({}, { status: 429, headers: [['retry-after', '60']] })
    })
    try {
      const result = await capturePlatformSession(browser, { platform: 'x', account: 'guard-failure', openLoginIfNeeded: false })
      const warning = { guard_warning: '风控状态持久化失败', guard_state: 'healthy', cooldown_until: null }
      expect(result).toMatchObject({
        status: 'verification_failed', ...warning,
        auth_status: { error_code: 'RISK_CONTROL', risk_kind: 'rate_limit', ...warning },
      })
      expect(await readCredential('x', 'web', 'guard-failure')).toBeNull()
    } finally {
      restore429()
    }
  })

  it('hsocial mcp install：保留原有 env、拒绝符号链接、校验非法 --agent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hsocial-mcp-install-'))
    try {
      const jsonOut = await installMcpConfig({ agent: 'json', withChromeDevtools: true })
      expect(jsonOut.config.mcpServers.hsocial?.args.at(-1)).toBe('mcp')
      expect(jsonOut.config.mcpServers['chrome-devtools']?.args).toContain('chrome-devtools-mcp@latest')

      const cursorDir = join(dir, '.cursor')
      const cursorFile = join(cursorDir, 'mcp.json')
      await mkdir(cursorDir, { recursive: true })
      await writeFile(
        cursorFile,
        JSON.stringify({ mcpServers: { other: { command: 'echo', args: [] }, hsocial: { command: 'old', args: [], env: { KEEP_ME: '1' } } } }),
        'utf8',
      )
      const conflict = await installMcpConfig({ agent: 'cursor', withChromeDevtools: true, home: dir })
      expect(conflict.results?.[0]?.ok).toBe(false)
      expect(JSON.parse(await readFile(cursorFile, 'utf8')).mcpServers['chrome-devtools']).toBeUndefined()
      const cursorRes = await installMcpConfig({ agent: 'cursor', withChromeDevtools: true, home: dir, replace: true })
      expect(cursorRes.results?.[0]?.ok).toBe(true)
      const written = JSON.parse(await readFile(cursorFile, 'utf8'))
      expect(written.mcpServers.other).toBeDefined()
      expect(written.mcpServers.hsocial.env).toEqual({ KEEP_ME: '1' })
      expect(written.mcpServers['chrome-devtools']).toBeDefined()

      const kimiDir = join(dir, '.kimi-code')
      const targetFile = join(dir, 'outside.json')
      await mkdir(kimiDir, { recursive: true })
      await writeFile(targetFile, '{}', 'utf8')
      await createTestLink(targetFile, join(kimiDir, 'mcp.json'))
      const kimiRes = await installMcpConfig({ agent: 'kimi', cwd: dir })
      expect(kimiRes.results?.[0]?.ok).toBe(false)
      expect(kimiRes.results?.[0]?.error).toMatch(/符号链接/)

      const rOk = await cli('mcp', 'install', '--agent', 'json', '--with-chrome-devtools')
      expect(rOk.code).toBe(0)
      const rBad = await cli('mcp', 'install', '--agent', 'unknown-client')
      expect(rBad.code).toBe(2)
      expect(rBad.env.error.code).toBe('USAGE')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Chrome autoConnect：安全解析 DevToolsActivePort、拒绝符号链接、静默绑定与后台隔离标签页', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hsocial-autoconnect-'))
    const { client, close } = await connectMcp()
    try {
      const chromeDir = join(dir, 'Library', 'Application Support', 'Google', 'Chrome')
      await mkdir(chromeDir, { recursive: true })
      const portFile = join(chromeDir, 'DevToolsActivePort')
      await writeFile(portFile, '9222\n/devtools/browser/abc-123_XYZ\n', 'utf8')
      const resolved = await resolveAutoConnectCdpUrl({ platform: 'darwin', home: dir, channel: 'stable' })
      expect(resolved.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/abc-123_XYZ')
      expect(resolved.userDataDir).toBe(chromeDir)

      await writeFile(portFile, '99999\n/devtools/browser/abc\n', 'utf8')
      await expect(resolveAutoConnectCdpUrl({ platform: 'darwin', home: dir, channel: 'stable' })).rejects.toThrow(HsocialError)
      await writeFile(portFile, '9222\n/etc/passwd\n', 'utf8')
      await expect(resolveAutoConnectCdpUrl({ platform: 'darwin', home: dir, channel: 'stable' })).rejects.toThrow(HsocialError)

      const realPort = join(dir, 'real-port')
      await writeFile(realPort, '9222\n/devtools/browser/linked\n', 'utf8')
      await rm(portFile)
      await createTestLink(realPort, portFile)
      await expect(resolveAutoConnectCdpUrl({ platform: 'darwin', home: dir, channel: 'stable' })).rejects.toThrow(HsocialError)

      const neither = await client.callTool({ name: 'browser_connect', arguments: {} })
      expect(neither.isError).toBe(true)
      expect(parseToolJson(neither).error.code).toBe('USAGE')

      const both = await client.callTool({
        name: 'browser_connect',
        arguments: { auto_connect: true, cdp_url: 'http://127.0.0.1:9222' },
      })
      expect(both.isError).toBe(true)
      expect(parseToolJson(both).error.code).toBe('USAGE')

      const parsedPort = parseDevToolsActivePortText('9222\n/devtools/browser/ca389d74-bb71-40e0\n')
      expect(parsedPort).toEqual({
        port: 9222,
        wsPath: '/devtools/browser/ca389d74-bb71-40e0',
        wsUrl: 'ws://127.0.0.1:9222/devtools/browser/ca389d74-bb71-40e0',
      })
      expect(parseDevToolsActivePortText('bad\n/devtools/browser/1\n')).toBeNull()
      await saveAuthorizedDesktopChromeCdp(parsedPort!.wsUrl, chromeDir)
      const cached = await readAuthorizedDesktopChromeCdp({ skipPortCheck: true })
      expect(cached?.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/ca389d74-bb71-40e0')
      expect(cached?.userDataDir).toBe(chromeDir)
      expect(await readAuthorizedDesktopChromeCdp({ channel: 'edge', skipPortCheck: true })).toBeNull()
      expect((await readAuthorizedDesktopChromeCdp({ channel: 'stable', skipPortCheck: true }))?.wsUrl).toBe('ws://127.0.0.1:9222/devtools/browser/ca389d74-bb71-40e0')
      await expect(saveAuthorizedDesktopChromeCdp('ws://192.168.1.9:9222/devtools/browser/abc')).rejects.toThrow(HsocialError)

      // 静默自动绑定内置 X 平台 + 在线校验失败时不覆盖已有有效凭证
      const xBrowser = fakeBrowser({
        url: 'https://github.com/honestTai-studio/hsocial',
        cookies: [
          { name: 'auth_token', value: 'X_AUTH_OK', domain: '.x.com', path: '/', expires: 1999999999, httpOnly: true, secure: true },
          { name: 'ct0', value: 'X_CT0_OK', domain: '.x.com', path: '/', expires: 1999999999, httpOnly: false, secure: true },
        ],
      })
      const restoreX = mockSender(() =>
        fakeResponse({
          data: {
            viewer: {
              user_results: {
                result: { __typename: 'User', rest_id: '10086', core: { name: '真实Chrome用户', screen_name: 'chrome_x' }, legacy: {} },
              },
            },
          },
        }),
      )
      try {
        const autoBound = await capturePlatformSession(xBrowser, {
          platform: 'x',
          account: 'real_chrome',
          openLoginIfNeeded: false,
          overwrite: true,
          confirm: true,
        })
        expect(autoBound.status).toBe('saved')
        expect(autoBound.session_isolation).toBe('shared_desktop')
        const savedX = await readCredential('x', 'web', 'real_chrome')
        expect(savedX?.user?.id).toBe('10086')
      } finally {
        restoreX()
      }

      const restoreExpired = mockSender(() => fakeResponse({ data: { viewer: {} } }))
      try {
        const failedCapture = await capturePlatformSession(xBrowser, {
          platform: 'x',
          account: 'real_chrome',
          openLoginIfNeeded: false,
          overwrite: true,
          confirm: true,
        })
        expect(failedCapture.status).toBe('verification_failed')
        const preservedX = await readCredential('x', 'web', 'real_chrome')
        expect(preservedX?.user?.id).toBe('10086')
      } finally {
        restoreExpired()
      }

      const { createServer } = await import('node:net')
      const tcpStub = createServer((sock) => sock.end())
      await new Promise<void>((resolveListen) => tcpStub.listen(0, '127.0.0.1', () => resolveListen()))
      const stubPort = (tcpStub.address() as { port: number }).port

      const createdTargets: string[] = []
      const origProtoConnect = CdpClient.prototype.connect
      const origProtoSend = CdpClient.prototype.send
      const origProtoClose = CdpClient.prototype.close
      const origProtoOn = CdpClient.prototype.on
      CdpClient.prototype.connect = async function () {}
      CdpClient.prototype.close = function () {}
      CdpClient.prototype.on = function () { return () => {} }
      CdpClient.prototype.send = (async function (method: string, params?: Record<string, unknown>) {
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ targetId: 'user-tab-1', type: 'page', title: 'User Work', url: 'https://docs.google.com/doc1' }] }
        }
        if (method === 'Target.createTarget') {
          const id = `blank-tab-${createdTargets.length + 1}`
          createdTargets.push(`${id}:${String(params?.url || '')}`)
          return { targetId: id }
        }
        if (method === 'Target.attachToTarget') return { sessionId: `sess-${String(params?.targetId)}` }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { loaderId: 'loader-1', url: 'https://x.com/home' } } }
        if (method === 'Runtime.evaluate') {
          if (params?.expression === 'document.readyState') return { result: { value: 'complete' } }
          return { result: { value: { url: 'https://x.com/home', title: 'X' } } }
        }
        return {}
      }) as typeof CdpClient.prototype.send

      const bm = new BrowserManager()
      try {
        await saveAuthorizedDesktopChromeCdp(`ws://127.0.0.1:${stubPort}/devtools/browser/mock-bm`, chromeDir)
        await bm.connect({ sessionId: 'mcp-auto', autoConnect: true })
        expect(createdTargets).toEqual(['blank-tab-1:about:blank'])
        expect(bm.getSession('mcp-auto').target_id).toBe('blank-tab-1')

        await bm.connect({ sessionId: 'passive-bind', autoConnect: true, newTab: false })
        expect(createdTargets).toEqual(['blank-tab-1:about:blank'])
        expect(bm.getSession('passive-bind').target_id).toBe('user-tab-1')

        const bgHandle = await bm.openBackgroundCapturePage('passive-bind', 'about:blank')
        expect(bgHandle?.targetId).toBe('blank-tab-2')
        const pinned = await bm.pinPage('passive-bind', bgHandle!.token)
        expect(pinned.url).toContain('x.com')
        await expect(bm.selectPage('passive-bind', 'user-tab-1')).rejects.toThrow(HsocialError)
        await bm.restoreAndCloseBackgroundPage('passive-bind', bgHandle!.targetId, bgHandle!.prevTargetId, bgHandle!.token)
        expect(bm.getSession('passive-bind').target_id).toBe('user-tab-1')
      } finally {
        await bm.closeAll()
        CdpClient.prototype.connect = origProtoConnect
        CdpClient.prototype.send = origProtoSend
        CdpClient.prototype.close = origProtoClose
        CdpClient.prototype.on = origProtoOn
        await new Promise<void>((resolveClose) => tcpStub.close(() => resolveClose()))
      }
    } finally {
      await close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
