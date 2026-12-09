import { readFileSync } from 'node:fs'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
  FailureClass,
  NoticeKind,
  RequestKind,
  RequestStatus,
  ToolKind,
  ToolStatus,
  type AssistantItem,
  type Item,
  type RequestItem,
  type ToolItem,
} from '../../provider/events'
import {
  BinaryMissingError,
  CommandRejectedError,
  type ExpectedError,
  NotLoggedInError,
  ProcessExitedError,
  ProviderDefectError,
  ProviderNotReadyError,
  ProviderRequestError,
  ProviderTimeoutError,
  Rejection,
} from '../../provider/errors'
import { ProviderId } from '../../shared/contracts'
import type { Block } from '../../shared/model'
import { splitReport } from '../../shared/report'
import { stealthViolations, VENDOR_WORDS } from '../../shared/stealth'
import {
  connectedAppTitle,
  FIELD_LABEL,
  HIDDEN_REPLY,
  optionLabel,
  presentError,
  presentFailure,
  presentItem,
  presentItems,
  presentDecline,
  presentRefusal,
  presentReport,
  presentTitle,
  questionLabel,
  type Decline,
  type Refusal,
  toolRequestTitle,
  toolTitle,
  UNTITLED_DOCUMENT,
} from './present'

const tool = (kind: ToolItem['tool'], status: ToolItem['status'], extra: Partial<ToolItem> = {}): ToolItem => ({
  kind: 'tool',
  id: `${kind}-${status}`,
  tool: kind,
  status,
  subject: null,
  output: '',
  ...extra,
})
const request = (kind: RequestItem['request'], status: RequestItem['status']): RequestItem => ({
  kind: 'request',
  id: `${kind}-${status}`,
  request: kind,
  status,
  subject: null,
  detail: '',
  fields: [],
  questions: [],
})
const assistant = (id: string, text: string): AssistantItem => ({ kind: 'assistant', id, text, phase: 'final' })

/** Every sentence a block carries that present.ts wrote (the item's own data is empty here). */
const wording = (block: Block): string[] =>
  block.kind === 'callout' || block.kind === 'approval' ? [block.title, block.body] : []

