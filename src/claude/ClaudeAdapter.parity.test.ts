import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Stream from 'effect/Stream'

import { randomUUID } from 'node:crypto'

import { presentItem } from '../main/session/present'
import * as S from '../main/session/state'
import type { Item, TurnId } from '../provider/events'
import type { AdapterEvent, ProviderSession } from '../provider/ProviderAdapter'
import * as ClaudeAdapter from './ClaudeAdapter'
import {
  assistantFrame,
  makeFakeClaude,
  resultFrame,
  streamEvent,
  stubSession,
  transcriptAgent,
  transcriptUser,
  type FakeClaudeOptions,
} from './FakeClaude'

/**
 * Protocol cases T3 Code's Claude adapter handles (ClaudeAdapterV2.ts at 5c6f2f12) that this
 * adapter did not. Each test states the behaviour Docs needs; C-6 to C-9 are PAR-B's
 * (research/reports/fable-provider-parity.md, section 3).
 */

const SETTINGS = { model: 'default', effort: 'high', serviceTier: null, mode: null }
const DOC = 'c0ffee00-0000-4000-8000-000000000001'
const HISTORY = {
  sessions: [stubSession(DOC, 'Reading notes', '/tmp')],
  transcripts: {
    [DOC]: [transcriptUser(DOC, 'u1', 'Summarise week 3'), transcriptAgent(DOC, 'a1', 'Week 3 covers attention.')],
  },
}

const tick = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
const settle = Effect.repeat(tick, { times: 10 })
const until = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !check(); i += 1) yield* tick
    expect(check()).toBe(true)
  })

const open = (options: FakeClaudeOptions = {}) =>
  Effect.gen(function* () {
    const fake = makeFakeClaude({ ...HISTORY, reply: null, ...options })
    const session = yield* ClaudeAdapter.make(() => Promise.resolve(fake.sdk)).openSession
    const events: AdapterEvent[] = []
    yield* Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event))).pipe(Effect.forkScoped)
    return { fake, session, events }
  })

const send = (session: ProviderSession, threadId: string, text: string, turnId: TurnId = randomUUID()) =>
  Effect.as(
    session.send(threadId, turnId, { text, images: [], skill: null, clientId: session.messageId() }, SETTINGS),
    turnId,
  )

const started = (events: ReadonlyArray<AdapterEvent>) => events.filter((event) => event.type === 'turn.started')
const ended = (events: ReadonlyArray<AdapterEvent>) => events.filter((event) => event.type === 'turn.ended')
const items = (events: ReadonlyArray<AdapterEvent>): Item[] =>
  events.flatMap((event) => (event.type === 'item.upserted' ? [event.item] : []))
/** The blocks the page draws for the items. */
const blocks = (events: ReadonlyArray<AdapterEvent>) => items(events).map(presentItem)
/** Everything an event can put on the page: block titles, bodies and streamed text. */
const pageText = (events: ReadonlyArray<AdapterEvent>) =>
  [
    ...blocks(events).map((block) => JSON.stringify(block)),
    ...events.flatMap((event) => (event.type === 'item.delta' ? [event.delta] : [])),
  ].join('\n')

/** A notice Claude Code writes itself: an assistant frame from the model "<synthetic>". */
const cliNotice = (text: string, error: string) =>
  ({
    ...assistantFrame('msg_notice', [{ type: 'text', text }]),
    message: { id: 'msg_notice', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] },
    error,
  }) as never

