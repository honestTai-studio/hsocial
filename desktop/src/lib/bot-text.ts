const BOT_ACTION_TAG_RE = /<<<BOT_(?:MEMORY|DRAFT|HANDOFF|ROUTINE|ROUTINE_OFF):[\s\S]*?>>>/g
const BOT_USER_MARKER = '=== 用户消息 ===\n'
const BOT_TASK_MARKER = '=== 本次指令 ===\n'

/**
 * Strips hidden autonomous Bot action tags from assistant messages before display/copy
 * so the user gets a clean Grok-style conversational reply.
 */
export function stripBotActionTags(text: string): string {
  if (!text) return ''
  return text.replace(BOT_ACTION_TAG_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Strips injected Bot persona/ROLE.md/memory context headers from user bubbles
 * so the chat thread shows only what the user actually typed.
 */
export function stripBotContextHeader(text: string): string {
  if (!text) return ''
  if (text.startsWith('[个人 Agent 身份]') || text.startsWith('[数字员工身份]')) {
    const userIdx = text.lastIndexOf(BOT_USER_MARKER)
    if (userIdx >= 0) return text.slice(userIdx + BOT_USER_MARKER.length).trim()
    const taskIdx = text.lastIndexOf(BOT_TASK_MARKER)
    if (taskIdx >= 0) return text.slice(taskIdx + BOT_TASK_MARKER.length).trim()
  }
  return text
}
