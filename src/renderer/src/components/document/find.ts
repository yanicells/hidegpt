/**
 * Find in document: text search over the page's DOM and painting with the CSS
 * Custom Highlight API. Ranges point into the existing text nodes, so a search
 * never changes the DOM: memoised rows stay memoised and nothing lays out again.
 * Rows skipped by `content-visibility: auto` keep their text nodes, so they are
 * searched like any other and painted when they scroll into view.
 *
 * `collectRuns` walks the page once; its result can be searched for every
 * keystroke until the page changes (FindCard drops it on any mutation).
 */

/** Elements that end a run of text: a match never spans two of them, as in Docs. */
const PARAGRAPH = 'p, li, h1, h2, h3, h4, h5, h6, pre, td, th, blockquote, dt, dd, figcaption, summary, .doc-block'

/**
 * Not page text: the writing line, controls, anything drawn only for looks, and a folded callout's body.
 * FindCard watches the `open`, `hidden` and `aria-hidden` attributes for changes; keep the two in step.
 */
const SKIP = '.composer-wrap, [aria-hidden="true"], [hidden], button, details:not([open]) > :not(summary)'

/** Whitespace the page collapses to one space when it renders (outside `pre`): space, \t, \n, \f, \r. */
const isSpace = (code: number) => code === 32 || (code >= 9 && code <= 13 && code !== 11)
const NBSP = 0xa0

/**
 * One paragraph's text as it renders: outside `pre`, whitespace runs are one
 * space and none starts or ends the paragraph; a no-break space reads as a
 * space. `map[i]` is the offset in the raw text of `text[i]`, and `starts[n]`
 * the raw offset where `nodes[n]` begins.
 */
export type Run = { nodes: Text[]; starts: number[]; text: string; map: number[]; folded?: string }

/**
 * Lower-cases `text` one character at a time, keeping any character whose
 * lower case has another length (İ), so offsets into the result are offsets
 * into `text`.
 */
function fold(text: string): string {
  let out = ''
  for (const char of text) {
    const lower = char.toLowerCase()
    out += lower.length === char.length ? lower : char
  }
  return out
}

/** Builds a run's rendered text and offset map from its nodes; `pre` keeps every space. */
function finish(nodes: Text[], pre: boolean): Run {
  const starts: number[] = []
  let raw = 0
  let text = ''
  const map: number[] = []
  // Collapsible whitespace is not drawn at the start of a paragraph, so it starts as if after a space...
  let spaced = true
  let trailing = false
  for (const node of nodes) {
    starts.push(raw)
    const data = node.data
    for (let at = 0; at < data.length; at++) {
      const code = data.charCodeAt(at)
      if (!pre && isSpace(code)) {
        if (!spaced) {
          text += ' '
          map.push(raw + at)
          trailing = true
        }
        spaced = true
        continue
      }
      spaced = false
      trailing = false
      // A no-break space draws as a space, so a typed space finds it.
      text += code === NBSP ? ' ' : data[at]!
      map.push(raw + at)
    }
    raw += data.length
  }
  // ...nor at its end.
  if (trailing) {
    text = text.slice(0, -1)
    map.pop()
  }
  return { nodes, starts, text, map }
}

/**
 * The page's text under `root`, one run per paragraph that has any; whitespace
 * between blocks is none. A line break ends a run, so no match spans it, as in Chromium.
 */
export function collectRuns(root: Element): Run[] {
  const runs: Run[] = []
  let nodes: Text[] = []
  let owner: Element = root
  const close = () => {
    // A paragraph is a `pre` block or sits in none: PARAGRAPH stops at `pre`.
    const run = finish(nodes, owner.closest('pre') !== null)
    if (run.text.trim()) runs.push(run)
    nodes = []
  }
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => {
      // Elements are walked through; only a <br> is visited.
      if (node.nodeType === Node.ELEMENT_NODE)
        return node.nodeName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      return node.parentElement?.closest(SKIP) || !node.nodeValue ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    },
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeName === 'BR') {
      if (nodes.length > 0) close()
      continue
    }
    const text = node as Text
    const paragraph = text.parentElement?.closest(PARAGRAPH) ?? root
    if (paragraph !== owner && nodes.length > 0) close()
    owner = paragraph
    nodes.push(text)
  }
  if (nodes.length > 0) close()
  return runs
}

/** The text node and offset at raw offset `index` in `run`; an end offset stays in the node it ends. */
function locate(run: Run, index: number, end: boolean): [Text, number] {
  let at = 0
  while (at + 1 < run.nodes.length && (end ? run.starts[at + 1]! < index : run.starts[at + 1]! <= index)) at++
  return [run.nodes[at]!, index - run.starts[at]!]
}

/** Every match of `query` in `runs`, in document order. Case-insensitive unless `matchCase`. */
export function searchRuns(runs: readonly Run[], query: string, matchCase = false): Range[] {
  const typed = query.replaceAll('\u00a0', ' ')
  if (!typed.trim()) return []
  // As typed, like Chromium: two spaces find nothing where the page draws one.
  const needle = matchCase ? typed : fold(typed)
  const ranges: Range[] = []
  for (const run of runs) {
    const haystack = matchCase ? run.text : (run.folded ??= fold(run.text))
    for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + needle.length)) {
      const range = run.nodes[0]!.ownerDocument.createRange()
      range.setStart(...locate(run, run.map[index]!, false))
      range.setEnd(...locate(run, run.map[index + needle.length - 1]! + 1, true))
      ranges.push(range)
    }
  }
  return ranges
}

/** Every match of `query` under `root`, in document order. Case-insensitive unless `matchCase`. */
export function findRanges(root: Element, query: string, matchCase = false): Range[] {
  return searchRuns(collectRuns(root), query, matchCase)
}

/** Highlight names, styled in find.css as `::highlight(...)`. */
export const MATCH_HIGHLIGHT = 'docs-find-match'
export const CURRENT_HIGHLIGHT = 'docs-find-current'

/** Paints `ranges`, with `current` on top in the darker green; an empty list clears both. */
export function paintMatches(ranges: readonly Range[], current: number): void {
  // Chromium has the registry; jsdom does not, and a page without it still counts and jumps.
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return
  if (ranges.length === 0) {
    CSS.highlights.delete(MATCH_HIGHLIGHT)
    CSS.highlights.delete(CURRENT_HIGHLIGHT)
    return
  }
  // Added one at a time: spreading tens of thousands of ranges as arguments overflows the stack.
  const all = new Highlight()
  for (const range of ranges) all.add(range)
  CSS.highlights.set(MATCH_HIGHLIGHT, all)
  const active = ranges[current]
  if (!active) {
    CSS.highlights.delete(CURRENT_HIGHLIGHT)
    return
  }
  const top = new Highlight(active)
  top.priority = 1
  CSS.highlights.set(CURRENT_HIGHLIGHT, top)
}
