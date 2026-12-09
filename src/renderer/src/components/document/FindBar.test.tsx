/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { HideGptApi, MenuAction } from '../../../../shared/api'
import { CURRENT_HIGHLIGHT, MATCH_HIGHLIGHT } from './find'
import { FindBar } from './FindBar'

import '@testing-library/jest-dom/vitest'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Painted = { ranges: Range[] }

/** Renders the bar over a page of `html`; returns the menu-action sender and the highlight registry. */
function mount(html: string) {
  let send: (action: MenuAction) => void = () => undefined
  window.hidegpt = {
    onMenu: (handler: (action: MenuAction) => void) => {
      send = handler
      return () => undefined
    },
    platform: 'darwin',
  } as Partial<HideGptApi> as HideGptApi
  const registry = new Map<string, Painted>()
  vi.stubGlobal(
    'Highlight',
    class {
      ranges: Range[]
      priority = 0
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
      add(range: Range) {
        this.ranges.push(range)
      }
    },
  )
  vi.stubGlobal('CSS', { highlights: registry })
  const release = vi.fn()

  function Harness() {
    const flowRef = useRef<HTMLDivElement>(null)
    const scrollRef = useRef<HTMLDivElement>(null)
    return (
      <div ref={scrollRef}>
        <FindBar flowRef={flowRef} scrollRef={scrollRef} release={release} />
        <div ref={flowRef} data-testid="flow" dangerouslySetInnerHTML={{ __html: html }} />
        <textarea data-testid="composer" />
      </div>
    )
  }
  render(<Harness />)
  return { find: () => act(async () => send('find')), registry, release }
}

const current = (registry: Map<string, Painted>) => registry.get(CURRENT_HIGHLIGHT)?.ranges[0]?.toString()

