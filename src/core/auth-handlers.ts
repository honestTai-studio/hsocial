import {
  checkAccountName,
  deleteCredential,
  endpointFlag,
  listAccounts,
  readCredential,
  setCurrent,
  toAccount,
} from './auth-store.js'
import { HsocialError } from './errors.js'
import type { HandlerContext } from './registry.js'

/** core 自动注册到每个平台的 `auth list` / `use` / `logout`。 */

export async function list(ctx: HandlerContext) {
  return listAccounts(ctx.platform.id, ctx.endpoint)
}

export async function use(ctx: HandlerContext) {
  const p = ctx.platform.id
  const account = checkAccountName(ctx.args.account!)
  const credential = await readCredential(p, ctx.endpoint, account)
  if (!credential) {
    throw new HsocialError('AUTH_REQUIRED', `账号 ${account} 不存在`, {
      hint: `hsocial ${p} auth login -a ${account}${endpointFlag(ctx.endpoint)}`,
    })
  }
  const ep = ctx.platform.endpoints[ctx.endpoint]
  if (ep !== 'planned' && ep.use) await (await ep.use())({ ...ctx, account, credential })
  await setCurrent(p, ctx.endpoint, account)
  return toAccount(credential, true)
}

export async function logout(ctx: HandlerContext) {
  const p = ctx.platform.id
  const hint = `hsocial ${p} auth list${endpointFlag(ctx.endpoint)}`
  if (ctx.account == null) throw new HsocialError('USAGE', '没有当前账号，请用 -a 指定要登出的账号', { hint })
  const account = checkAccountName(ctx.account)
  const found = (await listAccounts(p, ctx.endpoint)).find((a) => a.account === account)
  if (!found) throw new HsocialError('USAGE', `账号 ${account} 不存在`, { hint })
  const ep = ctx.platform.endpoints[ctx.endpoint]
  if (ep !== 'planned' && ep.logout && found.user) {
    try {
      await (await ep.logout())(ctx)
    } catch (err) {
      ctx.log.warn(`服务端登出失败，只删除本地凭证：${(err as Error).message}`)
    }
  }
  await deleteCredential(p, ctx.endpoint, account)
  return { ...found, current: false }
}
