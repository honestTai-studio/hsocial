// Agent-native permission mode definitions & canonical tier mapping.
// Each supported CLI/ACP agent exposes its real native execution/approval/sandbox modes,
// while still mapping to a canonical security tier ('readonly' | 'confirm_writes' | 'full')
// so remote device grants, bot ceilings, and cross-agent switching remain strictly safe.

const TIER_RANK = { readonly: 0, confirm_writes: 1, full: 2 }

export function normalizeCanonicalTier(mode) {
  return mode === 'full' || mode === 'confirm_writes' ? mode : 'readonly'
}

export function tighterCanonicalTier(a, b) {
  const na = normalizeCanonicalTier(a)
  const nb = normalizeCanonicalTier(b)
  return TIER_RANK[na] <= TIER_RANK[nb] ? na : nb
}

const GENERIC_ACP_MODES = [
  {
    id: 'readonly',
    tier: 'readonly',
    label: '只读模式',
    enLabel: 'Read-only',
    badge: 'read-only',
    desc: '仅允许读取文件与分析，拦截所有写入和破坏性命令',
    enDesc: 'Read files and analyze only; blocks all writes and destructive commands',
  },
  {
    id: 'confirm_writes',
    tier: 'confirm_writes',
    label: '写入确认',
    enLabel: 'Ask on Writes',
    badge: 'ask',
    desc: '读取直接放行，修改文件或执行写入命令前弹出审批',
    enDesc: 'Reads run immediately; prompts for approval before edits or write commands',
  },
  {
    id: 'full',
    tier: 'full',
    label: '完全访问',
    enLabel: 'Full Access',
    badge: 'full',
    desc: '自动放行读写与命令执行（无需逐步确认）',
    enDesc: 'Auto-approve file edits and shell commands without prompting',
  },
]

export const AGENT_PERMISSION_SPECS = {
  'claude-code': {
    agentId: 'claude-code',
    groupLabel: 'Claude Code 权限模式',
    enGroupLabel: 'Claude Code Permission Mode',
    defaultMode: 'acceptEdits',
    modes: [
      {
        id: 'plan',
        tier: 'readonly',
        label: '规划模式',
        enLabel: 'Plan',
        badge: '--permission-mode plan',
        desc: '只读探索代码与制定方案，不修改文件或执行变更命令',
        enDesc: 'Read-only exploration & planning; no file edits or state changes',
      },
      {
        id: 'default',
        tier: 'confirm_writes',
        label: '默认审批',
        enLabel: 'Default',
        badge: '--permission-mode default',
        desc: '编辑文件与执行命令均遵循 Claude Code 权限确认规则',
        enDesc: 'Follows Claude Code standard approval prompts for edits and tools',
      },
      {
        id: 'acceptEdits',
        tier: 'confirm_writes',
        label: '自动接受编辑',
        enLabel: 'Accept Edits',
        badge: '--permission-mode acceptEdits',
        desc: '自动允许文件编辑，敏感 Shell 命令与外部操作仍受控',
        enDesc: 'Auto-accepts file edits while keeping shell & risky actions guarded',
      },
      {
        id: 'bypassPermissions',
        tier: 'full',
        label: '跳过全部权限',
        enLabel: 'Bypass Permissions',
        badge: '--dangerously-skip-permissions',
        desc: '全自动执行代码编辑、终端命令与工具调用（无审批拦截）',
        enDesc: 'Bypasses all permission checks for unattended coding and tool execution',
      },
    ],
  },
  codex: {
    agentId: 'codex',
    groupLabel: 'Codex 沙盒与审批',
    enGroupLabel: 'Codex Sandbox & Approval',
    defaultMode: 'workspace-write',
    modes: [
      {
        id: 'read-only',
        tier: 'readonly',
        label: '只读沙盒',
        enLabel: 'Read-only',
        badge: 'sandbox: read-only',
        desc: '沙盒禁止任何文件写入与修改，适合代码审查与分析',
        enDesc: 'Read-only sandbox; blocks all file modifications and writes',
      },
      {
        id: 'workspace-write',
        tier: 'confirm_writes',
        label: '工作区可写',
        enLabel: 'Workspace Write',
        badge: 'workspace-write · on-request',
        desc: '允许在项目工作区内写代码，越界与敏感操作需审批',
        enDesc: 'Write inside workspace with on-request approvals for sensitive actions',
      },
      {
        id: 'full-auto',
        tier: 'confirm_writes',
        label: '工作区全自动',
        enLabel: 'Full Auto',
        badge: 'workspace-write · on-failure',
        desc: '在工作区沙盒内自动执行编辑与测试，仅失败时请求人工介入',
        enDesc: 'Workspace-write sandbox with automatic execution; asks only on failure',
      },
      {
        id: 'danger-full-access',
        tier: 'full',
        label: '完全访问',
        enLabel: 'Full Access',
        badge: 'danger-full-access',
        desc: '关闭沙盒与审批限制，直接以当前用户权限执行所有操作',
        enDesc: 'Disables sandbox & approval prompts for unrestricted execution',
      },
    ],
  },
  antigravity: {
    agentId: 'antigravity',
    groupLabel: 'Antigravity 执行权限',
    enGroupLabel: 'Antigravity Permissions',
    defaultMode: 'confirm_writes',
    modes: [
      {
        id: 'readonly',
        tier: 'readonly',
        label: '只读规划',
        enLabel: 'Read-only / Plan',
        badge: 'read-only',
        desc: '仅允许读取代码、搜索与分析，拦截一切写入与命令修改',
        enDesc: 'Read-only code analysis; blocks all write tools and commands',
      },
      {
        id: 'confirm_writes',
        tier: 'confirm_writes',
        label: '审批执行',
        enLabel: 'Ask on Writes',
        badge: 'approval',
        desc: '读取自动放行，修改文件或运行写命令前弹窗审批',
        enDesc: 'Auto-allows reads; prompts inline before edits or write commands',
      },
      {
        id: 'full',
        tier: 'full',
        label: '完全访问',
        enLabel: 'Full Access',
        badge: '--dangerously-skip-permissions',
        desc: '自动放行文件编辑、终端命令与全部工具调用',
        enDesc: 'Automatically approves file edits, shell commands, and tools',
      },
    ],
  },
  gemini: {
    agentId: 'gemini',
    groupLabel: 'Gemini CLI 审批模式',
    enGroupLabel: 'Gemini Approval Mode',
    defaultMode: 'auto_edit',
    modes: [
      {
        id: 'plan',
        tier: 'readonly',
        label: '规划只读',
        enLabel: 'Plan',
        badge: 'read-only',
        desc: '仅读取代码与制定方案，拦截所有写入操作',
        enDesc: 'Read-only exploration & planning; blocks all writes',
      },
      {
        id: 'default',
        tier: 'confirm_writes',
        label: '默认确认',
        enLabel: 'Default',
        badge: '--approval-mode default',
        desc: '编辑文件与执行命令前逐项确认',
        enDesc: 'Prompts for approval before edits and shell commands',
      },
      {
        id: 'auto_edit',
        tier: 'confirm_writes',
        label: '自动编辑',
        enLabel: 'Auto Edit',
        badge: '--approval-mode auto_edit',
        desc: '自动放行代码文件编辑，Shell 命令仍需确认',
        enDesc: 'Auto-approves file edits while prompting for shell commands',
      },
      {
        id: 'yolo',
        tier: 'full',
        label: 'YOLO 全自动',
        enLabel: 'YOLO',
        badge: '--approval-mode yolo',
        desc: '跳过全部确认，自动执行编辑与命令',
        enDesc: 'Auto-approves all edits and commands without prompting',
      },
    ],
  },
}

