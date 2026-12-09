import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import { MIcon } from '../ui/MaterialIcon'
import { Menu, MenuTrigger } from '../ui/menu'
import { MenuPanel } from '../ui/MenuPanel'
import { Tip } from '../ui/tooltip'
import { collectRuns, paintMatches, searchRuns, type Run } from './find'

/** How long the count waits after the page changes (a streaming answer) before it searches again. */
const RECOUNT_MS = 200

/** The longest a page that keeps changing goes without a recount. */
const RECOUNT_MAX_MS = 1000

/** A one-character query matches nearly everywhere, so it waits this long for a second character. */
const SHORT_QUERY_MS = 150

/** A match this close under the canvas top sits behind the ruler or this card, so it counts as off screen. */
const COVERED_TOP = 96

/** Past this many matches, a count forced by a stream that has not settled updates the number but not the paint. */
const QUIET_PAINT_MATCHES = 10_000

/** The matches and the current one; `quiet` leaves the last paint up (a huge count mid-stream). */
type Found = { ranges: Range[]; current: number; quiet?: boolean }

export type FindTargets = {
  /** The page's text, searched. */
  flowRef: RefObject<HTMLElement | null>
  /** The canvas that scrolls a match into view. */
  scrollRef: RefObject<HTMLElement | null>
  /** Stops following the bottom of a streaming answer before a jump. */
  release: () => void
}

/**
 * Docs' "Find in document" card at the top right of the canvas, loaded on the
 * first Cmd+F by FindBar and kept mounted after, so a second Cmd+F shows the
 * last query. Matches are painted with the CSS Custom Highlight API (find.ts),
 * so the page's DOM and its memoised rows are untouched. Enter and Shift+Enter
 * step through the matches, Escape closes.
 */
export function FindCard({
  flowRef,
  scrollRef,
  release,
  open,
  summons,
  onClose,
}: FindTargets & {
  open: boolean
  /** Bumped by each Cmd+F, so a second one re-selects the field like the first. */
  summons: number
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [found, setFound] = useState<Found>({ ranges: [], current: 0 })
  const inputRef = useRef<HTMLInputElement>(null)

  // Each Cmd+F (a new `summons`) selects the field again, even while the card is open.
  useEffect(() => {
    if (!open || summons === 0) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open, summons])

  /** Scrolls `range` into the middle of the canvas unless it is already in view. */
  const reveal = useCallback(
    (range: Range | undefined) => {
      const view = scrollRef.current?.getBoundingClientRect()
      if (!range || !view) return
      const box = range.getBoundingClientRect?.()
      if (box && box.top >= view.top + COVERED_TOP && box.bottom <= view.bottom) return
      release()
      range.startContainer.parentElement?.scrollIntoView?.({ block: 'center' })
    },
    [scrollRef, release],
  )

  // The page's text, walked once and searched for every keystroke until the page changes.
  const runs = useRef<Run[] | null>(null)
  const pageRuns = useCallback((root: Element) => (runs.current ??= collectRuns(root)), [])
  const latest = useRef({ query, matchCase })
  useEffect(() => {
    latest.current = { query, matchCase }
  })

  // While it is open, a page that changes drops the walked text and is counted again,
  // keeping the current match but not scrolling to it. The count waits for the page to
  // settle, but a stream that never settles is still counted at least once a second.
  useEffect(() => {
    const root = flowRef.current
    if (!open || !root) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let since: number | null = null
    const recount = (settled: boolean) => {
      since = null
      const { query, matchCase } = latest.current
      const ranges = searchRuns(pageRuns(root), query, matchCase)
      const quiet = !settled && ranges.length > QUIET_PAINT_MATCHES
      setFound((last) => ({ ranges, current: Math.min(last.current, Math.max(ranges.length - 1, 0)), quiet }))
    }
    const observer = new MutationObserver(() => {
      runs.current = null
      if (!latest.current.query) return
      const now = Date.now()
      since ??= now
      clearTimeout(timer)
      const wait = Math.max(0, Math.min(RECOUNT_MS, since + RECOUNT_MAX_MS - now))
      timer = setTimeout(() => recount(wait === RECOUNT_MS), wait)
    })
    // Text, rows, and the attributes that show or hide text (a callout opening, a hidden row): see find.ts SKIP.
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden'],
    })
    return () => {
      observer.disconnect()
      clearTimeout(timer)
      // Nothing watches the page while the card is closed, so the next open walks it again.
      runs.current = null
    }
  }, [open, flowRef, pageRuns])

  // A new query (or match case) searches from the top and shows the first match.
  useEffect(() => {
    const root = flowRef.current
    if (!open || !root) return
    const search = () => {
      const ranges = searchRuns(pageRuns(root), query, matchCase)
      setFound({ ranges, current: 0 })
      reveal(ranges[0])
    }
    if (query.length !== 1) {
      search()
      return
    }
    const timer = setTimeout(search, SHORT_QUERY_MS)
    return () => clearTimeout(timer)
  }, [open, query, matchCase, flowRef, pageRuns, reveal])

  useEffect(() => {
    if (open && found.quiet) return
    paintMatches(open ? found.ranges : [], found.current)
  }, [open, found])
  useEffect(() => () => paintMatches([], 0), [])

  const step = (by: 1 | -1) => {
    const count = found.ranges.length
    if (count === 0) return
    const current = (found.current + by + count) % count
    setFound({ ranges: found.ranges, current })
    reveal(found.ranges[current])
  }

  if (!open) return null
  const count = found.ranges.length
  return (
    <div className="find-anchor">
      <div className="find-bar" role="search" aria-label="Find in document" data-testid="find-bar">
        <label className="find-field">
          <span className="find-label">Find in document</span>
          <input
            ref={inputRef}
            className="find-input"
            data-testid="find-input"
            value={query}
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                step(event.shiftKey ? -1 : 1)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
            }}
          />
          {query ? (
            <span className="find-count" data-testid="find-count" aria-live="polite">
              {count === 0 ? '0 of 0' : `${found.current + 1} of ${count}`}
            </span>
          ) : null}
        </label>
        <Tip label="Previous">
          <button
            type="button"
            className="find-button"
            aria-label="Previous"
            disabled={count === 0}
            onClick={() => step(-1)}
          >
            <MIcon name="keyboard_arrow_up" />
          </button>
        </Tip>
        <Tip label="Next">
          <button
            type="button"
            className="find-button"
            aria-label="Next"
            disabled={count === 0}
            onClick={() => step(1)}
          >
            <MIcon name="keyboard_arrow_down" />
          </button>
        </Tip>
        <Menu>
          <Tip label="More options">
            <MenuTrigger className="find-button" aria-label="More options">
              <MIcon name="more_vert" />
            </MenuTrigger>
          </Tip>
          <MenuPanel
            align="end"
            items={[{ id: 'match-case', label: 'Match case', checked: matchCase, run: () => setMatchCase(!matchCase) }]}
            itemPrefix="find"
          />
        </Menu>
        <Tip label="Close">
          <button type="button" className="find-button" aria-label="Close" data-testid="find-close" onClick={onClose}>
            <MIcon name="close" />
          </button>
        </Tip>
      </div>
    </div>
  )
}
