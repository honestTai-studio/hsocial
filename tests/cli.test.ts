import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { newCredential, setCurrent, writeCredential } from '../src/core/auth-store.js'
import { cli, useTempHome } from './helpers.js'

const home = useTempHome({ mockPlatforms: true })

describe('全局命令', () => {
  it('version', async () => {
    const r = await cli('version')
    expect(r.code).toBe(0)
    expect(r.env).toMatchObject({
      ok: true,
      platform: null,
      endpoint: null,
      resource: 'version',
      action: null,
      account: null,
      data: { node: process.versions.node, platform: process.platform, arch: process.arch },
      page: null,
      error: null,
    })
    expect((await cli('--version')).env.data).toEqual(r.env.data)
  })

  it('信封字段顺序固定', async () => {
    const r = await cli('version')
    expect(Object.keys(r.env)).toEqual(['ok', 'platform', 'endpoint', 'resource', 'action', 'account', 'data', 'page', 'error'])
  })

  it('platforms 列出全部开源内置平台，带参数时返回单个对象（接受别名）', async () => {
    const all = await cli('platforms')
    expect(all.env.data.map((p: any) => p.id)).toEqual(['tiktok', 'x', 'youtube'])
    const one = await cli('platforms', 'twitter')
    expect(one.env.data.id).toBe('x')
    expect(one.env.data.endpoints).toEqual({ web: 'available', app: 'planned', pc: 'planned' })
    expect(one.env.data.commands).toContainEqual({
      endpoint: 'web',
      resource: 'item',
      action: 'search',
      auth: 'required',
      status: 'implemented',
      coverage: 'full',
      note: '--type video / image 走媒体搜索，按类型过滤，不能和 --sort latest 一起用',
    })
    expect((await cli('platforms', 'nope')).code).toBe(2)
  })

  it('config set / get / unset / list，平台段接受别名', async () => {
    expect((await cli('config', 'set', 'twitter.proxy', 'socks5://127.0.0.1:1080')).env.data).toEqual({
      key: 'x.proxy',
      value: 'socks5://127.0.0.1:1080',
    })
    expect((await cli('config', 'set', 'timeout', '12')).env.data).toEqual({ key: 'timeout', value: 12 })
    expect((await cli('config', 'get', 'x.proxy')).env.data).toBe('socks5://127.0.0.1:1080')
    expect((await cli('config', 'get', 'proxy')).env.data).toBeNull()
    expect((await cli('config', 'list')).env.data).toEqual({ timeout: 12, 'x.proxy': 'socks5://127.0.0.1:1080' })
    expect((await cli('config', 'unset', 'x.proxy')).env.data).toEqual({ key: 'x.proxy', value: null })
    // youtube.browser：本地 Chromium 的绝对路径（AGENTS 5.7），平台别名 yt 也接受
    expect((await cli('config', 'set', 'yt.browser', process.execPath)).env.data).toEqual({ key: 'youtube.browser', value: process.execPath })
    expect((await cli('config', 'get', 'youtube.browser')).env.data).toBe(process.execPath)
    expect((await cli('config', 'unset', 'youtube.browser')).env.data).toEqual({ key: 'youtube.browser', value: null })
    expect((await cli('config', 'list')).env.data).toEqual({ timeout: 12 })
  })

  it('config 校验键和值', async () => {
    expect((await cli('config', 'set', 'proxy', 'ftp://x')).env.error.code).toBe('USAGE')
    expect((await cli('config', 'set', 'timeout', '0')).env.error.code).toBe('USAGE')
    expect((await cli('config', 'set', 'nope.proxy', 'http://x')).env.error.code).toBe('USAGE')
    expect((await cli('config', 'set', 'youtube.browser', 'relative/chrome')).env.error.code).toBe('USAGE')
    expect((await cli('config', 'set', 'youtube.browser', join(home.dir, 'missing'))).env.error.code).toBe('USAGE')
    expect((await cli('config', 'set', 'x.unknown', process.execPath)).env.error.code).toBe('USAGE')
    expect((await cli('config', 'get', 'foo')).code).toBe(2)
    expect(existsSync(join(home.dir, 'config.toml'))).toBe(false)
  })

  it('auth list 列出所有平台所有端的账号', async () => {
    await writeCredential(newCredential({ platform: 'x', endpoint: 'web', account: 'work', method: 'cookie' }))
    await writeCredential(newCredential({ platform: 'tiktok', endpoint: 'web', account: 'default', method: 'cookie' }))
    await setCurrent('tiktok', 'web', 'default')
    const r = await cli('auth', 'list')
    expect(r.env.resource).toBe('auth')
    expect(r.env.action).toBe('list')
    expect(r.env.data.map((a: any) => [a.platform, a.account, a.current])).toEqual([
      ['tiktok', 'default', true],
      ['x', 'work', false],
    ])
    expect((await cli('auth', 'login')).env.error.hint).toBe('hsocial <platform> auth login')
  })

  it('doctor 的数据结构', async () => {
    const r = await cli('doctor')
    expect(r.env.data.map((c: any) => c.name)).toEqual(['node', 'home', 'vm', 'http'])
    for (const c of r.env.data) expect(c).toEqual({ name: c.name, ok: expect.any(Boolean), message: expect.any(String) })
    expect(r.env.ok).toBe(r.env.data.every((c: any) => c.ok))
    expect(r.code).toBe(r.env.ok ? 0 : 1)
  }, 30_000)
})

