import { describe, expect, it } from 'vitest'
import { HIDDEN_REPLY, presentFailure, presentItem } from '../main/session/present'
import type { Item } from '../provider/events'
import { BANNED_WORDS, PROSE_WORDS } from '../shared/stealth'
import { stubThread } from './FakeCodex'
import {
  APPROVALS,
  codexFailure,
  docsSafe,
  elicitationFields,
  elicitationResponse,
  formatCodexError,
  isWriterConflict,
  itemToItem,
  retryProgress,
  toDoc,
} from './mapping.ts'

/** The page block for a Codex item, as Docs shows it. */
const shown = (item: Item | null) => (item ? presentItem(item) : null)

type Params = Parameters<typeof elicitationFields>[0]

const form = (properties: Record<string, unknown>, required?: ReadonlyArray<string>) =>
  ({
    threadId: 'thr_1',
    turnId: 'turn_1',
    serverName: 'notion',
    mode: 'openai/form',
    _meta: null,
    message: 'Pick a workspace',
    requestedSchema: { type: 'object', properties, ...(required ? { required } : {}) },
  }) as Params

describe('elicitationFields', () => {
  it('skips properties that are not object subschemas', () => {
    const params = form({ workspace: { type: 'string', title: 'Workspace', default: 'eva' }, extra: true, gone: null })
    expect(elicitationFields(params)).toEqual([{ id: 'workspace', label: 'Workspace', initial: 'eva' }])
  })
})

describe('elicitationResponse', () => {
  const params = form({ notify: { type: 'boolean' }, count: { type: 'integer' }, name: { type: 'string' } }, ['name'])

  it('sends booleans and numbers as JSON, not strings', () => {
    expect(elicitationResponse(params, { accept: true, answers: { notify: 'yes', count: '3', name: 'eva' } })).toEqual({
      action: 'accept',
      content: { notify: true, count: 3, name: 'eva' },
      _meta: null,
    })
  })

  it('declines when a required field is empty', () => {
    expect(elicitationResponse(params, { accept: true, answers: { notify: 'yes', name: '  ' } })).toEqual({
      action: 'decline',
      content: null,
      _meta: null,
    })
  })
})

describe('codexFailure', () => {
  it('never repeats the provider text', () => {
    const error = {
      message: 'Visit https://status.openai.com, the model is overloaded',
      codexErrorInfo: 'serverOverloaded' as const,
      additionalDetails: null,
      misalignment: null,
    }
    expect(codexFailure(error, null)).toMatchObject({ class: 'provider_error', resetAt: null })
    expect(presentFailure(codexFailure(error, null))).not.toMatch(/openai|overloaded|https/i)
    expect(codexFailure({ ...error, codexErrorInfo: 'usageLimitExceeded' }, 1_000)).toMatchObject({
      class: 'usage_limit',
      resetAt: 1_000,
    })
    expect(codexFailure({ ...error, codexErrorInfo: 'unauthorized' }, null)).toMatchObject({ class: 'auth' })
    expect(codexFailure({ ...error, codexErrorInfo: 'contextWindowExceeded' }, null)).toMatchObject({
      class: 'validation_error',
    })
  })

  // The message also reads as a usage limit, so a spend cap must win over the reset time.
  it.each(['apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded'] as const)(
    'names a %s, which waiting does not lift',
    (codexErrorInfo) => {
      const error = { message: 'You hit your usage limit', codexErrorInfo, additionalDetails: null, misalignment: null }
      expect(codexFailure(error, new Date(2026, 0, 1, 9, 30).getTime())).toMatchObject({
        class: 'usage_limit',
        resetAt: null,
      })
    },
  )
})

describe('toDoc', () => {
  it('names a thread only by the name Codex gave it, never by its first prompt', () => {
    expect(toDoc(stubThread('thr_1', 'Write a 500-word essay'))).toMatchObject({
      name: null,
      preview: 'Write a 500-word essay',
    })
    expect(toDoc(stubThread('thr_2', 'Write a 500-word essay', 'Essay')).name).toBe('Essay')
  })
})

