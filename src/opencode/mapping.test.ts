import type { PermissionRequest, ToolPart } from '@opencode-ai/sdk/v2/client'
import { describe, expect, it } from 'vitest'

import { presentItem } from '../main/session/present'
import { permissionRequest, providerFailure, questionRequest, toolItem } from './mapping'

const part = (tool: string, state: Record<string, unknown>) =>
  ({ id: 'prt_1', sessionID: 's', messageID: 'm', type: 'tool', callID: 'c', tool, state }) as unknown as ToolPart

const completed = (tool: string, output: string, extra: Record<string, unknown> = {}) =>
  part(tool, { status: 'completed', input: {}, output, title: '', metadata: {}, time: { start: 1, end: 2 }, ...extra })

/** A tool row as the page draws it: title, then body. */
const view = (item: ReturnType<typeof toolItem>) => {
  if (!item) return null
  const block = presentItem(item)
  return block.kind === 'callout' ? [block.title, block.body] : null
}

describe('toolItem', () => {
  it('types each tool by kind, and keeps a connected app by its raw names', () => {
    const items = [
      'bash',
      'edit',
      'write',
      'apply_patch',
      'read',
      'glob',
      'grep',
      'list',
      'webfetch',
      'websearch',
      'codesearch',
      'task',
      'mcp__claude_ai_Notion__notion-search',
      'notion_create_page',
      'skill',
    ].map((tool) => toolItem(completed(tool, '')))
    expect(items.map((item) => item && [item.tool, item.subject, item.name])).toEqual([
      ['command', null, undefined],
      ['file_change', null, undefined],
      ['file_change', null, undefined],
      ['file_change', null, undefined],
      ['file_read', null, undefined],
      ['file_search', null, undefined],
      ['file_search', null, undefined],
      ['file_search', null, undefined],
      ['web_fetch', null, undefined],
      ['web_search', null, undefined],
      ['web_search', null, undefined],
      ['subagent', null, undefined],
      ['mcp_tool', 'claude_ai_Notion', 'notion-search'],
      ['mcp_tool', 'notion', 'create_page'],
      ['other', null, undefined],
    ])
    // The page names a connected app only by its neutral name.
    expect(view(toolItem(completed('notion_create_page', '')))?.[0]).toBe('Notion · Create Page')
    expect(view(toolItem(completed('openai_ask', '')))?.[0]).not.toMatch(/openai/i)
  })

  it('draws no row for the question tool, whose card asks it, or for the to-do list', () => {
    expect(toolItem(completed('question', 'Week 3'))).toBeNull()
    expect(toolItem(completed('todowrite', '[]'))).toBeNull()
  })

  it('runs until it finishes, and fails without the error text', () => {
    expect(toolItem(part('bash', { status: 'pending', input: { command: 'ls' }, raw: '' }))).toMatchObject({
      status: 'running',
      subject: 'ls',
      output: '',
    })
    expect(toolItem(completed('bash', 'On branch main', { input: { command: 'git status' } }))).toMatchObject({
      status: 'completed',
      subject: 'git status',
      output: 'On branch main',
    })
    const failed = part('bash', {
      status: 'error',
      input: {},
      error: 'OpenCode: tool crashed',
      time: { start: 1, end: 2 },
    })
    expect(toolItem(failed)).toMatchObject({ status: 'failed', output: '' })
  })

  it('fails a command that exits non-zero, though OpenCode reports it completed', () => {
    const exited = completed('bash', 'not found', { input: { command: 'ls x' }, metadata: { exit: 2 } })
    expect(toolItem(exited)).toMatchObject({ status: 'failed', subject: 'ls x' })
  })

  it("shows a subtask's description only, never its report or session id", () => {
    const report = 'Found 3 readings.\n\n<task_metadata>\nsession_id: ses_1\n</task_metadata>'
    const task = completed('task', report, { input: { description: 'Find readings', prompt: 'Search every folder' } })
    expect(toolItem(task)).toMatchObject({ tool: 'subagent', subject: 'Find readings', output: '' })
    expect(toolItem(completed('task', report))).toMatchObject({ subject: null, output: '' })
  })

  it("shows a read's content without OpenCode's envelope, and keeps text after it", () => {
    const file = '<path>/n/a.md</path>\n<type>file</type>\n<content>\n1: Week 3\n2: Attention\n</content>\nMore below.'
    expect(toolItem(completed('read', file))?.output).toBe('1: Week 3\n2: Attention\nMore below.')
    const folder = '<path>/n</path>\n<type>directory</type>\n<entries>\na.md\nb.md\n</entries>'
    expect(toolItem(completed('read', folder))?.output).toBe('a.md\nb.md')
  })
})

const permission = (name: string, patterns: string[]): PermissionRequest => ({
  id: 'per_1',
  sessionID: 's',
  permission: name,
  patterns,
  metadata: {},
  always: [],
})

describe('requests', () => {
  it('types a permission by what it would do, and keeps what it would touch as data', () => {
    const requests = [
      permission('bash', ['git status', 'ls']),
      permission('edit', ['notes/a.md']),
      permission('read', ['notes/a.md']),
      permission('external_directory', ['/tmp/*']),
      permission('webfetch', ['https://x.test']),
      permission('doom_loop', []),
    ].map(permissionRequest)
    expect(requests.map((item) => [item.id, item.request, item.status, item.subject])).toEqual([
      ['approval-per_1', 'command', 'pending', 'git status, ls'],
      ['approval-per_1', 'file_change', 'pending', 'notes/a.md'],
      ['approval-per_1', 'permissions', 'pending', 'notes/a.md'],
      ['approval-per_1', 'permissions', 'pending', '/tmp/*'],
      ['approval-per_1', 'permissions', 'pending', 'https://x.test'],
      ['approval-per_1', 'tool_access', 'pending', null],
    ])
  })

  it('asks a question in Docs words', () => {
    const item = questionRequest({
      id: 'que_1',
      sessionID: 's',
      questions: [{ question: 'Which week?', header: 'Week', options: [] }],
    })
    expect(item).toMatchObject({ id: 'approval-que_1', request: 'user_input', status: 'pending' })
    expect(presentItem(item)).toMatchObject({ kind: 'approval', title: 'Needs your reply', body: 'Which week?' })
  })
})

describe('providerFailure', () => {
  it('takes retryable from the error when OpenCode says', () => {
    expect(
      providerFailure({ name: 'APIError', data: { message: 'Busy', statusCode: 503, isRetryable: false } }),
    ).toMatchObject({ class: 'provider_error', retryable: false })
    expect(providerFailure({ name: 'APIError', data: { message: 'Busy', isRetryable: true } })).toMatchObject({
      class: 'provider_error',
      retryable: true,
    })
    expect(providerFailure({ name: 'APIError', data: { statusCode: 401 } })).toMatchObject({ class: 'auth' })
  })
})
