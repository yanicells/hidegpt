/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { HideGptApi, MenuAction } from '../../../../shared/api'
import { DocExtrasMount } from './DocExtrasMount'

import '@testing-library/jest-dom/vitest'

// The chunk fails to load, as when an update replaced the app's files under a running window.
vi.mock('./DocExtras', () => {
  throw new Error('Failed to fetch dynamically imported module')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('DocExtrasMount when its chunk fails to load', () => {
  it('keeps the document and stops queueing keys', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const listeners = new Set<(action: MenuAction) => void>()
    window.hidegpt = {
      onMenu: (handler: (action: MenuAction) => void) => {
        listeners.add(handler)
        return () => listeners.delete(handler)
      },
      platform: 'darwin',
    } as Partial<HideGptApi> as HideGptApi
    const removed = vi.spyOn(window, 'removeEventListener')
    function Harness() {
      const flowRef = useRef<HTMLDivElement>(null)
      const scrollRef = useRef<HTMLDivElement>(null)
      const pageRef = useRef<HTMLElement>(null)
      return (
        <div ref={scrollRef}>
          <DocExtrasMount flowRef={flowRef} scrollRef={scrollRef} release={() => undefined} pageRef={pageRef} />
          <article ref={pageRef}>
            <div ref={flowRef}>
              <p data-testid="text">The page.</p>
            </div>
          </article>
        </div>
      )
    }
    render(<Harness />)
    expect(listeners.size).toBe(1)
    fireEvent.keyDown(window, { key: 'p', code: 'KeyP', metaKey: true })

    // The queue's listeners go once the load fails; the page stays.
    await waitFor(() => expect(listeners.size).toBe(0))
    expect(removed).toHaveBeenCalledWith('keydown', expect.any(Function))
    expect(screen.getByTestId('text')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
