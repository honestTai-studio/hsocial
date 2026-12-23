import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 包根目录：从本文件向上找 name 为 hsocial-cli 的 package.json（src/、dist/ 或其他编译输出目录都适用）。 */
export const PACKAGE_ROOT = findRoot(dirname(fileURLToPath(import.meta.url)))

function findRoot(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    try {
      if (JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).name === 'hsocial-cli') return d
    } catch {}
    if (dirname(d) === d) return resolve(dir, '../..')
  }
}

export function packageJson(): { version: string; engines: { node: string } } {
  return JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
}

/** 数据目录：HSOCIAL_HOME 或 ~/.hsocial。 */
export function hsocialHome(): string {
  const env = process.env.HSOCIAL_HOME
  return env ? resolve(env) : join(homedir(), '.hsocial')
}

export function configFile(): string {
  return join(hsocialHome(), 'config.toml')
}

export function authDir(...parts: string[]): string {
  return join(hsocialHome(), 'auth', ...parts)
}

export function cacheDir(platform: string): string {
  return join(hsocialHome(), 'cache', platform)
}

/** 外部市场插件安装目录：~/.hsocial/plugins。 */
export function pluginsDir(...parts: string[]): string {
  return join(hsocialHome(), 'plugins', ...parts)
}

/** 签名 JS 等静态资源：优先查找已安装市场插件目录，再回退到内置 static/<p>/<file>。 */
export function staticFile(platform: string, file: string): string {
  const external = join(pluginsDir(platform, 'static'), file)
  if (existsSync(external)) return external
  return join(PACKAGE_ROOT, 'static', platform, file)
}
