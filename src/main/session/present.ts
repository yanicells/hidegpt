import type {
  Failure,
  FailureClass,
  Item,
  NoticeKind,
  RequestItem,
  RequestKind,
  ToolItem,
  ToolKind,
  ToolStatus,
} from '../../provider/events'
import type { FailureReport } from '../../provider/DefectReport'
import type { ExpectedError, Rejection } from '../../provider/errors'
import { displayServerName } from '../../shared/labels'
import type { ApprovalBlock, Block, SuggestionKind } from '../../shared/model'
import { withReport } from '../../shared/report'
import { isStealthy, neutralizeName, stripVendorWords } from '../../shared/stealth'

/**
 * The one place main turns data into words on the page. Adapters report what
 * happened (`tool: 'command'`, `request: 'file_change'`, `class: 'auth'`); this
 * file says it the way Docs would. `present.test.ts` runs every string literal
 * in this file through the stealth gate (`src/shared/stealth.ts`).
 *
 * Each table is keyed by a closed set of kinds, so a new kind fails to compile
 * until it has its row here. Add rows; keep the wording in Docs' voice.
 *
 * Presented blocks are cached per item object: an unchanged item returns the
 * same block, and an unchanged list the same array. `diffSnapshot` compares
 * by reference, so without the cache every streamed delta would resend every
 * block.
 */

// Tool rows, requests and failures follow the stealth audit's tables (STL-2).
const TOOL_TITLES: Record<ToolKind, Record<ToolStatus, string>> = {
  command: { running: 'Running a command', completed: 'Ran a command', failed: 'A command didn’t finish' },
  file_read: { running: 'Opening a file', completed: 'Opened a file', failed: 'Couldn’t open a file' },
  file_change: { running: 'Editing a file', completed: 'Edited a file', failed: 'Couldn’t edit a file' },
  file_search: { running: 'Searching files', completed: 'Searched files', failed: 'Couldn’t search files' },
  web_search: { running: 'Looking something up', completed: 'Looked something up', failed: 'Couldn’t look that up' },
  web_fetch: { running: 'Opening a link', completed: 'Opened a link', failed: 'Couldn’t open a link' },
  mcp_tool: {
    running: 'Using a connected app',
    completed: 'Used a connected app',
    failed: 'A connected app didn’t respond',
  },
  subagent: { running: 'Background task', completed: 'Background task', failed: 'A background task didn’t finish' },
  compaction: {
    running: 'Summarizing earlier content',
    completed: 'Earlier content summarized',
    failed: 'Couldn’t summarize earlier content',
  },
  review: { running: 'Reviewing', completed: 'Reviewed', failed: 'The review didn’t finish' },
  image: { running: 'Making an image', completed: 'Image', failed: 'Couldn’t make an image' },
  other: { running: 'Doing a step', completed: 'Did a step', failed: 'A step didn’t finish' },
}

/** Each request as a Docs suggestion: its verb (see `Approval.tsx`) and its card title. */
const REQUESTS: Record<RequestKind, { readonly suggestion: SuggestionKind; readonly title: string }> = {
  command: { suggestion: 'add', title: 'Suggested command' },
  file_change: { suggestion: 'replace', title: 'Suggested edit' },
  permissions: { suggestion: 'format', title: 'Access request' },
  tool_access: { suggestion: 'add', title: 'Allow this step?' },
  user_input: { suggestion: 'question', title: 'Needs your reply' },
  form: { suggestion: 'add', title: 'Fill in these details?' },
  plan: { suggestion: 'add', title: 'Review the plan?' },
}

/** What a card asks before a tool of this kind runs (a tool permission, by its kind). */
const TOOL_REQUESTS: Record<ToolKind, string> = {
  command: 'Run this command?',
  file_read: 'Open this file?',
  file_change: 'Edit this file?',
  file_search: 'Open this file?',
  web_search: 'Look this up online?',
  web_fetch: 'Look this up online?',
  mcp_tool: 'Allow this step?',
  subagent: 'Allow this step?',
  compaction: 'Allow this step?',
  review: 'Allow this step?',
  image: 'Allow this step?',
  other: 'Allow this step?',
}

const NOTICE_TITLES: Record<NoticeKind, string> = {
  retrying: 'Trying again',
  compacted: 'Earlier content summarized',
  warning: 'Heads up',
}

/** A failed turn, by class (STL-2's failure table). */
const FAILURES: Record<FailureClass, string> = {
  usage_limit: 'You’ve reached this account’s limit. Try again later.',
  auth: 'This account signs in outside Docs. Sign in, then use Tools → Refresh.',
  provider_error: 'Docs couldn’t finish. Try again.',
  transport_error: 'Docs lost its connection and is reconnecting.',
  validation_error: 'Docs couldn’t send that. Change it and try again.',
  unknown: 'Docs couldn’t finish. Try again.',
}

