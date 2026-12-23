import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { collectOptionKinds } from '../src/cli/argv.js'
import { renderCapabilities } from '../src/core/capabilities.js'
import { definePlatform, type Platform, type PlatformDecl } from '../src/core/registry.js'
import { VOCAB } from '../src/core/vocab.js'
import { BUILTIN_PLATFORMS } from '../src/platforms/builtins.js'
import { PLATFORMS } from '../src/platforms/index.js'

const GLOBAL_COMMANDS = ['platforms', 'doctor', 'auth', 'config', 'version', 'mcp']

describe('注册表', () => {
  it('开源核心内置平台为空，所有社交平台通过市场插件热加载', () => {
    expect(BUILTIN_PLATFORMS).toEqual([])
  })

  it('平台 id 与别名唯一，且不与全局命令重名', () => {
    const names = PLATFORMS.flatMap((p) => [p.id, ...p.aliases])
    expect(new Set(names).size).toBe(names.length)
    for (const n of names) expect(GLOBAL_COMMANDS).not.toContain(n)
  })

  it('summary 里的 {item} 会被替换为平台条目名', () => {
    const demo = define({ 'item get': 'full' })
    const web = demo.endpoints.web
    if (web === 'planned') throw new Error('planned')
    expect(web.commands.get('item get')!.summary).toBe('条目详情')
    expect(web.commands.get('item get')!.summary).not.toContain('{item}')
  })

  it('live send 的动态确认判定', () => {
    const send = VOCAB['live send']!.confirm as (o: object) => boolean
    expect([send({}), send({ gift: 'g1' })]).toEqual([false, true])
  })

  it('选项在所有命令里类型一致，不与全局选项重名', () => {
    expect(() => collectOptionKinds(PLATFORMS)).not.toThrow()
  })

  it('发现选项冲突时启动报错', () => {
    const bad = define({ 'item get': { coverage: 'full', options: { limit: z.string().optional() } } })
    expect(() => collectOptionKinds([...PLATFORMS, bad])).toThrow(/--limit/)
    const clash = define({ 'item get': { coverage: 'full', options: { proxy: z.string().optional() } } })
    expect(() => collectOptionKinds([clash])).toThrow(/全局选项/)
  })

  it('声明不合法时 definePlatform 报错', () => {
    expect(() => define({ 'foo bar': { coverage: 'full' } })).toThrow(/缺少 summary/)
    expect(() => define({ 'auth list': 'full' })).toThrow(/core/)
    expect(() => define({ item: 'full' } as any)).toThrow(/resource action/)
    expect(() =>
      define({ 'foo bar': { coverage: 'full', summary: 's', args: [], auth: 'required', output: 'Nope' } }),
    ).toThrow(/Nope/)
    expect(() => define({ 'item get': { coverage: 'full', auth: 'optional' } })).toThrow(/游客/)
  })
})

function define(commands: Record<string, any>): Platform {
  const decl: PlatformDecl = {
    id: 'bad',
    name: 'bad',
    aliases: [],
    item: '条目',
    endpoints: { web: { login: { methods: ['cookie'], default: 'cookie' }, commands }, app: 'planned', pc: 'planned' },
  }
  return definePlatform(decl)
}

describe('handler 与命令对应', () => {
  it('supports：没列出的标准选项从命令里去掉，记在 unsupported；列了不存在的选项报错', () => {
    const decl = (supports: string[]): PlatformDecl => ({
      id: 'demo',
      name: '演示',
      aliases: [],
      item: '条目',
      endpoints: { web: { login: { methods: ['cookie'], default: 'cookie' }, commands: { 'item publish': { coverage: 'full', supports } } }, app: 'planned', pc: 'planned' },
    })
    const web = definePlatform(decl(['text', 'image'])).endpoints.web
    if (web === 'planned') throw new Error('web 端应当可用')
    const publish = web.commands.get('item publish')!
    expect(Object.keys(publish.options)).toEqual(['text', 'image'])
    expect(publish.unsupported).toEqual(['title', 'video', 'cover', 'tag', 'topic', 'mention', 'poi', 'category', 'visibility', 'schedule', 'price'])
    expect(() => definePlatform(decl(['text', 'thread']))).toThrow(/supports 里的 thread 不是这个命令的标准选项/)
  })
})

describe('docs/capabilities.md', () => {
  it('与注册表一致（改了注册表后运行 npm run gen:capabilities）', () => {
    const file = readFileSync(new URL('../docs/capabilities.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(file).toBe(renderCapabilities(BUILTIN_PLATFORMS))
  })
})
