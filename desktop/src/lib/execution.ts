import type { AcpPermissionMode, WorkbenchProject } from '../types'
import { rpc } from './api'

export type ExecutionProject = Pick<WorkbenchProject, 'id' | 'name' | 'exists' | 'isGit' | 'branch' | 'shareExports' | 'deniedFolder'> & { path?: string }
export interface ExecutionWorkspace {
  projects: ExecutionProject[]
  mcpServers: { id: string; name: string }[]
  skills: { id: string; name: string }[]
}

export function workspaceRpc<T>(hostId: string, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) {
  if (hostId === 'local') return rpc<T>(method, params, signal)
  return rpc<T>('peers.rpc', { hostId, method, params: { ...params, expectedHostId: hostId } }, signal)
}

export const projectsEvent = (hostId: string) => `projects:changed:${hostId}`
export const branchChangeEvent = (hostId: string, projectId: string) => `git:switched:${hostId}:${projectId}`
// The initiating window can receive the RPC result and the peer's event in either order.
const refreshTimers = new Map<string, number>()
export function notifyProjectChange(hostId: string, projectId: string) {
  const event = branchChangeEvent(hostId, projectId)
  window.clearTimeout(refreshTimers.get(event))
  refreshTimers.set(event, window.setTimeout(() => {
    refreshTimers.delete(event)
    window.dispatchEvent(new Event(event))
    window.dispatchEvent(new Event(projectsEvent(hostId)))
  }, 80))
}

export function limitPermission(mode: AcpPermissionMode, ceiling: AcpPermissionMode): AcpPermissionMode {
  if (ceiling === 'readonly' || mode === 'readonly') return 'readonly'
  return ceiling === 'full' && mode === 'full' ? 'full' : 'confirm_writes'
}

export type SendPrompt = (
  text: string, attachments?: import('../types').PromptAttachment[], clientRequestId?: string,
) => Promise<boolean>
