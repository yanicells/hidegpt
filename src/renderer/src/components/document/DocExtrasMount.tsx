import { lazy, Suspense, useEffect, useState, type RefObject } from 'react'

import type { MenuAction } from '../../../../shared/api'
import { useMenuAction } from '../../session-bridge'
import type { FindTargets } from './FindCard'

// Find, the right-click menu and the shortcut keys load as one chunk after the document opens,
// keeping them out of the entry chunk; only this queue is in it.
const DocExtras = lazy(() => import('./DocExtras').then((module) => ({ default: module.DocExtras })))

/** A key press as it was, enough for DocShortcuts to act on it later. */
export type EarlyKey = Pick<
  KeyboardEvent,
  'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'defaultPrevented'
>

/**
 * What arrived before the chunk mounted: a Cmd+F (the `find` menu action) or a
 * Cmd+P or Cmd+/ pressed while the document was still loading it. The chunk's
 * components take these when they mount, then `settle` it: from then on they
 * listen themselves and nothing more is queued.
 */
export type Early = {
  takeMenu: () => MenuAction[]
  takeKeys: () => EarlyKey[]
  settle: () => void
}

/** A queue for `Early`, with the adders the mount's own listeners use until it settles. */
function earlyQueue() {
  let settled = false
  const menu: MenuAction[] = []
  const keys: EarlyKey[] = []
  const early: Early = {
    takeMenu: () => menu.splice(0),
    takeKeys: () => keys.splice(0),
    settle: () => {
      settled = true
    },
  }
  return {
    early,
    addMenu: (action: MenuAction) => void (settled || menu.push(action)),
    addKey: (key: EarlyKey) => void (settled || keys.push(key)),
  }
}

/** The document's find bar, right-click menu and shortcut keys. Mount once, as the canvas's first child. */
export function DocExtrasMount(props: FindTargets & { pageRef: RefObject<HTMLElement | null> }) {
  const [{ early, addMenu, addKey }] = useState(earlyQueue)

  useMenuAction(addMenu)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return
      const { key, code, metaKey, ctrlKey, shiftKey, altKey, isComposing, defaultPrevented } = event
      addKey({ key, code, metaKey, ctrlKey, shiftKey, altKey, isComposing, defaultPrevented })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [addKey])

  return (
    <Suspense fallback={null}>
      <DocExtras {...props} early={early} />
    </Suspense>
  )
}
