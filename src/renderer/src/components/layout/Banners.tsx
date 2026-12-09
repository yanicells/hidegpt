import { useId, useState } from 'react'

import type { Snapshot } from '../../../../shared/model'
import { splitReport } from '../../../../shared/report'
import { isStealthy } from '../../../../shared/stealth'
import { clearCommandError, dispatch, useCommandError } from '../../session-bridge'
import { MIcon } from '../ui/MaterialIcon'

// One lane of notices that never covers the page's controls, and a dismissal
// that clears the error itself. Adapted from T3 Code
// (apps/web/src/components/chat/ChatBannerLane.tsx, ThreadErrorBanner.tsx) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
const bannerKey = (snap: Snapshot, error: string) => `${snap.provider}\u0000${error}`

/** The sentence for an error main did not word (one from outside main that would read as tooling). */
const FALLBACK = 'Something went wrong. Try again.'

/** One snackbar: the sentence, the report id behind "Details", and the messages it stands for. */
type ErrorBanner = { readonly sentence: string; readonly reportId: string | null; readonly messages: string[] }

/**
 * The errors to show, one per sentence, from oldest to newest. Main words every
 * error (`present.ts`) and ends a logged one with its report id. A library
 * error and the command that hit it say the same sentence, so they share a
 * snackbar; its id is the newest one given, the failure the person just saw.
 */
function errorBanners(messages: ReadonlyArray<string>): ErrorBanner[] {
  const bySentence = new Map<string, ErrorBanner>()
  for (const message of messages) {
    const { sentence: said, reportId } = splitReport(message)
    const sentence = isStealthy(said) ? said : FALLBACK
    const seen = bySentence.get(sentence)
    if (seen)
      bySentence.set(sentence, { ...seen, reportId: reportId ?? seen.reportId, messages: [...seen.messages, message] })
    else bySentence.set(sentence, { sentence, reportId, messages: [message] })
  }
  return [...bySentence.values()]
}

/**
 * Docs' snackbars in the bottom-left corner: sign-in prompts and errors. They
 * float over the window, so showing or hiding one never moves the page, and
 * Home and the open document stay usable underneath.
 */
export function Banners({ snap }: { snap: Snapshot }) {
  const commandError = useCommandError()
  const libraryError = snap.error ?? (snap.status === 'error' ? 'Docs couldn’t open this library.' : null)
  const libraryKey = libraryError === null ? null : bannerKey(snap, libraryError)
  const [dismissed, setDismissed] = useState<string | null>(null)
  // A dismissal covers this occurrence only: once the library's error clears or changes, the same one shows again.
  if (dismissed !== null && dismissed !== libraryKey) setDismissed(null)
  const errors = errorBanners(
    [libraryKey === dismissed ? null : libraryError, commandError].filter((error): error is string => error !== null),
  )
  // A command error just clears, so the same failure on a retry shows again.
  const dismiss = (banner: ErrorBanner) => {
    if (commandError !== null && banner.messages.includes(commandError)) clearCommandError()
    if (libraryError !== null && banner.messages.includes(libraryError)) setDismissed(libraryKey)
  }
  const ready = snap.status === 'ready'
  return (
    <div className="snackbar-lane">
      {ready && snap.requiresAuth && !snap.account && snap.capabilities.login ? (
        <div className="snackbar" role="status">
          <span className="snackbar-text" data-testid="auth-banner">
            Sign in to use Docs.
          </span>
          <button type="button" className="snackbar-action" onClick={() => dispatch({ op: 'login' })}>
            Sign in
          </button>
        </div>
      ) : null}
      {ready && snap.loginUrl ? (
        <div className="snackbar" role="status">
          <span className="snackbar-text" data-testid="login-url">
            Finish signing in in your browser.
          </span>
        </div>
      ) : null}
      {errors.map((banner) => (
        <div key={banner.sentence} className="snackbar" role="alert">
          <ErrorText banner={banner} />
          <button
            type="button"
            className="snackbar-action"
            data-testid="error-refresh"
            onClick={() => {
              clearCommandError()
              void dispatch({ op: 'refresh' })
            }}
          >
            Refresh
          </button>
          <button
            type="button"
            className="snackbar-close"
            data-testid="error-dismiss"
            aria-label="Dismiss"
            onClick={() => dismiss(banner)}
          >
            <MIcon name="close" size={20} />
          </button>
        </div>
      ))}
    </div>
  )
}

/**
 * The error's sentence, and "Details" when it has a report id: the id finds its
 * line in the saved reports (Help → Report a problem…). What the provider said
 * is only there, never on the page.
 */
function ErrorText({ banner }: { banner: ErrorBanner }) {
  const [open, setOpen] = useState(false)
  const reportElement = useId()
  return (
    <>
      <span className="snackbar-text" data-testid="error-banner">
        {banner.sentence}
        {open && banner.reportId ? (
          <span id={reportElement} data-testid="error-report">
            {' '}
            Report {banner.reportId}
          </span>
        ) : null}
      </span>
      {banner.reportId ? (
        <button
          type="button"
          className="snackbar-action"
          data-testid="error-details"
          aria-expanded={open}
          aria-controls={open ? reportElement : undefined}
          onClick={() => setOpen((shown) => !shown)}
        >
          Details
        </button>
      ) : null}
    </>
  )
}
