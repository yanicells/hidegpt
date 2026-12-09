import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import {
  ACCOUNT_LABELS,
  FIELD_LABEL,
  HIDDEN_REPLY,
  optionLabel,
  presentFailure,
  presentRefusal,
  questionLabel,
} from '../main/session/present'
import type { Failure, FailureClass, Item, RequestItem, RequestKind, ToolItem, ToolStatus } from '../provider/events'
import { classify, failureOf } from '../provider/failure'
import type {
  AccountSummary,
  ApprovalReply,
  DocSummary,
  ModelOption,
  ProjectSummary,
  ToolServer,
  UserBlock,
} from '../shared/model'
import { isStealthy, VENDOR_WORDS } from '../shared/stealth'
import type * as CodexRpc from '../vendor/effect-codex-app-server/rpc.ts'
import { ClientRequest__ReasoningEffort } from '../vendor/effect-codex-app-server/schema.ts'

/**
 * Pure mapping between Codex app-server wire types and HideGPT's domain model:
 * threads to documents, items to typed items, models, projects, MCP servers and
 * the account to their summaries, and server requests to typed request items
 * (and the person's reply back to the exact response each method expects). No
 * I/O, and no sentences: what the page says comes from `present.ts`.
 */

type Result<M extends CodexRpc.ClientRequestMethod> = CodexRpc.ClientRequestResponsesByMethod[M]

export type Thread = Result<'thread/list'>['data'][number]
export type Model = Result<'model/list'>['data'][number]
export type Project = Result<'project/list'>['data'][number]
export type McpServer = Result<'mcpServerStatus/list'>['data'][number]
export type Account = Result<'account/read'>['account']
export type ThreadItem = CodexRpc.ServerNotificationParamsByMethod['item/completed']['item']
export type Turn = Result<'thread/turns/list'>['data'][number]
type UserInput = Extract<ThreadItem, { type: 'userMessage' }>['content'][number]
type ReasoningEffort = typeof ClientRequest__ReasoningEffort.Type
export type TurnError = NonNullable<CodexRpc.ServerNotificationParamsByMethod['turn/completed']['turn']['error']>
export type ErrorInfo = TurnError['codexErrorInfo']
export type RateLimits = CodexRpc.ServerNotificationParamsByMethod['account/rateLimits/updated']['rateLimits']

// ---- provider text the page may show ------------------------------------------------
// Commands, paths, queries, command output and the reply itself are the document's content and
// are shown as written. A question, a choice or a form field Codex words is shown only when
// `docsSafe` passes it; otherwise present.ts's fallback label stands in. Everything else Codex
// writes (reasons, messages, warnings, errors) stays off the page.

/** "A.I.", which a word check can't see. */
const DOTTED_AI = /(?<![a-z])a\.i(?![a-z])/i
const PRODUCT_NAME = new RegExp(`^(?:${VENDOR_WORDS.join('|')})`, 'i')
/**
 * A vendor name at the start of a word, ending it or followed by a capital or digit: catches
 * `OpenAIAPI` and `xOPENAIAPI`, which the gate reads as ordinary words, but not "Claudette".
 */
const startsWithProduct = (word: string) => {
  const name = PRODUCT_NAME.exec(word)?.[0]
  return name !== undefined && !/^[a-z]/.test(word.slice(name.length))
}
/** Splits identifiers into words at case changes, so `xOPENAIAPI` reads "x OPENAIAPI". */
const words = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
const LINK = /\b(?:https?:\/\/|www\.)\S+/gi

/**
 * Provider text with links removed, or null when what is left would give the provider away.
 * The word check is the stealth gate's (`src/shared/stealth.ts`, the one house list); this
 * adds only what a word check can't see: "A.I." and a vendor name run into a capital run.
 */
