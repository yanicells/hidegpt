import type * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'

import { describeFailure } from '../provider/DefectReport'
import { presentReport } from './session/present'
import { neutralizeError } from './session/stealthFilter'

/**
 * The result the page gets when its request fails: the failure's sentence from
 * `present.ts` and the report id its log line carries (a defect is logged and
 * hidden behind a plain sentence). Commands and image saves both end in it, so
 * a rejection on the banner or in a dialog never shows a vendor name.
 */
export const failedResult = (
  cause: Cause.Cause<unknown>,
): Effect.Effect<{ readonly ok: false; readonly error: string }> =>
  Effect.map(
    describeFailure(cause),
    (report) => ({ ok: false, error: neutralizeError(presentReport(report)) }) as const,
  )
