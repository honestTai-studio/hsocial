// Work Claude Code keeps running after its reply: background commands, monitors, scheduled wakeups.
// The adapter reports it as `async_task_*` session updates, which the ACP SDK rejects as unknown and
// drops. They are renamed before the SDK sees them, so they still arrive in order with the rest.
import { redact } from '../../dist/core/log.js'
import { scrubInternalToolDetails } from './dashboard-store.mjs'

export const ASYNC_TASK_NOTIFICATION = '_hsocial/async_task'
export const ASYNC_TASK_STOP = '_session/async_task/stop'
export const ASYNC_TASK_CLIENT_META = { jetbrains: { air: { version: 1, capabilities: ['asyncTasks'] } } }

const MAX_TASKS = 20
const ENDED = new Set(['completed', 'failed', 'stopped'])
const KINDS = { shell: 'command', monitor: 'monitor' }

export function withAsyncTasks(stream) {
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(new TransformStream({
      transform(message, out) {
        const update = message?.method === 'session/update' ? message.params?.update : null
        out.enqueue(String(update?.sessionUpdate || '').startsWith('async_task_')
          ? { ...message, method: ASYNC_TASK_NOTIFICATION }
          : message)
      },
    })),
  }
}

export const taskEnded = (update) => update?.sessionUpdate === 'async_task_state_update' && ENDED.has(update.state)

const label = (text) => scrubInternalToolDetails(String(redact(String(text || '')))).replace(/\s+/g, ' ').trim().slice(0, 160)

// Running tasks only, in memory: they end with the agent process, so there is nothing to restore.
const running = new Map()

/** Applies one update. Returns whether what the client shows has changed. */
export function applyTaskUpdate(session, update, now = Date.now()) {
  const id = String(update?.asyncTaskId || '')
  if (!id) return false
  let tasks = running.get(session.id)
  if (update.sessionUpdate === 'async_task_spawned') {
    if (!tasks) running.set(session.id, (tasks = new Map()))
    if (!tasks.has(id) && tasks.size >= MAX_TASKS) return false
    tasks.set(id, {
      id,
      kind: KINDS[update.taskType] || 'task',
      title: label(update.name || update.description),
      canStop: update.canStop === true,
      startedAt: tasks.get(id)?.startedAt ?? now,
    })
    return true
  }
  if (taskEnded(update)) return Boolean(tasks?.delete(id))
  const task = tasks?.get(id)
  const title = label(update.description)
  if (!task || !title || title === task.title) return false
  task.title = title
  return true
}

export const backgroundTasks = (session) => [...(running.get(session?.id)?.values() || [])]
export const clearBackgroundTasks = (session) => running.delete(session?.id)