describe('帮助', () => {
  it('不带参数等同 --help，写到 stdout，退出码 0', async () => {
    const bare = await cli()
    expect(bare.code).toBe(0)
    expect(bare.stdout).toContain('hsocial <platform> <resource> <action>')
    expect((await cli('--help')).stdout).toBe(bare.stdout)
  })

  it('四层帮助', async () => {
    expect((await cli('x')).stdout).toContain('端:   web ✓ · app ○ planned · pc ○ planned')
    expect((await cli('x', 'item')).stdout).toContain('item（推文）')
    const cmd = await cli('x', 'item', 'get', '--help')
    expect(cmd.code).toBe(0)
    expect(cmd.stdout).toContain('用法: hsocial x item get <item>')
    expect(cmd.stdout).toContain('端:   web ✓ · app ○ planned · pc ○ planned')
    expect((await cli('x', 'folder', 'list', '--help')).stdout).toContain('端:   web ○ planned · app ○ planned · pc ○ planned')
    expect(cmd.stdout).toContain('登录: 需要')
  })

  it('-h 输出已到达的最深层级', async () => {
    expect((await cli('x', 'nope', 'get', '-h')).stdout).toContain('X (x)')
    expect((await cli('x', 'item', 'nope', '-h')).stdout).toContain('item（推文）')
  })
})

