/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { HideGptApi, MenuAction } from '../../../../shared/api'
import { DocExtrasMount } from './DocExtrasMount'

import '@testing-library/jest-dom/vitest'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function mount() {
  const listeners = new Set<(action: MenuAction) => void>()
  window.hidegpt = {
    onMenu: (handler: (action: MenuAction) => void) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    },
    platform: 'darwin',
  } as Partial<HideGptApi> as HideGptApi
  const print = vi.spyOn(window, 'print').mockImplementation(() => undefined)
  function Harness() {
    const flowRef = useRef<HTMLDivElement>(null)
    const scrollRef = useRef<HTMLDivElement>(null)
    const pageRef = useRef<HTMLElement>(null)
    return (
      <div ref={scrollRef}>
        <DocExtrasMount flowRef={flowRef} scrollRef={scrollRef} release={() => undefined} pageRef={pageRef} />
        <article ref={pageRef}>
          <div ref={flowRef}>
            <p>text</p>
          </div>
        </article>
      </div>
    )
  }
  render(<Harness />)
  const send = (action: MenuAction) => {
    for (const listener of listeners) listener(action)
  }
  return { send, print }
}

const cmdP = () => fireEvent.keyDown(window, { key: 'p', code: 'KeyP', metaKey: true })

describe('DocExtrasMount', () => {
  it('keeps a Cmd+F and a Cmd+P that came before its chunk loaded, and acts on each once', async () => {
    const { send, print } = mount()
    // The chunk is still loading: nothing in it listens yet.
    expect(screen.queryByTestId('find-bar')).not.toBeInTheDocument()
    send('find')
    cmdP()
    expect(print).not.toHaveBeenCalled()

    // The chunk's first import can take over a second on a loaded machine.
    expect(await screen.findByTestId('find-input', {}, { timeout: 5000 })).toHaveFocus()
    expect(print).toHaveBeenCalledOnce()

    // Loaded: keys go straight to the chunk, and are no longer queued to be acted on twice.
    cmdP()
    expect(print).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Escape' })
    act(() => send('find'))
    expect(screen.getByTestId('find-bar')).toBeInTheDocument()
  })
})