describe('ClaudeAdapter parity with T3 Code', () => {
  it.effect('keeps a Claude Code notice (a usage limit) out of the document', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Hi')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const notice = "You've hit your session limit · resets 3pm"
      fake.queries[0]?.push(cliNotice(notice, 'rate_limit'))
      fake.queries[0]?.push(resultFrame({ is_error: true, result: notice, api_error_status: 429 }))
      yield* until(() => ended(events).length === 1)
      // T3 reads `<synthetic>` frames as CLI notices and classifies them (ClaudeAdapterV2.ts:9882-9913).
      expect(pageText(events)).not.toContain('session limit')
    }),
  )

  it.effect('keeps a sign-in notice out of the document and out of the error text', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Hi')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const notice = 'Please run /login · API Error: 401 authentication_error'
      fake.queries[0]?.push(cliNotice(notice, 'authentication_failed'))
      fake.queries[0]?.push(resultFrame({ is_error: true, result: notice, api_error_status: 401 }))
      yield* until(() => ended(events).length === 1)
      expect(pageText(events)).not.toContain('/login')
      // The error is a class Docs words itself (present.ts); the provider's sentence is only the logged detail.
      const [end] = ended(events)
      expect(end).toMatchObject({ status: 'failed', failure: { class: 'auth' } })
    }),
  )

  it.effect('names no tool, vendor or subagent in a callout', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Look it up')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(
        assistantFrame('msg_t', [
          { type: 'tool_use', id: 'toolu_m', name: 'mcp__claude_ai_Notion__notion-search', input: { query: 'notes' } },
          {
            type: 'tool_use',
            id: 'toolu_a',
            name: 'Agent',
            input: { subagent_type: 'general-purpose', description: 'Find readings', prompt: 'Search the repo' },
          },
          {
            type: 'tool_use',
            id: 'toolu_t',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Read', status: 'pending' }] },
          },
        ]),
      )
      yield* until(() => blocks(events).length > 0)
      yield* settle
      // T3 classifies every native tool (ClaudeAdapterV2.ts:3221-3246); the page shows the kind, never the name.
      expect(pageText(events)).not.toMatch(/claude|anthropic|mcp__|subagent|TodoWrite|Used Agent|Using Agent/i)
    }),
  )

  it.effect('draws no callout for a question the card already asks', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Ask me')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const input = { questions: [{ question: 'Which week?', header: 'Week', options: [{ label: '3' }] }] }
      fake.queries[0]?.push(
        assistantFrame('msg_q', [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input }]),
      )
      fake.queries[0]!.askTool('AskUserQuestion', input, 'toolu_q')
      yield* until(() => blocks(events).some((block) => block.kind === 'approval'))
      yield* settle
      expect(blocks(events).filter((block) => block.kind === 'callout')).toEqual([])
    }),
  )

  it.effect('shows the plan it asks the person to approve', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Plan it')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]!.askTool('ExitPlanMode', { plan: '1. Read the notes\n2. Write the summary' }, 'toolu_p')
      yield* until(() => blocks(events).some((block) => block.kind === 'approval'))
      const card = blocks(events).find((block) => block.kind === 'approval')
      // T3 captures the plan from ExitPlanMode (ClaudeAdapterV2.ts:11237-11255) instead of a bare tool prompt.
      expect(card?.title).toBe('Review the plan?')
      expect(card?.body).toContain('Read the notes')
    }),
  )

  // PAR-B item 1.
  it.effect("C-6: a background task's bookkeeping result does not end the person's turn", () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Run the long job')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(
        streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working on it' } }),
      )
      // T3 drops this frame: it "ends no turn" (ClaudeAdapterV2.ts:4287-4297, :10716-10732).
      fake.queries[0]?.push(resultFrame({ origin: { kind: 'task-notification' }, num_turns: 0 }))
      yield* settle
      expect(ended(events)).toEqual([])
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)
    }),
  )

  // PAR-B item 2.
  it.effect('C-7: shows work Claude Code starts on its own as a running turn', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Start a background job')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)
      // A finished background task wakes the session with no prompt from Docs.
      fake.queries[0]?.push(assistantFrame('msg_wake', [{ type: 'text', text: 'The job finished.' }]))
      yield* until(() => blocks(events).some((block) => block.kind === 'agent'))
      // The page must show Working and Stop for it (T3 trap: "work the provider starts on its own").
      expect(started(events)).toHaveLength(2)
      // The turn starts before its answer shows.
      const answer = events.findIndex((event) => event.type === 'item.upserted' && event.item.kind === 'assistant')
      expect(events.indexOf(started(events)[1]!)).toBeLessThan(answer)
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 2)
      expect(ended(events)[1]).toMatchObject({ status: 'completed' })
    }),
  )

  // PAR-B item 3.
  it.effect('C-8: a Stop pressed before the turn started still stops it', () =>
    Effect.gen(function* () {
      const fake = makeFakeClaude({ ...HISTORY, reply: null })
      let release = () => {}
      const gate = new Promise<void>((resolve) => (release = resolve))
      // Starting a new document's process first asks whether a transcript exists; hold that answer.
      const sdk: ClaudeAdapter.ClaudeSdk = {
        ...fake.sdk,
        getSessionInfo: async (...args) => {
          await gate
          return fake.sdk.getSessionInfo(...args)
        },
      }
      const session = yield* ClaudeAdapter.make(() => Promise.resolve(sdk)).openSession
      const events: AdapterEvent[] = []
      yield* Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event))).pipe(Effect.forkScoped)
      const created = yield* session.createThread({ cwd: '/tmp', projectId: null, title: null, settings: SETTINGS })
      const sending = yield* send(session, created.threadId, 'Hi', 'turn-1').pipe(Effect.forkScoped)
      yield* settle
      const stopping = yield* session.interrupt(created.threadId, 'turn-1').pipe(Effect.forkScoped)
      yield* settle
      release()
      yield* Fiber.join(sending)
      yield* Fiber.join(stopping)
      // T3 holds the Stop until the turn exists, then stops it (adding-a-provider.md, "Stop sent before the turn started").
      expect(fake.queries[0]?.calls).toContain('interrupt')
      fake.queries[0]?.push(resultFrame({ terminal_reason: 'aborted_streaming', is_error: true }))
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]).toMatchObject({ turnId: 'turn-1', status: 'interrupted', failure: null })
    }),
  )

  // PAR-B item 6.
  it.effect('C-9: tells the page when the provider is retrying or near a limit, and the retry clears', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      yield* send(session, DOC, 'Hi')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const limit = (status: string, rateLimitType: string, uuid: string) =>
        ({
          type: 'rate_limit_event',
          rate_limit_info: { status, resetsAt: 1900000000, rateLimitType },
          uuid,
          session_id: '',
        }) as never
      fake.queries[0]?.push({
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 5000,
        error_status: 529,
        error: 'overloaded',
        uuid: 'r1',
        session_id: '',
      } as never)
      fake.queries[0]?.push(limit('allowed_warning', 'five_hour', 'w1'))
      // One warning per limit type.
      fake.queries[0]?.push(limit('allowed_warning', 'five_hour', 'w2'))
      fake.queries[0]?.push(limit('allowed_warning', 'seven_day', 'w3'))
      fake.queries[0]?.push({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 1 },
        uuid: 'c1',
        session_id: '',
      } as never)
      yield* settle
      // T3 shows a retry item that clears (ClaudeAdapterV2.ts:10103-10149) and a usage-limit notice (:9610-9695).
      const notices = items(events).flatMap((item) => (item.kind === 'notice' ? [[item.notice, item.detail]] : []))
      expect(notices).toEqual([
        ['retrying', null],
        ['warning', null],
        ['warning', null],
        ['compacted', null],
      ])
      expect(pageText(events)).not.toMatch(/overloaded|five_hour|seven_day/)

      // The reducer drops a retrying notice on the next content: the answer arrives.
      let state = S.showThread(
        S.adopt(
          S.initialState('claude', () => '/tmp'),
          'claude',
          { threadId: DOC, title: 'Doc', items: [], olderCursor: null, cwd: '/tmp', activeTurnId: null },
          0,
        ),
        'claude',
        DOC,
      )
      fake.queries[0]?.push(assistantFrame('msg_a', [{ type: 'text', text: 'Week 3 covers attention.' }]))
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)
      for (const event of events) if ('threadId' in event) state = S.applyThreadEvent(state, 'claude', event, 0)
      const titles = S.toSnapshot(state).blocks.flatMap((block) => (block.kind === 'callout' ? [block.title] : []))
      expect(titles).not.toContain('Trying again')
      expect(titles).toContain('Earlier content summarized')
    }),
  )
})