/** A request Docs or the provider turned down, by why. */
const REJECTIONS: Record<Rejection, string> = {
  nothing_to_send: 'There’s nothing to send.',
  busy: 'Wait for the current answer to finish, or stop it first.',
  document_gone: 'That document is no longer open.',
  document_missing: 'Docs couldn’t find that document.',
  stop_failed: 'Docs couldn’t stop this. Try again.',
  needs_folder: 'This library files documents by folder. Choose a folder when you create a document.',
  needs_git_folder:
    'Choose a Git project folder. Other folders can be used with “Choose folder” when creating a document.',
  sign_in_elsewhere: 'This account signs in outside Docs. Sign in, then use Tools → Refresh.',
  tools_in_terminal: 'Manage this library’s tools in a terminal.',
  attachment_unreadable: 'Docs couldn’t read an attached file.',
  attachment_unsupported: 'Attach a PNG, JPEG, GIF or WebP picture.',
  request_gone: 'This suggestion is no longer waiting for an answer.',
  answer_refused: 'Docs couldn’t send that answer. Try again.',
  no_model: 'Choose a text style first.',
  session_ended: 'Docs lost its connection. Send your message again.',
  library_unavailable: 'Docs couldn’t open this library.',
  open_elsewhere: 'This document is open in another window. Close it there, then open it here.',
  sign_in_unsupported: 'This sign-in method isn’t available here.',
}

/** A bug: the log has the cause under the report id. */
export const DEFECT_SENTENCE = 'Something went wrong. Docs saved a report.'
/** A failure with nothing to say about it (a bare interruption, a message from outside main). */
export const GENERIC_SENTENCE = 'Something went wrong. Try again.'
/** A command that needs a connection that is still coming up. */
const NOT_READY = 'Docs is still connecting. Try again in a moment.'
/** Connecting failed, and the provider gave no reason Docs can word. */
const CONNECT_FAILED = 'Docs couldn’t connect. Try again.'

/** What Docs was doing when it failed: running a command, or connecting the library. */
export type During = 'request' | 'connect'

/**
 * Every expected error, by tag, in Docs' words. The provider's text
 * (`detail`, `stderr`, a sign-in hint) stays in the log; T3 Code's
 * `curatedCauseMessages` (packages/provider-core/src/server/failure.ts) at
 * commit 5c6f2f12 makes the same cut. Copyright (c) 2026 T3 Tools Inc. MIT
 * License; see THIRD_PARTY_NOTICES.md.
 */
const ERRORS: {
  readonly [Tag in ExpectedError['_tag']]: (error: Extract<ExpectedError, { _tag: Tag }>, during: During) => string
} = {
  ProviderTimeoutError: () => 'Docs is taking longer than usual. Try again, or use Tools → Refresh.',
  ProcessExitedError: () => FAILURES.transport_error,
  BinaryMissingError: () => 'This account isn’t set up on this computer yet.',
  NotLoggedInError: () => FAILURES.auth,
  ProviderRequestError: (error, during) => {
    if (error.reason) return REJECTIONS[error.reason]
    if (error.failure) return FAILURES[error.failure]
    return during === 'connect' ? CONNECT_FAILED : FAILURES.provider_error
  },
  // The library's own banner sentence when it failed (`notReadyDetail`), so both banners read alike.
  ProviderNotReadyError: (error) => error.detail ?? NOT_READY,
  ProviderDefectError: () => 'Something went wrong. Docs saved a report and is reconnecting.',
  CommandRejectedError: (error) => REJECTIONS[error.reason],
}

/** The page's sentence for an expected error. Its `message` is for the log. */
export const presentError = <E extends ExpectedError>(error: E, during: During = 'request'): string =>
  (ERRORS[error._tag] as (error: E, during: During) => string)(error, during)

/** A failed command or connection as the banner shows it: the sentence, then its report id. */
export function presentReport(report: FailureReport, during: During = 'request'): string {
  if (report.error) return withReport(presentError(report.error, during), report.reportId)
  return report.reportId ? withReport(DEFECT_SENTENCE, report.reportId) : GENERIC_SENTENCE
}

/**
 * A tool row's title. Adapters that still title their own rows (the legacy
 * contract) take it from here, so the wording lives in this file only.
 */
export const toolTitle = (kind: ToolKind, status: ToolStatus): string => TOOL_TITLES[kind][status]

