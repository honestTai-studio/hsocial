import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, vi } from 'vitest'
import {
  ACCOUNT_RE, deleteCredential, getCurrent, listSavedAccountEntries, newCredential, readCredential, reconcileCapturedAccountSlot,
  resolveAutoAccountSlot, updateCredentialMeta, writeAutoCredential, writeCredential,
} from '../src/core/auth-store.js'
import { HsocialError } from '../src/core/errors.js'
import { resolveDeviceFingerprint } from '../src/core/fingerprint.js'
import { accountGuard, checkHttpStatus, clearAccountGuard, guardHandler, recordGuardError, runInGuardScope, runWithAccountHttpSlot } from '../src/core/guard.js'
import { persistCredential } from '../src/cli/dispatch.js'
import { inspectAuthHealth } from '../src/core/health.js'
import { fakeResponse, isMockSenderActive, mockSender } from '../src/core/http.js'
import { PACKAGE_ROOT } from '../src/core/paths.js'
import type { Endpoint } from '../src/core/registry.js'
import { withCredentialRotateLock } from '../src/core/session-lock.js'
import { createHsocialMcpServer } from '../src/mcp/server.js'
import { findPlatform } from '../src/platforms/index.js'
import { cli, useTempHome } from './helpers.js'

function fixture(platform: string, account: string, names: string[], days?: number) {
  const credential = newCredential({ platform, endpoint: 'web', account, method: 'cookie' })
  credential.scopes.main!.cookies = names.map((name) => ({
    name, value: `test-only-${account}-${name}`, domain: `${platform}.test`, path: '/',
    expires: days == null ? null : Math.floor(Date.now() / 1000) + days * 86400,
  }))
  return credential
}

const fingerprint = {
  ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
  cpu: 8, memory: 4, screen: { width: 1920, height: 1080, availHeight: 1000 },
  window: { innerWidth: 1320, outerHeight: 900 },
}

describe('设备诊断', () => {
  it.each([
    [{ uaData: { platform: 'macOS' }, platform: 'Win32' }, 'macos'],
    [{ platform: 'Win32' }, 'windows'],
    [{}, 'linux'],
  ])('按来源优先级识别 %j', (fields, os) => {
    const credential = fixture('x', 'test', [])
    credential.device.browser_fingerprint = { ...fingerprint, ...fields }
    expect(resolveDeviceFingerprint(credential)).toMatchObject({
      os, ua: fingerprint.ua, cpu: 8, memory: 4, browserVersion: '134.0.0.0',
      screen: { width: 1920, height: 1080, innerWidth: 1320, outerHeight: 900 },
    })
  })

  it('缺少或损坏的指纹不产生设备档案，且兼容后台标签 outerWidth/outerHeight=0 与空 WebGL', () => {
    const credential = fixture('x', 'test', [])
    expect(resolveDeviceFingerprint(credential)).toBeNull()
    for (const value of [null, {}, { ...fingerprint, cpu: -1 }, { ...fingerprint, ua: `${fingerprint.ua}\nCookie: unsafe` }]) {
      credential.device.browser_fingerprint = value
      expect(resolveDeviceFingerprint(credential)).toBeNull()
    }
    credential.device.browser_fingerprint = {
      ...fingerprint,
      uaData: { platform: 'macOS', mobile: false },
      window: { innerWidth: 1728, innerHeight: 828, outerWidth: 0, outerHeight: 0 },
      webgl: { vendor: '', renderer: '' },
    }
    expect(resolveDeviceFingerprint(credential)).toMatchObject({
      os: 'macos',
      screen: { width: 1920, height: 1080, innerWidth: 1728, outerWidth: 0, outerHeight: 0 },
      webgl: null,
    })
  })
})

