// Keeping the element focused before the menu, to give focus back when it closes, is adapted from
// T3 Code (apps/web/src/contextMenuFallback.ts, showContextMenuFallback) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License.

import { useEffect, useState, type RefObject } from 'react'

import { DocContextPopup } from './DocContextPopup'

/** How long a press may come before its right click and still say what had focus. */
const PRESS_MS = 1000

/** A right click in the page, kept as it was when it happened; DocContextPopup reads the rest from it. */
export type Press = {
  x: number
  y: number
  page: HTMLElement
  /** What was clicked. */
  element: Element | null
  /** The selection at the time, copied, because the menu reads it after the event. */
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
    // Read before the press moves focus onto the page. A right click follows its press at once
    // (macOS) or on release (elsewhere); an older press was a left click, so it says nothing.
    let before: { focus: HTMLElement | null; at: number } | null = null
    const onMouseDown = (event: MouseEvent) => {
      before = { focus: focusable(document.activeElement), at: event.timeStamp }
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
        focus: before && event.timeStamp - before.at < PRESS_MS ? before.focus : focusable(document.activeElement),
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
  return <DocContextPopup press={press} open={open} onOpenChange={setOpen} />
}
