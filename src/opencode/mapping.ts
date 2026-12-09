import { dirname } from 'node:path'

import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import type {
  Agent,
  FilePartInput,
  GlobalSession,
  Message,
  Part,
  PermissionRequest,
  Project,
  Provider,
  QuestionRequest,
  TextPartInput,
  ToolPart,
} from '@opencode-ai/sdk/v2/client'

import { UNTITLED_DOCUMENT } from '../main/session/present'
import type {
  Failure,
  FailureClass,
  Item,
  RequestItem,
  RequestKind,
  ToolItem,
  ToolKind,
  UserItem,
} from '../provider/events'
import { failureOf } from '../provider/failure'
import { type Image, permissionBlockId, questionId } from '../provider/media'
import type { DocSummary, ModelOption, ModeOption, ProjectSummary } from '../shared/model'

/**
 * Pure mapping from OpenCode's SDK types to the canonical contract
 * (`src/provider/events.ts`): messages to items, sessions to documents,
 * providers to models, pending requests to request items. Items carry data
 * only (a command, a path, an app's raw name); `present.ts` words them.
 */

export type MessageWithParts = { readonly info: Message; readonly parts: ReadonlyArray<Part> }

/** `providerID/modelID`, the id the toolbar shows and sends back. */
export const modelKey = (providerID: string, modelID: string) => `${providerID}/${modelID}`

export function splitModelKey(id: string): { providerID: string; modelID: string } | null {
  const slash = id.indexOf('/')
  if (slash <= 0 || slash === id.length - 1) return null
  return { providerID: id.slice(0, slash), modelID: id.slice(slash + 1) }
}

export function toModels(
  providers: ReadonlyArray<Provider>,
  defaults: Readonly<Record<string, string>>,
): ModelOption[] {
  const models: ModelOption[] = []
  for (const provider of providers) {
    for (const [id, model] of Object.entries(provider.models)) {
      models.push({
        id: modelKey(provider.id, id),
        label: model.name || id,
        efforts: [],
        defaultEffort: null,
        serviceTiers: [],
        isDefault: false,
      })
    }
  }
  const preferred = Object.entries(defaults)
    .map(([provider, model]) => modelKey(provider, model))
    .find((key) => models.some((model) => model.id === key))
  return models.map((model) => (model.id === preferred ? { ...model, isDefault: true } : model))
}

/** Primary agents the person can pick; subagents and the read-only planner stay hidden. */
export function toModes(agents: ReadonlyArray<Agent>): ModeOption[] {
  return agents
    .filter((agent) => agent.mode !== 'subagent' && agent.name.toLowerCase() !== 'plan')
    .map((agent) => ({ id: agent.name, label: agent.name }))
}

export const defaultMode = (modes: ReadonlyArray<ModeOption>): string | null =>
  modes.find((mode) => mode.id === 'build')?.id ?? modes[0]?.id ?? null

/**
 * Projects carry no display name of their own, only a hash id and a worktree
 * path, so folders are named after their directory. The `global` project
 * (worktree `/`) is skipped so its sessions list as loose documents.
 */
export function toProjects(projects: ReadonlyArray<Project>): ProjectSummary[] {
  return projects.flatMap((project) => {
    const folder = project.worktree.replace(/\/+$/, '').split('/').pop()
    if (project.id === 'global' || !folder) return []
    return [{ id: project.id, name: project.name || folder, roots: [{ path: project.worktree }] }]
  })
}

export function toDoc(session: GlobalSession): DocSummary {
  const updated = session.time.updated || session.time.created
  const title = namedTitle(session.title)
  return {
    id: session.id,
    name: title,
    preview: title ?? UNTITLED_DOCUMENT,
    updatedAt: Math.floor(updated / 1000),
    cwd: session.directory,
    projectId: session.projectID === 'global' ? null : session.projectID || null,
  }
}

const visibleText = (part: Part): part is Extract<Part, { type: 'text' }> =>
  part.type === 'text' && !part.synthetic && !part.ignored

export function messageText(parts: ReadonlyArray<Part>, separator: string): string {
  return parts
    .filter(visibleText)
    .map((part) => part.text)
    .filter(Boolean)
    .join(separator)
}

/** Agent text is its visible text parts joined like paragraphs; reasoning never shows. */
export const joinAgentText = (texts: Iterable<string>) => [...texts].filter(Boolean).join('\n\n')