export function docsSafe(text: string | null | undefined): string | null {
  // NFKC folds look-alike letters (full-width, ligatures); format characters (zero-width joiners)
  // could otherwise split a word so the gate misses it.
  const cleaned = (text ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(LINK, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const banned =
    !isStealthy(cleaned) ||
    DOTTED_AI.test(cleaned) ||
    [...cleaned.split(/[^A-Za-z0-9]+/), ...words(cleaned).split(/[^A-Za-z0-9]+/)].some(startsWithProduct)
  return cleaned && !banned ? cleaned : null
}

/** The label Docs shows for a choice the provider named in its own words. */
const choiceLabel = (label: string | null | undefined, value: string, index: number) =>
  docsSafe(label) ?? docsSafe(value) ?? optionLabel(index)

/**
 * Codex refuses a thread another process is writing (the CLI, or a second window): an
 * invalid-request error saying so. Adapted from T3 Code's `isCodexActiveWriterError`
 * (apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export const isWriterConflict = (code: number, message: string): boolean =>
  code === -32600 && message.includes('already has an active writer')

/**
 * The banner sentence for a request Codex refused. Its own words stay in the log: a document
 * another writer holds says where it is open, a refusal of a class says that class's
 * sentence, and anything else Docs' plain one.
 */
export function formatCodexError(message: string): string {
  if (/active writer|thread-store conflict/i.test(message)) return presentRefusal('open_elsewhere')
  const failure = classify({ message })
  return failure.class === 'usage_limit' || failure.class === 'auth'
    ? presentFailure(failure)
    : presentRefusal('failed')
}

// Adapted from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/
// Adapters/CodexAdapterV2.ts (`codexErrorInfoCode`, `codexUsageLimitError`),
// apps/server/src/provider/codexUsageLimits.ts (`codexUsageLimitResetAt`) and
// apps/server/src/provider/CodexManagedErrors.ts (the managed sharing codes) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.

function errorCode(info: ErrorInfo | undefined): string | null {
  if (typeof info === 'string') return info
  return info && typeof info === 'object' ? (Object.keys(info)[0] ?? null) : null
}

function errorHttpStatus(info: ErrorInfo | undefined): number | null {
  const detail: unknown = info && typeof info === 'object' ? Object.values(info)[0] : undefined
  return detail && typeof detail === 'object' && 'httpStatusCode' in detail && typeof detail.httpStatusCode === 'number'
    ? detail.httpStatusCode
    : null
}

/** A ChatGPT-managed allowance ran out (T3's `usageLimitCodes`); its message carries the code. */
const MANAGED_LIMIT = /subscription_sharing(?:_workplace_individual)?_usage_limit_exceeded/
/** A ChatGPT-managed connection this account may not use (T3's other managed codes). */
const MANAGED_ACCESS = /subscription_sharing_\w+|chatpass_v2_\w+/

function isUsageLimit(error: TurnError): boolean {
  const code = errorCode(error.codexErrorInfo)
  return (
    code === 'usageLimitExceeded' ||
    code === 'rateLimitExceeded' ||
    (code === 'responseTooManyFailedAttempts' && errorHttpStatus(error.codexErrorInfo) === 429) ||
    MANAGED_LIMIT.test(error.message) ||
    /usage limit|rate limit/i.test(error.message)
  )
}

/** When every exhausted allowance window has reset (epoch ms), or null when that isn't known. */
export function usageLimitResetAt(limits: RateLimits | null): number | null {
  if (!limits || (limits.limitId && limits.limitId !== 'codex')) return null
  const exhausted = [limits.primary, limits.secondary].filter((window) => window != null && window.usedPercent >= 100)
  if (exhausted.length === 0 || exhausted.some((window) => !window?.resetsAt)) return null
  return Math.max(...exhausted.map((window) => (window?.resetsAt ?? 0) * 1000))
}

/** Spend caps and budgets (codex-cli 0.172.0); waiting never lifts them, so they have no reset. */
const SPEND_LIMITS = new Set([
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
  'sessionBudgetExceeded',
])

/** Codex's error codes by failure class (codex-cli 0.172.0). A code not here is left to the message. */
const CODE_CLASSES: Readonly<Record<string, FailureClass>> = {
  unauthorized: 'auth',
  contextWindowExceeded: 'validation_error',
  badRequest: 'validation_error',
  modelNotFound: 'validation_error',
  serverOverloaded: 'provider_error',
  internalServerError: 'provider_error',
  flexUnavailable: 'provider_error',
  policyCapacityUnavailable: 'provider_error',
}

function codeClass(code: string | null): FailureClass | null {
  if (code === null) return null
  if (code.startsWith('http') || code.startsWith('response')) return 'provider_error'
  return CODE_CLASSES[code] ?? null
}

/**
 * A failed turn as a typed failure, classed from Codex's own error code. The class picks the
 * sentence the page shows (`presentFailure`); Codex's text goes to the log only. A usage limit
 * keeps when it resets; a spend cap is one too, but waiting never lifts it, so it has no reset.
 */
export function codexFailure(error: TurnError, resetAt: number | null): Failure {
  const code = errorCode(error.codexErrorInfo)
  if (code && SPEND_LIMITS.has(code)) return failureOf('usage_limit', error.message)
  if (isUsageLimit(error)) return { ...failureOf('usage_limit', error.message), resetAt }
  const failureClass = codeClass(code) ?? (MANAGED_ACCESS.test(error.message) ? 'auth' : null)
  return failureClass ? failureOf(failureClass, error.message) : classify({ message: error.message, code })
}

/** The retry count a retry notice shows ("2/5"), the only part of Codex's retry message kept. */
export function retryProgress(message: string): string | null {
  const progress = /(\d+)\s*\/\s*(\d+)/.exec(message)
  return progress ? `${progress[1]}/${progress[2]}` : null
}

const CONNECTOR_SERVER = 'codex_apps'

/**
 * A tool source by the raw name the person knows: the app's own name, else its server, never
 * the connector plumbing. present.ts neutralizes it; null when Codex gave neither.
 */
const appName = (app: string | null | undefined, server: string | null | undefined): string | null =>
  app?.trim() || (server && server !== CONNECTOR_SERVER ? server : null)

/** The toolbar's effort as `turn/start` accepts it; anything Codex would reject inherits the thread's effort. */
export const toReasoningEffort = (effort: string | null): ReasoningEffort | null =>
  Schema.is(ClientRequest__ReasoningEffort)(effort) ? effort : null

export function toDoc(thread: Thread): DocSummary {
  return {
    id: thread.id,
    name: thread.name ?? null,
    preview: thread.preview,
    updatedAt: thread.recencyAt ?? thread.updatedAt,
    cwd: thread.cwd,
    projectId: thread.projectId ?? null,
  }
}

export function toModelOption(model: Model): ModelOption {
  return {
    id: model.model,
    label: model.displayName,
    efforts: model.supportedReasoningEfforts.map((item) => item.reasoningEffort),
    defaultEffort: model.defaultReasoningEffort ?? null,
    serviceTiers: (model.serviceTiers ?? []).map((tier) => ({ id: tier.id, name: tier.name })),
    isDefault: model.isDefault,
  }
}

export function toProject(project: Project): ProjectSummary {
  return { id: project.id, name: project.name, roots: project.roots.map((root) => ({ path: root.path })) }
}

export function toTool(server: McpServer): ToolServer {
  return {
    name: server.name,
    needsConnect:
      server.authStatus === 'notLoggedIn' ||
      server.runtimeStatus === 'authenticationRequired' ||
      server.runtimeStatus === 'failed',
  }
}

export function toAccount(account: Account): AccountSummary | null {
  if (!account) return null
  if (account.type === 'chatgpt') return { kind: 'chatgpt', label: account.email ?? ACCOUNT_LABELS.signedIn }
  if (account.type === 'apiKey') return { kind: 'apiKey', label: ACCOUNT_LABELS.apiKey }
  return { kind: 'other', label: ACCOUNT_LABELS.other }
}

// ---- thread items --------------------------------------------------------------------
// Reasoning, plans, hook prompts and subagent traffic stay off the page.

export function userBlock(id: string, content: ReadonlyArray<UserInput>): UserBlock {
  const text: string[] = []
  const images: string[] = []
  const skills: string[] = []
  for (const part of content) {
    if (part.type === 'text') text.push(part.text)
    else if (part.type === 'image' && 'url' in part) images.push(part.url)
    else if (part.type === 'localImage') images.push(part.path)
    else if (part.type === 'skill') skills.push(part.name)
  }
  return {
    kind: 'user',
    id,
    text: text.filter(Boolean).join('\n'),
    ...(images.length ? { images } : {}),
    ...(skills.length ? { skills } : {}),
  }
}

type ItemStatus = 'inProgress' | 'completed' | 'failed' | 'declined'

/** Codex's item status as a tool status; a declined step did not run, so it did not finish. */
const toolStatus = (status: ItemStatus): ToolStatus =>
  status === 'inProgress' ? 'running' : status === 'completed' ? 'completed' : 'failed'

const toolItem = (
  id: string,
  tool: ToolItem['tool'],
  status: ToolStatus,
  subject: string | null,
  output = '',
  name?: string,
): ToolItem => ({
  kind: 'tool',
  id,
  tool,
  status,
  subject,
  output,
  ...(name === undefined ? {} : { name }),
})

/**
 * Since codex-cli 0.172.0 a moderated reply says how to present it; "hide" and "block" mean
 * its text must not be shown.
 */
export function isHiddenReply(item: ThreadItem): boolean {
  if (item.type !== 'agentMessage') return false
  const mode = item.moderation?.display?.mode
  return mode === 'hide' || mode === 'block'
}

// The typing of tool items adapted from T3 Code (https://github.com/pingdotgg/t3code),
// apps/server/src/provider/CodexToolPresentation.ts (an MCP call's app over its connector
// server, `mcpToolPresentation`) at commit 5c6f2f12. Copyright (c) 2026 T3 Tools Inc. MIT
// License; see THIRD_PARTY_NOTICES.md.

/**
 * A thread item as a typed item, or null when it stays off the page. Tool items carry data
 * only: the command, the paths, the query, an app's raw name. No provider-written sentence,
 * tool error, brief or revised prompt is kept.
 */
export function itemToItem(item: ThreadItem): Item | null {
  switch (item.type) {
    case 'userMessage':
      return userBlock(item.id, item.content)
    case 'agentMessage':
      return {
        kind: 'assistant',
        id: item.id,
        text: isHiddenReply(item) ? HIDDEN_REPLY : item.text,
        phase: item.phase === 'commentary' ? 'commentary' : 'final',
      }
    case 'reasoning':
    case 'plan':
    case 'hookPrompt':
    case 'subAgentActivity':
    case 'collabAgentToolCall':
    case 'contextCompaction':
    case 'sleep':
      return null
    case 'commandExecution':
      return toolItem(item.id, 'command', toolStatus(item.status), item.command, item.aggregatedOutput?.trim() ?? '')
    case 'fileChange':
      return toolItem(
        item.id,
        'file_change',
        toolStatus(item.status),
        item.changes.map((change) => change.path).join('\n'),
      )
    case 'mcpToolCall': {
      // The app's own action name over the raw tool; the connector server never shows.
      const app = item.appContext
      return toolItem(
        item.id,
        'mcp_tool',
        toolStatus(item.status),
        appName(app?.appName, item.server),
        '',
        app?.actionName?.trim() || item.tool,
      )
    }
    // A tool Docs or Codex hosts by namespace; its names are Codex's plumbing, so it is a step.
    case 'dynamicToolCall':
    case 'functionCallOutput':
      return toolItem(item.id, 'other', item.type === 'dynamicToolCall' ? toolStatus(item.status) : 'completed', null)
    case 'webSearch':
      return toolItem(item.id, 'web_search', 'completed', item.query)
    case 'imageView':
      return toolItem(item.id, 'image', 'completed', item.path)
    case 'imageGeneration':
      // The saved file only: the revised prompt is Codex's own wording.
      return toolItem(item.id, 'image', item.savedPath ? 'completed' : 'running', item.savedPath ?? null)
    case 'enteredReviewMode':
      return toolItem(item.id, 'review', 'running', item.review)
    case 'exitedReviewMode':
      return toolItem(item.id, 'review', 'completed', item.review)
    default: {
      // Unreachable while the ThreadItem union is closed: a newer item type fails to decode, and
      // the client logs and drops that notification. Kept so a widened union still renders as a
      // step; its raw type would put Codex's own vocabulary on the page.
      const unknown: { readonly id: string; readonly type: string } = item
      return toolItem(unknown.id, 'other', 'completed', null)
    }
  }
}

export function itemsFromTurns(turns: ReadonlyArray<Turn>): Item[] {
  const items: Item[] = []
  for (const turn of turns) {
    for (const item of turn.items) {
      const mapped = itemToItem(item)
      if (mapped) items.push(mapped)
    }
  }
  return items
}

// ---- requests --------------------------------------------------------------------------
// Server requests that wait on the person, as typed request items. Each spec turns the request
// params into data and the person's reply into the method's response. Codex's reason or
// message is kept as `detail` for the log; present.ts never shows it.

export type ApprovalMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'mcpServer/elicitation/request'
  | 'item/tool/requestUserInput'
  | 'execCommandApproval'
  | 'applyPatchApproval'

type ApprovalParams<M extends ApprovalMethod> = CodexRpc.ServerRequestParamsByMethod[M]
type ApprovalResponse<M extends ApprovalMethod> = CodexRpc.ServerRequestResponsesByMethod[M]

export type ApprovalSpec<M extends ApprovalMethod> = {
  /** Legacy methods name the thread `conversationId`. */
  readonly threadId: (params: ApprovalParams<M>) => string
  readonly request: (id: string, params: ApprovalParams<M>) => RequestItem
  readonly response: (params: ApprovalParams<M>, reply: ApprovalReply) => ApprovalResponse<M>
  /** A reply Docs gives at once, without showing the request; null to ask the person. */
  readonly answerAtOnce?: (params: ApprovalParams<M>) => ApprovalResponse<M> | null
}

const request = (
  id: string,
  kind: RequestKind,
  subject: string | null,
  detail: string | null | undefined,
  extra: Partial<Pick<RequestItem, 'fields' | 'questions'>> = {},
): RequestItem => ({
  kind: 'request',
  id,
  request: kind,
  status: 'pending',
  subject,
  detail: detail ?? '',
  fields: [],
  questions: [],
  ...extra,
})

const legacyDecision = (reply: ApprovalReply) =>
  reply.accept ? ('approved' as const) : { denied: { rejection: 'skipped' } }

type ElicitationParams = ApprovalParams<'mcpServer/elicitation/request'>
type ElicitationResponse = ApprovalResponse<'mcpServer/elicitation/request'>
type Json = typeof Schema.Json.Type

// Adapted from T3 Code (https://github.com/pingdotgg/t3code),
// apps/server/src/provider/CodexMcpElicitation.ts (`describeMcpElicitation`,
// `toMcpElicitationResponse`) at commit 5c6f2f12. Copyright (c) 2026 T3 Tools Inc.
// MIT License; see THIRD_PARTY_NOTICES.md. HideGPT keeps only the one-time "accept"
// (Docs asks every time), so persistence options are never chosen, and fills the
// remaining fields from what the person typed.

const NullableString = Schema.optionalKey(Schema.NullOr(Schema.String))
const ElicitationMetadata = Schema.Struct({
  app: NullableString,
  app_name: NullableString,
  appName: NullableString,
  connector_name: NullableString,
  connectorName: NullableString,
  target: Schema.optionalKey(Schema.NullOr(Schema.Struct({ app: NullableString, name: NullableString }))),
  tool_params: Schema.optionalKey(Schema.NullOr(Schema.Struct({ app: NullableString, app_name: NullableString }))),
})
const ElicitationField = Schema.Struct({
  type: NullableString,
  title: NullableString,
  description: NullableString,
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  enumNames: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  oneOf: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ const: Schema.String, title: NullableString }))),
  ),
})
type ElicitationField = typeof ElicitationField.Type
const ElicitationForm = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  required: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
})
const decodeMetadata = Schema.decodeUnknownOption(ElicitationMetadata)
const decodeForm = Schema.decodeUnknownOption(ElicitationForm)
const decodeField = Schema.decodeUnknownOption(ElicitationField)

