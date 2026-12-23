import { z } from 'zod'
import { HsocialError } from '../../core/errors.js'
import { installMcpConfig, type TargetAgent } from '../../mcp/install.js'
import { startHsocialMcpServer } from '../../mcp/server.js'

export const MCP_OPTIONS = {
  agent: z.enum(['claude', 'codex', 'cursor', 'kimi', 'all', 'json']).optional().describe('安装目标 Agent（install 子命令）'),
  withChromeDevtools: z.boolean().optional().describe('同时写入官方 chrome-devtools-mcp 配置模板（install 子命令）'),
  replace: z.boolean().optional().describe('显式替换 Cursor 或 Kimi 中不同的同名 stdio 配置'),
}

export async function runMcpCommand(
  action: string | null,
  options: Record<string, unknown>,
  emit: (data: unknown) => void,
): Promise<number> {
  if (action == null || action === 'serve') {
    if (Object.keys(options).length > 0) {
      throw new HsocialError('USAGE', 'hsocial mcp 启动服务时不接受额外选项', { hint: 'hsocial mcp --help' })
    }
    return startHsocialMcpServer()
  }
  if (action === 'install') {
    const parsed = z.object(MCP_OPTIONS).strict().safeParse(options)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new HsocialError('USAGE', `mcp install 选项不合法：${issue?.message ?? '参数错误'}`, {
        hint: '支持 --agent json|claude|codex|cursor|kimi|all [--with-chrome-devtools]',
      })
    }
    const agent: TargetAgent = parsed.data.agent ?? 'json'
    const withChromeDevtools = parsed.data.withChromeDevtools ?? true
    if (parsed.data.replace && !['cursor', 'kimi', 'all'].includes(agent)) {
      throw new HsocialError('USAGE', '--replace 仅适用于 Cursor 和 Kimi 配置')
    }
    const result = await installMcpConfig({ agent, withChromeDevtools, replace: parsed.data.replace })
    emit(result)
    if ('results' in result && Array.isArray(result.results)) {
      return result.results.some((entry) => !entry.ok) ? 1 : 0
    }
    return 0
  }
  throw new HsocialError('USAGE', `未知的 mcp 子命令：${action}`, {
    hint: '支持 hsocial mcp 与 hsocial mcp install --agent json|claude|codex|cursor|kimi|all',
  })
}