const SKILL_TAG = /^<skill_content name="([^"]+)">/

export function userItem(id: string, parts: ReadonlyArray<Part>): UserItem | null {
  const images: string[] = []
  const skills: string[] = []
  for (const part of parts) {
    if (part.type === 'file' && part.mime.startsWith('image/')) images.push(part.url)
    const skill = part.type === 'text' && part.synthetic ? SKILL_TAG.exec(part.text)?.[1] : undefined
    if (skill) skills.push(skill)
  }
  const text = messageText(parts, '\n')
  if (!text && !images.length && !skills.length) return null
  return { kind: 'user', id, text, ...(images.length ? { images } : {}), ...(skills.length ? { skills } : {}) }
}

/**
 * OpenCode's built-in tools by kind; null draws no callout (the question tool, whose
 * card shows it, and the to-do list). Kinds follow T3 Code
 * (packages/provider-opencode/src/server/toolItems.ts, openCodeToolProjectionKind) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
const BUILT_IN_TOOLS = new Map<string, ToolKind | null>([
  ['bash', 'command'],
  ['edit', 'file_change'],
  ['write', 'file_change'],
  ['patch', 'file_change'],
  ['apply_patch', 'file_change'],
  ['multiedit', 'file_change'],
  ['read', 'file_read'],
  ['glob', 'file_search'],
  ['grep', 'file_search'],
  ['list', 'file_search'],
  ['lsp', 'file_search'],
  ['webfetch', 'web_fetch'],
  ['websearch', 'web_search'],
  ['codesearch', 'web_search'],
  ['task', 'subagent'],
  ['question', null],
  ['todowrite', null],
  ['todoread', null],
])

/**
 * The kind of step a tool part is, or null when it draws no callout. OpenCode names a
 * connected app's tool `{server}_{tool}` (`notion_search`), so any other name with an
 * underscore is one.
 */
function toolKind(name: string): ToolKind | null {
  const normalized = name.toLowerCase()
  const builtIn = BUILT_IN_TOOLS.get(normalized)
  if (builtIn !== undefined) return builtIn
  return normalized.startsWith('mcp__') || normalized.includes('_') ? 'mcp_tool' : 'other'
}

/**
 * A `read` result without OpenCode's `<path>…<type>…<content>` envelope.
 * Adapted from T3 Code (packages/provider-opencode/src/server/toolItems.ts, nativeReadOutput) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
function readOutput(output: string): string {
  const header = /^<path>[^\r\n]+<\/path>\r?\n<type>(directory|file)<\/type>\r?\n/.exec(output)
  if (header === null) return output
  const body = output.slice(header[0].length)
  // File lines are numbered; only a closing tag on its own line ends the envelope.
  const envelope =
    header[1] === 'directory'
      ? /^<entries>\r?\n([\s\S]*?)\r?\n<\/entries>(?=\r?\n|$)/.exec(body)
      : /^<content>(?:\r?\n)?([\s\S]*?)\r?\n<\/content>(?=\r?\n|$)/.exec(body)
  // OpenCode can append instructions after the envelope; keep that suffix verbatim.
  return envelope === null ? output : envelope[1] + body.slice(envelope[0].length)
}

/** A subtask's description, cut short like a Claude card's preview. */
const clip = (text: string) => (text.length > 200 ? `${text.slice(0, 199).trimEnd()}…` : text)

/** How much of a step's output the page keeps. */
const MAX_OUTPUT = 2_000

