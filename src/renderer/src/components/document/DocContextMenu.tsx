// Keeping the element focused before the menu, to give focus back when it closes, is adapted from
// T3 Code (apps/web/src/contextMenuFallback.ts, showContextMenuFallback) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License.

import { lazy, Suspense, useEffect, useState, type RefObject } from 'react'

// The rows, and reading what was clicked, load on the first right click: only this listener is in the entry chunk.
const DocContextPopup = lazy(() => import('./DocContextPopup').then((module) => ({ default: module.DocContextPopup })))

/** A right click in the page, kept as it was when it happened; DocContextPopup reads the rest from it. */
export type Press = {
  x: number
  y: number
  page: HTMLElement
  /** What was clicked. */
  element: Element | null
  /** The selection at the time, copied, because the menu loads a moment later. */
  range: Range | null
  /** What had focus before the press, focused again when the menu closes. */
  focus: HTMLElement | null
}

const focusable = (node: Element | null) => (node instanceof HTMLElement && node !== document.body ? node : null)

/**
 * Docs' right-click menu over the page (DocContextPopup), opened at the
 * pointer in place of Chromium's own. Mount once per document with the page
 * element.
 */
export function DocContextMenu({ pageRef }: { pageRef: RefObject<HTMLElement | null> }) {
  const [press, setPress] = useState<Press | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const page = pageRef.current
    if (!page) return
    // Read before the press moves focus onto the page.
    let before: HTMLElement | null = null
    const onMouseDown = () => {
      before = focusable(document.activeElement)
    }
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault()
      const selection = document.getSelection()
      setPress({
        x: event.clientX,
        y: event.clientY,
        page,
        element: event.target instanceof Element ? event.target : null,
        range: selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null,
        focus: before ?? focusable(document.activeElement),
      })
      before = null
      setOpen(true)
    }
    page.addEventListener('mousedown', onMouseDown, true)
    page.addEventListener('contextmenu', onContextMenu)
    return () => {
      page.removeEventListener('mousedown', onMouseDown, true)
      page.removeEventListener('contextmenu', onContextMenu)
    }
  }, [pageRef])

  if (!press) return null
  return (
    <Suspense fallback={null}>
      <DocContextPopup press={press} open={open} onOpenChange={setOpen} />
    </Suspense>
  )
}