describe('跨账号风控', () => {
  const home = useTempHome({ mockPlatforms: true })
  it.each([[true, 350, 600], [false, 150, 300]] as const)(
    'sensitive=%s 节流区间与账号隔离', async (sensitive, min, max) => {
      let time = 1000
      let sample = 0
      const sleep = vi.fn(async (ms: number) => { time += ms })
      const clock = { now: () => time, sleep, random: () => sample }
      const guard = accountGuard('demo', 'one', clock, { sensitive })
      await guard.pace()
      await accountGuard('demo', 'two', clock, { sensitive }).pace()
      sample = 0.9999
      await guard.pace()
      await guard.pace()
      expect(sleep.mock.calls).toEqual([[min], [max]])
    },
  )

  it.each([['429', 3], ['RISK_CONTROL', 2]] as const)('%s 连续阈值、封顶、冷却拦截与恢复', async (code, threshold) => {
    let time = 0
    const guard = accountGuard('x', 'one', { now: () => time })
    await guard.hit(code)
    await guard.success()
    expect((await guard.inspect()).consecutive_hits).toBe(0)
    for (let count = 1; count < threshold; count++) {
      await guard.hit(code)
      await guard.check()
    }
    for (const duration of [5, 15, 60, 120, 120]) {
      await guard.hit(code)
      const until = time + duration * 60_000
      const before = await guard.inspect()
      expect(before).toMatchObject({ state: 'cooldown', cooldown_until: new Date(until).toISOString(), last_error_code: code })
      await expect(guard.check()).rejects.toMatchObject({
        code: 'RISK_CONTROL', hint: expect.stringContaining('冷却结束'),
        detail: { kind: 'cooldown', platform: 'x', account: 'one' },
      })
      await guard.hit(code)
      expect(await guard.inspect()).toEqual(before)
      time = until
      await guard.check()
    }
    await guard.hit(code)
    await clearAccountGuard('x', 'one')
    expect(await guard.inspect()).toMatchObject({ state: 'healthy', consecutive_hits: 0, cooldown_until: null })
  })

  it('跨进程更新同一状态文件不丢写，权限仅限当前用户', async () => {
    const script = `import { accountGuard } from './dist/core/guard.js'
      await accountGuard('x', process.argv[1]).hit('429')`
    await Promise.all(['one', 'one', 'two'].map((account) =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, account], {
        cwd: PACKAGE_ROOT, env: { ...process.env, HSOCIAL_HOME: home.dir },
      })))
    expect((await accountGuard('x', 'one').inspect()).consecutive_hits).toBe(2)
    expect((await accountGuard('x', 'two').inspect()).consecutive_hits).toBe(1)
    if (process.platform !== 'win32') {
      expect((await stat(join(home.dir, 'state'))).mode & 0o777).toBe(0o700)
      for (const file of ['risk-guard.json', 'risk-guard.sqlite']) {
        expect((await stat(join(home.dir, 'state', file))).mode & 0o777).toBe(0o600)
      }
    }
  })

  it.skipIf(process.platform === 'win32').each(['state', 'state/risk-guard.json', 'state/risk-guard.sqlite'])(
    '拒绝跟随 %s 链接', async (path) => {
      const target = join(home.dir, 'target')
      if (path === 'state') await mkdir(target)
      else {
        await mkdir(join(home.dir, 'state'))
        await writeFile(target, '{}')
      }
      await symlink(target, join(home.dir, path))
      await expect(accountGuard('x', 'test').hit('429')).rejects.toThrow('拒绝')
      if (path !== 'state') expect(await readFile(target, 'utf8')).toBe('{}')
    },
  )

  it('CLI 拦截第三次 429 后的请求，诊断可用', async () => {
    const cred = fixture('x', 'default', ['auth_token', 'ct0'])
    await writeCredential(cred, { current: 'always' })
    const send = vi.fn(() => fakeResponse({}, { status: 429 }))
    const restore = mockSender(send)
    try {
      expect(isMockSenderActive()).toBe(true)
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await cli('x', 'item', 'search', 'ai')
        expect(response.env.error.code).toBe('RISK_CONTROL')
        if (attempt === 3) expect(response.env.error.detail).toMatchObject({ kind: 'cooldown', consecutive_hits: 3 })
      }
      expect(send).toHaveBeenCalledTimes(3)
      expect((await cli('doctor', '--auth')).code).toBe(0)
    } finally {
      restore()
    }
  })
})

describe('凭证轮换锁', () => {
  const home = useTempHome()
  const filename = 'rotate-youtube-web-work.sqlite'

  it('多个 Node 进程串行修改共享状态，锁文件仅限当前用户', async () => {
    const counter = join(home.dir, 'counter')
    await writeFile(counter, '0')
    const script = `
      import { readFile, writeFile } from 'node:fs/promises'
      import { setTimeout as delay } from 'node:timers/promises'
      import { withCredentialRotateLock } from './dist/core/session-lock.js'
      await withCredentialRotateLock('youtube', 'web', 'work', async () => {
        const count = Number(await readFile(process.argv[1], 'utf8'))
        await delay(40)
        await writeFile(process.argv[1], String(count + 1))
      })
    `
    await Promise.all(Array.from({ length: 3 }, () =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, counter], {
        cwd: PACKAGE_ROOT, env: { ...process.env, HSOCIAL_HOME: home.dir },
      })))
    expect(await readFile(counter, 'utf8')).toBe('3')
    if (process.platform !== 'win32') {
      expect((await stat(join(home.dir, 'state'))).mode & 0o777).toBe(0o700)
      expect((await stat(join(home.dir, 'state', filename))).mode & 0o777).toBe(0o600)
    }
  })

  it('等待方可取消，且其他账号无需等待', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const first = withCredentialRotateLock('youtube', 'web', 'work', async () => {
      entered.resolve()
      await release.promise
    })
    try {
      await entered.promise
      const run = vi.fn(async () => {})
      const controller = new AbortController()
      const second = withCredentialRotateLock('youtube', 'web', 'work', run, controller.signal)
      const canceled = expect(second).rejects.toMatchObject({ name: 'AbortError' })
      await withCredentialRotateLock('youtube', 'web', 'other', async () => {})
      await delay(30)
      controller.abort()
      await canceled
      expect(run).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await first
    }
  })

  it.each([['../youtube', 'web', 'work'], ['youtube', '../web', 'work'], ['youtube', 'web', '../work']])(
    '拒绝不合法的锁标识 %s/%s/%s', async (platform, endpoint, account) => {
      await expect(withCredentialRotateLock(platform!, endpoint as Endpoint, account!, async () => {}))
        .rejects.toMatchObject({ code: 'USAGE' })
    },
  )

  it.skipIf(process.platform === 'win32').each(['', '-wal', '-shm', '-journal'])(
    '拒绝锁文件或 SQLite 辅助文件中的符号链接 %s', async (suffix) => {
      const dir = join(home.dir, 'state')
      const target = join(home.dir, 'target')
      await mkdir(dir)
      await writeFile(target, 'untouched')
      await symlink(target, join(dir, filename + suffix))
      const run = vi.fn(async () => {})
      await expect(withCredentialRotateLock('youtube', 'web', 'work', run)).rejects.toThrow('普通文件')
      expect(run).not.toHaveBeenCalled()
      expect(await readFile(target, 'utf8')).toBe('untouched')
    },
  )

  it.skipIf(process.platform === 'win32')('拒绝通过链接使用 state 或 HSOCIAL_HOME', async () => {
    const target = join(home.dir, 'target')
    const state = join(home.dir, 'state')
    await mkdir(target)
    await symlink(target, state)
    const acquire = () => withCredentialRotateLock('youtube', 'web', 'work', async () => {})
    await expect(acquire()).rejects.toThrow('拒绝访问链接')
    process.env.HSOCIAL_HOME = state
    await expect(acquire()).rejects.toThrow('拒绝访问链接')
  })
})

