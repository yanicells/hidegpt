import { useEffect, type RefObject } from 'react'

import { DocContextMenu } from './DocContextMenu'
import type { Early } from './DocExtrasMount'
import type { FindTargets } from './FindCard'
import { DocShortcuts } from './DocShortcuts'
import { FindBar } from './FindBar'

/**
 * The lazy chunk DocExtrasMount loads: find, the right-click menu and the
 * shortcut keys. Each takes what arrived early in its own mount effect, which
 * runs before this one, so settling the queue here leaves no gap where
 * a key is neither queued nor handled.
 */
export function DocExtras({
  early,
  pageRef,
  ...find
}: FindTargets & { pageRef: RefObject<HTMLElement | null>; early: Early }) {
  useEffect(() => early.settle(), [early])

  return (
    <>
      <FindBar {...find} early={early} />
      <DocContextMenu pageRef={pageRef} />
      <DocShortcuts early={early} />
    </>
  )
}