export function getAgentPermissionSpec(agentId) {
  const key = String(agentId || '').trim().toLowerCase()
  if (AGENT_PERMISSION_SPECS[key]) return AGENT_PERMISSION_SPECS[key]
  return {
    agentId: key || 'acp',
    groupLabel: '执行权限模式',
    enGroupLabel: 'Execution Permission Mode',
    defaultMode: 'confirm_writes',
    modes: GENERIC_ACP_MODES,
  }
}

export function defaultNativeModeForTier(agentId, canonicalTier) {
  const spec = getAgentPermissionSpec(agentId)
  const tier = normalizeCanonicalTier(canonicalTier)
  // Prefer the agent's own defaultMode if it matches the requested tier
  const def = spec.modes.find((m) => m.id === spec.defaultMode)
  if (def && def.tier === tier) return def
  const matches = spec.modes.filter((m) => m.tier === tier)
  if (matches.length > 0) return matches[0]
  return spec.modes[0]
}

export function resolveAgentPermissionMode(agentId, nativeModeId, canonicalTier = 'confirm_writes') {
  const spec = getAgentPermissionSpec(agentId)
  const maxTier = normalizeCanonicalTier(canonicalTier)
  if (nativeModeId) {
    const exact = spec.modes.find((m) => m.id === nativeModeId)
    if (exact) {
      if (TIER_RANK[exact.tier] <= TIER_RANK[maxTier]) {
        return exact
      }
      // Strictly clamp down to maxTier if native mode exceeds canonical ceiling
      return defaultNativeModeForTier(agentId, maxTier)
    }
  }
  return defaultNativeModeForTier(agentId, maxTier)
}

export function nativeModeToCanonicalTier(agentId, nativeModeId, fallback = 'confirm_writes') {
  const spec = getAgentPermissionSpec(agentId)
  const exact = spec.modes.find((m) => m.id === nativeModeId)
  if (exact) return exact.tier
  return normalizeCanonicalTier(fallback)
}