describe('present', () => {
  it('words every tool, request, notice and failure without naming a model or vendor', () => {
    const items: Item[] = [
      ...ToolKind.literals.flatMap((kind) => ToolStatus.literals.map((status) => tool(kind, status))),
      ...RequestKind.literals.flatMap((kind) => RequestStatus.literals.map((status) => request(kind, status))),
      ...NoticeKind.literals.map((notice): Item => ({ kind: 'notice', id: notice, notice, detail: null })),
    ]
    const sentences = [
      ...items.flatMap((item) => wording(presentItem(item))),
      ...FailureClass.literals.map((failureClass) =>
        presentFailure({ class: failureClass, detail: 'Claude failed', retryable: null, resetAt: null }),
      ),
      presentFailure({ class: 'usage_limit', detail: '', retryable: false, resetAt: Date.UTC(2026, 10, 13, 9) }),
    ]
    for (const sentence of sentences) expect(stealthViolations(sentence), sentence).toEqual([])
    // Each tool state reads differently.
    expect(new Set(ToolStatus.literals.map((status) => wording(presentItem(tool('command', status)))[0])).size).toBe(3)
  })

  it('words a failure by class, with its report id so the log line can be found', () => {
    const failure = { class: 'auth', detail: 'Please run /login', retryable: false, resetAt: null } as const
    expect(presentFailure(failure)).toBe('This account signs in outside Docs. Sign in, then use Tools → Refresh.')
    expect(presentFailure({ ...failure, reportId: '3f2a9c1e' })).toBe(
      'This account signs in outside Docs. Sign in, then use Tools → Refresh. (Report 3f2a9c1e)',
    )
  })

  it('words the titles and card questions adapters still take from here', () => {
    const sentences = [
      ...ToolKind.literals.flatMap((kind) => [
        toolRequestTitle(kind),
        ...ToolStatus.literals.map((status) => toolTitle(kind, status)),
      ]),
      connectedAppTitle('', ''),
      connectedAppTitle('notion', 'search'),
      toolRequestTitle('mcp_tool', 'notion'),
    ]
    for (const sentence of sentences) expect(stealthViolations(sentence), sentence).toEqual([])
    expect([connectedAppTitle('notion', 'search'), connectedAppTitle('', '')]).toEqual([
      'Notion · search',
      'A connected app',
    ])
    expect([toolRequestTitle('mcp_tool', 'notion'), toolRequestTitle('mcp_tool'), toolRequestTitle('command')]).toEqual(
      ['Use Notion?', 'Allow this step?', 'Run this command?'],
    )
  })

  it('shows a request’s status the way the suggestion card expects', () => {
    const shown = (status: RequestItem['status']) => presentItem(request('command', status))
    expect(shown('pending')).toMatchObject({ suggestion: 'add', resolved: null, pending: false })
    expect(shown('sending')).toMatchObject({ resolved: null, pending: true })
    expect(shown('accepted')).toMatchObject({ resolved: 'accepted' })
    expect(shown('declined')).toMatchObject({ resolved: 'skipped' })
    expect(shown('expired')).toMatchObject({ resolved: 'skipped' })
  })

  it('words a typed request by its kind, never by the provider’s reason', () => {
    const typed = (kind: RequestItem['request'], extra: Partial<RequestItem> = {}) =>
      presentItem({ ...request(kind, 'pending'), detail: 'ZZPROV wants this', ...extra })
    expect(typed('command', { subject: 'npm test' })).toMatchObject({ title: 'Suggested command', body: 'npm test' })
    expect(typed('file_change')).toMatchObject({
      title: 'Suggested edit',
      body: 'Accept to apply these changes to your files.',
    })
    expect(typed('permissions', { subject: '~/notes' })).toMatchObject({ body: 'Accept to allow access to ~/notes.' })
    expect(typed('tool_access', { subject: 'notion' })).toMatchObject({ title: 'Continue with Notion?', body: '' })
    expect(typed('tool_access', { subject: 'codex_apps' })).toMatchObject({ title: 'Continue with Apps?' })
    expect(typed('tool_access')).toMatchObject({ title: 'Allow this step?' })
    const question = { id: 'q', question: 'Which week?', options: [], allowText: true }
    expect(typed('user_input', { questions: [question] })).toMatchObject({ body: 'Which week?' })
    for (const kind of RequestKind.literals) expect(JSON.stringify(typed(kind))).not.toContain('ZZPROV')
    // A legacy adapter's body is still its own until it moves.
    expect(typed('file_change', { legacy: { title: 'Edit files?' } })).toMatchObject({ body: 'ZZPROV wants this' })
  })

  it('asks a tool permission by its step’s kind, and names an app only by its neutral name', () => {
    const asked = (tool: ToolKind, extra: Partial<RequestItem> = {}) =>
      presentItem({ ...request('tool_access', 'pending'), detail: 'ZZPROV wants this', tool, ...extra })
    expect(asked('command', { subject: 'git status' })).toMatchObject({
      title: 'Run this command?',
      body: 'git status',
      suggestion: 'add',
    })
    expect(asked('web_search', { subject: 'week 3' })).toMatchObject({ title: 'Look this up online?', body: 'week 3' })
    expect(asked('mcp_tool', { app: 'claude_ai_Notion', subject: 'notes' })).toMatchObject({
      title: 'Use Notion?',
      body: 'notes',
    })
    // Nothing neutral is left of the app's name: the card asks like any other step.
    expect(asked('mcp_tool', { app: 'openai' })).toMatchObject({ title: 'Allow this step?', body: '' })
    for (const kind of ToolKind.literals) {
      const block = asked(kind, { app: 'claude_server' })
      expect(stealthViolations(JSON.stringify(block)), kind).toEqual([])
      expect(JSON.stringify(block)).not.toContain('ZZPROV')
    }
  })

  it('titles a connected app’s call by its neutral app and tool names', () => {
    const call = (status: ToolItem['status'], subject: string | null, name?: string) =>
      presentItem(tool('mcp_tool', status, { subject, ...(name === undefined ? {} : { name }), output: '' }))
    expect(call('completed', 'files', 'lookup')).toMatchObject({ title: 'Files · Lookup', body: '' })
    expect(call('running', 'codex_tools', 'openai-search')).toMatchObject({ title: 'Tools · Search' })
    expect(call('completed', 'notion')).toMatchObject({ title: 'Notion' })
    expect(call('failed', 'files', 'lookup')).toMatchObject({ title: 'Files · Lookup didn’t respond' })
    expect(call('completed', null)).toMatchObject({ title: 'Used a connected app' })
  })

  it('titles the document without vendor names, and names an unnamed one', () => {
    expect(presentTitle('Week 3 reading notes')).toBe('Week 3 reading notes')
    expect(presentTitle('Claude Code session')).toBe('session')
    expect(presentTitle('Ask GPT about photosynthesis')).toBe('Ask about photosynthesis')
    expect(presentTitle('ChatGPT')).toBe(UNTITLED_DOCUMENT)
    expect(presentTitle('  ')).toBe(UNTITLED_DOCUMENT)
  })

  it('words what adapters fill in without naming a model or vendor', () => {
    const refusals: Refusal[] = ['failed', 'open_elsewhere', 'request_closed', 'sign_in_unsupported']
    const declines: Decline[] = ['declined', 'questions_declined', 'stopped', 'closed', 'failed']
    const sentences = [
      UNTITLED_DOCUMENT,
      HIDDEN_REPLY,
      FIELD_LABEL,
      optionLabel(1),
      questionLabel(0),
      ...refusals.map(presentRefusal),
      ...declines.map(presentDecline),
    ]
    for (const sentence of sentences) expect(stealthViolations(sentence), sentence).toEqual([])
    expect(optionLabel(1)).toBe('Option 2')
  })

  it('flags a plan so its card asks the plan question, whatever the plan says', () => {
    expect(presentItem(request('plan', 'pending'))).toMatchObject({ title: 'Review the plan?', plan: true })
    expect(presentItem(request('form', 'pending'))).not.toHaveProperty('plan')
  })

  it('keeps an adapter’s own title unless it would leak, and puts output after the subject', () => {
    const titled = (title: string) => tool('other', 'completed', { legacy: { title } })
    expect(presentItem(titled('Searched the web'))).toMatchObject({ title: 'Searched the web' })
    for (const leak of ['Agent · spawn', 'Using mcp__github__create_issue', 'collabAgentToolCall', 'gpt5 · CLI']) {
      expect(presentItem(titled(leak)), leak).toMatchObject({ title: 'Did a step' })
    }
    expect(presentItem(tool('command', 'running', { subject: 'ls', output: 'a\nb' }))).toMatchObject({
      body: 'ls\na\nb',
    })
  })

  it('returns the same block for the same item, and only rebuilds what changed', () => {
    const first = assistant('a1', 'Hello')
    const second = assistant('a2', 'World')
    expect(presentItem(first)).toBe(presentItem(first))

    const before = [first, second]
    expect(presentItems(before)).toBe(presentItems(before))

    const grown = { ...second, text: 'World!' }
    const after = presentItems([first, grown])
    expect(after[0]).toBe(presentItems(before)[0])
    expect(after[1]).not.toBe(presentItems(before)[1])
    expect(after[1]).toMatchObject({ kind: 'agent', text: 'World!' })
  })
})

