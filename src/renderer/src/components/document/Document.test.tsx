/** @vitest-environment jsdom */

// First, so its hook is in place when react-dom loads.
import { startCounting, stopCounting } from '../../test/renderCounter'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { HideGptApi, SnapshotPatch } from '../../../../shared/api'
import { emptySnapshot, type Block, type Snapshot } from '../../../../shared/model'
import { diffSnapshot } from '../../../../shared/snapshot-patch'
import { reportRenderError } from '../layout/RenderErrorBoundary'
import { Document } from './Document'

import '@testing-library/jest-dom/vitest'

// The ids of the blocks rendered, in order.
const rendered = vi.hoisted((): string[] => [])

// A block whose text is "boom" fails to render, the way bad Markdown might.
vi.mock('./BlockView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./BlockView')>()),
  BlockView: ({ block }: { block: Block }) => {
    rendered.push(block.id)
    if (block.kind === 'agent' && block.text === 'boom') throw new Error('bad block')
    return <p>{block.kind === 'agent' || block.kind === 'user' ? block.text : block.id}</p>
  },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mount(blocks: Block[], fields: Partial<Snapshot> = {}) {
  const listeners = new Set<(patch: SnapshotPatch) => void>()
  const snap: Snapshot = { ...emptySnapshot(), route: { kind: 'doc', threadId: 'thr_1' }, ...fields, blocks }
  const api: Partial<HideGptApi> = {
    getSnapshot: () => ({ snapshot: snap, seq: 0 }),
    onSnapshot: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onMenu: () => () => undefined,
    dispatch: async () => ({ ok: true }),
    platform: 'darwin',
  }
  window.hidegpt = api as HideGptApi
  // The same root option main.tsx uses.
  render(<Document snap={snap} onNew={() => undefined} />, { onCaughtError: reportRenderError })
  let seq = 0
  return (next: Block[]) =>
    act(() => {
      seq += 1
      const patch = { ...diffSnapshot(snap, { ...snap, blocks: next }), seq }
      // IPC hands the page a copy, so a block sent again arrives as a new object.
      listeners.forEach((listener) => listener(structuredClone(patch)))
    })
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-block="${id}"]`)

describe('Document', () => {
  it('shows a placeholder for a block that fails to render and keeps the rest of the page', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const question: Block = { kind: 'user', id: 'u1', text: 'Why is the sky blue?' }
    const broken: Block = { kind: 'agent', id: 'a1', text: 'boom' }
    const after: Block = { kind: 'agent', id: 'a2', text: 'Rayleigh scattering.' }
    const update = mount([question, broken, after])

    expect(row('u1')).toHaveTextContent('Why is the sky blue?')
    expect(row('a2')).toHaveTextContent('Rayleigh scattering.')
    const placeholder = screen.getByTestId('block-error')
    expect(placeholder).toHaveTextContent("This part of the document couldn't be displayed.")
    // The row stays on the page, so the outline can still jump to it.
    expect(row('a1')).toContainElement(placeholder)
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    // One capped line, by name and message only: no stack, never the block's text.
    expect(logged.mock.calls).toEqual([['render error', 'Error', 'bad block']])

    // A new version of the block renders again.
    update([question, { ...broken, text: 'Light scatters.' }, after])
    expect(screen.queryByTestId('block-error')).not.toBeInTheDocument()
    expect(row('a1')).toHaveTextContent('Light scatters.')
  })

  it('renders only the row being written when text streams in', () => {
    const question: Block = { kind: 'user', id: 'u1', text: 'Why is the sky blue?' }
    const answer: Block = { kind: 'agent', id: 'a1', text: '## Blue light\nRayleigh scattering.' }
    const followUp: Block = { kind: 'user', id: 'u2', text: 'And sunsets?' }
    const streaming: Block = { kind: 'agent', id: 'a2', text: 'Longer paths' }
    const update = mount([question, answer, followUp, streaming], { streaming: true })

    rendered.length = 0
    startCounting()
    update([question, answer, followUp, { ...streaming, text: 'Longer paths scatter the blue' }])
    const delta = stopCounting()
    expect(delta).toEqual({ commits: 1, components: { BlockRow: 1, RenderErrorBoundary: 1, BlockView: 1 } })
    expect(rendered).toEqual(['a2'])
    expect(row('a2')).toHaveTextContent('Longer paths scatter the blue')

    // A new heading renders the outline panel and its new entry, and still not the document.
    startCounting()
    update([
      question,
      answer,
      followUp,
      { ...streaming, text: 'Longer paths\n## Red light at sunset, after a long way through the air' },
    ])
    const heading = stopCounting()
    expect(heading.components.Tabs).toBe(1)
    expect(heading.components.OutlineItem).toBe(1)
    // The panel's own three buttons and the new entry, which is clipped and so shows in full on hover.
    expect(heading.components.Tip).toBe(4)
    expect(heading.components.Document).toBeUndefined()
    expect(screen.getByTestId('outline-a2-0')).toHaveTextContent('Red light at sunset')
  })

  // A heading keeps its key while it streams, so only its text tells the memoized entry to update.
  it('updates an outline entry whose heading grows while it streams', () => {
    const question: Block = { kind: 'user', id: 'u1', text: 'Why is the sky blue?' }
    const update = mount([question, { kind: 'agent', id: 'a1', text: '## Red' }], { streaming: true })
    update([question, { kind: 'agent', id: 'a1', text: '## Red light' }])
    expect(screen.getByTestId('outline-a1-0')).toHaveTextContent(/^Red light$/)
  })

  it('renders only the new outline entries when earlier turns load above', () => {
    const question: Block = { kind: 'user', id: 'u2', text: 'Why is the sky blue?' }
    const answer: Block = { kind: 'agent', id: 'a2', text: '## Blue light\n## Red light' }
    const update = mount([question, answer])

    // Loading earlier text shifts every block, and each one is sent again.
    startCounting()
    update([{ kind: 'user', id: 'u1', text: 'What is light?' }, question, answer])
    const loaded = stopCounting()
    expect(loaded.components.OutlineItem).toBe(1)
    // The panel's own three buttons; the new entry fits, so it has no tooltip.
    expect(loaded.components.Tip).toBe(3)
    expect(screen.getByTestId('outline-u1')).toHaveTextContent('What is light?')
  })

  // The tabs panel finds the canvas, its rows and the end of the flow by Document's markup.
  it('lets the tabs panel watch the canvas rows and the end of the flow', async () => {
    type Observer = { callback: IntersectionObserverCallback; root?: Element | Document | null; targets: Set<Element> }
    const observers: Observer[] = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly self: Observer
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.self = { callback, root: options?.root, targets: new Set() }
          observers.push(this.self)
        }
        observe(target: Element) {
          this.self.targets.add(target)
        }
        unobserve(target: Element) {
          this.self.targets.delete(target)
        }
        disconnect() {}
      },
    )
    const first: Block = { kind: 'user', id: 'u1', text: 'First question' }
    const answer: Block = { kind: 'agent', id: 'a1', text: 'An answer.' }
    const update = mount([first, answer])
    const rows = await waitFor(() => {
      const found = observers.find((observer) => observer.targets.has(row('u1')!))
      expect(found).toBeDefined()
      return found!
    })
    expect(rows.root).toBe(screen.getByTestId('document'))
    expect(rows.targets.has(row('a1')!)).toBe(true)
    expect(observers.some((observer) => observer.targets.has(document.querySelector('.paper-end')!))).toBe(true)
    // A turn that lands later is observed as its row renders.
    update([first, answer, { kind: 'user', id: 'u2', text: 'Second question' }])
    await waitFor(() => expect(rows.targets.has(row('u2')!)).toBe(true))

    // Before any report the latest question is active; the line in the first row moves it there.
    expect(screen.getByTestId('outline-u2')).toHaveAttribute('aria-current', 'location')
    const record = {
      target: row('u1'),
      isIntersecting: true,
      boundingClientRect: { bottom: 150 },
      rootBounds: { bottom: 100 },
    }
    act(() => rows.callback([record] as unknown as IntersectionObserverEntry[], {} as IntersectionObserver))
    expect(screen.getByTestId('outline-u1')).toHaveAttribute('aria-current', 'location')
  })

  // State that used to come from :has() rules over the document, which restyled the whole page on every key.
  describe('state classes', () => {
    const question: Block = { kind: 'user', id: 'u1', text: 'Question' }

    it('hides the composer placeholder while an answer is on its way', async () => {
      mount([question], { streaming: true })
      expect(await screen.findByTestId('composer')).toHaveClass('composer', 'answering')
      cleanup()
      mount([question])
      expect(await screen.findByTestId('composer')).not.toHaveClass('answering')
    })

    it('narrows the tabs column while the panel is folded', () => {
      mount([question])
      const workspace = screen.getByTestId('document')
      expect(workspace).not.toHaveClass('tabs-collapsed')
      fireEvent.click(screen.getByRole('button', { name: 'Hide tabs & outlines' }))
      expect(workspace).toHaveClass('tabs-collapsed')
      fireEvent.click(screen.getByRole('button', { name: 'Show tabs & outlines' }))
      expect(workspace).not.toHaveClass('tabs-collapsed')
    })

    it('runs no waiting cursor after a pending suggestion', async () => {
      const suggestion: Block = {
        kind: 'approval',
        id: 'p1',
        suggestion: 'add',
        title: 'Run command?',
        body: 'npm test',
        fields: [],
        questions: [],
        resolved: null,
      }
      const update = mount([question, suggestion], { streaming: true })
      await screen.findByTestId('composer')
      expect(document.querySelector('.pending')).toBeNull()
      update([question, { ...suggestion, resolved: 'accepted' }])
      expect(document.querySelector('.pending .caret')).not.toBeNull()
    })
  })
})
