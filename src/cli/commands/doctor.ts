import { createHash } from 'node:crypto'
import { constants as fsConstants, readFileSync } from 'node:fs'
import { access, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { ensureDir, writeFileAtomic } from '../../core/fsutil.js'
import { hsocialHome, packageJson } from '../../core/paths.js'
import { createContext } from '../../core/vm.js'

export interface Check {
  name: string
  ok: boolean
  message: string
}

const require = createRequire(import.meta.url)

async function check(name: string, run: () => string | Promise<string>): Promise<Check> {
  try {
    return { name, ok: true, message: await run() }
  } catch (err) {
    return { name, ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/** 已安装依赖的版本：从入口文件向上找它的 package.json（有的包不导出 ./package.json）。 */
function installedVersion(name: string): string {
  let dir = dirname(require.resolve(name))
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg.name === name) return pkg.version
    } catch {}
    const parent = dirname(dir)
    if (parent === dir) return '?'
    dir = parent
  }
}

/** 只支持 engines 里用到的写法：`^x.y.z`、`>=x.y.z`，用 `||` 连接。 */
export function satisfies(version: string, range: string): boolean {
  const v = version.split('.').map(Number)
  return range.split('||').some((part) => {
    const m = /^\s*(\^|>=)(\d+)\.(\d+)\.(\d+)\s*$/.exec(part)
    if (!m) return false
    const min = [Number(m[2]), Number(m[3]), Number(m[4])]
    const i = v.findIndex((n, j) => n !== min[j])
    const atLeast = i === -1 || v[i]! > min[i]!
    return atLeast && (m[1] === '>=' || v[0] === min[0])
  })
}

export async function doctor(opts: { readOnly?: boolean } = {}): Promise<Check[]> {
  const engines = packageJson().engines.node
  return [
    await check('node', () => {
      const v = process.versions.node
      if (!satisfies(v, engines)) throw new Error(`Node ${v} 不满足要求 ${engines}`)
      return `Node ${v}（要求 ${engines}）`
    }),

    await check('home', async () => {
      const home = hsocialHome()
      if (opts.readOnly) {
        const s = await stat(home).catch(() => null)
        if (!s) return `${home} 尚未初始化`
        await access(home, fsConstants.R_OK | fsConstants.W_OK)
        if (process.platform !== 'win32') {
          const mode = s.mode & 0o777
          if (mode & 0o077) {
            throw new Error(`${home} 的权限是 ${mode.toString(8).padStart(4, '0')}，其他用户可以访问；执行 chmod 700 ${home}`)
          }
        }
        return `${home} 可读写（只读探测）`
      }
      await ensureDir(home)
      const probe = join(home, '.doctor')
      await writeFileAtomic(probe, 'ok')
      await rm(probe, { force: true })
      if (process.platform !== 'win32') {
        const mode = (await stat(home)).mode & 0o777
        if (mode & 0o077) {
          throw new Error(`${home} 的权限是 ${mode.toString(8).padStart(4, '0')}，其他用户可以访问；执行 chmod 700 ${home}`)
        }
      }
      return `${home} 可写`
    }),

    await check('vm', () => {
      const expected = createHash('md5').update('hsocial').digest('hex')
      const got = vm.runInContext(`require('node:crypto').createHash('md5').update('hsocial').digest('hex')`, createContext())
      if (got !== expected) throw new Error(`签名 vm 的结果不对：${got}`)
      return 'node:vm + require 正常'
    }),

    await check('http', async () => {
      const { createSession } = await import('wreq-js')
      const session = await createSession()
      await session.close()
      return `wreq-js ${installedVersion('wreq-js')}`
    }),
  ]
}