/** A provider marker the fakes use: it must never reach the page. */
const MARKER = 'ZZPROV'

/** Every expected error a provider can raise, filled with provider text that must stay in the log. */
const errorsOf = (provider: ProviderId): ExpectedError[] => [
  new ProviderTimeoutError({ provider, operation: 'turn/start', seconds: 60 }),
  new ProcessExitedError({ provider, code: 1, signal: null, stderr: `${MARKER} panic` }),
  new BinaryMissingError({ provider, command: provider }),
  new NotLoggedInError({ provider, hint: `${MARKER} run \`${provider} login\`` }),
  new ProviderRequestError({ provider, operation: 'turn/start', detail: `${MARKER} refused` }),
  ...Rejection.literals.map(
    (reason) => new ProviderRequestError({ provider, operation: 'send', detail: `${MARKER} ${reason}`, reason }),
  ),
  new ProviderNotReadyError({ provider, detail: null }),
  new ProviderDefectError({ provider, reportId: '3f2a9c1e' }),
]

describe('presentError', () => {
  it('words every error and rejection in Docs’ words, never with the provider’s text or name', () => {
    const errors = [
      ...ProviderId.literals.flatMap(errorsOf),
      ...Rejection.literals.map((reason) => new CommandRejectedError({ reason })),
    ]
    for (const error of errors) {
      const sentence = presentError(error)
      expect(stealthViolations(sentence), `${error._tag}: ${sentence}`).toEqual([])
      expect(sentence).not.toContain(MARKER)
      // Each is one or more whole sentences, so the banner reads as Docs.
      expect(sentence).toMatch(/^[A-Z].*[.?]$/)
    }
  })

  it('words the connect failures by class, as the stealth audit’s table has them', () => {
    expect(
      ProviderId.literals.map((provider) =>
        errorsOf(provider)
          .slice(0, 4)
          .map((error) => presentError(error)),
      ),
    ).toEqual(
      ProviderId.literals.map(() => [
        'Docs is taking longer than usual. Try again, or use Tools → Refresh.',
        'Docs lost its connection and is reconnecting.',
        'This account isn’t set up on this computer yet.',
        'This account signs in outside Docs. Sign in, then use Tools → Refresh.',
      ]),
    )
    expect(presentError(new ProviderRequestError({ provider: 'codex', operation: 'x', detail: 'Codex said no' }))).toBe(
      'Docs couldn’t finish. Try again.',
    )
    // A provider refusal with no reason reads by what Docs was doing.
    const refused = new ProviderRequestError({
      provider: 'opencode',
      operation: 'initialize',
      detail: 'OpenCode said no',
    })
    expect([presentError(refused), presentError(refused, 'connect')]).toEqual([
      'Docs couldn’t finish. Try again.',
      'Docs couldn’t connect. Try again.',
    ])
    // STL-2's "Open elsewhere" row: Codex's writer conflict.
    expect(
      presentError(
        new ProviderRequestError({
          provider: 'codex',
          operation: 'thread/resume',
          detail: '…',
          reason: 'open_elsewhere',
        }),
      ),
    ).toBe('This document is open in another window. Close it there, then open it here.')
    expect(presentError(new ProviderNotReadyError({ provider: 'claude', detail: null }))).toBe(
      'Docs is still connecting. Try again in a moment.',
    )
  })

  it('words a request the provider turned down for a failure class with that class’s sentence', () => {
    const failed = (failure: 'usage_limit' | 'auth') =>
      presentError(new ProviderRequestError({ provider: 'codex', operation: 'turn/start', detail: 'ZZPROV', failure }))
    expect(failed('usage_limit')).toBe('You’ve reached this account’s limit. Try again later.')
    expect(failed('auth')).toBe('This account signs in outside Docs. Sign in, then use Tools → Refresh.')
  })

  it('a command waiting on a failed library reads as that library’s banner, with the same report id', () => {
    const error = new ProviderNotReadyError({
      provider: 'opencode',
      detail: 'This account isn’t set up on this computer yet.',
      reportId: '3f2a9c1e',
    })
    expect(presentError(error)).toBe('This account isn’t set up on this computer yet.')
    expect(presentError(new ProviderNotReadyError({ provider: 'opencode', detail: null }))).toBe(
      'Docs is still connecting. Try again in a moment.',
    )
  })

  it('gives each rejection its own sentence', () => {
    const sentences = Rejection.literals.map((reason) => presentError(new CommandRejectedError({ reason })))
    // `sign_in_elsewhere` reads as the `auth` class on purpose; every other reason says something of its own.
    expect(new Set(sentences).size).toBe(Rejection.literals.length)
  })
})