/** The first non-empty string among `keys` of a tool's input. */
function inputString(input: Readonly<Record<string, unknown>>, ...keys: ReadonlyArray<string>): string | null {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

/**
 * OpenCode's shell tool reports a command that exits non-zero as completed; its exit code says it failed.
 * Adapted from T3 Code (packages/provider-opencode/src/server/toolItems.ts, openCodeCommandFailed) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
function commandFailed(metadata: Readonly<Record<string, unknown>>): boolean {
  const exit = metadata['exit'] ?? metadata['exitCode']
  return typeof exit === 'number' && Number.isFinite(exit) && exit !== 0
}

/**
 * A tool part as a typed tool item, or null for a tool the page does not show. The item
 * carries data only: the command, a subtask's short description, a connected app's raw
 * names, what it printed. A pending or running step has no output yet, and a failed one
 * never keeps the tool's own error text.
 * Adapted from T3 Code (packages/provider-opencode/src/server/toolItems.ts, openCodeToolTurnItem) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export function toolItem(part: ToolPart): ToolItem | null {
  const kind = toolKind(part.tool)
  if (!kind) return null
  const state = part.state
  const failed =
    state.status === 'error' || (state.status === 'completed' && kind === 'command' && commandFailed(state.metadata))
  const status = failed ? 'failed' : state.status === 'completed' ? 'completed' : 'running'
  const item = (subject: string | null, output = '', name?: string): ToolItem => ({
    kind: 'tool',
    id: part.id,
    tool: kind,
    status,
    subject,
    output: output.slice(0, MAX_OUTPUT),
    ...(name === undefined ? {} : { name }),
  })
  const output = state.status === 'completed' ? state.output : ''
  switch (kind) {
    // A subtask shows its short description, never its brief or its report (which carries
    // OpenCode's `<task_metadata>` session id), as on Claude.
    case 'subagent': {
      const description = inputString(state.input, 'description')
      return item(description === null ? null : clip(description))
    }
    case 'mcp_tool': {
      const { app, tool } = appAndTool(part.tool)
      return item(app, '', tool)
    }
    case 'command':
      return item(inputString(state.input, 'command', 'cmd'), output)
    case 'file_read':
      return item(null, readOutput(output))
    default:
      return item(null, output)
  }
}

/** A connected app's tool name, `{server}_{tool}` (or `mcp__server__tool`), as its raw app and tool. */
function appAndTool(name: string): { readonly app: string; readonly tool: string } {
  const match = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^([^_]+)_(.+)$/.exec(name)
  return { app: match?.[1] ?? name, tool: match?.[2] ?? '' }
}

/** A session's messages as items: user messages, the visible answer text, then each shown step. */
export function itemsFromMessages(messages: ReadonlyArray<MessageWithParts>): Item[] {
  const items: Item[] = []
  for (const message of messages) {
    if (message.info.role === 'user') {
      const item = userItem(message.info.id, message.parts)
      if (item) items.push(item)
      continue
    }
    const text = messageText(message.parts, '\n\n')
    if (text) items.push({ kind: 'assistant', id: message.info.id, text, phase: 'final' })
    for (const part of message.parts) {
      const tool = part.type === 'tool' ? toolItem(part) : null
      if (tool) items.push(tool)
    }
  }
  return items
}

/**
 * OpenCode titles every new session `New session - <ISO time>` (or `Child session - …`) until its
 * title step renames it. The same pattern OpenCode itself uses to detect the default.
 */
const DEFAULT_TITLE = /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** The title OpenCode gave the session, or null while it still has none (empty or the default). */
export const namedTitle = (title: string | undefined): string | null => {
  const trimmed = title?.trim()
  return trimmed && !DEFAULT_TITLE.test(trimmed) ? trimmed : null
}

/** The session's title; never its first message, which reads as what was asked. */
export const sessionTitle = (title: string | undefined): string => namedTitle(title) ?? UNTITLED_DOCUMENT

/**
 * The kind of request an OpenCode permission is, so its card reads like any other
 * provider's: a command quotes itself, an edit says it changes files, a read or a
 * web lookup asks for access to what it names, and anything else asks to go on.
 * Never the permission's own name. Adapted from T3 Code
 * (packages/provider-opencode/src/server/adapter.ts, openCodePermissionRequestKind) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
function permissionKind(permission: string): RequestKind {
  const normalized = permission.toLowerCase()
  if (normalized === 'bash') return 'command'
  if (['edit', 'write', 'patch', 'apply_patch', 'multiedit'].includes(normalized)) return 'file_change'
  if (
    ['read', 'glob', 'grep', 'list', 'lsp', 'external_directory', 'webfetch', 'websearch', 'codesearch'].includes(
      normalized,
    )
  )
    return 'permissions'
  return 'tool_access'
}

/**
 * A permission the server asks for, as a request item. Its subject is what it would
 * touch (the command, the paths, the address), as data; the permission's name is kept
 * only in `detail`, for the log.
 */
export function permissionRequest(request: PermissionRequest): RequestItem {
  const kind = permissionKind(request.permission)
  const subject = request.patterns.join(', ')
  return {
    kind: 'request',
    id: permissionBlockId(request.id),
    request: kind,
    status: 'pending',
    subject: kind === 'tool_access' || !subject ? null : subject,
    detail: request.permission,
    fields: [],
    questions: [],
  }
}

/** A question the server asks, as a request item; the card asks each question in its own words. */
export function questionRequest(request: QuestionRequest): RequestItem {
  return {
    kind: 'request',
    id: permissionBlockId(request.id),
    request: 'user_input',
    status: 'pending',
    subject: null,
    detail: '',
    fields: [],
    questions: request.questions.map((question, index) => ({
      id: questionId(index),
      question: question.question || question.header,
      options: question.options.map((option) => option.label),
      allowText: question.options.length === 0 || question.custom !== false,
    })),
  }
}

/**
 * A hidden prompt part carrying a skill's instructions, mirroring how Codex
 * injects skills. Synthetic parts never render, but the name is read back so
 * the page can still show which skill a question used.
 */
export function skillPart(skill: { name: string; location: string; content: string }): TextPartInput {
  const base = skill.location.startsWith('/') ? `Base directory for this skill: ${dirname(skill.location)}\n\n` : ''
  return {
    type: 'text',
    synthetic: true,
    text: `<skill_content name="${skill.name}">\nThe user attached the "${skill.name}" skill to this message. Follow it.\n\n${base}${skill.content}\n</skill_content>`,
  }
}

/** An attached image inlined as a data URL, so the server needs no file access. */
export function imagePart(image: Image): FilePartInput {
  return {
    type: 'file',
    mime: image.mime,
    filename: image.name,
    url: `data:${image.mime};base64,${Buffer.from(image.data).toString('base64')}`,
  }
}

/** The fields of an OpenCode session error's `data` that Docs reads. */
const ProviderErrorData = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  statusCode: Schema.optionalKey(Schema.Number),
  isRetryable: Schema.optionalKey(Schema.Boolean),
  responseBody: Schema.optionalKey(Schema.String),
})
const decodeProviderErrorData = Schema.decodeUnknownOption(ProviderErrorData)