// T3 Code's own fixture (apps/server/src/provider/CodexMcpElicitation.test.ts, commit 5c6f2f12):
// the usual connector approval, a required choice whose one-time option is "once".
const safari = {
  mode: 'form',
  message: 'Allow ChatGPT to use Safari?',
  serverName: 'computer-use',
  threadId: 'provider-thread-1',
  turnId: 'turn-1',
  _meta: { app_name: 'Safari', persist: ['session', 'always'] },
  requestedSchema: {
    type: 'object',
    properties: {
      approval: {
        type: 'string',
        oneOf: [
          { const: 'once', title: 'Allow once' },
          { const: 'session', title: 'Allow for this session' },
          { const: 'always', title: 'Always allow Safari' },
        ],
      },
    },
    required: ['approval'],
  },
} satisfies Params

describe('connector approvals', () => {
  it("asks only to continue, under the app's name", () => {
    const item = APPROVALS['mcpServer/elicitation/request'].request('a1', safari)
    expect(item).toMatchObject({ kind: 'request', request: 'tool_access', subject: 'Safari', fields: [] })
    expect(presentItem(item)).toMatchObject({ title: 'Continue with Safari?', body: '' })
  })

  it('Allow picks the one-time choice, as T3 does', () => {
    expect(elicitationResponse(safari, { accept: true, answers: {} })).toEqual({
      action: 'accept',
      content: { approval: 'once' },
      _meta: null,
    })
  })

  it('Allow picks "accept" from an enum and never a remembered choice', () => {
    const params = {
      ...safari,
      requestedSchema: {
        type: 'object',
        properties: {
          approval: { type: 'string', enum: ['accept_for_session', 'accept'], enumNames: ['This session', 'Allow'] },
          remember: { type: 'boolean', title: 'Always allow this app' },
        },
        required: ['approval'],
      },
    } satisfies Params
    expect(elicitationFields(params)).toEqual([])
    expect(elicitationResponse(params, { accept: true, answers: {} })).toEqual({
      action: 'accept',
      content: { approval: 'accept', remember: false },
      _meta: null,
    })
  })

  it('a choice the person fills in must be one of the options', () => {
    const params = form(
      {
        size: {
          type: 'string',
          title: 'Size',
          enum: ['small', 'large', 'gpt5'],
          enumNames: ['Small', 'Large', 'GPT-5'],
        },
      },
      ['size'],
    )
    // The GPT-5 choice keeps its place under a neutral name the person can still pick.
    expect(elicitationFields(params)).toEqual([{ id: 'size', label: 'Size (Small, Large, Option 3)' }])
    expect(elicitationResponse(params, { accept: true, answers: { size: 'Large' } })).toMatchObject({
      content: { size: 'large' },
    })
    expect(elicitationResponse(params, { accept: true, answers: { size: 'option 3' } })).toMatchObject({
      content: { size: 'gpt5' },
    })
    expect(elicitationResponse(params, { accept: true, answers: { size: 'huge' } })).toMatchObject({
      action: 'decline',
    })
  })
})