describe('presentReport', () => {
  it('puts the report id its log line carries after the sentence, so "Details" can show it', () => {
    const error = new BinaryMissingError({ provider: 'codex', command: 'codex' })
    expect(splitReport(presentReport({ error, reportId: '3f2a9c1e' }))).toEqual({
      sentence: 'This account isn’t set up on this computer yet.',
      reportId: '3f2a9c1e',
    })
    expect(presentReport({ error: new CommandRejectedError({ reason: 'busy' }), reportId: null })).toBe(
      'Wait for the current answer to finish, or stop it first.',
    )
    expect(presentReport({ error: null, reportId: '3f2a9c1e' })).toBe(
      'Something went wrong. Docs saved a report. (Report 3f2a9c1e)',
    )
    expect(presentReport({ error: null, reportId: null })).toBe('Something went wrong. Try again.')
  })

  it('words every failure class, and a usage limit with its reset time', () => {
    const failure = (failureClass: (typeof FailureClass.literals)[number]) =>
      presentFailure({ class: failureClass, detail: `${MARKER} Claude failed`, retryable: null, resetAt: null })
    expect(
      Object.fromEntries(FailureClass.literals.map((failureClass) => [failureClass, failure(failureClass)])),
    ).toEqual({
      usage_limit: 'You’ve reached this account’s limit. Try again later.',
      auth: 'This account signs in outside Docs. Sign in, then use Tools → Refresh.',
      provider_error: 'Docs couldn’t finish. Try again.',
      transport_error: 'Docs lost its connection and is reconnecting.',
      validation_error: 'Docs couldn’t send that. Change it and try again.',
      unknown: 'Docs couldn’t finish. Try again.',
    })
    const resetAt = new Date(2026, 10, 13, 15, 0).getTime()
    expect(presentFailure({ class: 'usage_limit', detail: '', retryable: false, resetAt })).toMatch(
      /^You’ve reached this account’s limit\. Try again after .*3:00.*\.$/,
    )
  })
})