/** The app an MCP request is for, by the name the person knows (never the connector's), or null. */
export function elicitationAppName(params: ElicitationParams): string | null {
  const meta = Option.getOrUndefined(decodeMetadata(params._meta))
  const fromMessage = 'message' in params ? /^Allow \S+ to use (.+?)\?$/i.exec(params.message)?.[1] : undefined
  const name =
    meta?.app_name ??
    meta?.appName ??
    meta?.app ??
    meta?.target?.app ??
    meta?.target?.name ??
    meta?.tool_params?.app_name ??
    meta?.tool_params?.app ??
    fromMessage ??
    meta?.connector_name ??
    meta?.connectorName
  return appName(name, params.serverName)
}

/**
 * The form's fields, each decoded on its own so one odd entry can't hide the rest.
 * JSON Schema allows `true` or `null` subschemas; those describe no field and are skipped.
 */
function formFields(params: ElicitationParams): {
  readonly fields: ReadonlyArray<readonly [string, ElicitationField]>
  readonly required: ReadonlyArray<string>
} | null {
  if (!('requestedSchema' in params)) return null
  const form = Option.getOrUndefined(decodeForm(params.requestedSchema))
  if (!form) return null
  const fields = Object.entries(form.properties ?? {}).flatMap(([id, raw]) =>
    Option.match(decodeField(raw), { onNone: () => [], onSome: (field) => [[id, field] as const] }),
  )
  return { fields, required: form.required ?? [] }
}

