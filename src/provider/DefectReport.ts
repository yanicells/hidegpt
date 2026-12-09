// Adapted from T3 Code (apps/server/src/observability/DefectReporter.ts) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Random from 'effect/Random'

import { type ExpectedError, isExpectedError, isRefusal, type ProviderError } from './errors'

/** Eight hex digits that tie a line on screen to its line in the log. */
export const newReportId: Effect.Effect<string> = Effect.map(Random.nextIntBetween(0, 0xffff_ffff), (id) =>
  id.toString(16).padStart(8, '0'),
)

/**
 * The report id each defect value was logged under. A defect is often seen
 * twice: by `observed` where the work was forked, and again by whoever the
 * failure travels on to. Keyed weakly by the thrown value, so a thrown string
 * or number is not deduplicated.
 */
const reportedIds = new WeakMap<object, string>()

const defectValue = (reason: Cause.Reason<unknown>): unknown =>
  reason._tag === 'Die' ? reason.defect : reason._tag === 'Fail' ? reason.error : undefined

/** Only an object or function can key the WeakMap. */
const isReference = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'

/**
 * Logs the defect parts of a cause under a fresh report id, and returns the
 * id. Like T3 Code's `DefectReporter`, only defects are logged: a die, or a
 * failure that is not one of Docs' tagged errors (a rejected promise).
 * Tagged errors and interruptions in the same cause are left out. A cause
 * whose defects were all reported before returns the earlier id and logs
 * only a Debug line with it, so the same defect is one report in the log
 * however many observers see it, and a repeat stays visible.
 */
export const reportDefect = (cause: Cause.Cause<unknown>): Effect.Effect<string> =>
  Effect.gen(function* () {
    const defects = cause.reasons.filter(
      (reason) => reason._tag === 'Die' || (reason._tag === 'Fail' && !isExpectedError(reason.error)),
    )
    const values = defects.map(defectValue)
    const earlier = values.map((value) => (isReference(value) ? reportedIds.get(value) : undefined))
    const [first] = earlier
    if (first !== undefined && earlier.every((id) => id !== undefined)) {
      yield* Effect.logDebug('Defect seen again').pipe(Effect.annotateLogs({ reportId: first }))
      return first
    }
    const reportId = yield* newReportId
    if (defects.length > 0) {
      yield* Effect.logError('Unhandled defect', Cause.fromReasons(defects)).pipe(Effect.annotateLogs({ reportId }))
      for (const value of values) if (isReference(value) && !reportedIds.has(value)) reportedIds.set(value, reportId)
    }
    return reportId
  })

/** Logs every defect in `effect` (work nobody awaits, which would otherwise die silently) and keeps them. */
export const logDefects = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.tapCause(effect, (cause) => (Cause.hasDies(cause) ? reportDefect(cause) : Effect.void))

/**
 * What a tagged error may put in the log: its tag and structural fields.
 * Never its sentence: a provider's error text can echo what was sent (a
 * rejected `turn/start` quoting the prompt), and a process can print anything
 * to stderr. The sentence still reaches the banner.
 */
export function errorLogFields(error: ExpectedError): Record<string, unknown> {
  switch (error._tag) {
    case 'ProviderTimeoutError':
      return { error: error._tag, provider: error.provider, operation: error.operation, seconds: error.seconds }
    case 'ProcessExitedError':
      // Whether the process said why, and how much: enough to tell a silent crash from a
      // complaint, without its words.
      return {
        error: error._tag,
        provider: error.provider,
        code: error.code,
        signal: error.signal,
        hasStderr: Boolean(error.stderr),
        stderrLength: error.stderr?.length ?? 0,
      }
    case 'BinaryMissingError':
      return { error: error._tag, provider: error.provider, command: error.command }
    case 'ProviderRequestError':
      return {
        error: error._tag,
        provider: error.provider,
        operation: error.operation,
        reason: error.reason,
        failure: error.failure,
      }
    case 'ProviderDefectError':
      return { error: error._tag, provider: error.provider, reportId: error.reportId }
    // The adapter's own hint (where to sign in), so the log says what the page cannot.
    case 'NotLoggedInError':
      return { error: error._tag, provider: error.provider, hint: error.hint }
    case 'ProviderNotReadyError':
      return { error: error._tag, provider: error.provider }
    case 'CommandRejectedError':
      return { error: error._tag, reason: error.reason }
  }
}

/**
 * What failed, for the page to word (`present.ts`): the expected error, or
 * null for a defect or a bare interruption, and the report id its log line
 * carries. A refusal ("there is nothing to send", `isRefusal`) is not logged,
 * so has none.
 */
export interface FailureReport {
  readonly error: ExpectedError | null
  readonly reportId: string | null
}

/**
 * Logs a tagged error as a warning by its fields, under a report id, and
 * returns the id: the one the banner shows. A defect error keeps the id its
 * defect was logged under. Nothing is logged, and there is no id, for a
 * refusal (`isRefusal`) or a library still connecting; a library that failed
 * to connect returns its failure's id, whose line has the cause.
 */
export const reportError = (message: string, error: ProviderError): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    if (error._tag === 'ProviderNotReadyError') return error.reportId ?? null
    if (isRefusal(error)) return null
    const reportId = error._tag === 'ProviderDefectError' ? error.reportId : yield* newReportId
    yield* Effect.logWarning(message).pipe(Effect.annotateLogs({ ...errorLogFields(error), reportId }))
    return reportId
  })

/**
 * What a failed effect reports. A tagged error is logged as a warning by its
 * fields (unless it is a refusal: the request could not happen right now); a
 * defect, or a failure that is not a tagged error, is logged in full. Either
 * way the page gets a report id, never the raw text. A defect anywhere in the
 * cause wins, even beside a tagged error.
 */
export const describeFailure = (cause: Cause.Cause<unknown>): Effect.Effect<FailureReport> => {
  const defect = Effect.map(reportDefect(cause), (reportId): FailureReport => ({ error: null, reportId }))
  if (cause.reasons.some((item) => item._tag === 'Die')) return defect
  const reason = cause.reasons.find((item) => item._tag === 'Fail')
  // Interrupted with nothing else wrong: nothing to report.
  if (!reason) return Effect.succeed({ error: null, reportId: null })
  const error = reason.error
  if (!isExpectedError(error)) return defect
  if (error._tag === 'CommandRejectedError') return Effect.succeed({ error, reportId: null })
  return Effect.map(reportError('Request failed', error), (reportId) => ({ error, reportId }))
}