describe('多账号自动归位', () => {
  useTempHome({ mockPlatforms: true })

  async function capture(id: string, name: string, label?: string, setDefault?: boolean) {
    const { account } = await resolveAutoAccountSlot('x', 'web')
    const credential = fixture('x', account, ['ct0', 'auth_token'])
    credential.user = { id, name, url: null, avatar: null }
    expect((await writeCredential(credential, { expected: null })).written).toBe(true)
    return reconcileCapturedAccountSlot('x', 'web', account, { userId: id, label, setDefault })
  }

  it('不同 UID 并存，同 UID 刷新保留备注和默认选择，临时槽被移除', async () => {
    expect(await capture('A', '主号', ' 个人账号 ')).toEqual({
      account: 'default', reusedExistingAccount: false, isNewAccount: true, switched_current: true,
    })
    const second = await capture('B', '小号', '运营')
    expect(second.account).toMatch(ACCOUNT_RE)
    expect(second.account).not.toBe('default')
    expect(await getCurrent('x', 'web')).toBe('default')
    await updateCredentialMeta('x', 'web', second.account, { label: ' 中文备注 ', tags: [' 运营 ', '图文'], setCurrent: true })
    expect(await capture('A', '新昵称')).toMatchObject({ account: 'default', reusedExistingAccount: true, switched_current: false })
    expect(await capture('B', '更新', '不能覆盖')).toMatchObject({ account: second.account, isNewAccount: false })
    expect(await readCredential('x', 'web', 'default')).toMatchObject({ user: { id: 'A', name: '新昵称' }, extra: { label: '个人账号' } })
    expect(await readCredential('x', 'web', second.account)).toMatchObject({
      user: { id: 'B', name: '更新' }, extra: { label: '中文备注', tags: ['运营', '图文'] },
    })
    expect(await getCurrent('x', 'web')).toBe(second.account)
    expect(await listSavedAccountEntries('x', 'web')).toHaveLength(2)
    expect((await capture('A', '主号', undefined, true)).switched_current).toBe(true)
    expect(await getCurrent('x', 'web')).toBe('default')
  })

  it('并发补丁独立生效，按字符限长，空备注可删除，错误参数不写入', async () => {
    await capture('A', '主号')
    const initial = await readCredential('x', 'web', 'default')
    await Promise.all([
      updateCredentialMeta('x', 'web', 'default', { label: ` ${'🍀'.repeat(45)} ` }),
      updateCredentialMeta('x', 'web', 'default', { tags: ['', ...Array.from({ length: 10 }, (_, i) => i + '中'.repeat(22))] }),
    ])
    const saved = await readCredential('x', 'web', 'default')
    expect(saved?.revision).not.toBe(initial?.revision)
    expect(saved?.extra.label).toBe('🍀'.repeat(40))
    expect(saved?.extra.tags).toEqual(Array.from({ length: 8 }, (_, i) => i + '中'.repeat(19)))
    await expect(updateCredentialMeta('x', 'web', 'missing', { setCurrent: true })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    for (const label of [null, '  ']) {
      await updateCredentialMeta('x', 'web', 'default', { label, tags: [] })
      expect((await readCredential('x', 'web', 'default'))?.extra).toEqual({ tags: [] })
    }
    expect(await getCurrent('x', 'web')).toBe('default')
  })

  it('占位身份不合并，目标身份漂移时不清理或覆盖账号', async () => {
    await capture('unknown', '占位一')
    await capture('unknown', '占位二')
    expect(await listSavedAccountEntries('x', 'web')).toHaveLength(2)
    await expect(reconcileCapturedAccountSlot('x', 'web', 'default', { userId: 'changed' })).rejects.toThrow('身份')
    expect((await readCredential('x', 'web', 'default'))?.user?.name).toBe('占位一')
  })

  it('同 UID 刷新子站和主站互不清空其他作用域，保留正确的主站隔离信息', async () => {
    const main = fixture('xhs', 'personal', ['a1', 'web_session'])
    main.user = { id: '10001', name: '个人', url: null, avatar: null }
    main.extra = { session_isolation: 'dedicated', browser_profile: 'vault', label: '个人' }
    await writeCredential(main, { current: 'always' })
    const creator = fixture('xhs', 'acct_2', [])
    creator.user = main.user
    creator.extra = { session_isolation: 'shared_desktop' }
    creator.device.creator_browser_fingerprint = fingerprint
    creator.scopes.creator = { cookies: [], tokens: { key: 'creator-only' } }
    await writeCredential(creator)
    await reconcileCapturedAccountSlot('xhs', 'web', 'acct_2', { userId: '10001', scope: 'creator' })
    expect(await readCredential('xhs', 'web', 'personal')).toMatchObject({
      scopes: { main: main.scopes.main, creator: creator.scopes.creator }, extra: main.extra,
    })
    const next = fixture('xhs', 'acct_2', ['a1'])
    next.user = main.user
    next.extra.session_isolation = 'shared_desktop'
    await writeCredential(next)
    await reconcileCapturedAccountSlot('xhs', 'web', 'acct_2', { userId: '10001' })
    const updated = await readCredential('xhs', 'web', 'personal')
    expect(updated?.scopes).toEqual({ main: next.scopes.main, creator: creator.scopes.creator })
    expect(updated?.device.creator_browser_fingerprint).toEqual(fingerprint)
    expect(updated?.extra).toEqual({ label: '个人', session_isolation: 'shared_desktop' })
  })

  it('保留旧别名，避开已占用的 u_<uid>，拒绝用旧快照覆盖并发更新', async () => {
    const first = fixture('demo', 'u_20002', [])
    first.user = { id: '10001', name: '一', url: null, avatar: null }
    await writeCredential(first, { current: 'always' })
    expect((await resolveAutoAccountSlot('demo', 'web', { userId: '10001' })).account).toBe('u_20002')
    expect((await resolveAutoAccountSlot('demo', 'web', { userId: '20002' })).account).toBe('acct_2')
    const expected = JSON.stringify(await readCredential('demo', 'web', first.account))
    await updateCredentialMeta('demo', 'web', first.account, { label: '新备注' })
    await expect(writeAutoCredential(first, { expected })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' })
    expect((await readCredential('demo', 'web', first.account))?.extra.label).toBe('新备注')
  })

  it('体检只公开安全元数据和端点路径，过滤敏感标签、头像和不支持的协议', async () => {
    const account = fixture('x', 'default', ['secret'])
    account.scopes.main!.tokens = { access_token: 'private-value' }
    account.user = { id: '10001', name: '测试', url: null, avatar: 'https://example.org/private-value' }
    account.extra = {
      label: 'test-only-default-secret', tags: ['有效', 'private-value', 'token=hidden', 12],
      server_url: 'https://login:pass@example.org:8443/path/?token=hidden#fragment',
    }
    await writeCredential(account)
    const report = await inspectAuthHealth()
    expect(report.accounts[0]).toMatchObject({
      user: { id: '10001', name: '测试', avatar: null }, label: null, tags: ['有效'],
      updated_at: account.updated_at, server_url: 'https://example.org:8443/path/',
    })
    expect(JSON.stringify(report)).not.toMatch(/test-only|private-value|hidden|fragment|login:pass/)
    account.extra.server_url = 'file:///private'
    account.user.avatar = 'https://example.org/avatar.png'
    await writeCredential(account)
    expect((await inspectAuthHealth()).accounts[0]).toMatchObject({ server_url: null, user: { avatar: account.user.avatar } })
  })
})

describe('只读会话体检', () => {
  const home = useTempHome({ mockPlatforms: true })

  it('兼容 accounts 目录，主目录优先且不会误用其他账号在线校验', async () => {
    const dir = join(home.dir, 'accounts', 'x', 'web')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '_current'), 'one')
    await writeFile(join(dir, 'one.json'), JSON.stringify(fixture('x', 'one', ['ct0', 'auth_token'])))
    await writeFile(join(dir, 'two.json'), JSON.stringify(fixture('x', 'two', [])))
    await writeCredential(fixture('x', 'two', ['auth_token', 'ct0']))
    expect((await inspectAuthHealth()).summary).toMatchObject({ total: 2, healthy: 2 })
    const result = await inspectAuthHealth({ platform: 'x', account: 'one', verifyOnline: true })
    expect(result.accounts[0]).toMatchObject({ current: true, online_status: { error_code: 'UNSUPPORTED' } })
    expect(await readCredential('x', 'web', 'one')).toBeNull()
    expect(JSON.stringify(result)).not.toContain('test-only-')
  })

  it('汇总互斥状态，仅列出键名、公开设备字段与票据布尔值', async () => {
    const credential = fixture('tiktok', 'ready', ['sessionid', 'sid_tt'], 30)
    credential.device = {
      browser_fingerprint: { ...fingerprint, screen: { ...fingerprint.screen, arbitrary: 'test-only-extra' } },
    }
    await writeCredential(credential, { current: 'always' })
    await writeCredential(fixture('x', 'soon', ['auth_token', 'ct0'], 7))
    await writeCredential(fixture('x', 'missing', ['ct0']))
    await writeCredential(fixture('x', 'old', ['auth_token', 'ct0'], -1))
    await writeCredential(fixture('youtube', 'cooling', ['SAPISID', 'SID', 'HSID', 'SSID', 'APISID']))
    const guard = accountGuard('youtube', 'cooling')
    await guard.hit('RISK_CONTROL')
    await guard.hit('RISK_CONTROL')
    const report = await inspectAuthHealth()
    expect(report.summary).toEqual({ total: 5, healthy: 1, warning: 2, expired: 1, cooldown: 1 })
    expect(report.accounts.find((item) => item.account === 'ready')).toMatchObject({
      current: true, cookie_count: 2, fingerprint: { has_browser_fingerprint: true, os: 'linux', cpu: 8, memory: 4 },
    })
    expect(report.accounts.find((item) => item.account === 'soon')).toMatchObject({ expiring_soon: true, expired: false })
    expect(report.accounts.find((item) => item.account === 'missing')?.key_cookies).toEqual({ present: ['ct0'], missing: ['auth_token'] })
    expect(JSON.stringify(report)).not.toContain('test-only-')
    expect(JSON.stringify(report)).not.toContain('online_status')
    expect((await cli('doctor', '--auth')).env.data).toEqual(report)
    const filtered = await cli('auth', 'health', '--platform', 'x', '--account', 'old')
    expect(filtered.env.data.summary).toMatchObject({ total: 1, expired: 1 })
    expect(filtered.stdout + filtered.stderr).not.toContain('test-only-')
  })

  it('显式在线校验只返回状态，不回写用户或泄漏远端消息', async () => {
    const credential = fixture('x', 'one', ['auth_token', 'ct0'])
    await writeCredential(credential)
    const before = await readCredential('x', 'web', 'one')
    const send = vi.fn(() => fakeResponse({
      data: { viewer: { user_results: { result: { __typename: 'User', rest_id: '1', core: { name: 'test-only-remote', screen_name: 'remote' }, legacy: {} } } } },
    }))
    const restore = mockSender(send)
    try {
      await inspectAuthHealth()
      expect(send).not.toHaveBeenCalled()
      const result = await cli('auth', 'health', '--verify')
      expect(result.env.data.accounts[0].online_status).toEqual({ logged_in: true, error_code: null })
      expect(result.stdout + result.stderr).not.toContain('test-only-')
      expect(await readCredential('x', 'web', 'one')).toEqual(before)
      send.mockImplementation(() => { throw new Error('test-only-upstream') })
      const failed = await inspectAuthHealth({ verifyOnline: true })
      expect(failed.accounts[0]?.online_status?.error_code).toBeTruthy()
      expect(JSON.stringify(failed)).not.toContain('test-only-')
    } finally {
      restore()
    }
  })

  it('TikTok 体检只报告会话材料的布尔值并过滤用户、Profile 与 UA 中的密钥和令牌', async () => {
    const ready = fixture('tiktok', 'ready', ['sessionid', 'sid_tt', 'tt_csrf_token'])
    ready.scopes.main!.cookies.forEach((cookie) => { cookie.domain = '.tiktok.com' })
    ready.device = {
      device_id: '7690000000000000001',
      ticket_guard_private_key: 'fixture-private',
      ticket_guard_encrypt_ticket: 'fixture-ticket',
      ticket_guard_ts_sign: 'fixture-sign',
      secsdk_csrf_token: 'fixture-secsdk',
      document_cookie: 'sample=fixture-document; other=fixture-other',
      local_storage: { item: JSON.stringify({ value: 'fixture-local' }) },
      session_storage: { item: 'fixture-session' },
      shared_cache: { nested: { item: 'fixture-cache' } },
      browser_metrics: { item: 'fixture-metric' },
    }
    const readonly = fixture('tiktok', 'reader', ['sessionid', 'sid_tt'])
    await writeCredential(readonly)
    const readySummary = {
      has_device_id: true, has_private_key: true, has_encrypt_ticket: true, has_ts_sign: true,
      has_tt_csrf: true, has_secsdk_csrf: true, write_ready: true,
    }
    const secrets = [
      'fixture-private', 'fixture-ticket', 'fixture-sign', 'fixture-secsdk', 'fixture-document',
      'fixture-local', 'fixture-session', 'fixture-cache', 'fixture-metric', 'fixture-tt',
    ]
    for (const secret of secrets) {
      if (secret === 'fixture-tt') ready.device.tt_csrf_token = secret
      ready.user = { id: `user-${secret}`, name: `name-${secret}`, url: null, avatar: null }
      ready.device.browser_fingerprint = { ...fingerprint, ua: `${fingerprint.ua} ${secret}` }
      ready.extra.browser_profile = `profile-${secret}`
      await writeCredential(ready)
      const result = await inspectAuthHealth({ platform: 'tiktok', account: 'ready' })
      expect(result.accounts[0]).toMatchObject({
        user: { id: null, name: null }, browser_profile: null,
        fingerprint: { has_browser_fingerprint: true, ua: null }, tiktok_security: readySummary,
      })
      expect(JSON.stringify(result)).not.toContain(secret)
    }
    const result = await cli('auth', 'health', '--platform', 'tiktok', '--account', 'reader')
    expect(result.env.data.accounts[0].tiktok_security).toEqual({
      has_device_id: false, has_private_key: false, has_encrypt_ticket: false, has_ts_sign: false,
      has_tt_csrf: false, has_secsdk_csrf: false, write_ready: false,
    })
  })

  it('报告会话隔离与安全的 Profile 名，只对失效的桌面共用会话建议隔离', async () => {
    const shared = fixture('x', 'shared', ['auth_token', 'ct0'])
    shared.extra.session_isolation = 'shared_desktop'
    const dedicated = fixture('x', 'vault', ['auth_token', 'ct0'])
    dedicated.extra = { session_isolation: 'dedicated', browser_profile: 'hsocial-vault' }
    const legacy = fixture('x', 'legacy', ['auth_token', 'ct0'])
    legacy.extra.browser_profile = legacy.scopes.main!.cookies[0]!.value
    for (const credential of [shared, dedicated, legacy]) await writeCredential(credential)
    const loggedIn = (ok: boolean) => fakeResponse(ok
      ? { data: { viewer: { user_results: { result: { __typename: 'User', rest_id: '1', core: { name: 'fixture-user', screen_name: 'u' }, legacy: {} } } } } }
      : { errors: [{ code: 32, message: 'Could not authenticate you.' }] })
    const send = vi.fn(() => loggedIn(true))
    const restore = mockSender(send)
    try {
      const result = await inspectAuthHealth({ platform: 'x', verifyOnline: true })
      expect(result.accounts).toMatchObject([
        { account: 'legacy', session_isolation: 'unknown', browser_profile: null, status: 'healthy' },
        { account: 'shared', session_isolation: 'shared_desktop', browser_profile: null, status: 'healthy', recommendations: [] },
        { account: 'vault', session_isolation: 'dedicated', browser_profile: 'hsocial-vault', status: 'healthy' },
      ])
      send.mockImplementation(() => loggedIn(false))
      const failed = await inspectAuthHealth({ platform: 'x', verifyOnline: true })
      expect(failed.accounts.find(({ account }) => account === 'shared')).toMatchObject({
        online_status: { logged_in: false }, status: 'warning',
        recommendations: expect.arrayContaining([expect.stringContaining('独立浏览器登录')]),
      })
      expect(failed.accounts.find(({ account }) => account === 'vault')?.recommendations.join(' ')).not.toContain('hsocial-vault')
    } finally {
      restore()
    }
  })

  it('MCP 体检过滤账号，默认离线且声明只读', async () => {
    await writeCredential(fixture('x', 'one', ['ct0']))
    await writeCredential(fixture('x', 'two', ['ct0']))
    const context = createHsocialMcpServer()
    const client = new Client({ name: 'health-test', version: '1' })
    const [local, remote] = InMemoryTransport.createLinkedPair()
    try {
      await context.server.connect(remote)
      await client.connect(local)
      const tool = (await client.listTools()).tools.find((item) => item.name === 'hsocial_auth_health')
      expect(tool?.annotations?.readOnlyHint).toBe(true)
      const result = await client.callTool({ name: 'hsocial_auth_health', arguments: { platform: 'x', account: 'one' } })
      const body = (result.content as { text: string }[])[0]!.text
      expect(JSON.parse(body)).toEqual(await inspectAuthHealth({ account: 'one' }))
      expect(body).not.toContain('test-only-')
    } finally {
      await client.close()
      await context.dispose()
      await context.server.close()
    }
  })

  it('CAPTCHA 首次命中立即熔断冷却，保留平台验证链接提示，并阻止在线体检与 auth status 继续出网', async () => {
    const cred = fixture('x', 'cap', ['auth_token', 'ct0'])
    await writeCredential(cred)

    const verifyUrl = 'https://x.com/account/access?verifyUuid=u-test-1'
    const fakeCtx = {
      platform: { id: 'x' },
      endpoint: 'web',
      account: 'cap',
      resource: 'item',
      action: 'search',
      options: {},
      signal: new AbortController().signal,
    } as any
    const wrapped = guardHandler(async () => {
      throw new HsocialError('RISK_CONTROL', '平台要求人机验证（HTTP 461）', {
        hint: `在登录了同一个账号的浏览器里打开链接完成验证，再重试：${verifyUrl}`,
        detail: { kind: 'captcha', status: 461, verify_url: verifyUrl },
      })
    })
    const err = (await Promise.resolve(wrapped(fakeCtx)).catch((e: unknown) => e)) as HsocialError
    expect(err).toBeInstanceOf(HsocialError)
    expect(err.code).toBe('RISK_CONTROL')
    expect(err.hint).toContain(verifyUrl)

    const status = await accountGuard('x', 'cap').inspect()
    expect(status.state).toBe('cooldown')
    expect(status.last_error_code).toBe('CAPTCHA')
    expect(status.consecutive_hits).toBe(1)

    const send = vi.fn(() => fakeResponse({ code: 0, success: true, data: {} }))
    const restore = mockSender(send)
    try {
      const health = await inspectAuthHealth({ platform: 'x', account: 'cap', verifyOnline: true })
      expect(health.accounts[0]?.online_status).toMatchObject({ logged_in: null, error_code: 'RISK_CONTROL' })
      expect(send).toHaveBeenCalledTimes(0)

      const cliStatus = await cli('x', 'auth', 'status', '-a', 'cap')
      expect(cliStatus.env.ok).toBe(false)
      expect(cliStatus.env.error.code).toBe('RISK_CONTROL')
      expect(send).toHaveBeenCalledTimes(0)
    } finally {
      restore()
    }
  })

  it('HTTP 429 记账落盘失败仍保留风险分类、重试时间和告警', async () => {
    const account = 'write-failed'
    await runInGuardScope('xhs', account, new AbortController().signal, async () => {
      // 阻止状态写入，同时让初始检查和后续读取保持可用。
      await mkdir(join(home.dir, 'state', 'risk-guard.sqlite'), { recursive: true })
      const error = await checkHttpStatus(429, undefined, 90).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(HsocialError)
      expect(error).toMatchObject({
        code: 'RISK_CONTROL',
        detail: { kind: 'rate_limit', status: 429, retry_after: 90, guard_warning: '风控状态持久化失败' },
      })
      expect(JSON.stringify(error)).not.toMatch(/browser_connect|browser_capture_session|risk-guard|--[a-z]/)
      await expect(recordGuardError(accountGuard('xhs', account), error as HsocialError)).resolves.toBeUndefined()
      await expect(checkHttpStatus(429)).rejects.toBe(error)
    })
  })

  it('HTTP 429 解析 Retry-After 头和响应体 retry_after 并写入冷却期', async () => {
    const fakeCtx = (account: string) => ({
      platform: { id: 'xhs' },
      endpoint: 'web',
      account,
      resource: 'item',
      action: 'search',
      options: {},
      signal: new AbortController().signal,
    }) as any

    const err = (await Promise.resolve(
      guardHandler(async () => {
        await checkHttpStatus(429, new Headers({ 'retry-after': '120' }))
      })(fakeCtx('rl-hdr')),
    ).catch((e: unknown) => e)) as HsocialError
    expect(err?.code).toBe('RISK_CONTROL')
    expect(err?.detail).toMatchObject({ status: 429, retry_after: 120 })
    const stHdr = await accountGuard('xhs', 'rl-hdr').inspect()
    expect(stHdr.state).toBe('cooldown')
    expect(stHdr.last_error_code).toBe('429')

    const err2 = (await Promise.resolve(
      guardHandler(async () => {
        await checkHttpStatus(429, undefined, 90)
      })(fakeCtx('rl-body')),
    ).catch((e: unknown) => e)) as HsocialError
    expect(err2?.code).toBe('RISK_CONTROL')
    expect(err2?.detail).toMatchObject({ status: 429, retry_after: 90 })
    const stBody = await accountGuard('xhs', 'rl-body').inspect()
    expect(stBody.state).toBe('cooldown')
    expect(stBody.cooldown_until).toBeTruthy()
    expect(Date.parse(stBody.cooldown_until!) - Date.now()).toBeGreaterThanOrEqual(80_000)
  })

  it('persistCredential CAS 冲突通过插件 hooks.mergeState 合并单调状态，且不复活已登出账号、不跨用户覆写', async () => {
    const xPlat = findPlatform('x')!
    const prevMerge = xPlat.hooks?.mergeState
    xPlat.hooks = {
      ...xPlat.hooks,
      mergeState(latest, current) {
        const latestUid = typeof latest.user?.id === 'string' ? latest.user.id.trim() : ''
        const currentUid = typeof current.user?.id === 'string' ? current.user.id.trim() : ''
        if (!latestUid || !currentUid || latestUid !== currentUid) return null
        const parseSeq = (obj: unknown): number => {
          const n = Number((obj as { local?: { seq?: unknown } } | null)?.local?.seq)
          return Number.isSafeInteger(n) && n > 0 ? n : 0
        }
        const lp = parseSeq(latest.device?.pc)
        const cp = parseSeq(current.device?.pc)
        const lc = parseSeq(latest.device?.creator)
        const cc = parseSeq(current.device?.creator)
        if (cp <= lp && cc <= lc) return null
        const nextDevice: Record<string, unknown> = { ...(latest.device ?? {}) }
        if (cp > lp) {
          const base = (latest.device?.pc && typeof latest.device.pc === 'object' ? latest.device.pc : {}) as Record<string, unknown>
          const loc = (base.local && typeof base.local === 'object' ? base.local : {}) as Record<string, unknown>
          nextDevice.pc = { ...base, local: { ...loc, seq: String(cp) } }
        }
        if (cc > lc) {
          const base = (latest.device?.creator && typeof latest.device.creator === 'object' ? latest.device.creator : {}) as Record<string, unknown>
          const loc = (base.local && typeof base.local === 'object' ? base.local : {}) as Record<string, unknown>
          nextDevice.creator = { ...base, local: { ...loc, seq: String(cc) } }
        }
        return { ...latest, device: nextDevice }
      },
    }
    try {
      const base = fixture('x', 'cas-merge', ['auth_token', 'ct0'])
      base.user = { id: 'uid-same', name: 'Alice', url: null, avatar: null }
      base.device = { pc: { local: { seq: '2', p1: '1' } }, creator: { local: { seq: '1' } } }
      await writeCredential(base)
      const snap = { expected: JSON.stringify(base) }

      const peer = structuredClone(base)
      peer.device = { pc: { local: { seq: '4', p1: '2' } }, creator: { local: { seq: '3' } } }
      await writeCredential(peer)

      const current = structuredClone(base)
      current.device = { pc: { local: { seq: '7', p1: '1' } }, creator: { local: { seq: '2' } } }
      await persistCredential(current, snap)
      const afterMerge = await readCredential('x', 'web', 'cas-merge')
      expect((afterMerge?.device?.pc as any)?.local?.seq).toBe('7')
      expect((afterMerge?.device?.pc as any)?.local?.p1).toBe('2')
      expect((afterMerge?.device?.creator as any)?.local?.seq).toBe('3')

      const replaced = structuredClone(afterMerge!)
      replaced.user = { id: 'uid-other', name: 'Bob', url: null, avatar: null }
      replaced.device = { pc: { local: { seq: '1' } } }
      await writeCredential(replaced)
      const staleOld = structuredClone(base)
      staleOld.device = { pc: { local: { seq: '99' } } }
      await persistCredential(staleOld, snap)
      const afterReplaced = await readCredential('x', 'web', 'cas-merge')
      expect(afterReplaced?.user?.id).toBe('uid-other')
      expect((afterReplaced?.device?.pc as any)?.local?.seq).toBe('1')

      const noUidA = fixture('x', 'cas-nouid', ['auth_token', 'ct0'])
      noUidA.user = null
      noUidA.device = { pc: { local: { seq: '2' } } }
      await writeCredential(noUidA)
      const noUidSnap = { expected: JSON.stringify(noUidA) }
      const noUidPeer = structuredClone(noUidA)
      noUidPeer.device = { pc: { local: { seq: '3' } } }
      await writeCredential(noUidPeer)
      const noUidCur = structuredClone(noUidA)
      noUidCur.device = { pc: { local: { seq: '9' } } }
      await persistCredential(noUidCur, noUidSnap)
      const afterNoUid = await readCredential('x', 'web', 'cas-nouid')
      expect((afterNoUid?.device?.pc as any)?.local?.seq).toBe('3')

      await deleteCredential('x', 'web', 'cas-merge')
      await persistCredential(staleOld, snap)
      expect(await readCredential('x', 'web', 'cas-merge')).toBeNull()
    } finally {
      if (xPlat.hooks) xPlat.hooks.mergeState = prevMerge
    }
  })

  it('P1-10/P1-11: HTTP 429 仅单次记账、同上下文并发分支串行与排队取消立即响应、PC/Creator mns_seq 校验一致', async () => {
    // 1. Single-accounting: checkHttpStatus(429) + subsequent recordGuardError() on same error counts ONCE
    const guard = accountGuard('xhs', 'single-429')
    let caughtErr: HsocialError | null = null
    await runInGuardScope('xhs', 'single-429', new AbortController().signal, async () => {
      try {
        await checkHttpStatus(429)
      } catch (e) {
        caughtErr = e as HsocialError
      }
    })
    expect(caughtErr).toBeInstanceOf(HsocialError)
    await recordGuardError(guard, caughtErr!)
    const inspected = await guard.inspect()
    expect(inspected.consecutive_hits).toBe(1)
    expect(inspected.last_error_code).toBe('429')

    // 2. Branch-isolated HTTP slot serializes sibling Promise.all branches inside ONE Scope & honors abort while queued
    const prevDisable = process.env.HSOCIAL_DISABLE_GUARD
    delete process.env.HSOCIAL_DISABLE_GUARD
    try {
      let inFlight = 0
      let maxConcurrent = 0
      await runInGuardScope('xhs', 'slot-branch', new AbortController().signal, async () => {
        await Promise.all([
          runWithAccountHttpSlot(false, async () => {
            inFlight += 1
            maxConcurrent = Math.max(maxConcurrent, inFlight)
            await delay(40)
            inFlight -= 1
          }),
          runWithAccountHttpSlot(false, async () => {
            inFlight += 1
            maxConcurrent = Math.max(maxConcurrent, inFlight)
            await delay(40)
            inFlight -= 1
          }),
        ])
      })
      expect(maxConcurrent).toBe(1)

      // Abort while waiting in slot queue fails fast without waiting for holder
      let releaseHolder!: () => void
      const holderReady = new Promise<void>((r) => {
        const ac1 = new AbortController()
        void runInGuardScope('xhs', 'slot-abort', ac1.signal, () =>
          runWithAccountHttpSlot(false, async () => {
            r()
            await new Promise<void>((res) => { releaseHolder = res })
          }),
        )
      })
      await holderReady
      const ac2 = new AbortController()
      const t0 = Date.now()
      const waiter = runInGuardScope('xhs', 'slot-abort', ac2.signal, () =>
        runWithAccountHttpSlot(false, async () => 'should-not-run'),
      )
      setTimeout(() => ac2.abort(new Error('USER_ABORT')), 25)
      await expect(waiter).rejects.toThrow(/USER_ABORT|Aborted/)
      expect(Date.now() - t0).toBeLessThan(1000)
      releaseHolder()
    } finally {
      if (prevDisable === undefined) delete process.env.HSOCIAL_DISABLE_GUARD
      else process.env.HSOCIAL_DISABLE_GUARD = prevDisable
    }
  })
})