/** A field's choices, from `oneOf` or `enum` + `enumNames`. */
function fieldOptions(
  field: ElicitationField,
): ReadonlyArray<{ readonly value: string; readonly label: string | null }> {
  if (field.oneOf) return field.oneOf.map((option) => ({ value: option.const, label: option.title ?? null }))
  return (field.enum ?? []).map((value, index) => ({ value, label: field.enumNames?.[index] ?? null }))
}

/** Words that make an answer outlast this one request ("for this session", "always"). */
const PERSISTS = /session|always|permanent|forever|persistent/i
const ONE_TIME_ACCEPT = /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i

/**
 * The value Docs fills in for the person, which they never see: the one-time "allow"
 * choice of an approval field, and `false` for a "remember this" checkbox.
 */
function implicitAnswer(id: string, field: ElicitationField): Json | undefined {
  const accept = fieldOptions(field).find(
    (option) => ONE_TIME_ACCEPT.test(option.value.trim()) && !PERSISTS.test(option.value),
  )
  if (accept) return accept.value
  const persistence =
    id.toLowerCase() === 'persist' ||
    [id, field.title ?? '', field.description ?? ''].some((text) => PERSISTS.test(text))
  return field.type === 'boolean' && persistence ? false : undefined
}

/**
 * A field's name, followed by its choices when it has them: "Size (Small, Large)". A choice
 * named in provider words shows as "Option 2", which the person can still type.
 */