describe('命令判定', () => {
  it('端为 planned 时，词表内的命令报 NOT_IMPLEMENTED（退出码 4）', async () => {
    const r = await cli('x', 'item', 'get', 'x', '-e', 'app')
    expect(r.code).toBe(4)
    expect(r.env).toMatchObject({ ok: false, platform: 'x', endpoint: 'app', data: null })
    expect(r.env.error.code).toBe('NOT_IMPLEMENTED')
  })

  it('端为 planned 时，该平台的扩展命令也报 NOT_IMPLEMENTED，别的平台的扩展报 UNSUPPORTED', async () => {
    expect((await cli('x', 'article', 'publish', '-e', 'pc')).code).toBe(4)
    expect((await cli('tiktok', 'article', 'publish', '-e', 'pc')).code).toBe(2)
  })

  it('○ 的命令报 NOT_IMPLEMENTED，detail 带 coverage', async () => {
    const r = await cli('x', 'folder', 'list')
    expect(r.code).toBe(4)
    expect(r.env.error.detail).toEqual({ coverage: 'none' })
  })

  it('— 的命令报 UNSUPPORTED（退出码 2）', async () => {
    const r = await cli('x', 'live', 'get', 'x')
    expect(r.code).toBe(2)
    expect(r.env.error.code).toBe('UNSUPPORTED')
    expect(r.env.error.hint).toBe('hsocial x --help')
  })

  it('平台别名输出规范 id', async () => {
    expect((await cli('twitter', 'folder', 'list')).env.platform).toBe('x')
  })

  it('原生叫法提示规范词', async () => {
    const hint = async (...a: string[]) => (await cli(...a)).env.error.hint
    expect(await hint('x', 'tweet', 'unretweet', 'x')).toBe('用规范词：hsocial x item unrepost')
    expect(await hint('x', 'item', 'favorite', 'x')).toBe('用规范词：hsocial x item collect')
    expect(await hint('tiktok', 'collection', 'list')).toBe('规范词是 folder 或 series')
    expect(await hint('x', 'DM', 'list')).toBe('用规范词：hsocial x msg list')
  })

  it('原型上的名字（valueOf、constructor）不当成原生叫法', async () => {
    const r = await cli('x', 'item', 'valueOf', 'x')
    expect(r.env.error).toMatchObject({ code: 'UNSUPPORTED', hint: 'hsocial x item --help' })
    expect((await cli('x', 'constructor', 'get', 'x')).env.error).toMatchObject({ code: 'UNSUPPORTED', hint: 'hsocial x --help' })
  })

  it('筛选：标准值但平台不支持 → UNSUPPORTED；不是标准值 → USAGE', async () => {
    const hot = await cli('x', 'feed', 'list', '--kind', 'hot')
    expect(hot.env.error.code).toBe('UNSUPPORTED')
    expect(hot.env.error.hint).toBe('可选：recommend、following')
    const nope = await cli('x', 'feed', 'list', '--kind', 'nope')
    expect(nope.env.error.code).toBe('USAGE')
    expect(nope.env.error.hint).toBe('可选：recommend、following')
    expect((await cli('x', 'item', 'search', 'kw', '--sort', 'hottest')).env.error).toMatchObject({
      code: 'USAGE', hint: '可选：general、latest',
    })
    expect((await cli('x', 'feed', 'list', '--kind', 'recommend')).env.error.code).toBe('AUTH_REQUIRED')
  })

  it('参数与选项校验先于 NOT_IMPLEMENTED', async () => {
    expect((await cli('x', 'item', 'get')).env.error.message).toBe('缺少参数 <item>')
    expect((await cli('x', 'item', 'get', 'a', 'b')).env.error.message).toBe('多余的参数：b')
    expect((await cli('x', 'item', 'get', 'a', '--limit', '3')).env.error.code).toBe('USAGE')
    expect((await cli('x', 'user', 'search', 'kw', '--limit', 'abc')).env.error.code).toBe('USAGE')
    expect((await cli('x', 'user', 'search', 'kw', '--limit', '0')).env.error.code).toBe('USAGE')
    expect((await cli('tiktok', 'live', 'send', 'room')).env.error.message).toBe('需要 <text> 或 --gift，二选一')
    expect((await cli('x', 'msg', 'send', 'hi')).env.error.message).toBe('--to、--conversation、--item 需要用一个，只有 --to 与 --item 可以同时用')
    expect((await cli('x', 'msg', 'send', 'hi', '--to', 'u', '--conversation', 'c')).env.error.code).toBe('USAGE')
    expect((await cli('x', 'msg', 'send', 'hi', '--item', 'i', '--conversation', 'c')).env.error.code).toBe('USAGE')
    expect((await cli('x', 'folder', 'update', 'f1')).env.error.code).toBe('USAGE')
  })

  it('msg send --to 与 --item 可以同时用；不支持这种组合的平台报 UNSUPPORTED', async () => {
    await writeCredential(newCredential({ platform: 'tiktok', endpoint: 'web', account: 'work', method: 'cookie' }))
    const r = await cli('tiktok', 'msg', 'send', 'hi', '--to', 'u', '--item', '1', '-a', 'work')
    expect(r.env.error.code, 'tiktok').toBe('UNSUPPORTED')
  })

  it('未知选项、未知平台、未知端、未知输出格式都是 USAGE', async () => {
    expect((await cli('x', 'item', 'get', 'x', '--nope')).env.error.code).toBe('USAGE')
    expect((await cli('nope', 'item', 'get')).env.error.code).toBe('USAGE')
    expect((await cli('x', 'item', 'get', 'x', '-e', 'tv')).env.error.code).toBe('USAGE')
    expect((await cli('version', '-o', 'yaml')).env.error.code).toBe('USAGE')
  })

  it('-- 之后的内容一律按参数处理', async () => {
    expect((await cli('x', 'item', 'get', '-e', 'app', '--', '--not-an-option')).code).toBe(4)
  })
})

