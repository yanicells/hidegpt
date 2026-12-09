/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'

import { Tip, TooltipProvider } from './tooltip'

import '@testing-library/jest-dom/vitest'

afterEach(cleanup)

describe('Tip', () => {
  it('opens on keyboard focus by default, and only on hover when hoverOnly', async () => {
    const user = userEvent.setup()
    render(
      <TooltipProvider delay={0}>
        <Tip label="Undo (⌘Z)">
          <button type="button">Undo</button>
        </Tip>
        <Tip label="Left align (⌘⇧L)" hoverOnly>
          <button type="button">Left</button>
        </Tip>
      </TooltipProvider>,
    )

    await user.tab()
    expect(await screen.findByText('Undo (⌘Z)')).toBeInTheDocument()

    await user.tab()
    await waitFor(() => expect(screen.queryByText('Undo (⌘Z)')).toBeNull())
    // Give a focus-opened tip the time it would need to show (Undo's showed within this).
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByText('Left align (⌘⇧L)')).toBeNull()

    await user.hover(screen.getByRole('button', { name: 'Left' }))
    expect(await screen.findByText('Left align (⌘⇧L)')).toBeInTheDocument()
  })
})