type ProviderErrorPayload = { readonly name: string; readonly data?: unknown } | undefined

const errorData = (error: ProviderErrorPayload) =>
  Option.getOrElse(decodeProviderErrorData(error?.data), (): typeof ProviderErrorData.Type => ({}))

/**
 * The model provider's error as one line, for the log only: it can name the vendor
 * and carry URLs (OpenCode stores `<none>` when it could not read the provider's body).
 * Adapted from T3 Code (packages/provider-opencode/src/server/providerErrorMessage.ts) at commit 8a14762c.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
function readableProviderError(error: ProviderErrorPayload): string {
  if (!error) return 'No error was given.'
  const data = errorData(error)
  const message = data.message?.trim() ?? ''
  if (message && message.toLowerCase() !== '<none>') return message
  const status = data.statusCode
  const title = data.responseBody
    ?.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]
    ?.replace(/\s+/g, ' ')
    .trim()
  if (title) return status !== undefined ? `${title} (HTTP ${status}).` : title
  if (status !== undefined) return `The request failed (HTTP ${status}).`
  return message ? 'The request failed with no error message.' : error.name
}

/**
 * The class of a session error, from its name and HTTP status: a 429 is a usage
 * limit, as in T3 Code (packages/provider-opencode/src/server/adapter.ts, `session.error`).
 */
function providerFailureClass(error: ProviderErrorPayload): FailureClass {
  if (!error) return 'unknown'
  const status = errorData(error).statusCode
  if (error.name === 'ProviderAuthError' || status === 401 || status === 403) return 'auth'
  if (status === 429) return 'usage_limit'
  if (error.name === 'APIError' || (status !== undefined && status >= 500)) return 'provider_error'
  if (error.name === 'ContextOverflowError' || error.name === 'MessageOutputLengthError') return 'validation_error'
  return 'unknown'
}

/**
 * Why a session failed: a class Docs words itself, with the provider's text (redacted) for the
 * log. Whether to retry is the provider's own answer when it gives one (`data.isRetryable`).
 */
export function providerFailure(error: ProviderErrorPayload): Failure {
  const failure = failureOf(providerFailureClass(error), readableProviderError(error))
  const retryable = errorData(error).isRetryable
  return retryable === undefined ? failure : { ...failure, retryable }
}

/** OpenCode compacts on its own after this error and carries on; the turn fails only if it idles uncompacted. */
export const isContextOverflow = (error: ProviderErrorPayload): boolean => error?.name === 'ContextOverflowError'
