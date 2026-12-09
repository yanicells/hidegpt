import type { RefObject } from 'react'

import { DocContextMenu } from './DocContextMenu'
import type { Early } from './DocExtrasMount'
import type { FindTargets } from './FindCard'
import { DocShortcuts } from './DocShortcuts'
import { FindBar } from './FindBar'

/**
 * The lazy chunk DocExtrasMount loads: find, the right-click menu and the
 * shortcut keys. FindBar and DocShortcuts each take what arrived early in
 * their own mount effect.
 */
export function DocExtras({
  early,
  pageRef,
  ...find
}: FindTargets & { pageRef: RefObject<HTMLElement | null>; early: Early }) {
  return (
    <>
      <FindBar {...find} early={early} />
      <DocContextMenu pageRef={pageRef} />
      <DocShortcuts early={early} />
    </>
  )
}