function fieldLabel(id: string, field: ElicitationField): string {
  const name = docsSafe(field.title) ?? docsSafe(id) ?? FIELD_LABEL
  const choices = fieldOptions(field).map((option, index) => choiceLabel(option.label, option.value, index))
  return choices.length ? `${name} (${choices.join(', ')})` : name
}

/** The fields the person fills in; approval choices and persistence flags are answered for them. */
export function elicitationFields(params: ElicitationParams) {
  const visible = (formFields(params)?.fields ?? []).filter(([id, field]) => implicitAnswer(id, field) === undefined)
  return visible.map(([id, field]) => ({
    id,
    label: fieldLabel(id, field),
    ...(field.default != null && typeof field.default !== 'object' ? { initial: String(field.default) } : {}),
  }))
}

/** What the person typed, as the field's JSON type or one of its choices; undefined when it is empty or doesn't fit. */
function typedAnswer(field: ElicitationField, text: string | undefined): Json | undefined {
  const value = text?.trim()
  if (!value) return field.default ?? undefined
  const options = fieldOptions(field)
  if (options.length) {
    const lower = value.toLowerCase()
    const matches = (option: (typeof options)[number], index: number) =>
      [option.value, option.label, choiceLabel(option.label, option.value, index)].some(
        (name) => name?.toLowerCase() === lower,
      )
    return options.find(matches)?.value ?? field.default ?? undefined
  }
  if (field.type === 'boolean')
    return /^(true|yes|on|1)$/i.test(value) ? true : /^(false|no|off|0)$/i.test(value) ? false : undefined
  if (field.type === 'number' || field.type === 'integer') {
    const number = Number(value)
    return Number.isFinite(number) && (field.type === 'number' || Number.isInteger(number)) ? number : undefined
  }
  return value
}

