import type { SDKResultMessage, SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'

import { presentItem } from '../main/session/present'
import type { Block } from '../shared/model'
import { assistantFrame, resultFrame, streamEvent } from './FakeClaude'
import {
  emptyStreamState,
  isForeignResult,
  itemsFromSessionMessages,
  permissionRequest,
  readMessage,
  resultOutcome,
  sessionTitle,
  toDoc,
} from './mapping'

/** A transcript as the page shows it. */
const blocksFromSessionMessages = (messages: ReadonlyArray<SessionMessage>): Block[] =>
  itemsFromSessionMessages(messages).map(presentItem)

const assistant = (uuid: string, message: unknown): SessionMessage => ({
  type: 'assistant',
  uuid,
  session_id: 's',
  parent_tool_use_id: null,
  parent_agent_id: null,
  message,
})

describe('itemsFromSessionMessages', () => {
  it('keeps a block whose other fields have unexpected types, and skips only blocks without a type', () => {
    const blocks = blocksFromSessionMessages([
      assistant('a1', {
        id: 7,
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: 'not an object' },
          { text: 'no type, so not a block' },
          { type: 'text', text: 'Week 3 covers attention.', citations: 'unexpected' },
        ],
      }),
    ])
    expect(blocks).toEqual([
      { kind: 'callout', id: 'toolu_1', title: 'Running a command', body: '' },
      // A non-string message id falls back to the transcript uuid.
      { kind: 'agent', id: 'a1', text: 'Week 3 covers attention.' },
    ])
  })

  it('shows a failed tool in Docs’ words, never its error text or a connected app’s raw name', () => {
    const blocks = blocksFromSessionMessages([
      assistant('a1', {
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls /root' } },
          { type: 'tool_use', id: 'toolu_2', name: 'mcp__claude_ai_Notion__x', input: {} },
        ],
      }),
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's',
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'ls: /root: Permission denied' },
            { type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'Notion: unauthorized' },
          ],
        },
      } as SessionMessage,
    ])
    expect(blocks).toEqual([
      { kind: 'callout', id: 'toolu_1', title: 'A command didn’t finish', body: 'ls /root' },
      { kind: 'callout', id: 'toolu_2', title: 'Notion · X didn’t respond', body: '' },
    ])
  })
})

describe('permissionRequest', () => {
  it('shows the same one field a callout does, so a subtask card never shows its brief', () => {
    const card = (tool: string, input: Record<string, unknown>) => {
      const block = presentItem(permissionRequest('approval-1', tool, input))
      return block.kind === 'approval' ? [block.title, block.body] : []
    }
    expect(card('Task', { prompt: 'Search the repo for the grading rubric' })).toEqual(['Allow this step?', ''])
    expect(card('Agent', { description: 'Find readings', prompt: 'Search the repo' })).toEqual([
      'Allow this step?',
      'Find readings',
    ])
    expect(card('Bash', { command: 'git status' })).toEqual(['Run this command?', 'git status'])
  })
})

const user = (uuid: string, message: unknown): SessionMessage => ({
  type: 'user',
  uuid,
  session_id: 's',
  parent_tool_use_id: null,
  parent_agent_id: null,
  message,
})

describe('itemsFromSessionMessages with Claude Code notices', () => {
  it('reopens a transcript without the notices Claude Code wrote as assistant messages', () => {
    const blocks = blocksFromSessionMessages([
      assistant('a1', {
        id: 'msg_1',
        model: 'claude-x',
        content: [{ type: 'text', text: 'Week 3 covers attention.' }],
      }),
      assistant('a2', {
        id: 'msg_2',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'Please run /login · API Error: 401' }],
      }),
    ])
    expect(blocks).toEqual([{ kind: 'agent', id: 'msg_1', text: 'Week 3 covers attention.' }])
  })
})

