/**
 * A banner message is a Docs sentence, optionally followed by the report id
 * that finds its line in the log: "Docs couldn’t finish. Try again. (Report 3f2a9c1e)".
 * Main writes it (`present.ts`); the banner splits it again, showing the
 * sentence and keeping the id behind "Details". Report ids are main's
 * `newReportId`: eight hex digits.
 */

const REPORT = / \(Report ([0-9a-f]{8})\)$/

/** `sentence` with its report id, when it has one. */
export const withReport = (sentence: string, reportId: string | null | undefined): string =>
  reportId ? `${sentence} (Report ${reportId})` : sentence

/** A banner message's sentence and report id (null when it has none). */
export function splitReport(message: string): { readonly sentence: string; readonly reportId: string | null } {
  const match = REPORT.exec(message)
  return match
    ? { sentence: message.slice(0, match.index), reportId: match[1]! }
    : { sentence: message, reportId: null }
}
