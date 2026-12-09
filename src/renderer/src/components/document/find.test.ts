/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectRuns, CURRENT_HIGHLIGHT, findRanges, MATCH_HIGHLIGHT, paintMatches, searchRuns } from './find'

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function page(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.append(root)
  return root
}

const texts = (ranges: Range[]) => ranges.map((range) => range.toString())

describe('findRanges', () => {
  it('finds every match case-insensitively, across inline formatting but not across paragraphs', () => {
    const root = page(
      '<div class="doc-block"><p>Light <b>A</b>TP and atp.</p><p>end</p><p>ATP</p></div><div class="doc-block"><h1>ATP synthase</h1></div>',
    )
    expect(texts(findRanges(root, 'atp'))).toEqual(['ATP', 'atp', 'ATP', 'ATP'])
    // "end" + "ATP" in the next paragraph must not join into "dATP".
    expect(findRanges(root, 'dATP')).toEqual([])
    expect(texts(findRanges(root, 'ATP', true))).toEqual(['ATP', 'ATP', 'ATP'])
    // An upper-case query still matches lower case unless Match case is on.
    expect(texts(findRanges(root, 'ATP'))).toEqual(['ATP', 'atp', 'ATP', 'ATP'])
  })

  it('matches whitespace as the page renders it: soft breaks and space runs are one space, except in pre', () => {
    const root = page('<p>light\n  dependent <i>  reactions</i></p><pre>two  spaces</pre><p>light<br>bulb</p>')
    expect(texts(findRanges(root, 'light dependent reactions'))).toEqual(['light\n  dependent   reactions'])
    // The query is searched as typed, as Chromium does: two spaces find nothing where the page draws one.
    expect(findRanges(root, 'dependent  reactions')).toEqual([])
    // A line break ends the text, so nothing matches across it.
    expect(findRanges(root, 'lightbulb')).toEqual([])
    expect(texts(findRanges(root, 'bulb'))).toEqual(['bulb'])
    // A pre block keeps its spaces: it matches the query as typed.
    expect(texts(findRanges(root, 'two  spaces'))).toEqual(['two  spaces'])
    expect(texts(findRanges(root, 'two spaces'))).toEqual([])
    expect(findRanges(root, '   ')).toEqual([])
  })

  it('finds a no-break space with a typed space, and no space where a paragraph starts or ends', () => {
    const root = page('<p>\n  ATP&nbsp;synthase \n</p><p>making ATP</p>')
    expect(texts(findRanges(root, 'ATP synthase'))).toEqual(['ATP\u00a0synthase'])
    // Only the second paragraph has a space before ATP; the first one's leading whitespace is not drawn.
    expect(texts(findRanges(root, ' atp'))).toEqual([' ATP'])
    expect(findRanges(root, 'synthase ')).toEqual([])
    // A pasted query's no-break space is a space too.
    expect(texts(findRanges(root, 'making\u00a0ATP'))).toEqual(['making ATP'])
  })

  it('keeps no run for whitespace between blocks', () => {
    const root = page('<div class="doc-block">\n  <p>one</p>\n  <pre>  </pre>\n</div>')
    expect(collectRuns(root).map((run) => run.text)).toEqual(['one'])
  })

  it('searches walked runs again without walking the page', () => {
    const root = page('<p>one cell</p>')
    const runs = collectRuns(root)
    root.querySelector('p')!.textContent = 'two cells'
    // The runs still hold the old text node, which is no longer in the page: the caller drops them on change.
    expect(texts(searchRuns(runs, 'one'))).toEqual(['one'])
    expect(texts(searchRuns(collectRuns(root), 'cells'))).toEqual(['cells'])
  })

  it('leaves out the writing line, decoration, controls and a folded callout body', () => {
    const root = page(
      '<p>alpha</p>' +
        '<div class="composer-wrap"><p>alpha draft</p></div>' +
        '<p aria-hidden="true">alpha</p>' +
        '<button>alpha</button>' +
        '<details><summary>alpha step</summary><pre>alpha output</pre></details>' +
        '<details open><summary>s</summary><pre>alpha shown</pre></details>',
    )
    expect(findRanges(root, 'alpha').map((range) => range.startContainer.textContent)).toEqual([
      'alpha',
      'alpha step',
      'alpha shown',
    ])
  })

  it('maps offsets past characters whose lower case is longer', () => {
    const root = page('<p>İstanbul and istanbul</p>')
    expect(texts(findRanges(root, 'and'))).toEqual(['and'])
  })
})

/** Chromium's Highlight: ranges come as arguments, so too many overflow, as `fn(...array)` does. */
class FakeHighlight {
  static MAX_ARGUMENTS = 50_000
  ranges: Range[]
  priority = 0
  constructor(...ranges: Range[]) {
    if (ranges.length > FakeHighlight.MAX_ARGUMENTS) throw new RangeError('Maximum call stack size exceeded')
    this.ranges = ranges
  }
  add(range: Range) {
    this.ranges.push(range)
  }
}

describe('paintMatches', () => {
  it('registers all matches and the current one on top, and clears both', () => {
    const registry = new Map<string, { ranges: Range[]; priority: number }>()
    vi.stubGlobal('Highlight', FakeHighlight)
    vi.stubGlobal('CSS', { highlights: registry })
    const ranges = findRanges(page('<p>a b a</p>'), 'a')

    paintMatches(ranges, 1)
    expect(registry.get(MATCH_HIGHLIGHT)?.ranges).toEqual(ranges)
    expect(registry.get(CURRENT_HIGHLIGHT)?.ranges).toEqual([ranges[1]])
    expect(registry.get(CURRENT_HIGHLIGHT)?.priority).toBe(1)

    paintMatches([], 0)
    expect(registry.size).toBe(0)
  })

  it('paints far more matches than a call can take as arguments', () => {
    const registry = new Map<string, { ranges: Range[] }>()
    vi.stubGlobal('Highlight', FakeHighlight)
    vi.stubGlobal('CSS', { highlights: registry })
    const range = document.createRange()
    const ranges = Array.from({ length: 100_000 }, () => range)

    expect(() => paintMatches(ranges, 99_999)).not.toThrow()
    expect(registry.get(MATCH_HIGHLIGHT)?.ranges).toHaveLength(100_000)
  })
})