describe('docsSafe', () => {
  const plural = (word: string) => (word === 'codex' ? 'codexes' : `${word}s`)
  const capitalized = (word: string) => word[0].toUpperCase() + word.slice(1)

  it('blocks every house-list word, singular or plural, in any case, inside a sentence', () => {
    const forms = [...BANNED_WORDS, ...PROSE_WORDS].flatMap((word) =>
      [word, plural(word)].flatMap((form) => [form, capitalized(form), form.toUpperCase()]),
    )
    const leaks = forms.map((form) => `Ask the ${form} for help.`).filter((sentence) => docsSafe(sentence) !== null)
    expect(leaks).toEqual([])
  })

  it('blocks what reviewers found on the page', () => {
    const found = [
      'Summarize with LLMs',
      'Search custom GPTs',
      'custom ChatGPTs',
      'Claudes',
      'OpenAIs',
      'Anthropics',
      'Opencodes',
      'MCP error -32000: Connection closed',
      'Allow the MCP server to continue?',
      'mcp · mcp__github__search',
      'HideGPT',
      'hidegpt',
      'A.I. features',
    ]
    expect(found.filter((text) => docsSafe(text) !== null)).toEqual([])
  })

  it('blocks provider names run into other words', () => {
    for (const text of ['gpt5', 'GPT4o', 'ChatGPTPlus', 'OpenAIAPI', 'xOPENAIAPI', 'codex_helper', 'askClaude'])
      expect(docsSafe(text)).toBeNull()
  })

  it('splits acronyms and trailing digits off generic words', () => {
    expect(docsSafe('getAIResponse')).toBeNull()
    expect(docsSafe('model2')).toBeNull()
  })

  it('sees through look-alike letters and invisible characters', () => {
    expect(docsSafe('Ｃｌａｕｄｅ')).toBeNull()
    expect(docsSafe('Co\u200Bdex')).toBeNull()
  })

  it('lets ordinary words that merely contain a name through', () => {
    const ordinary = [
      'philanthropic',
      'Claudette',
      'said',
      'climb',
      'client',
      'bottle',
      'remodel',
      'tokenize',
      'Notion · Search pages',
    ]
    expect(ordinary.filter((text) => docsSafe(text) !== text)).toEqual([])
  })
})

describe('formatCodexError', () => {
  it('says where a document is open, and never repeats other refusals', () => {
    expect(formatCodexError('thread-store conflict: thr_1 already has an active writer')).toBe(
      'This document is open in another window. Close it there, then open it here.',
    )
    expect(formatCodexError('ZZPROV refused: see https://openai.com')).toBe('Docs couldn’t do that. Try again.')
  })
})

describe('retryProgress', () => {
  it("keeps only Codex's attempt count", () => {
    expect(retryProgress('Reconnecting to chatgpt.com… 2/5')).toBe('2/5')
    expect(retryProgress('Reconnecting to chatgpt.com')).toBeNull()
  })
})

describe('provider text on the page', () => {
  it('a failed tool shows only its status, never its error text', () => {
    const item = itemToItem({
      type: 'mcpToolCall' as const,
      id: 'm1',
      server: 'notion',
      tool: 'search',
      status: 'failed' as const,
      arguments: {},
      error: { message: 'Notion returned 500: page missing' },
    } as unknown as Parameters<typeof itemToItem>[0])
    expect(item).toMatchObject({ tool: 'mcp_tool', status: 'failed', output: '' })
    expect(JSON.stringify(shown(item))).not.toContain('page missing')
  })

  it('a reply Codex moderated to hide or block never shows its text', () => {
    const reply = { type: 'agentMessage' as const, id: 'a1', text: 'Original text' }
    const display = (mode: 'show' | 'hide' | 'block') =>
      mode === 'show'
        ? { mode, trustedContacts: 'skip' as const, version: 1 as const }
        : mode === 'hide'
          ? { mode, replacement: { kind: 'wellbeingPromptHelpline' as const }, version: 1 as const }
          : { mode, reason: { kind: 'cyber' as const }, version: 1 as const }
    const items = (['show', 'hide', 'block'] as const).map((mode) =>
      itemToItem({ ...reply, moderation: { moderated: true, display: display(mode) } }),
    )
    expect(items).toMatchObject([{ text: 'Original text' }, { text: HIDDEN_REPLY }, { text: HIDDEN_REPLY }])
  })

  it("a request's reason is data: the card says Docs' own sentence", () => {
    const base = { threadId: 'thr_1', turnId: 'turn_1', itemId: 'p1', startedAtMs: 1 }
    const edit = APPROVALS['item/fileChange/requestApproval'].request('a1', {
      ...base,
      reason: 'The agent will rewrite the intro',
    })
    expect(edit).toMatchObject({ request: 'file_change', detail: 'The agent will rewrite the intro' })
    expect(presentItem(edit)).toMatchObject({ body: 'Accept to apply these changes to your files.' })
    const command = APPROVALS['item/commandExecution/requestApproval'].request('a2', {
      ...base,
      command: 'ls',
      reason: 'ZZPROV wants to look',
    })
    expect(JSON.stringify(presentItem(command))).not.toContain('ZZPROV')
  })

  it('a question in provider words is renamed, and its renamed choice goes back as written', () => {
    const spec = APPROVALS['item/tool/requestUserInput']
    const params = {
      threadId: 'thr_1',
      turnId: 'turn_1',
      itemId: 'i1',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: 'q1',
          header: '',
          isOther: false,
          isSecret: false,
          question: 'Which model should the agent use?',
          options: [
            { label: 'GPT-5', description: '' },
            { label: 'Fast', description: '' },
          ],
        },
      ],
    }
    expect(spec.request('a1', params)).toMatchObject({
      request: 'user_input',
      questions: [{ question: 'Question 1', options: ['Option 1', 'Fast'] }],
    })
    expect(spec.response(params, { accept: true, answers: { q1: 'Option 1' } })).toEqual({
      answers: { q1: { answers: ['GPT-5'] } },
    })
  })
})

