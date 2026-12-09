import type {
  AccountInfo,
  ModelInfo,
  PermissionResult,
  SDKAssistantMessageError,
  SDKMessage,
  SDKResultMessage,
  SDKSessionInfo,
  SessionMessage,
  SlashCommand,
  TerminalReason,
} from '@anthropic-ai/claude-agent-sdk'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import type {
  AssistantItem,
  Failure,
  FailureClass,
  Item,
  NoticeItem,
  RequestItem,
  ToolItem,
  ToolKind,
  TurnStatus,
  UserItem,
} from '../provider/events'
import { UNTITLED_DOCUMENT } from '../main/session/present'
import { failureOf } from '../provider/failure'
import type { DocSummary, ModelOption, Skill } from '../shared/model'

/**
 * Pure mapping from the Claude Agent SDK's types to the canonical contract
 * (`src/provider/events.ts`): saved transcripts and live frames to items,
 * results to turn outcomes, sessions to documents, models and slash commands to
 * the toolbar's menus. Thinking and subagent traffic never reach the page.
 */

/**
 * The fields Docs reads from a Messages API content block; transcripts and stream
 * frames share it. Fields are decoded one by one, as the old loose reads were: a
 * field of an unexpected type is left out, and the block (and its siblings) still show.
 */
type ContentBlock = {
  readonly type: string
  readonly text?: string | undefined
  readonly id?: string | undefined
  readonly name?: string | undefined
  readonly input?: Readonly<Record<string, unknown>> | undefined
  readonly tool_use_id?: string | undefined
  readonly content?: unknown
  readonly is_error?: boolean | undefined
  readonly source?:
    | {
        readonly type?: string | undefined
        readonly media_type?: string | undefined
        readonly data?: string | undefined
      }
    | undefined
}

/** Each field is checked on its own: a wrong type drops that field, not the block. */
const asString = (value: unknown) => (typeof value === 'string' ? value : undefined)
const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const asContent = (value: unknown): string | ReadonlyArray<unknown> | undefined =>
  typeof value === 'string' || Array.isArray(value) ? value : undefined

function decodeBlock(value: unknown): ContentBlock | undefined {
  const part = asRecord(value)
  const type = asString(part?.type)
  if (!part || type === undefined) return undefined
  const source = asRecord(part.source)
  return {
    type,
    text: asString(part.text),
    id: asString(part.id),
    name: asString(part.name),
    input: asRecord(part.input),
    tool_use_id: asString(part.tool_use_id),
    content: part.content,
    is_error: part.is_error === true,
    source: source && {
      type: asString(source.type),
      media_type: asString(source.media_type),
      data: asString(source.data),
    },
  }
}

/** A message's `id`, `model` and `content`, each read on its own. */
const decodeMessage = (value: unknown) => {
  const message = asRecord(value)
  return { id: asString(message?.id), model: asString(message?.model), content: asContent(message?.content) }
}

/**
 * Claude Code writes its own notices (a usage limit, "Please run /login", an API
 * error) as assistant messages from this model. They are never document text.
 */
export const SYNTHETIC_MODEL = '<synthetic>'

/** Each block of `content` that has a type; one malformed block never hides the rest. */
const blocksOf = (content: ReadonlyArray<unknown>): ContentBlock[] => content.flatMap((part) => decodeBlock(part) ?? [])

const COMMAND = /<command-name>\/?([^<]+)<\/command-name>/
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/
// Text the CLI adds to a user turn that the person never typed.
const INJECTED = /^(Base directory for this skill:|<system-reminder>|<local-command|Caveat: )/

/**
 * The session's name, when it has one: its custom title, which already holds a
 * title Claude wrote (`aiTitle`) or one set with /rename. Never `summary`: the
 * SDK fills it from the custom title, else the latest prompt, a compaction
 * summary or the first prompt, so it is often what was asked. A document
 * without a name reads "Untitled document" (Home still lists its first line,
 * from `preview`).
 */
export const sessionName = (info: SDKSessionInfo): string | null => info.customTitle || null

/** A prompt's first line: a session started in the terminal can open with a long, pasted prompt. */
const firstLine = (text: string | undefined) => text?.trim().split('\n')[0]?.trim() ?? ''

export function toDoc(info: SDKSessionInfo): DocSummary {
  return {
    id: info.sessionId,
    name: sessionName(info),
    preview: firstLine(info.firstPrompt) || firstLine(info.summary) || UNTITLED_DOCUMENT,
    updatedAt: Math.floor(info.lastModified / 1000),
    cwd: info.cwd ?? '',
    projectId: null,
  }
}

