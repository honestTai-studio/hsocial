import { createHash } from 'node:crypto'

function invalid(message) {
  return Object.assign(new Error(message), { code: 'INVALID_CONTEXT' })
}

// null follows the host's settings. An empty list is an explicit opt-out.
export function selectedServers(ids) {
  if (ids == null) return null
  if (!Array.isArray(ids) || ids.length > 128 ||
      ids.some((id) => typeof id !== 'string' || !/^[\w.-]{1,96}$/.test(id))) {
    throw invalid('无效的 MCP 服务选择，请重新选择工具')
  }
  return [...new Set(ids)]
}

// Resolve in the execution host, never on the computer displaying the conversation.
export function sessionTools(manager, { agentId, projectId, mcpServerIds }) {
  const available = manager?.resolveRuntimeMcpServers?.({ agentId, projectId: projectId || null }) ?? []
  const scope = manager?.builtinScopes?.['chrome-devtools']
  const chrome = !manager || (Boolean(manager.isPluginEnabled?.('chrome-devtools')) &&
    (!scope?.agents?.length || scope.agents.includes(agentId)) &&
    (!scope?.projects?.length || scope.projects.includes(projectId)))
  const ids = selectedServers(mcpServerIds)
  if (ids && ids.some((id) => !(id === 'chrome-devtools' && chrome) && !available.some((s) => s.id === id))) {
    throw invalid('当前设备、项目或 Agent 无法使用所选 MCP 服务，请检查工具配置')
  }
  return {
    chrome: chrome && (!ids || ids.includes('chrome-devtools')),
    servers: ids ? available.filter((s) => ids.includes(s.id)) : available,
  }
}

export async function describeWorkspace(manager, { agentId, projectId } = {}) {
  if (!manager) throw invalid('工作台尚未就绪')
  const projects = (await manager.getEnrichedProjects()).map(({ id, name, isGit, branch, exists, shareExports }) =>
    ({ id, name, isGit, branch, exists, shareExports: shareExports === true }))
  const agent = String(agentId || '').trim()
  const project = String(projectId || '').trim() || null
  const { servers, chrome } = sessionTools(manager, { agentId: agent, projectId: project })
  // Do not expose launch commands, environment, arguments, paths or account data.
  const mcpServers = servers.map(({ id, name, displayName }) => ({ id, name: displayName || name }))
  if (chrome) mcpServers.unshift({ id: 'chrome-devtools', name: 'Chrome DevTools' })
  const skills = (manager.skills || [])
    .filter((s) => s.enabled !== false && (!s.agents?.length || s.agents.includes(agent)))
    .map(({ id, name }) => ({ id, name }))
  return { projects, agentId: agent, projectId: project, mcpServers: agent ? mcpServers : [], skills }
}

// A reconnect can race the first acknowledgement. Share the promise, including
// the initial session ID, without storing the user's message in the receipt.
export class PromptReceipts {
  #entries = new Map()

  async run(params, execute, sessionExists) {
    const { clientRequestId: id, sourceDeviceId = 'local' } = params
    if (!id) return execute()
    if (typeof id !== 'string' || !/^[\w-]{8,96}$/.test(id)) throw invalid('无效的请求标识')
    const key = `${sourceDeviceId}:${params.viaDeviceId || ''}:${id}`
    // Swift dictionaries can serialize the same keys in different orders on retry.
    const canonical = JSON.stringify(params, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]])) : value)
    const fingerprint = createHash('sha256').update(canonical).digest('hex')
    const now = Date.now()
    for (const [k, entry] of this.#entries) {
      if (entry.expires <= now) this.#entries.delete(k)
    }
    const prior = this.#entries.get(key)
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw invalid('相同请求标识不能用于不同任务')
      const receipt = await prior.result
      if (sessionExists && receipt.sessionId && !sessionExists(receipt.sessionId)) throw invalid('之前的任务已删除，请新建任务')
      return receipt
    }
    if (this.#entries.size >= 1024) {
      const evict = [...this.#entries].find(([, entry]) => entry.expires !== Infinity)
      if (!evict) throw invalid('等待确认的任务过多，请稍后重试')
      this.#entries.delete(evict[0])
    }
    const entry = { fingerprint, expires: Infinity, result: Promise.resolve().then(execute) }
    this.#entries.set(key, entry)
    try {
      return await entry.result
    } catch (error) {
      this.#entries.delete(key)
      throw error
    } finally {
      entry.expires = Date.now() + 10 * 60_000
    }
  }
}