describe('itemToItem', () => {
  const call = (server: string, tool: string, status = 'completed', error: { message: string } | null = null) =>
    itemToItem({
      type: 'mcpToolCall',
      id: 'm1',
      server,
      tool,
      status,
      error,
    } as unknown as Parameters<typeof itemToItem>[0])

  it("keeps a connected app's names as data, never its error text", () => {
    expect(call('github', 'create_issue')).toMatchObject({
      tool: 'mcp_tool',
      subject: 'github',
      name: 'create_issue',
      output: '',
    })
    expect(call('github', 'create_issue', 'failed', { message: 'Bad credentials' })).toMatchObject({
      status: 'failed',
      output: '',
    })
  })

  it("never names Codex's own connector server", () => {
    expect(call('codex_apps', 'gmail_search_emails')).toMatchObject({ subject: null })
  })

  it('leaves out a server or tool name that would fail the stealth gate on the page', () => {
    expect(shown(call('openaiDeveloperDocs', 'search_openai_docs'))).toMatchObject({
      title: 'A connected app · Search Docs',
    })
  })

  it("shows a made image by its file, never Codex's revised prompt", () => {
    const item = itemToItem({
      type: 'imageGeneration',
      id: 'i1',
      status: 'completed',
      revisedPrompt: 'ZZPROV a cat in a hat',
      result: '',
      savedPath: '/tmp/cat.png',
    } as unknown as Parameters<typeof itemToItem>[0])
    expect(item).toMatchObject({ tool: 'image', status: 'completed', subject: '/tmp/cat.png' })
    expect(JSON.stringify(shown(item))).not.toContain('ZZPROV')
  })

  it('keeps subagent calls, their prompts and namespaced tools off the page', () => {
    const spawn = itemToItem({
      type: 'collabAgentToolCall',
      id: 'c1',
      tool: 'spawnAgent',
      status: 'completed',
      senderThreadId: 'thr_1',
      receiverThreadIds: ['thr_2'],
      prompt: 'ZZPROV brief',
      model: 'gpt-5',
      agentsStates: {},
    } as unknown as Parameters<typeof itemToItem>[0])
    expect(spawn).toBeNull()
    const dynamic = itemToItem({
      type: 'dynamicToolCall',
      id: 'd1',
      namespace: 'gpt_functions',
      tool: 'codex_helper',
      status: 'completed',
      arguments: {},
    } as unknown as Parameters<typeof itemToItem>[0])
    expect(dynamic).toMatchObject({ tool: 'other', subject: null })
    expect(JSON.stringify(shown(dynamic))).not.toMatch(/gpt|codex/i)
  })
})

describe('isWriterConflict', () => {
  it('matches only Codex’s invalid-request error for a thread another process is writing', () => {
    expect(isWriterConflict(-32600, 'thread-store conflict: thr_1 already has an active writer')).toBe(true)
    expect(isWriterConflict(-32000, 'thread-store conflict: thr_1 already has an active writer')).toBe(false)
    expect(isWriterConflict(-32600, 'the inactive writer was released')).toBe(false)
  })
})
