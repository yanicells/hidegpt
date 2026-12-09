/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'

import { emptySnapshot, type Snapshot } from '../../../../shared/model'
import { clearCommandError, showRequestError } from '../../session-bridge'
import { Banners } from './Banners'

afterEach(() => {
  act(() => clearCommandError())
  cleanup()
})

const snap = (error: string | null): Snapshot => ({ ...emptySnapshot('/tmp', 'codex'), status: 'ready', error })

describe('Banners', () => {
  it('shows the failure’s sentence, and its report id only behind Details', async () => {
    const user = userEvent.setup()
    render(<Banners snap={snap('This account isn’t set up on this computer yet. (Report 3f2a9c1e)')} />)
    expect(screen.getByTestId('error-banner')).toHaveTextContent(/^This account isn’t set up on this computer yet\.$/)
    expect(screen.queryByText(/3f2a9c1e/)).toBeNull()
    await user.click(screen.getByTestId('error-details'))
    expect(screen.getByTestId('error-report')).toHaveTextContent('Report 3f2a9c1e')
    expect(screen.queryByTestId('error-details')).toBeNull()
  })

  it('has no Details for a failure with no report (a request that could not happen)', () => {
    render(<Banners snap={snap('There’s nothing to send.')} />)
    expect(screen.getByTestId('error-banner')).toHaveTextContent('There’s nothing to send.')
    expect(screen.queryByTestId('error-details')).toBeNull()
  })

  it('shows a library error and the command that hit it as one snackbar, and dismisses both', async () => {
    const user = userEvent.setup()
    render(<Banners snap={snap('Docs couldn’t open this library.')} />)
    act(() => showRequestError('Docs couldn’t open this library. (Report 0badf00d)'))
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    await user.click(screen.getByTestId('error-details'))
    expect(screen.getByTestId('error-report')).toHaveTextContent('Report 0badf00d')
    await user.click(screen.getByTestId('error-dismiss'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('never shows a sentence that names a vendor, whatever wrote it', () => {
    render(<Banners snap={snap(null)} />)
    act(() => showRequestError('Error invoking remote method: Claude crashed (Report 3f2a9c1e)'))
    expect(screen.getByTestId('error-banner')).toHaveTextContent(/^Something went wrong\. Try again\.$/)
    expect(screen.getByTestId('error-details')).toBeInTheDocument()
  })
})
