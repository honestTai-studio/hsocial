import { rpc } from './api'
import { workspaceRpc } from './execution'
import { attachmentTargetId, isAgentFileTarget } from './file-preview-utils'

/** Use the same device, file permissions and transfer inbox for inline and full previews. */
export function readPreview<T>(target: string, hostId: string, signal: AbortSignal, forceRefresh = false) {
  const attachment = attachmentTargetId(target)
  if (attachment) return workspaceRpc<T>(hostId, 'transfers.preview', { id: attachment }, signal)
  if (isAgentFileTarget(target)) {
    return workspaceRpc<T>(hostId, 'files.readAgent', { target, stream: hostId === 'local' }, signal)
  }
  return hostId === 'local'
    ? rpc<T>('files.read', { target, forceRefresh, stream: true }, signal)
    : rpc<T>('peers.fileRead', { hostId, target, forceRefresh }, signal)
}