describe('tool callouts', () => {
  // [tool, input, running title, finished title, body]
  const shown: ReadonlyArray<readonly [string, Record<string, unknown>, string, string, string]> = [
    ['Bash', { command: 'git status' }, 'Running a command', 'Ran a command', 'git status'],
    ['Edit', { file_path: '/n/a.md' }, 'Editing a file', 'Edited a file', '/n/a.md'],
    ['MultiEdit', { file_path: '/n/a.md' }, 'Editing a file', 'Edited a file', '/n/a.md'],
    ['Write', { file_path: '/n/b.md' }, 'Editing a file', 'Edited a file', '/n/b.md'],
    ['NotebookEdit', { notebook_path: '/n/c.ipynb' }, 'Editing a file', 'Edited a file', '/n/c.ipynb'],
    ['Read', { file_path: '/n/a.md' }, 'Opening a file', 'Opened a file', '/n/a.md'],
    ['Glob', { pattern: '**/*.md' }, 'Searching files', 'Searched files', '**/*.md'],
    ['Grep', { pattern: 'attention' }, 'Searching files', 'Searched files', 'attention'],
    ['LS', { path: '/n' }, 'Searching files', 'Searched files', '/n'],
    ['WebSearch', { query: 'week 3' }, 'Looking something up', 'Looked something up', 'week 3'],
    ['WebFetch', { url: 'https://x.test', prompt: 'Summarize' }, 'Opening a link', 'Opened a link', 'https://x.test'],
    [
      'Agent',
      { subagent_type: 'general-purpose', description: 'Find readings', prompt: 'Search the repo' },
      'Background task',
      'Background task',
      'Find readings',
    ],
    ['Task', { prompt: 'Search the repo' }, 'Background task', 'Background task', ''],
    [
      'mcp__claude_ai_Notion__notion-search',
      { query: 'notes', filters: { a: 1 } },
      'Notion · Notion Search',
      'Notion · Notion Search',
      'notes',
    ],
    ['mcp__claude__claude_search', { query: 'notes' }, 'A connected app · Search', 'A connected app · Search', 'notes'],
    // Banned words hide in digits and capitals too; a part that carries one is dropped whole.
    ['mcp__gpt5__x', {}, 'A connected app · X', 'A connected app · X', ''],
    ['mcp__ChatGPTPlus__GPT4o_run', {}, 'A connected app · Run', 'A connected app · Run', ''],
    ['mcp__srv__AIsearch', {}, 'Srv', 'Srv', ''],
    ['mcp__myBot__findTokens', {}, 'A connected app', 'A connected app', ''],
    ['mcp__Maintainers__Botanical_list', {}, 'Maintainers · Botanical List', 'Maintainers · Botanical List', ''],
    // A vendor name run into another word is dropped from a tool name too.
    ['mcp__claudecode__search', {}, 'A connected app · Search', 'A connected app · Search', ''],
    ['mcp__docs__OpenAIAPI_ask', {}, 'Docs · Ask', 'Docs · Ask', ''],
    ['SomeNewTool', { flag: true, nested: { a: 1 } }, 'Doing a step', 'Did a step', ''],
  ]
  const hidden = ['TodoWrite', 'TaskStop', 'ToolSearch', 'SendMessage', 'Monitor', 'AskUserQuestion', 'ExitPlanMode']

  const transcript = (tools: ReadonlyArray<readonly [string, Record<string, unknown>]>, finished: boolean) =>
    blocksFromSessionMessages([
      assistant('a1', {
        id: 'msg_1',
        content: tools.map(([name, input], index) => ({ type: 'tool_use', id: `toolu_${index}`, name, input })),
      }),
      ...(finished
        ? [
            user('u1', {
              content: tools.map((_, index) => ({ type: 'tool_result', tool_use_id: `toolu_${index}`, content: '' })),
            }),
          ]
        : []),
    ])

  it('titles each step by kind and shows one input field, never JSON or a subagent brief', () => {
    const tools = shown.map(([name, input]) => [name, input] as const)
    const view = (blocks: Block[]) => blocks.map((block) => (block.kind === 'callout' ? [block.title, block.body] : []))
    expect(view(transcript(tools, false))).toEqual(shown.map(([, , running, , body]) => [running, body]))
    expect(view(transcript(tools, true))).toEqual(shown.map(([, , , done, body]) => [done, body]))
    for (const block of transcript(tools, true)) {
      if (block.kind === 'callout')
        expect(`${block.title}\n${block.body}`).not.toMatch(/claude|anthropic|mcp__|subagent|[{"]/i)
    }
  })

  it("keeps a subtask to its description, never its report or Claude Code's continuation note", () => {
    const blocks = blocksFromSessionMessages([
      assistant('a1', {
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { description: 'Find readings' } }],
      }),
      user('u1', {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_a',
            content: [{ type: 'text', text: "Found 3.\nagentId: a1 (use SendMessage to continue this agent's work)" }],
          },
        ],
      }),
    ])
    expect(blocks).toEqual([{ kind: 'callout', id: 'toolu_a', title: 'Background task', body: 'Find readings' }])
  })

  it('draws no callout for bookkeeping tools, or for the question and plan tools whose card shows them', () => {
    expect(
      transcript(
        hidden.map((name) => [name, { todos: [] }] as const),
        true,
      ),
    ).toEqual([])
  })
})

describe('readMessage with a Claude Code notice', () => {
  it('draws nothing, streamed or final, and classes the turn by its error', () => {
    const state = emptyStreamState()
    expect(
      readMessage(state, streamEvent({ type: 'message_start', message: { id: 'msg_n', model: '<synthetic>' } })),
    ).toEqual([])
    expect(
      readMessage(
        state,
        streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'API Error' } }),
      ),
    ).toEqual([])
    const text = [{ type: 'text', text: 'API Error: 529 overloaded' }]
    const synthetic = {
      ...assistantFrame('msg_n', text),
      message: { id: 'msg_n', role: 'assistant', model: '<synthetic>', content: text },
      error: 'overloaded',
    } as never
    expect(readMessage(state, synthetic)).toEqual([])
    expect(resultOutcome(state, resultFrame({ is_error: true, result: 'API Error: 529 overloaded' }) as never)).toEqual(
      {
        status: 'failed',
        failure: { class: 'provider_error', detail: 'API Error: 529 overloaded', retryable: true, resetAt: null },
      },
    )
  })
})

