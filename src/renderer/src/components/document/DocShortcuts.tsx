import { useCallback, useEffect, useState } from 'react'

import { platform } from '../../session-bridge'
import { matchesShortcut, SHORTCUTS } from '../../shortcuts'
import type { Early, EarlyKey } from './DocExtrasMount'
import { ShortcutsDialog } from './ShortcutsDialog'

/**
 * The document's own keys: Cmd+P prints the page (print.css drops the chrome)
 * and Cmd+/ opens Docs' "Keyboard shortcuts" list. Find comes from the native
 * menu instead (FindBar). Keys pressed while the document was still loading
 * this (`early`) are acted on at mount. Mount once per document.
 */
export function DocShortcuts({ early }: { early?: Early }) {
  // null until the first Cmd+/, so the list is not mounted before anyone asks for it.
  const [helpOpen, setHelpOpen] = useState<boolean | null>(null)
  const os = platform()

  /** Acts on `event` if it is one of these keys; true when it did. */
  const press = useCallback(
    (event: EarlyKey): boolean => {
      if (event.defaultPrevented || event.isComposing) return false
      if (matchesShortcut(event, SHORTCUTS.print, os)) {
        window.print()
        return true
      }
      if (matchesShortcut(event, SHORTCUTS.help, os)) {
        setHelpOpen(true)
        return true
      }
      return false
    },
    [os],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (press(event)) event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [press])
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- replays keys pressed before this chunk listened
    if (early) for (const key of early.takeKeys()) press(key)
  }, [early, press])

  if (helpOpen === null) return null
  return <ShortcutsDialog open={helpOpen} onOpenChange={setHelpOpen} />
}