/**
 * A connected app's tool row: "{app} · {tool}", or the app alone. Both names
 * must already be neutral (`src/provider/toolTitles.ts`); an empty app reads
 * "A connected app".
 */
export const connectedAppTitle = (app: string, tool: string): string =>
  tool ? `${displayServerName(app)} · ${tool}` : displayServerName(app)

/** The card question before a tool runs; a connected app is named when its neutral name is known. */
export const toolRequestTitle = (kind: ToolKind, app = ''): string =>
  kind === 'mcp_tool' && app ? `Use ${displayServerName(app)}?` : TOOL_REQUESTS[kind]

/**
 * A typed request's card title. A connected app asking to go on is named when
 * its neutral name is known ("Continue with Notion?").
 */
function requestTitle(item: RequestItem): string {
  // A tool permission asks by the step's kind; an app is named only by what is neutral in its name.
  if (item.tool) return toolRequestTitle(item.tool, item.app ? neutralizeName(item.app, '') : '')
  if (item.request === 'tool_access' && item.subject) return `Continue with ${displayServerName(item.subject)}?`
  return REQUESTS[item.request].title
}

/**
 * A typed request's card body, by kind. The provider's own reason (`detail`)
 * never shows: a command shows itself, a question its questions, and the rest
 * a fixed Docs sentence.
 */
function requestBody(item: RequestItem): string {
  // A tool permission shows what the step touches: the command, the path, the query.
  if (item.tool) return item.subject ?? ''
  switch (item.request) {
    case 'file_change':
      return 'Accept to apply these changes to your files.'
    case 'permissions':
      return item.subject ? `Accept to allow access to ${item.subject}.` : 'Accept to allow more access.'
    case 'user_input':
      return item.questions.map((question) => question.question).join('\n')
    // The app is in the title, by its neutral name; its raw name never shows.
    case 'tool_access':
      return ''
    case 'command':
    case 'form':
    case 'plan':
      return item.subject ?? ''
  }
}

/**
 * A typed tool row's title. A connected app's call reads "{app} · {tool}" with both
 * names neutral; a failed one reads like any failed step, with no names.
 */
function toolRowTitle(item: ToolItem): string {
  if (item.tool === 'mcp_tool' && item.subject) {
    const title = connectedAppTitle(item.subject, item.name ? neutralizeName(item.name, '') : '')
    return item.status === 'failed' ? `${title} didn’t respond` : title
  }
  return TOOL_TITLES[item.tool][item.status]
}

/** A typed tool row's body: the subject, then what it printed. A connected app's subject is its title. */
function toolBody(item: ToolItem): string {
  const subject = item.tool === 'mcp_tool' ? null : item.subject
  return subject && item.output ? `${subject}\n${item.output}` : (subject ?? item.output)
}

/** A legacy adapter's own title, unless it would name a model or vendor on the page. */
const titleOf = (item: ToolItem | RequestItem, typed: string): string =>
  item.legacy && isStealthy(item.legacy.title) ? item.legacy.title : typed

function present(item: Item): Block {
  switch (item.kind) {
    // The user item is already the block's shape; returning it keeps one object per message.
    case 'user':
      return item
    case 'assistant':
      return {
        kind: 'agent',
        id: item.id,
        text: item.text,
        ...(item.phase === 'commentary' ? { commentary: true } : {}),
      }
    case 'tool':
      return {
        kind: 'callout',
        id: item.id,
        title: titleOf(item, toolRowTitle(item)),
        // The subject first, then what it printed, so streamed output only ever grows the end.
        body: toolBody(item),
      }
    case 'request': {
      const { suggestion, title } = REQUESTS[item.request]
      return {
        kind: 'approval',
        id: item.id,
        suggestion,
        title: titleOf(item, item.legacy ? title : requestTitle(item)),
        // A legacy adapter's body is its own sentence; a typed request's is Docs' (`requestBody`).
        body: item.legacy ? (item.subject ?? item.detail) : requestBody(item),
        fields: item.fields,
        questions: item.questions,
        resolved: RESOLVED[item.status],
        pending: item.status === 'sending',
        ...(item.request === 'plan' ? { plan: true } : {}),
      }
    }
    case 'notice':
      return { kind: 'callout', id: item.id, title: NOTICE_TITLES[item.notice], body: item.detail ?? '' }
  }
}

const RESOLVED: Record<RequestItem['status'], ApprovalBlock['resolved']> = {
  pending: null,
  sending: null,
  accepted: 'accepted',
  declined: 'skipped',
  expired: 'skipped',
}

const blockOf = new WeakMap<Item, Block>()
const blocksOf = new WeakMap<ReadonlyArray<Item>, ReadonlyArray<Block>>()

