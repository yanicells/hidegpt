import { isMac, type Shortcut } from './shortcuts'

/**
 * The label Docs prints beside a menu row: "⌘K" and "⌘+Shift+V" on macOS,
 * "Ctrl+K" and "Ctrl+Shift+V" elsewhere.
 */
export function shortcutLabel(shortcut: Shortcut, platform: string): string {
  const mac = isMac(platform)
  const key = shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key
  const parts = [
    ...(shortcut.mod ? [mac ? '⌘' : 'Ctrl'] : []),
    ...(shortcut.shift ? ['Shift'] : []),
    ...(shortcut.alt ? [mac ? 'Option' : 'Alt'] : []),
  ]
  // Docs runs a lone ⌘ into its key ("⌘K") and joins anything longer with "+".
  if (mac && parts.length === 1 && shortcut.mod) return `⌘${key}`
  return [...parts, key].join('+')
}
