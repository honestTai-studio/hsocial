// The viewer's side of the remote desktop protocol (bridge/remote-desktop.mjs), without any UI.

export interface VideoPacket { key: boolean; seq: number; width: number; height: number; config: Uint8Array; data: Uint8Array }
export interface DesktopDisplay { id: number; name: string; width: number; height: number; main: boolean }
export type DesktopMessage =
  /** `rotation`: degrees clockwise the picture has to be turned; only phones send it. */
  | { type: 'info'; display: number; width: number; height: number; displays: DesktopDisplay[]; rotation?: number }
  | { type: 'stats'; rtt: number; bitrate: number }
  | { type: 'clipboard'; id: number; text: string; change: number }
  | { type: 'ended'; code: string; message: string }
export type InputEvent = { t: string; [field: string]: string | number | boolean }

export function parsePacket(buffer: ArrayBuffer): { video: VideoPacket } | { message: DesktopMessage } | null {
  const bytes = new Uint8Array(buffer)
  if (bytes[0] === 2) {
    try { return { message: JSON.parse(new TextDecoder().decode(bytes.subarray(1))) } } catch { return null }
  }
  if (bytes[0] !== 1 || bytes.length < 12) return null
  const view = new DataView(buffer)
  const size = view.getUint16(10)
  if (bytes.length < 12 + size) return null
  return { video: {
    key: bytes[1] === 1, seq: view.getUint32(2), width: view.getUint16(6), height: view.getUint16(8),
    config: bytes.subarray(12, 12 + size), data: bytes.subarray(12 + size),
  } }
}

/** `avc1.` name of the profile and level in an avcC record. */
export const codecOf = (avcC: Uint8Array) => `avc1.${[...avcC.subarray(1, 4)].map((b) => b.toString(16).padStart(2, '0')).join('')}`

/** Retrying cannot help with these: someone decided it, or a setting is missing. */
export const FINAL_CODES = new Set(['replaced', 'kicked', 'stopped', 'remote_disabled', 'restricted', 'unsupported', 'screen_permission', 'input_permission', 'encoder', 'no_display', 'invalid_target', 'NOT_FOUND', 'busy'])

/** Computers whose desktop can be used from here. Servers have none. */
export const hasDesktop = (p: { platform: string; headless?: boolean }) => !p.headless && (p.platform === 'darwin' || p.platform === 'win32')

const MODIFIERS = /^(?:Meta|Control|Alt|Shift)(?:Left|Right)$/

/**
 * Key events as the other computer should see them. macOS browsers never report the release of a key
 * pressed together with Command, so it is released at once. From Windows or Linux, Ctrl acts as Command.
 */
export class KeyMapper {
  private swallowUp = new Set<string>()
  private mac: boolean
  constructor(mac: boolean) { this.mac = mac }

  map(e: { type: string; code: string; metaKey: boolean; repeat?: boolean }): InputEvent[] {
    if (!e.code) return []
    const down = e.type === 'keydown'
    if (MODIFIERS.test(e.code)) return down && e.repeat ? [] : [{ t: 'key', code: this.mac ? e.code : swap(e.code), down }]
    if (down && this.mac && e.metaKey) {
      this.swallowUp.add(e.code)
      return [{ t: 'key', code: e.code, down: true }, { t: 'key', code: e.code, down: false }]
    }
    if (!down && this.swallowUp.delete(e.code)) return []
    return [{ t: 'key', code: e.code, down }]
  }
}
function swap(code: string) {
  return code.startsWith('Control') ? code.replace('Control', 'Meta') : code.startsWith('Meta') ? code.replace('Meta', 'Control') : code
}

/** Presses keys together, then releases them in reverse. */
export const chord = (...codes: string[]): InputEvent[] => [
  ...codes.map((code) => ({ t: 'key', code, down: true })),
  ...[...codes].reverse().map((code) => ({ t: 'key', code, down: false })),
]
