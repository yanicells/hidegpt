import { useCallback, useEffect, useRef, useState } from 'react'

import type { MenuAction } from '../../../../shared/api'
import { useMenuAction } from '../../session-bridge'
import type { Early } from './DocExtrasMount'
import { FindCard, type FindTargets } from './FindCard'

/**
 * Docs' "Find in document". Edit → Find (Cmd+F) opens it through the `find`
 * menu action; the page never takes the key itself. A Cmd+F that came while
 * the document was still loading this (`early`) opens it on mount. Escape or
 * Close puts focus back where Cmd+F found it. Mount once per document.
 */
export function FindBar({ early, ...props }: FindTargets & { early?: Early }) {
  const [open, setOpen] = useState(false)
  const [summons, setSummons] = useState(0)
  const returnFocus = useRef<HTMLElement | null>(null)

  const onMenu = useCallback((action: MenuAction) => {
    if (action !== 'find') return
    const active = document.activeElement
    if (active instanceof HTMLElement && !active.closest('.find-bar')) returnFocus.current = active
    setOpen(true)
    setSummons((count) => count + 1)
  }, [])
  useMenuAction(onMenu)
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- replays a Cmd+F that came before this chunk listened
    if (early) for (const action of early.takeMenu()) onMenu(action)
  }, [early, onMenu])

  const close = useCallback(() => {
    setOpen(false)
    const back = returnFocus.current
    returnFocus.current = null
    if (back?.isConnected) back.focus({ preventScroll: true })
  }, [])

  if (summons === 0) return null
  return <FindCard {...props} open={open} summons={summons} onClose={close} />
}
