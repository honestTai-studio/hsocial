/**
 * Platform-aware shortcut labels. Key handling already accepts both Meta and
 * Ctrl (App.tsx); this only fixes what the UI *shows*, so Windows / Linux /
 * browser users see "Ctrl+B" instead of "⌘B".
 */

export type ShortcutPlatform = 'mac' | 'other'

export function detectShortcutPlatform(nav: { platform?: string; userAgent?: string } | undefined =
  typeof navigator === 'undefined' ? undefined : navigator): ShortcutPlatform {
  const ua = `${nav?.platform || ''} ${nav?.userAgent || ''}`
  return /Mac|iPhone|iPad|Darwin/i.test(ua) ? 'mac' : 'other'
}

const MAC_SYMBOLS: Record<string, string> = { mod: '⌘', alt: '⌥', shift: '⇧', ctrl: '⌃' }
const OTHER_NAMES: Record<string, string> = { mod: 'Ctrl', alt: 'Alt', shift: 'Shift', ctrl: 'Ctrl' }

/**
 * Format a shortcut spec such as "mod+b", "mod+`", "mod+alt+c" or "mod+,".
 * mac → "⌘B", others → "Ctrl+B".
 */
export function formatShortcut(spec: string, platform: ShortcutPlatform = detectShortcutPlatform()): string {
  const parts = spec.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return ''
  const key = parts[parts.length - 1]
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase())
  const keyLabel = key.length === 1 ? key.toUpperCase() : key
  if (platform === 'mac') {
    // macOS convention orders modifiers ⌃⌥⇧⌘.
    const order = ['ctrl', 'alt', 'shift', 'mod']
    const sorted = [...mods].sort((a, b) => order.indexOf(a) - order.indexOf(b))
    return sorted.map((m) => MAC_SYMBOLS[m] ?? m).join('') + keyLabel
  }
  return [...mods.map((m) => OTHER_NAMES[m] ?? m), keyLabel].join('+')
}

/** Convenience: "Label (⌘B)" / "Label (Ctrl+B)". */
export function withShortcut(label: string, spec: string, platform?: ShortcutPlatform): string {
  return `${label} (${formatShortcut(spec, platform)})`
}
