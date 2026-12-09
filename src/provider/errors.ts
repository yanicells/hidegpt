import * as Schema from 'effect/Schema'

import { ProviderId } from '../shared/contracts'
import { providerLabel } from '../shared/labels'

/**
 * Every way a provider call can fail, as tagged errors (the T3 Code
 * `Schema.TaggedError` pattern: `Data.TaggedError` semantics plus a schema).
 * Each `message` is for the log and may name the provider; the page's
 * sentence for each comes from `presentError` in `src/main/session/present.ts`.
 */

/**
 * Why Docs or the provider turned a request down, as a fixed kind: the page
 * says each one in Docs' words (`present.ts`), never in the provider's. Adapted
 * from T3 Code's `ProviderAdapterFailureReason` (packages/provider-core/src/server/failure.ts)
 * at commit 5c6f2f12. Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export const Rejection = Schema.Literals([
  'nothing_to_send',
  'busy',
  'document_gone',
  'document_missing',
  'stop_failed',
  'needs_folder',
  'needs_git_folder',
  'sign_in_elsewhere',
  'tools_in_terminal',
  'attachment_unreadable',
  'attachment_unsupported',
  'request_gone',
  'answer_refused',
  'no_model',
  'session_ended',
  'library_unavailable',
  'open_elsewhere',
  'sign_in_unsupported',
])
export type Rejection = typeof Rejection.Type

/**
 * Whether a reason means something went wrong (logged, with a report id the
 * banner shows) or only that the request can't happen right now (the person
 * can fix it; nothing to report).
 */
const WENT_WRONG: Record<Rejection, boolean> = {
  nothing_to_send: false,
  // From an adapter, busy means main and the adapter disagree on whether a turn is open.
  busy: true,
  document_gone: false,
  document_missing: true,
  stop_failed: false,
  needs_folder: false,
  needs_git_folder: false,
  sign_in_elsewhere: false,
  tools_in_terminal: false,
  attachment_unreadable: true,
  attachment_unsupported: false,
  // Not a disagreement: the turn can end while main's reply is on its way (TurnController.resolveApproval).
  request_gone: false,
  answer_refused: true,
  no_model: false,
  session_ended: true,
  library_unavailable: true,
  open_elsewhere: false,
  sign_in_unsupported: false,
}

/** A request (or the startup handshake) took longer than its deadline. */
export class ProviderTimeoutError extends Schema.TaggedError<ProviderTimeoutError>()('ProviderTimeoutError', {
  provider: ProviderId,
  operation: Schema.String,
  seconds: Schema.Number,
}) {
  override get message(): string {
    return `${providerLabel(this.provider)} did not answer in ${this.seconds} s. Try again, or use Tools → Refresh.`
  }
}

/** The provider process (or its event stream) ended. `stderr` is the last useful line it printed. */
export class ProcessExitedError extends Schema.TaggedError<ProcessExitedError>()('ProcessExitedError', {
  provider: ProviderId,
  code: Schema.NullOr(Schema.Number),
  signal: Schema.NullOr(Schema.String),
  stderr: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    const how = this.code !== null ? ` (exit ${this.code})` : this.signal ? ` (${this.signal})` : ''
    const detail = this.stderr ? `: ${this.stderr}` : ''
    return `${providerLabel(this.provider)} stopped unexpectedly${how}${detail}. Docs is reconnecting.`
  }
}

/** The provider's command is not on PATH. */
export class BinaryMissingError extends Schema.TaggedError<BinaryMissingError>()('BinaryMissingError', {
  provider: ProviderId,
  command: Schema.String,
}) {
  override get message(): string {
    return `${providerLabel(this.provider)} is not installed (Docs could not run “${this.command}”). Install it, then use Tools → Refresh.`
  }
}

/** The provider works but has no signed-in account; `hint` says where to sign in. */
export class NotLoggedInError extends Schema.TaggedError<NotLoggedInError>()('NotLoggedInError', {
  provider: ProviderId,
  hint: Schema.String,
}) {
  override get message(): string {
    return this.hint
  }
}

/** A request error the adapter could class like a failed turn: the page says that class's sentence. */
export const RequestFailureClass = Schema.Literals(['usage_limit', 'auth'])

/**
 * The provider answered with an error, or the adapter refused the request.
 * `detail` is the provider's own text and never reaches the page. `reason`
 * (a refusal) or `failure` (a turn failure class), when the adapter knows one,
 * picks the page's sentence.
 */
export class ProviderRequestError extends Schema.TaggedError<ProviderRequestError>()('ProviderRequestError', {
  provider: ProviderId,
  operation: Schema.String,
  detail: Schema.String,
  reason: Schema.optionalKey(Rejection),
  failure: Schema.optionalKey(RequestFailureClass),
}) {
  override get message(): string {
    return this.detail
  }
}

/**
 * A command needs a connection that is not up (still connecting, or failed).
 * When it failed, `detail` is why, as `present.ts` worded the library's
 * `connectFailure` (never an adapter's text), and `reportId` is the id that
 * failure was logged under.
 */
export class ProviderNotReadyError extends Schema.TaggedError<ProviderNotReadyError>()('ProviderNotReadyError', {
  provider: ProviderId,
  detail: Schema.NullOr(Schema.String),
  reportId: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail ?? `${providerLabel(this.provider)} is not connected yet.`
  }
}

/** The person asked for something that cannot happen right now (nothing to send, no document open…). */
export class CommandRejectedError extends Schema.TaggedError<CommandRejectedError>()('CommandRejectedError', {
  reason: Rejection,
}) {
  override get message(): string {
    return `Rejected: ${this.reason}`
  }
}

/**
 * What an adapter tells the provider (a refused tool) or the log about a defect.
 * The page's sentence for one is `DEFECT_SENTENCE` in `present.ts`.
 */
export const DEFECT_MESSAGE = 'Something went wrong. Docs saved a report.'

/** A bug (a defect) ended the connection. The log has the cause under `reportId`. */
export class ProviderDefectError extends Schema.TaggedError<ProviderDefectError>()('ProviderDefectError', {
  provider: ProviderId,
  reportId: Schema.String,
}) {
  override get message(): string {
    return 'Something went wrong. Docs saved a report and is reconnecting.'
  }
}

export type ProviderError =
  | ProviderDefectError
  | ProviderTimeoutError
  | ProcessExitedError
  | BinaryMissingError
  | NotLoggedInError
  | ProviderRequestError
  | ProviderNotReadyError

/** Errors that end a connection; the session manager restarts after these. */
export const endsConnection = (error: ProviderError): boolean =>
  error._tag === 'ProcessExitedError' || error._tag === 'ProviderTimeoutError' || error._tag === 'ProviderDefectError'

export type ExpectedError = ProviderError | CommandRejectedError

/**
 * A request turned down because it can't happen right now: every
 * `CommandRejectedError`, and a provider refusal whose reason says the same.
 * Nothing went wrong, so it is not logged and has no report id. (`stop_failed`
 * is logged where it happens, by the error behind it.)
 */
export const isRefusal = (error: ExpectedError): boolean =>
  error._tag === 'CommandRejectedError' ||
  (error._tag === 'ProviderRequestError' && error.reason !== undefined && !WENT_WRONG[error.reason])

/** A failure Docs expects (one of the errors above); anything else is a defect. */
export const isExpectedError: (error: unknown) => error is ExpectedError = Schema.is(
  Schema.Union([
    ProviderDefectError,
    ProviderTimeoutError,
    ProcessExitedError,
    BinaryMissingError,
    NotLoggedInError,
    ProviderRequestError,
    ProviderNotReadyError,
    CommandRejectedError,
  ]),
)
