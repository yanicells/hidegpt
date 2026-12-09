import { lazy, Suspense, useEffect, useState, type RefObject } from 'react'

import type { MenuAction } from '../../../../shared/api'
import { useMenuAction } from '../../session-bridge'
import { RenderErrorBoundary } from '../layout/RenderErrorBoundary'
import type { FindTargets } from './FindCard'

// Find, the right-click menu and the shortcut keys load as one chunk after the document opens,
// keeping them out of the entry chunk; only this queue is in it.
const DocExtras = lazy(() => import('./DocExtras').then((module) => ({ default: module.DocExtras })))

/** A key press, enough for DocShortcuts to act on it later. */
export type EarlyKey = Pick<
  KeyboardEvent,
  'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'defaultPrevented'
>

/**
 * What arrived while the chunk loaded: a Cmd+F (the `find` menu action) or a
 * Cmd+P or Cmd+/. The chunk's components take these when they mount.
 */
export type Early = {
  takeMenu: () => MenuAction[]
  takeKeys: () => EarlyKey[]
}

/**
 * Could be one of DocShortcuts' keys (print, help). DocShortcuts matches them
 * exactly; this only keeps other keys, and a held key's repeats, out of the queue.
 */
const mayReplay = (event: KeyboardEvent) =>
  (event.metaKey || event.ctrlKey) && !event.repeat && (/^[p/]$/i.test(event.key) || /^(KeyP|Slash)$/.test(event.code))

function earlyQueue() {
  let menu: MenuAction[] = []
  let keys: EarlyKey[] = []
  const early: Early = {
    takeMenu: () => menu.splice(0),
    takeKeys: () => keys.splice(0),
  }
  return {
    early,
    addMenu: (action: MenuAction) => void menu.push(action),
    addKey: (event: KeyboardEvent) => void (mayReplay(event) && keys.push(event)),
    drop: () => {
      menu = []
      keys = []
    },
  }
}

type Queue = ReturnType<typeof earlyQueue>

/**
 * Suspense's fallback, so it listens only while the chunk loads: it unmounts in
 * the commit that mounts the chunk, whose components take the queue in their
 * own effects, so no key falls between the two.
 */
function Waiting({ queue }: { queue: Queue }) {
  const { addMenu, addKey } = queue
  useMenuAction(addMenu)
  useEffect(() => {
    // The event itself is kept: its fields stay readable after dispatch, and a later
    // handler's preventDefault still shows when DocShortcuts reads it.
    window.addEventListener('keydown', addKey)
    return () => window.removeEventListener('keydown', addKey)
  }, [addKey])
  return null
}

/** In place of a chunk that failed to load: lets go of what it queued. The document stays as it is. */
function Failed({ queue }: { queue: Queue }) {
  useEffect(queue.drop, [queue])
  return null
}

/**
 * The document's find bar, right-click menu and shortcut keys. Mount once, as
 * the canvas's first child. If the chunk fails to load (the root's
 * `onCaughtError` reports it), the document goes on without them.
 */
export function DocExtrasMount(props: FindTargets & { pageRef: RefObject<HTMLElement | null> }) {
  const [queue] = useState(earlyQueue)
  return (
    <RenderErrorBoundary fallback={<Failed queue={queue} />}>
      <Suspense fallback={<Waiting queue={queue} />}>
        <DocExtras {...props} early={queue.early} />
      </Suspense>
    </RenderErrorBoundary>
  )
}