export const sessionTitle = (info: SDKSessionInfo | undefined) => (info && sessionName(info)) || UNTITLED_DOCUMENT

export function toModels(models: ReadonlyArray<ModelInfo>): ModelOption[] {
  return models.map((model) => {
    const efforts = model.supportsEffort === false ? [] : [...(model.supportedEffortLevels ?? [])]
    return {
      id: model.value,
      label: model.displayName || model.value,
      efforts,
      defaultEffort: efforts.includes('high') ? 'high' : (efforts[0] ?? null),
      serviceTiers: [],
      isDefault: model.value === 'default',
    }
  })
}

/** User-defined skills and commands; Claude Code's own built-ins stay out of the menu. */
export function toSkills(commands: ReadonlyArray<SlashCommand>): Skill[] {
  return commands
    .filter((command) => !command.builtin)
    .map((command) => ({ name: command.name, description: command.description, path: '' }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Whether Claude Code has a usable login. Startup alone proves nothing; only
 * `tokenSource: "none"` with no key or account disproves it.
 * Adapted from T3 Code (apps/server/src/provider/ClaudeProvider.ts) at commit 8a14762c.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export function isSignedIn(account: AccountInfo | undefined): boolean {
  if (!account) return false
  if (account.apiProvider !== undefined && account.apiProvider !== 'firstParty') return true
  if (account.tokenSource !== undefined && account.tokenSource !== 'none') return true
  const hasKey = Boolean(account.apiKeySource) && account.apiKeySource !== 'none'
  return hasKey || Boolean(account.email) || Boolean(account.subscriptionType)
}

function partsOf(message: unknown): ContentBlock[] {
  const content = decodeMessage(message).content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return content ? blocksOf(content) : []
}

// The input field that best shows what a tool will touch, first match wins. A Task's
// short `description` comes before its `prompt`, which is the whole subagent brief.
const PREVIEW_KEYS = [
  'command',
  'file_path',
  'notebook_path',
  'path',
  'url',
  'query',
  'pattern',
  'description',
  'prompt',
] as const
/** A card shows a glimpse of the input, not all of it. */
const PREVIEW_MAX = 200

const clip = (text: string) => (text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : text)

const firstString = (input: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  keys.map((key) => input[key]).find((value): value is string => typeof value === 'string')

/**
 * Claude Code's tools by kind; `null` draws no callout (bookkeeping tools, and the
 * question and plan tools, whose card already shows them).
 * Adapted from T3 Code (apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts,
 * CLAUDE_KNOWN_TOOL_CLASSIFICATIONS) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
const TOOL_KINDS = new Map<string, ToolKind | null>([
  ['bash', 'command'],
  ['edit', 'file_change'],
  ['multiedit', 'file_change'],
  ['write', 'file_change'],
  ['notebookedit', 'file_change'],
  ['read', 'file_read'],
  ['glob', 'file_search'],
  ['grep', 'file_search'],
  ['ls', 'file_search'],
  ['websearch', 'web_search'],
  ['webfetch', 'web_fetch'],
  ['agent', 'subagent'],
  ['task', 'subagent'],
  ['todowrite', null],
  ['taskstop', null],
  ['toolsearch', null],
  ['sendmessage', null],
  ['monitor', null],
  ['askuserquestion', null],
  ['exitplanmode', null],
])

/** The kind of step a tool call is, or null when it draws no callout. */
function toolKind(name: string): ToolKind | null {
  if (name.startsWith('mcp__')) return 'mcp_tool'
  const kind = TOOL_KINDS.get(name.toLowerCase().replace(/[\s_-]/g, ''))
  return kind === undefined ? 'other' : kind
}

/** What the step touched: one input field, never the input as JSON, and never a subagent's brief. */
function toolBody(kind: ToolKind, input: Record<string, unknown> | undefined): string {
  if (!input) return ''
  const value = firstString(input, kind === 'subagent' ? ['description'] : PREVIEW_KEYS)
  if (value === undefined) return ''
  return kind === 'subagent' || kind === 'mcp_tool' || kind === 'other' ? clip(value) : value
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return blocksOf(content)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
}

/** The connected app and tool of Claude's `mcp__server__tool` name, raw: `present.ts` shows only their neutral parts. */
function appAndTool(name: string): { readonly app: string; readonly tool: string } {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return { app: match?.[1] ?? '', tool: match?.[2] ?? '' }
}

/**
 * A running tool's row, or null for a tool the page does not show. A connected
 * app's call keeps its app and tool names as `subject` and `name`, and the
 * glimpse of its input as the start of its output.
 */
function toolItem(part: ContentBlock): ToolItem | null {
  const name = part.name ?? ''
  const kind = toolKind(name)
  if (!kind) return null
  const body = toolBody(kind, part.input)
  const row = { kind: 'tool', id: part.id ?? '', tool: kind, status: 'running' } as const
  if (kind !== 'mcp_tool') return { ...row, subject: body || null, output: '' }
  const { app, tool } = appAndTool(name)
  return { ...row, subject: app, name: tool, output: body }
}

/**
 * The row once its tool finished, with what it printed. A subtask's output is
 * its whole report (with Claude Code's own continuation notes), so it keeps
 * only its description. A failed tool never shows its error text.
 */
function finishedTool(item: ToolItem, result: ContentBlock): ToolItem {
  if (result.is_error) return { ...item, status: 'failed' }
  const printed = item.tool === 'subagent' ? '' : resultText(result.content).trim().slice(0, 2000)
  const output = item.output && printed ? `${item.output}\n${printed}` : item.output || printed
  return { ...item, status: 'completed', output }
}

/** A person's turn: typed text, pasted images, and any skill invoked with /name. */
function userTurn(id: string, parts: ReadonlyArray<ContentBlock>): UserItem | null {
  const text: string[] = []
  const images: string[] = []
  const skills: string[] = []
  for (const part of parts) {
    if (part.type === 'image' && part.source?.type === 'base64') {
      images.push(`data:${part.source.media_type};base64,${part.source.data}`)
    }
    if (part.type !== 'text' || !part.text || INJECTED.test(part.text)) continue
    const command = COMMAND.exec(part.text)?.[1]
    if (command) {
      skills.push(command.trim())
      text.push(COMMAND_ARGS.exec(part.text)?.[1]?.trim() ?? '')
    } else if (!part.text.includes('<command-message>')) {
      text.push(part.text)
    }
  }
  const joined = text.filter(Boolean).join('\n')
  if (!joined && !images.length && !skills.length) return null
  return { kind: 'user', id, text: joined, ...(images.length ? { images } : {}), ...(skills.length ? { skills } : {}) }
}

const answer = (id: string, text: string): AssistantItem => ({ kind: 'assistant', id, text, phase: 'final' })

/** Rebuilds a document from a saved transcript. */
export function itemsFromSessionMessages(messages: ReadonlyArray<SessionMessage>): Item[] {
  const items: Item[] = []
  const index = new Map<string, number>()
  const tools = new Map<string, ToolItem>()
  const put = (item: Item) => {
    const at = index.get(item.id)
    if (at === undefined) {
      index.set(item.id, items.length)
      items.push(item)
    } else items[at] = item
  }
  for (const message of messages) {
    if (message.parent_tool_use_id) continue
    const parts = partsOf(message.message)
    if (message.type === 'user') {
      for (const part of parts) {
        const tool = part.type === 'tool_result' && part.tool_use_id ? tools.get(part.tool_use_id) : undefined
        if (tool) put(finishedTool(tool, part))
      }
      const turn = userTurn(message.uuid, parts)
      if (turn) put(turn)
      continue
    }
    if (message.type !== 'assistant') continue
    const decoded = decodeMessage(message.message)
    if (decoded.model === SYNTHETIC_MODEL) continue
    const id = decoded.id ?? message.uuid
    for (const part of parts) {
      const tool = part.type === 'tool_use' && part.id ? toolItem(part) : null
      if (tool) {
        tools.set(tool.id, tool)
        put(tool)
      }
      if (part.type === 'text' && part.text) {
        const at = index.get(id)
        const current = at === undefined ? undefined : items[at]
        put(current?.kind === 'assistant' ? answer(id, `${current.text}\n\n${part.text}`) : answer(id, part.text))
      }
    }
  }
  return items
}

/** Live-stream bookkeeping for one Claude Code process. */
export type StreamState = {
  /** The assistant message the next text delta belongs to. */
  messageId: string | null
  /** Messages whose text arrived as deltas, so the final frame is not drawn twice. */
  readonly streamed: Set<string>
  readonly texts: Map<string, string>
  readonly tools: Map<string, ToolItem>
  /** The error of the turn's last Claude Code notice, which classes the turn's failure. */
  notice: SDKAssistantMessageError | null
  /** When the usage limit Claude Code reported hitting this turn resets, epoch ms. */
  resetAt: number | null
  /** Usage limits already warned about, so each warns once per process. */
  readonly warned: Set<string>
}

export const emptyStreamState = (): StreamState => ({
  messageId: null,
  streamed: new Set(),
  texts: new Map(),
  tools: new Map(),
  notice: null,
  resetAt: null,
  warned: new Set(),
})

/** What one SDK frame changes: an item, streamed text, or a background task starting or ending. */
export type Emission =
  | { readonly type: 'item'; readonly item: Item }
  | { readonly type: 'delta'; readonly itemId: string; readonly delta: string; readonly create: AssistantItem }
  | { readonly type: 'task'; readonly taskId: string; readonly running: boolean }

const notice = (id: string, kind: NoticeItem['notice']): Emission => ({
  type: 'item',
  // Claude Code's own words (a retry's error, a limit's type) never show: the notice says it in Docs' words.
  item: { kind: 'notice', id: `notice-${id}`, notice: kind, detail: null },
})

/**
 * Folds one live SDK frame (any but `result`, which ends a turn) into changes. Subagent
 * traffic and Claude Code's own notices never reach the page. Retry, compaction and usage
 * warnings follow T3 Code (apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts,
 * `api_retry`, `compact_boundary` and `rate_limit_event`) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export function readMessage(state: StreamState, message: SDKMessage): Emission[] {
  if ('parent_tool_use_id' in message && message.parent_tool_use_id) return []
  switch (message.type) {
    case 'stream_event': {
      const event = message.event
      // A Claude Code notice never streams onto the page; its final frame classes the turn.
      if (event.type === 'message_start')
        state.messageId = event.message.model === SYNTHETIC_MODEL ? null : event.message.id
      const id = state.messageId
      if (!id) return []
      if (event.type === 'content_block_start' && event.content_block.type === 'text' && state.texts.get(id)) {
        return [append(state, id, '\n\n')]
      }
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text) {
        state.streamed.add(id)
        return [append(state, id, event.delta.text)]
      }
      return []
    }
    case 'assistant': {
      const id = message.message.id
      if (message.message.model === SYNTHETIC_MODEL) {
        // Kept as data for the result, never drawn.
        state.notice = message.error ?? state.notice
        return []
      }
      const out: Emission[] = []
      for (const part of partsOf(message.message)) {
        const tool = part.type === 'tool_use' && part.id ? toolItem(part) : null
        if (tool) {
          state.tools.set(tool.id, tool)
          out.push({ type: 'item', item: tool })
        }
        // With partial messages on, the deltas already drew this text.
        if (part.type === 'text' && part.text && !state.streamed.has(id)) {
          const previous = state.texts.get(id)
          const text = previous ? `${previous}\n\n${part.text}` : part.text
          state.texts.set(id, text)
          out.push({ type: 'item', item: answer(id, text) })
        }
      }
      return out
    }
    case 'user': {
      const out: Emission[] = []
      for (const part of partsOf(message.message)) {
        const tool = part.type === 'tool_result' && part.tool_use_id ? state.tools.get(part.tool_use_id) : undefined
        if (!tool) continue
        state.tools.delete(tool.id)
        out.push({ type: 'item', item: finishedTool(tool, part) })
      }
      return out
    }
    case 'rate_limit_event': {
      const info = message.rate_limit_info
      if (info.status === 'rejected') {
        // `resetsAt` is in seconds.
        if (typeof info.resetsAt === 'number') state.resetAt = info.resetsAt * 1000
        return []
      }
      const limit = info.rateLimitType ?? 'usage'
      if (info.status !== 'allowed_warning' || state.warned.has(limit)) return []
      state.warned.add(limit)
      return [notice(message.uuid, 'warning')]
    }
    case 'system':
      switch (message.subtype) {
        case 'api_retry':
          return [notice(message.uuid, 'retrying')]
        case 'compact_boundary':
          return [notice(message.uuid, 'compacted')]
        case 'task_started':
          return [{ type: 'task', taskId: message.task_id, running: true }]
        case 'task_notification':
          return [{ type: 'task', taskId: message.task_id, running: false }]
        default:
          return []
      }
    default:
      return []
  }
}

function append(state: StreamState, id: string, delta: string): Emission {
  state.texts.set(id, (state.texts.get(id) ?? '') + delta)
  return { type: 'delta', itemId: id, delta, create: answer(id, '') }
}

// Turn status, failure class and foreign results are adapted from T3 Code
// (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts
// (`terminalStatusFromResult`, `terminalResultError`, `isClaudeResultForOtherTurn`,
// `isClaudeEmptyTaskNotificationSuccess`) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.

const AUTH_ERRORS = new Set<SDKAssistantMessageError>([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'cloud_credential_error',
])
const PROVIDER_ERRORS = new Set<SDKAssistantMessageError>(['overloaded', 'server_error'])
const VALIDATION_ERRORS = new Set<SDKAssistantMessageError>(['invalid_request', 'model_not_found', 'max_output_tokens'])
/** Terminal reasons that fail a turn even when Claude Code calls its result a success. */
const FAILING_REASONS = new Set<TerminalReason>([
  'api_error',
  'malformed_tool_use_exhausted',
  'budget_exhausted',
  'structured_output_retry_exhausted',
  'tool_deferred_unavailable',
  'turn_setup_failed',
  'blocking_limit',
  'rapid_refill_breaker',
  'prompt_too_long',
  'image_error',
  'model_error',
])

/** The error text without Claude Code's internal telemetry lines. */
const withoutDiagnostics = (texts: ReadonlyArray<string>) =>
  texts
    .flatMap((text) => text.split('\n'))
    .filter((line) => !line.startsWith('[ede_diagnostic]'))
    .join('\n')
    .trim()

const apiStatus = (message: SDKResultMessage) =>
  message.subtype === 'success' ? (message.api_error_status ?? undefined) : undefined

/** How the turn ended. The SDK reports aborts as errors or as `success`, and API failures as `success` too. */
function terminalStatus(message: SDKResultMessage): TurnStatus {
  if (message.terminal_reason === 'aborted_tools' || message.terminal_reason === 'aborted_streaming') {
    return 'interrupted'
  }
  if (message.subtype === 'success') {
    const status = apiStatus(message)
    const failing = message.terminal_reason !== undefined && FAILING_REASONS.has(message.terminal_reason)
    return message.is_error || status === 429 || status === 529 || failing ? 'failed' : 'completed'
  }
  return /interrupt|cancel/i.test(withoutDiagnostics(message.errors)) ? 'interrupted' : 'failed'
}

/** The failure class from the turn's notice, the API status and the terminal reason (PAR-B item 5). */
function classOf(message: SDKResultMessage, state: StreamState): FailureClass {
  const { notice } = state
  const status = apiStatus(message)
  const reason = message.terminal_reason
  // `blocking_limit` is a usage limit only with rate-limit evidence; otherwise the context is full.
  const limited = notice === 'rate_limit' || state.resetAt !== null
  // A sign-in failure wins over rate-limit evidence: signing in again is what helps (T3-C:10809-10812).
  if ((notice && AUTH_ERRORS.has(notice)) || status === 401 || status === 403) return 'auth'
  if (limited || status === 429 || message.subtype === 'error_max_budget_usd') return 'usage_limit'
  if ((notice && PROVIDER_ERRORS.has(notice)) || (status !== undefined && status >= 500)) return 'provider_error'
  if (reason === 'api_error' || reason === 'model_error') return 'provider_error'
  if (notice && VALIDATION_ERRORS.has(notice)) return 'validation_error'
  if (reason === 'prompt_too_long' || reason === 'image_error' || reason === 'blocking_limit') return 'validation_error'
  return 'unknown'
}

/** How a `result` ends its turn. The provider's text is only the failure's `detail`, for the log. */
export type ResultOutcome = { readonly status: TurnStatus; readonly failure: Failure | null }

/** Ends the turn's bookkeeping and says how the turn ended. */
export function resultOutcome(state: StreamState, message: SDKResultMessage): ResultOutcome {
  const status = terminalStatus(message)
  let failure: Failure | null = null
  if (status === 'failed') {
    const text =
      message.subtype === 'success' ? withoutDiagnostics([message.result]) : withoutDiagnostics(message.errors)
    const failureClass = classOf(message, state)
    failure = {
      ...failureOf(failureClass, text || message.subtype),
      resetAt: failureClass === 'usage_limit' ? state.resetAt : null,
    }
  }
  state.messageId = null
  state.streamed.clear()
  state.texts.clear()
  state.notice = null
  state.resetAt = null
  return { status, failure }
}

/** The prompt uuids a frame says it answers. */
function echoedPrompts(message: SDKResultMessage): ReadonlyArray<string> {
  const record = message as { readonly user_message_uuids?: unknown; readonly user_message_uuid?: unknown }
  if (Array.isArray(record.user_message_uuids)) {
    return record.user_message_uuids.filter((uuid): uuid is string => typeof uuid === 'string')
  }
  return typeof record.user_message_uuid === 'string' ? [record.user_message_uuid] : []
}

/**
 * A `result` that ends no turn of the person's: one that names prompts other than the open
 * turn's, or a background task's bookkeeping (a task-notification origin with no turns run).
 * `prompt` is the open turn's prompt uuid, or null for a turn Claude Code started itself.
 */
export function isForeignResult(message: SDKResultMessage, prompt: string | null): boolean {
  const echoed = echoedPrompts(message)
  if (echoed.length > 0 && prompt !== null) return !echoed.includes(prompt)
  return (
    message.origin?.kind === 'task-notification' &&
    message.subtype === 'success' &&
    !message.is_error &&
    message.num_turns === 0 &&
    message.result.length === 0 &&
    terminalStatus(message) === 'completed'
  )
}

export const requestId = (toolUseId: string) => `approval-${toolUseId}`

/**
 * A tool Claude wants to run, as a request asking by the tool's kind (never its
 * name, or the SDK's `title`, `displayName` and `description`, which can name
 * the vendor or another product). Its subject is the same one field a row shows,
 * so a subtask's card shows its description, never its brief. The plan tool asks
 * about the whole plan, since that is what the person approves.
 */
export function permissionRequest(id: string, tool: string, input: Record<string, unknown>): RequestItem {
  const card = { kind: 'request', id, status: 'pending', detail: '', fields: [], questions: [] } as const
  if (tool === 'ExitPlanMode') {
    return { ...card, request: 'plan', subject: typeof input.plan === 'string' ? input.plan : null }
  }
  const kind = toolKind(tool) ?? 'other'
  const app = kind === 'mcp_tool' ? appAndTool(tool).app : ''
  return {
    ...card,
    request: 'tool_access',
    tool: kind,
    ...(app ? { app } : {}),
    subject: clip(toolBody(kind, input)) || null,
  }
}

export type AskedQuestion = {
  readonly question: string
  readonly header: string
  readonly options: ReadonlyArray<{ readonly label: string }>
}

const AskedItem = Schema.Struct({
  question: Schema.String,
  header: Schema.optionalKey(Schema.Unknown),
  options: Schema.optionalKey(Schema.Unknown),
})
const decodeAskedItem = Schema.decodeUnknownOption(AskedItem)
const decodeOption = Schema.decodeUnknownOption(Schema.Struct({ label: Schema.String }))

/** The questions of an `AskUserQuestion` call, or null when its input is not that shape. */
export function askedQuestions(input: Record<string, unknown>): AskedQuestion[] | null {
  const questions = input.questions
  if (!Array.isArray(questions)) return null
  return questions.flatMap((item: unknown) =>
    Option.toArray(decodeAskedItem(item)).map((value) => ({
      question: value.question,
      header: typeof value.header === 'string' ? value.header : '',
      options: Array.isArray(value.options)
        ? value.options.flatMap((option: unknown) =>
            Option.toArray(decodeOption(option)).map(({ label }) => ({ label })),
          )
        : [],
    })),
  )
}

export const questionId = (index: number) => `q${index}`

/** An `AskUserQuestion` call as a request; Claude adds its own "Other" choice, so free text is always allowed. */
export function questionRequest(id: string, questions: ReadonlyArray<AskedQuestion>): RequestItem {
  return {
    kind: 'request',
    id,
    request: 'user_input',
    status: 'pending',
    subject: null,
    detail: '',
    fields: [],
    questions: questions.map((item, index) => ({
      id: questionId(index),
      question: item.question || item.header,
      options: item.options.map((option) => option.label),
      allowText: true,
    })),
  }
}

/** `AskUserQuestion` takes answers keyed by the question text. */
export function questionAnswers(
  input: Record<string, unknown>,
  questions: ReadonlyArray<AskedQuestion>,
  answers: Readonly<Record<string, string>>,
): PermissionResult {
  const byQuestion = Object.fromEntries(
    questions.flatMap((item, index) => {
      const answer = answers[questionId(index)]?.trim()
      return answer ? [[item.question, answer]] : []
    }),
  )
  return { behavior: 'allow', updatedInput: { ...input, answers: byQuestion } }
}
