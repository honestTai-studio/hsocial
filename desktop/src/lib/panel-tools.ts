// Right-side workbench rules (design v1 §03): fixed tool slots whose availability is
// decided by the session's host, plus a single width model with two snap points.

export type RailToolId = 'code' | 'preview' | 'browser' | 'computer' | 'simulator' | 'terminal'

export const RAIL_TOOL_ORDER: RailToolId[][] = [
  ['code', 'preview'],
  ['browser', 'computer', 'simulator', 'terminal'],
]

export interface ToolHostInfo {
  /** 'local' = the machine running this bridge; anything else is a paired peer. */
  hostId: string
  hostName?: string | null
  headless?: boolean
  platform?: string | null
  /** Peer granted full access (always true for the local host). */
  canInspect: boolean
}

export interface ToolAvailability {
  available: boolean
  reason?: string
}

type T = (zh: string, en: string) => string

export function railToolAvailability(info: ToolHostInfo, t: T): Record<RailToolId, ToolAvailability> {
  const local = info.hostId === 'local'
  const name = info.hostName || (local ? t('本机', 'This Mac') : t('远端设备', 'the remote host'))
  const ok: ToolAvailability = { available: true }
  const code: ToolAvailability = info.canInspect
    ? ok
    : {
        available: false,
        reason: t(
          `「${name}」只授予了只读访问。在那台设备上授予「完全访问」后，才能在这里浏览文件和 Git 更改。`,
          `"${name}" only granted read-only access. Grant full access on that host to browse files and Git changes here.`,
        ),
      }
  if (local) {
    const isMac = !info.platform || info.platform === 'darwin'
    return {
      code,
      preview: ok,
      browser: ok,
      computer: isMac
        ? ok
        : {
            available: false,
            reason: t('软件操作投影目前仅支持 macOS。', 'Live app projection currently requires macOS.'),
          },
      simulator: isMac
        ? ok
        : {
            available: false,
            reason: t('iOS 模拟器目前仅支持 macOS（需安装 Xcode）。', 'iOS Simulator currently requires macOS with Xcode.'),
          },
      terminal: ok,
    }
  }
  return {
    code,
    preview: ok,
    browser: {
      available: false,
      reason: info.headless
        ? t(
            `「${name}」是无头环境。远端无头浏览器的画面转发还在开发中，目前只能使用本机浏览器。`,
            `"${name}" is headless. Streaming its headless browser is not available yet; use the local browser for now.`,
          )
        : t(
            `远端设备的浏览器转发还在开发中，目前只能在本机会话里使用浏览器。`,
            'Remote browser streaming is not available yet; the browser works in local sessions only.',
          ),
    },
    computer: {
      available: false,
      reason: t(
        '远端设备请使用「远程桌面」，右侧软件投影目前仅支持本机会话。',
        'Use Remote Desktop for remote hosts; side-panel app projection is available in local sessions only.',
      ),
    },
    simulator: {
      available: false,
      reason: t(
        '远端设备的 iOS 模拟器预览暂未开放，目前仅支持本机会话。',
        'Remote iOS Simulator preview is not available yet; it works in local sessions only.',
      ),
    },
    terminal: info.headless && info.canInspect
      ? ok
      : {
          available: false,
          reason: info.headless
            ? t(`「${name}」只授予了只读访问，不能打开终端。`, `"${name}" only granted read-only access, so it has no terminal here.`)
            : t('这里只能打开本机和服务器的终端。另一台电脑请用「远程桌面」。', 'Terminals open for this computer and servers. Use Remote Desktop for another computer.'),
        },
  }
}

export const PANEL_STANDARD_WIDTH = 440
export const PANEL_MIN_WIDTH = 320
export const PANEL_MAX_WIDTH = 900
/** Space the conversation column keeps when the panel is wide. */
export const PANEL_CHAT_RESERVE = 474
export const PANEL_SNAP_DISTANCE = 40

/** Narrowest the conversation column may get, even in the wide preset. */
export const PANEL_CHAT_MIN = 360

/** The "wide" preset for the current container width: as wide as the chat allows, capped at 900. */
export function wideWidthFor(containerWidth: number): number {
  const room = Math.round(containerWidth - PANEL_CHAT_RESERVE)
  const wide = Math.max(PANEL_STANDARD_WIDTH + 120, Math.min(PANEL_MAX_WIDTH, room))
  return Math.max(PANEL_STANDARD_WIDTH, Math.min(wide, Math.round(containerWidth - PANEL_CHAT_MIN)))
}

export function isWideWidth(width: number, containerWidth: number): boolean {
  const wide = wideWidthFor(containerWidth)
  return width >= (PANEL_STANDARD_WIDTH + wide) / 2
}

/** ⤢ button and double-clicking the divider do the same thing: flip between the two presets. */
export function togglePanelWidth(width: number, containerWidth: number): number {
  return isWideWidth(width, containerWidth) ? PANEL_STANDARD_WIDTH : wideWidthFor(containerWidth)
}

/** Free drag; on release, snap to a preset when the handle lands close to one. */
export function snapPanelWidth(width: number, containerWidth: number): number {
  const clamped = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.round(width)))
  for (const preset of [PANEL_STANDARD_WIDTH, wideWidthFor(containerWidth)]) {
    if (Math.abs(clamped - preset) <= PANEL_SNAP_DISTANCE) return preset
  }
  return clamped
}

/** using = the agent is operating the tool; taken = the user took it over and the agent is locked out. */
export type ToolUse = 'using' | 'taken' | null
export type ToolActivity = Record<'browser' | 'terminal' | 'computer', ToolUse> & {
  /** What the agent needs the user to do in the browser, such as signing in. */
  ask?: string
}
export const NO_TOOL_ACTIVITY: ToolActivity = { browser: null, terminal: null, computer: null }

/**
 * What the shared control bar says. `own` = the user opened it and never shared it,
 * `shared` = the agent may use it but isn't right now.
 */
export type ControlState = 'using' | 'taken' | 'shared' | 'own'

export function controlState(o: { held: boolean; agentUsed: boolean; using: boolean }): ControlState {
  if (o.held) return o.agentUsed ? 'taken' : 'own'
  return o.using ? 'using' : 'shared'
}

export interface PanelLayout {
  open: boolean
  split: boolean
  terminalShown: boolean
}

/**
 * The rail's split button. The pinned terminal is only visible under another tool, so from a closed
 * panel or the full-height terminal the button brings the split up instead of switching it off.
 */
export function toggleTerminalSplit({ open, split, terminalShown }: PanelLayout): { split: boolean; leaveTerminal: boolean } {
  if (open && split && !terminalShown) return { split: false, leaveTerminal: false }
  return { split: true, leaveTerminal: terminalShown }
}