const result = (fields: Partial<SDKResultMessage>): SDKResultMessage =>
  ({ type: 'result', subtype: 'success', is_error: true, result: '', terminal_reason: undefined, ...fields }) as never

/** The failure of a result, after a turn whose last Claude Code notice had `notice` as its error. */
const failureOf = (message: SDKResultMessage, notice: string | null = null) => {
  const state = emptyStreamState()
  state.notice = notice as never
  return resultOutcome(state, message).failure
}
const statusOf = (message: SDKResultMessage) => resultOutcome(emptyStreamState(), message).status

describe('resultOutcome', () => {
  it('classes a failed turn and keeps the provider text only as detail, without diagnostics', () => {
    expect(failureOf(result({ result: 'API Error: 429\n[ede_diagnostic] x' }), 'rate_limit')).toEqual({
      class: 'usage_limit',
      detail: 'API Error: 429',
      retryable: false,
      resetAt: null,
    })
    const kinds = [
      failureOf(result({ api_error_status: 429 })),
      failureOf(result({}), 'authentication_failed'),
      failureOf(result({ api_error_status: 403 })),
      failureOf(result({ api_error_status: 529 })),
      failureOf(result({}), 'overloaded'),
      failureOf(result({}), 'invalid_request'),
      failureOf(result({ terminal_reason: 'prompt_too_long' })),
      failureOf(result({ terminal_reason: 'blocking_limit' })),
      failureOf(result({ subtype: 'error_max_budget_usd', errors: [] } as never)),
      failureOf(result({ subtype: 'error_max_turns', errors: [] } as never)),
    ].map((failure) => failure?.class)
    expect(kinds).toEqual([
      'usage_limit',
      'auth',
      'auth',
      'provider_error',
      'provider_error',
      'validation_error',
      'validation_error',
      'validation_error',
      'usage_limit',
      'unknown',
    ])
  })

  it('ends a turn as T3 Code does: aborts as stopped, API failures reported as success as failed', () => {
    expect(statusOf(result({ is_error: false }))).toBe('completed')
    expect(statusOf(result({ terminal_reason: 'aborted_streaming' }))).toBe('interrupted')
    expect(statusOf(result({ terminal_reason: 'aborted_tools', is_error: false }))).toBe('interrupted')
    expect(statusOf(result({ subtype: 'error_during_execution', errors: ['Request interrupted'] } as never))).toBe(
      'interrupted',
    )
    expect(statusOf(result({ is_error: false, api_error_status: 529 }))).toBe('failed')
    expect(statusOf(result({ is_error: false, terminal_reason: 'model_error' }))).toBe('failed')
    expect(failureOf(result({ is_error: false }))).toBeNull()
  })
})

describe('isForeignResult', () => {
  it("drops a result naming other prompts, or a background task's empty bookkeeping", () => {
    const echo = (uuids: string[]) =>
      result({ is_error: false, user_message_uuids: uuids, user_message_uuid: uuids.at(-1) } as never)
    expect(isForeignResult(echo(['p0', 'p1']), 'p1')).toBe(false)
    expect(isForeignResult(echo(['p0']), 'p1')).toBe(true)
    // A turn Claude Code started itself has no prompt of Docs' to match.
    expect(isForeignResult(echo(['p0']), null)).toBe(false)
    const task = { is_error: false, origin: { kind: 'task-notification' }, num_turns: 0 } as never
    expect(isForeignResult(result(task), 'p1')).toBe(true)
    expect(isForeignResult(result({ ...(task as object), num_turns: 1 } as never), 'p1')).toBe(false)
    expect(isForeignResult(result({ is_error: false }), 'p1')).toBe(false)
  })
})

describe('document titles', () => {
  const prompt = 'Write a 500-word essay on photosynthesis'
  const info = (fields: Partial<SDKSessionInfo>): SDKSessionInfo => ({
    sessionId: 's',
    summary: prompt,
    firstPrompt: prompt,
    lastModified: 0,
    ...fields,
  })

  it('reads "Untitled document" while the summary is only the first prompt; Home still lists the prompt', () => {
    expect(sessionTitle(info({}))).toBe('Untitled document')
    expect(toDoc(info({}))).toMatchObject({ name: null, preview: prompt })
  })

  it('takes the custom title (a /rename, or a title Claude wrote)', () => {
    expect(sessionTitle(info({ customTitle: 'Bio essay', summary: 'Bio essay' }))).toBe('Bio essay')
    expect(toDoc(info({ customTitle: 'Bio essay' })).name).toBe('Bio essay')
  })

  it('lists a session started in the terminal by its first prompt’s first line', () => {
    expect(toDoc(info({ firstPrompt: `${prompt}\n\nUse these sources:\n- a` })).preview).toBe(prompt)
  })

  it('never names a document after a later prompt, which the SDK reports as its summary', () => {
    const later = info({ summary: 'Now make it shorter and add sources' })
    expect(sessionTitle(later)).toBe('Untitled document')
    expect(toDoc(later)).toMatchObject({ name: null, preview: prompt })
  })
})
