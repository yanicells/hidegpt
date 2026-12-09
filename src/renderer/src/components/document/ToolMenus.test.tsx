/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { emptySnapshot } from '../../../../shared/model'
import { Toolbar } from './Toolbar'

import '@testing-library/jest-dom/vitest'

afterEach(cleanup)

/** Opens a tool's menu from the pill (the ⋮ row's copy is the second match once that row is open). */
async function openMenu(user: ReturnType<typeof userEvent.setup>, name: string, copy = 0) {
  await user.click(screen.getAllByRole('button', { name })[copy]!)
  return screen.findByRole('menu')
}

describe('toolbar tool menus', () => {
  // First, so the panels module is still cold: an Enter that lands before it loads must still focus an item.
  it('focuses the first item when a tool menu opens from the keyboard', async () => {
    const user = userEvent.setup()
    render(<Toolbar snap={emptySnapshot()} />)

    for (const [name, first, next] of [
      ['Align & indent', 'Left align', 'Center align'],
      ['Numbered list menu', '1, a, i', '1), a), i)'],
    ] as const) {
      screen.getAllByRole('button', { name })[0]!.focus()
      await user.keyboard('{Enter}')
      await waitFor(() => expect(document.activeElement).toHaveAccessibleName(first))
      // The palette's tips show on hover only, so its buttons name their shortcuts for keyboard users.
      if (name === 'Align & indent') expect(document.activeElement).toHaveAttribute('aria-keyshortcuts', 'Meta+Shift+L')
      // One Escape closes the menu after arrowing in (an item's tooltip must not take the first press).
      await user.keyboard(name === 'Align & indent' ? '{ArrowRight}' : '{ArrowDown}')
      expect(document.activeElement).toHaveAccessibleName(next)
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    }
  })

  it('moves the align pick, and the ⋮ row shows the same pick', async () => {
    const user = userEvent.setup()
    render(<Toolbar snap={emptySnapshot()} />)

    let menu = await openMenu(user, 'Align & indent')
    expect(await within(menu).findAllByRole('menuitemradio')).toHaveLength(4)
    await user.click(within(menu).getByRole('menuitemradio', { name: 'Center align' }))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())

    await user.click(screen.getByTestId('toolbar-more'))
    menu = await openMenu(user, 'Align & indent', 1)
    expect(within(menu).getByRole('menuitemradio', { name: 'Center align' })).toHaveAttribute('aria-checked', 'true')
    expect(within(menu).getByRole('menuitemradio', { name: 'Left align' })).toHaveAttribute('aria-checked', 'false')
  })

  it('checks one line spacing and toggles the pagination rows; the other rows only close', async () => {
    const user = userEvent.setup()
    render(<Toolbar snap={emptySnapshot()} />)

    let menu = await openMenu(user, 'Line & paragraph spacing')
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: 'Double' }))
    menu = await openMenu(user, 'Line & paragraph spacing')
    const checked = within(menu)
      .getAllByRole('menuitemcheckbox')
      .filter((row) => row.getAttribute('aria-checked') === 'true')
      .map((row) => row.textContent)
    expect(checked).toContain('Double')
    expect(checked).not.toContain('1.15')

    const keep = within(menu).getByRole('menuitemcheckbox', { name: 'Keep with next' })
    const wasOn = keep.getAttribute('aria-checked') === 'true'
    await user.click(keep)
    menu = await openMenu(user, 'Line & paragraph spacing')
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Keep with next' })).toHaveAttribute(
      'aria-checked',
      String(!wasOn),
    )

    await user.click(within(menu).getByRole('menuitem', { name: 'Custom spacing' }))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })

  it('opens each list grid from its caret, and the bullets grid cascades to the checklist grid', async () => {
    const user = userEvent.setup()
    render(<Toolbar snap={emptySnapshot()} />)

    for (const [name, cells, first] of [
      ['Checklist menu', 2, 'Checklist, cross out checked items'],
      ['Numbered list menu', 6, '1, a, i'],
    ] as const) {
      const menu = await openMenu(user, name)
      expect(await within(menu).findAllByRole('menuitem')).toHaveLength(cells)
      expect(within(menu).getAllByRole('menuitem')[0]).toHaveAccessibleName(first)
      await user.click(within(menu).getAllByRole('menuitem')[0]!)
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    }

    const bullets = await openMenu(user, 'Bulleted list menu')
    expect(await within(bullets).findByRole('menuitem', { name: 'Disc, circle, square' })).toBeInTheDocument()
    expect(within(bullets).getAllByRole('menuitem')[0]).toHaveAccessibleName('Disc, circle, square')
    await user.click(within(bullets).getByTestId('bullets-checklist'))
    const cascade = await waitFor(() => {
      const menus = screen.getAllByRole('menu')
      expect(menus).toHaveLength(2)
      return menus[1]!
    })
    expect(within(cascade).getByRole('menuitem', { name: 'Checklist, cross out checked items' })).toBeInTheDocument()
  })
})

/*
 * The panels module before it has loaded: each test gets a fresh ToolMenus
 * (so nothing is cached) and decides when, or whether, the panels arrive.
 */
describe('toolbar tool menus while their panels load', () => {
  afterEach(() => {
    vi.doUnmock('./ToolMenuPanels')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  /** Renders a fresh toolbar whose panels import runs `load` each time it is tried. */
  async function renderCold(load: () => Promise<void>) {
    vi.resetModules()
    vi.doMock('./ToolMenuPanels', async (importOriginal) => {
      await load()
      return importOriginal()
    })
    const { Toolbar: ColdToolbar } = await import('./Toolbar')
    render(<ColdToolbar snap={emptySnapshot()} />)
  }

  // Each guard gets its own case: Escape with focus still on the trigger,
  // and focus moving away with no Escape. Either guard alone would pass a
  // combined test.
  it('drops a pending open when Escape is pressed before the load lands', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    await renderCold(() => held)
    const user = userEvent.setup()

    const align = screen.getAllByRole('button', { name: 'Align & indent' })[0]!
    align.focus()
    await user.keyboard('{Enter}')
    await user.keyboard('{Escape}')
    expect(document.activeElement).toBe(align)

    release()
    await held
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(align)
  })

  it('drops a pending open when focus leaves before the load lands', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    await renderCold(() => held)
    const user = userEvent.setup()

    const align = screen.getAllByRole('button', { name: 'Align & indent' })[0]!
    align.focus()
    await user.keyboard('{Enter}')
    await user.tab()
    const away = document.activeElement
    expect(away).not.toBe(align)

    release()
    await held
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(away)
  })

  it('stays closed when the load fails, and opens on the next try', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let broken = true
    await renderCold(async () => {
      if (broken) throw new Error('chunk failed')
    })
    const user = userEvent.setup()

    const numbered = screen.getAllByRole('button', { name: 'Numbered list menu' })[0]!
    await user.click(numbered)
    await waitFor(() => expect(error).toHaveBeenCalledWith('Toolbar menu failed to load', expect.any(Error)))
    expect(screen.queryByRole('menu')).toBeNull()

    broken = false
    await user.click(numbered)
    const menu = await screen.findByRole('menu')
    expect(await within(menu).findAllByRole('menuitem')).toHaveLength(6)
  })
})