describe('FindBar', () => {
  it('opens on the find menu action with the field focused, and Escape gives focus back', async () => {
    const { find } = mount('<p>text</p>')
    expect(screen.queryByTestId('find-bar')).not.toBeInTheDocument()
    screen.getByTestId('composer').focus()

    await find()
    expect(screen.getByTestId('find-input')).toHaveFocus()

    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Escape' })
    expect(screen.queryByTestId('find-bar')).not.toBeInTheDocument()
    expect(screen.getByTestId('composer')).toHaveFocus()
  })

  it('highlights every match, counts them, and steps with Enter and Shift+Enter', async () => {
    const { find, registry } = mount('<p>ATP and NADPH</p><p>more atp</p><p>atp again</p>')
    await find()
    const input = screen.getByTestId('find-input')
    fireEvent.change(input, { target: { value: 'atp' } })

    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 3')
    expect(registry.get(MATCH_HIGHLIGHT)?.ranges.map(String)).toEqual(['ATP', 'atp', 'atp'])
    expect(current(registry)).toBe('ATP')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('find-count')).toHaveTextContent('2 of 3')
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(screen.getByTestId('find-count')).toHaveTextContent('3 of 3')
    expect(registry.get(CURRENT_HIGHLIGHT)?.ranges[0]?.startContainer.textContent).toBe('atp again')

    fireEvent.change(input, { target: { value: 'zzz' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('0 of 0')
    expect(registry.size).toBe(0)
  })

  it('counts again when the page changes, keeping the current match', async () => {
    vi.useFakeTimers()
    const { find } = mount('<p>one cell</p><p>two cells</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'cell' } })
    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Enter' })
    expect(screen.getByTestId('find-count')).toHaveTextContent('2 of 2')

    // A streaming answer appends a paragraph.
    const more = document.createElement('p')
    more.textContent = 'three cells'
    screen.getByTestId('flow').append(more)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(screen.getByTestId('find-count')).toHaveTextContent('2 of 3')
  })

  it('clears the highlights when it closes', async () => {
    const { find, registry } = mount('<p>word</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'word' } })
    expect(registry.has(MATCH_HIGHLIGHT)).toBe(true)
    fireEvent.click(screen.getByTestId('find-close'))
    expect(registry.size).toBe(0)
  })

  it('lets go of a streaming answer before it jumps to a match off screen, and not for one in view', async () => {
    const { find, release } = mount('<p>atp</p><p>atp</p>')
    await find()
    // jsdom lays nothing out: every match is off screen.
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'atp' } })
    expect(release).toHaveBeenCalledOnce()

    release.mockClear()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ y: 0, height: 800 }))
    Range.prototype.getBoundingClientRect = () => DOMRect.fromRect({ y: 300, height: 20 })
    try {
      fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Enter' })
      expect(release).not.toHaveBeenCalled()

      // Just under the canvas top, a match sits behind the ruler and this card: it counts as off screen.
      Range.prototype.getBoundingClientRect = () => DOMRect.fromRect({ y: 50, height: 20 })
      fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Enter' })
      expect(release).toHaveBeenCalledOnce()
    } finally {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    }
  })

  it('matches case only after Match case is checked in More options', async () => {
    const user = userEvent.setup()
    const { find } = mount('<p>ATP and atp</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'atp' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')

    await user.click(screen.getByRole('button', { name: 'More options' }))
    await user.click(await screen.findByTestId('find-match-case'))
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')
  })

  it('counts a stream that never pauses at least once a second', async () => {
    vi.useFakeTimers()
    const { find } = mount('<p>one cell</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'cell' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')

    // A chunk every 100ms: the 200ms settle wait alone would never fire.
    const flow = screen.getByTestId('flow')
    for (let tick = 0; tick < 11; tick++) {
      const more = document.createElement('p')
      more.textContent = 'cell'
      flow.append(more)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
    }
    // Counted by the 1s mark although a chunk came every 100ms; the last chunks wait for the next count.
    expect(screen.getByTestId('find-count').textContent).toMatch(/^1 of (1[0-2]|[2-9])$/)
  })

  it('waits briefly on a one-character query, which matches nearly everywhere', async () => {
    vi.useFakeTimers()
    const { find } = mount('<p>a b a</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'a' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('0 of 0')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')
  })

  it('counts again when a callout opens or closes, and when a text changes in place', async () => {
    vi.useFakeTimers()
    const { find } = mount('<details><summary>steps</summary><p>alpha inside</p></details><p>alpha</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'alpha' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')
    const settle = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(250)
      })

    const callout = screen.getByTestId('flow').querySelector('details')!
    callout.open = true
    await settle()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')

    callout.open = false
    await settle()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')

    // A streamed chunk can grow a text node without adding one.
    const text = screen.getByTestId('flow').querySelector('details + p')!.firstChild as Text
    text.data = 'alpha and alpha'
    await settle()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')
  })

  it('counts again when text is hidden or shown', async () => {
    vi.useFakeTimers()
    const { find } = mount('<p>alpha</p><p>alpha again</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'alpha' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')
    const settle = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(250)
      })
    const second = screen.getByTestId('flow').lastElementChild!

    second.setAttribute('hidden', '')
    await settle()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')
    second.removeAttribute('hidden')
    await settle()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')
    second.setAttribute('aria-hidden', 'true')
    await settle()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')
  })

  it('updates the count of a huge stream mid-way but repaints only once it settles', async () => {
    vi.useFakeTimers()
    const { find, registry } = mount(`<p>${'xy '.repeat(10_001)}</p>`)
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'xy' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 10001')
    const painted = () => registry.get(MATCH_HIGHLIGHT)?.ranges.length
    expect(painted()).toBe(10_001)

    // A chunk every 100ms: the count is forced at 1s, without repainting 10k ranges.
    const flow = screen.getByTestId('flow')
    for (let tick = 0; tick < 11; tick++) {
      const more = document.createElement('p')
      more.textContent = 'xy'
      flow.append(more)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
    }
    expect(screen.getByTestId('find-count').textContent).toMatch(/^1 of 100(0[2-9]|1[0-2])$/)
    expect(painted()).toBe(10_001)

    // Settled: the full count is painted.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 10012')
    expect(painted()).toBe(10_012)
  })

  it('walks the page again after it was closed, since nothing watched it meanwhile', async () => {
    const { find } = mount('<p>one cell</p>')
    await find()
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'cell' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 1')
    fireEvent.click(screen.getByTestId('find-close'))

    const more = document.createElement('p')
    more.textContent = 'two cells'
    screen.getByTestId('flow').append(more)
    await find()
    expect(screen.getByTestId('find-count')).toHaveTextContent('1 of 2')
  })
})