/** The reply Codex expects: typed content, and a decline when a required field is missing. */
export function elicitationResponse(params: ElicitationParams, reply: ApprovalReply): ElicitationResponse {
  if (!reply.accept) return { action: 'cancel', content: null, _meta: null }
  const form = formFields(params)
  if (!form) return { action: 'accept', content: null, _meta: null }
  const content: Record<string, Json> = {}
  for (const [id, field] of form.fields) {
    const value = implicitAnswer(id, field) ?? typedAnswer(field, reply.answers[id])
    if (value !== undefined) content[id] = value
  }
  if (form.required.some((id) => !Object.hasOwn(content, id))) return { action: 'decline', content: null, _meta: null }
  return { action: 'accept', content, _meta: null }
}

function elicitationRequest(id: string, params: ElicitationParams): RequestItem {
  const message = params.mode === 'openai/userVerification' ? params.description || params.title : params.message
  return request(id, 'tool_access', elicitationAppName(params), message, { fields: elicitationFields(params) })
}

/** What a permissions request asks for, as data: the paths it would read or write. */
function permissionSubject(params: ApprovalParams<'item/permissions/requestApproval'>): string | null {
  const fileSystem = params.permissions.fileSystem
  const paths = [...(fileSystem?.read ?? []), ...(fileSystem?.write ?? [])]
  return paths.length ? paths.join(', ') : null
}