/** The block for an item; the same object for as long as the item object is unchanged. */
export function presentItem(item: Item): Block {
  let block = blockOf.get(item)
  if (!block) {
    block = present(item)
    blockOf.set(item, block)
  }
  return block
}

/**
 * The list last presented. A streamed delta replaces one item of the shown document's list,
 * so comparing against it by position skips a cache lookup for every unchanged item. The
 * stream bench (1,000 turns) spends 15-25% more CPU with the WeakMap lookups alone.
 */
let last: { readonly items: ReadonlyArray<Item>; readonly blocks: ReadonlyArray<Block> } | null = null

/** `previous.blocks`, copied, with each position whose item changed presented again. */
function patched(previous: NonNullable<typeof last>, items: ReadonlyArray<Item>): Block[] {
  const blocks = previous.blocks.slice(0, items.length)
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    if (previous.items[index] !== item) blocks[index] = presentItem(item)
  }
  return blocks
}

/** The blocks for a list; the same array for the same list, and the same block for each unchanged item. */
export function presentItems(items: ReadonlyArray<Item>): ReadonlyArray<Block> {
  let blocks = blocksOf.get(items)
  if (!blocks) {
    blocks = last ? patched(last, items) : items.map(presentItem)
    blocksOf.set(items, blocks)
  }
  last = { items, blocks }
  return blocks
}

/**
 * The banner sentence for a failed turn, with its report id when it has one so
 * the log line can be found from the screen. The provider's own text
 * (`detail`) never reaches the page.
 */
export function presentFailure(failure: Failure): string {
  return withReport(failureSentence(failure), failure.reportId)
}

function failureSentence(failure: Failure): string {
  if (failure.class === 'usage_limit' && failure.resetAt !== null) {
    const at = new Date(failure.resetAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
    return `You’ve reached this account’s limit. Try again after ${at}.`
  }
  return FAILURES[failure.class]
}

// ---- wording adapters fill in ------------------------------------------------------
// Adapters report data; where a provider gives no usable name, or Docs refuses a
// command itself, the sentence still comes from here.

/** A document with no name of its own (D5). */
export const UNTITLED_DOCUMENT = 'Untitled document'

let lastTitle: { readonly title: string; readonly shown: string } | null = null

/**
 * The document's title as the page and window show it: the provider's name for it
 * (it summarises the person's own content, D5) without the pieces that name a vendor,
 * or "Untitled document" when nothing is left.
 */
export function presentTitle(title: string): string {
  if (lastTitle?.title !== title) {
    lastTitle = { title, shown: stripVendorWords(title.trim(), UNTITLED_DOCUMENT) || UNTITLED_DOCUMENT }
  }
  return lastTitle.shown
}

/** What a reply the provider withheld (moderated) shows instead of its text. */
export const HIDDEN_REPLY = 'This reply is not available.'

/** A choice the provider named in words the page cannot show: "Option 2". */
export const optionLabel = (index: number): string => `Option ${index + 1}`

/** A question the provider worded in words the page cannot show: "Question 1". */
export const questionLabel = (index: number): string => `Question ${index + 1}`

/** A form field the provider named in words the page cannot show. */
export const FIELD_LABEL = 'Answer'

/** How the account menu names an account the provider gives no name for. */
export const ACCOUNT_LABELS = { signedIn: 'Signed in', apiKey: 'API key', other: 'Account' } as const

/**
 * Why Docs turned down a command itself, as the banner says it. `open_elsewhere`
 * is STL-2's "Open elsewhere" row.
 */
const REFUSALS = {
  /** The provider refused, in words Docs does not show. */
  failed: 'Docs couldn’t do that. Try again.',
  open_elsewhere: 'This document is open in another window. Close it there, then open it here.',
  request_closed: 'This suggestion is no longer waiting for an answer.',
  sign_in_unsupported: 'This sign-in method isn’t available here.',
} as const
export type Refusal = keyof typeof REFUSALS

export const presentRefusal = (refusal: Refusal): string => REFUSALS[refusal]

/**
 * What a provider tells its model when a step doesn't go ahead (PAR-D item 4).
 * The model reads these and may repeat them, so they say only what happened,
 * in the same plain words as the page.
 */
const DECLINES = {
  declined: 'The person declined this step.',
  questions_declined: 'The person chose not to answer these questions.',
  stopped: 'The person stopped this answer.',
  closed: 'The document was closed.',
  failed: 'This step couldn’t run.',
} as const
export type Decline = keyof typeof DECLINES

export const presentDecline = (decline: Decline): string => DECLINES[decline]