describe('auth（core 实现）', () => {
  it('use / list / logout', async () => {
    await writeCredential(newCredential({ platform: 'x', endpoint: 'web', account: 'work', method: 'cookie' }))
    const use = await cli('x', 'auth', 'use', 'work')
    expect(use.env.data).toMatchObject({ platform: 'x', endpoint: 'web', account: 'work', current: true })
    expect(readFileSync(join(home.dir, 'auth', 'x', 'web', '_current'), 'utf8').trim()).toBe('work')

    const list = await cli('x', 'auth', 'list', '-o', 'jsonl')
    expect(list.stdout.trim().split('\n').map((l) => JSON.parse(l).account)).toEqual(['work'])
    expect(JSON.parse(list.stderr)).toMatchObject({ ok: true, data: null, resource: 'auth', action: 'list' })

    const logout = await cli('x', 'auth', 'logout')
    expect(logout.env.data).toMatchObject({ account: 'work', current: false })
    expect(existsSync(join(home.dir, 'auth', 'x', 'web', 'work.json'))).toBe(false)
    expect(existsSync(join(home.dir, 'auth', 'x', 'web', '_current'))).toBe(false)
  })

  it('use 不存在的账号 → AUTH_REQUIRED；guest 不能 use；没有账号时 logout → USAGE', async () => {
    const r = await cli('x', 'auth', 'use', 'nobody')
    expect(r.code).toBe(3)
    expect(r.env.error.hint).toBe('hsocial x auth login -a nobody')
    expect((await cli('x', 'auth', 'use', 'guest')).code).toBe(2)
    expect((await cli('x', 'auth', 'use', 'Bad Name')).code).toBe(2)
    expect((await cli('x', 'auth', 'logout')).env.error.code).toBe('USAGE')
  })

  it('auth login / logout 不接受 -a guest（保留名）', async () => {
    const r = await cli('x', 'auth', 'login', '-a', 'guest', '--method', 'cookie', '--cookie', 'a=b')
    expect(r.env.error).toMatchObject({ code: 'USAGE', message: 'guest 是保留名，表示游客身份' })
    expect((await cli('x', 'auth', 'logout', '-a', 'guest')).env.error.code).toBe('USAGE')
    expect(existsSync(join(home.dir, 'auth', 'x', 'web', 'default.json'))).toBe(false)
  })

  it('auth login 的登录方式与子站点只能取注册表声明的值', async () => {
    expect((await cli('x', 'auth', 'login', '--method', 'password')).env.error.code).toBe('UNSUPPORTED')
    expect((await cli('x', 'auth', 'login', '--scope', 'nope')).env.error.code).toBe('USAGE')
    expect((await cli('tiktok', 'auth', 'login', '--scope', 'creator')).env.error.code).toBe('USAGE')
  })
})