/**
 * Every string literal in present.ts except discriminants: a literal the compiler
 * checks against a kind union (a `case` label, either side of `===`/`!==`, the
 * value of a `kind` property, a literal type) names a kind, not words for the
 * page. Module paths are skipped too. Single words are kept, so a one-word
 * label ("Agent") is checked like a sentence.
 */
function pageLiterals(source: string): string[] {
  const file = ts.createSourceFile('present.ts', source, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const comparison = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken])
  const isDiscriminant = (node: ts.Node): boolean => {
    const parent = node.parent
    return (
      ts.isCaseClause(parent) ||
      ts.isLiteralTypeNode(parent) ||
      (ts.isBinaryExpression(parent) && comparison.has(parent.operatorToken.kind)) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === node && parent.name.getText() === 'kind')
    )
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportTypeNode(node)) return
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && !isDiscriminant(node))
      found.push(node.text)
    else if (ts.isTemplateExpression(node))
      found.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text))
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('present.ts source', () => {
  it('holds no banned word in any literal but a kind, and no vendor name anywhere', () => {
    const source = readFileSync(new URL('./present.ts', import.meta.url), 'utf8')
    const literals = pageLiterals(source)
    // The scan finds the tables (STL-2's failure rows, the rejections) and single words (the suggestion verbs).
    expect(literals).toContain('This account isn’t set up on this computer yet.')
    expect(literals).toContain('Docs couldn’t read an attached file.')
    expect(literals).toContain('replace')
    for (const literal of literals) expect(stealthViolations(literal), literal).toEqual([])
    const vendor = new RegExp(`\\b(?:${VENDOR_WORDS.join('|')})\\b`, 'i')
    const code = source.replace(/^import .*$/gm, '')
    expect(code.match(vendor)).toBeNull()
  })
})
