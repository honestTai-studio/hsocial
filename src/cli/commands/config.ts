import { getConfig, listConfig, parseKey, setConfig, unsetConfig } from '../../core/config.js'
import { HsocialError } from '../../core/errors.js'
import { redact } from '../../core/log.js'
import { findPlatform } from '../../platforms/index.js'

const resolvePlatform = (name: string) => findPlatform(name)?.id

const USAGE: Record<string, number> = { get: 1, set: 2, unset: 1, list: 0 }

export async function config(action: string, words: string[]): Promise<unknown> {
  const arity = USAGE[action]
  if (arity === undefined) {
    throw new HsocialError('USAGE', `未知的 config 子命令：${action}`, { hint: 'hsocial config --help' })
  }
  if (words.length !== arity) {
    const usage = { get: 'get <key>', set: 'set <key> <value>', unset: 'unset <key>', list: 'list' }[action]
    throw new HsocialError('USAGE', `参数个数不对，用法：hsocial config ${usage}`, { hint: 'hsocial config --help' })
  }
  if (action === 'list') return Object.fromEntries(Object.entries(await listConfig()).map(([key, value]) => [key, redact(value)]))
  const path = parseKey(words[0]!, resolvePlatform)
  if (action === 'get') return redact(await getConfig(path))
  if (action === 'set') {
    const { key, value } = await setConfig(path, words[1]!)
    return { key, value: redact(value) }
  }
  return unsetConfig(path)
}