export const APPROVALS: { readonly [M in ApprovalMethod]: ApprovalSpec<M> } = {
  'item/commandExecution/requestApproval': {
    threadId: (params) => params.threadId,
    request: (id, params) => request(id, 'command', params.command ?? null, params.reason),
    response: (_params, reply) => ({ decision: reply.accept ? 'accept' : 'decline' }),
  },
  execCommandApproval: {
    threadId: (params) => params.conversationId,
    request: (id, params) => request(id, 'command', params.command.join(' ') || null, params.reason),
    response: (_params, reply) => ({ decision: legacyDecision(reply) }),
  },
  'item/fileChange/requestApproval': {
    threadId: (params) => params.threadId,
    request: (id, params) => request(id, 'file_change', null, params.reason),
    response: (_params, reply) => ({ decision: reply.accept ? 'accept' : 'decline' }),
  },
  applyPatchApproval: {
    threadId: (params) => params.conversationId,
    request: (id, params) => request(id, 'file_change', null, params.reason),
    response: (_params, reply) => ({ decision: legacyDecision(reply) }),
  },
  'item/permissions/requestApproval': {
    threadId: (params) => params.threadId,
    request: (id, params) => request(id, 'permissions', permissionSubject(params), params.reason),
    response: (params, reply) => ({
      permissions: reply.accept
        ? {
            ...(params.permissions.network ? { network: params.permissions.network } : {}),
            ...(params.permissions.fileSystem ? { fileSystem: params.permissions.fileSystem } : {}),
          }
        : {},
      scope: 'turn',
    }),
  },
  'mcpServer/elicitation/request': {
    threadId: (params) => params.threadId,
    request: elicitationRequest,
    response: elicitationResponse,
    // A URL request would open a site before the person agreed to anything; T3 declines it too.
    answerAtOnce: (params) => (params.mode === 'url' ? { action: 'decline', content: null, _meta: null } : null),
  },
  'item/tool/requestUserInput': {
    threadId: (params) => params.threadId,
    request: (id, params) =>
      request(id, 'user_input', null, null, {
        questions: params.questions.map((question, index) => ({
          id: question.id,
          question: docsSafe(question.question) ?? questionLabel(index),
          options: question.options?.map((option, at) => choiceLabel(option.label, option.label, at)) ?? [],
          allowText: Boolean(question.isOther) || !question.options?.length,
        })),
      }),
    response: (params, reply) => ({
      answers: Object.fromEntries(
        params.questions.map((question) => {
          const shown = reply.accept ? (reply.answers[question.id] ?? '') : ''
          // A choice shown as "Option 2" goes back under the label Codex gave it.
          const chosen = question.options?.find((option, at) => choiceLabel(option.label, option.label, at) === shown)
          const value = chosen?.label ?? shown
          return [question.id, { answers: value ? [value] : [] }]
        }),
      ),
    }),
  },
}

export const APPROVAL_METHODS = Object.keys(APPROVALS) as ReadonlyArray<ApprovalMethod>
