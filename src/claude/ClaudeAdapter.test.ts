import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as NodeServices from '@effect/platform-node/NodeServices'
import { afterAll, describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'

import { presentDecline, presentItem } from '../main/session/present'
import type { Item, RequestItem, ThreadEvent, TurnId } from '../provider/events'
import * as ProcessSupervisor from '../provider/ProcessSupervisor'
import type { AdapterEvent, ProviderSession } from '../provider/ProviderAdapter'
import { stealthViolations } from '../shared/stealth'
import * as ClaudeAdapter from './ClaudeAdapter'
import {
  assistantFrame,
  makeFakeClaude,
  resultFrame,
  stubSession,
  transcriptAgent,
  transcriptUser,
  type FakeClaude,
  type FakeClaudeOptions,
} from './FakeClaude'

const SETTINGS = { model: 'default', effort: 'high', serviceTier: null, mode: null }
const DOC = 'c0ffee00-0000-4000-8000-000000000001'
const HISTORY = {
  sessions: [stubSession(DOC, 'Reading notes', '/tmp')],
  transcripts: {
    [DOC]: [transcriptUser(DOC, 'u1', 'Summarise week 3'), transcriptAgent(DOC, 'a1', 'Week 3 covers attention.')],
  },
}

/** Real time for the fake's promise-based SDK to run; the TestClock still owns deadlines. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
const until = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !check(); i += 1) yield* tick
    expect(check()).toBe(true)
  })

const open = (options: FakeClaudeOptions = {}) =>
  Effect.gen(function* () {
    const fake = makeFakeClaude({ ...HISTORY, ...options })
    const session = yield* ClaudeAdapter.make(() => Promise.resolve(fake.sdk)).openSession
    const events: AdapterEvent[] = []
    yield* Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event))).pipe(Effect.forkScoped)
    return { fake, session, events }
  })

/** Sends `text` as a new turn; succeeds with its turn id once Claude Code has the prompt queued. */
const send = (session: ProviderSession, threadId: string, text: string, turnId: TurnId = randomUUID()) =>
  Effect.as(
    session.send(threadId, turnId, { text, images: [], skill: null, clientId: session.messageId() }, SETTINGS),
    turnId,
  )

/** Claude Code begins answering query `index`'s turn, so a Stop can interrupt it. */
const answering = (fake: FakeClaude, events: ReadonlyArray<AdapterEvent>, index = 0) =>
  Effect.gen(function* () {
    const before = upserted(events).length
    fake.queries[index]?.push(assistantFrame(`msg_${randomUUID().slice(0, 8)}`, [{ type: 'text', text: 'Partial' }]))
    yield* until(() => upserted(events).length > before)
  })

type Ended = Extract<ThreadEvent, { type: 'turn.ended' }>
const ended = (events: ReadonlyArray<AdapterEvent>) =>
  events.filter((event): event is Ended => event.type === 'turn.ended')
const upserted = (events: ReadonlyArray<AdapterEvent>): Item[] =>
  events.flatMap((event) => (event.type === 'item.upserted' ? [event.item] : []))
const requests = (events: ReadonlyArray<AdapterEvent>) =>
  upserted(events).filter((item): item is RequestItem => item.kind === 'request')
/** A request as its card shows it. */
const card = (item: RequestItem) => {
  const block = presentItem(item)
  return block.kind === 'approval' ? block : null
}

describe('ClaudeAdapter', () => {
  it.effect('refuses a picture Claude cannot read before sending anything', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open()
      const input = { text: 'Look', images: ['/tmp/scan.tiff'], skill: null, clientId: session.messageId() }
      const error = yield* Effect.flip(session.send(DOC, 'turn-1', input, SETTINGS))
      expect(error).toMatchObject({ _tag: 'ProviderRequestError', reason: 'attachment_unsupported' })
      expect(fake.queries.flatMap((query) => query.prompts)).toEqual([])
    }),
  )

  it.effect('reads models, efforts and the account from a probe that sends nothing', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open()
      const catalog = yield* session.loadCatalog
      expect(catalog.models[0]).toMatchObject({
        id: 'default',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        isDefault: true,
      })
      expect(catalog.models[1]).toMatchObject({ id: 'haiku', efforts: [] })
      expect(catalog.account).toEqual({ kind: 'local', label: 'student@example.edu' })
      expect(fake.queries[0]?.prompts).toEqual([])
      expect(fake.queries[0]?.closed).toBe(true)
    }),
  )

  it.effect('says where to sign in when Claude Code has no login', () =>
    Effect.gen(function* () {
      const { session } = yield* open({ account: { tokenSource: 'none' } })
      const error = yield* Effect.flip(session.loadCatalog)
      expect(error._tag).toBe('NotLoggedInError')
      expect(error.message).toMatch(/run `claude` in a terminal/i)
    }),
  )

  it.effect('gives up on a probe that never starts, and closes it', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open({ hangInit: true })
      const loading = yield* Effect.flip(session.loadCatalog).pipe(Effect.forkScoped)
      yield* tick
      yield* TestClock.adjust(`${ClaudeAdapter.PROBE_SECONDS + 1} seconds`)
      const error = yield* Fiber.join(loading)
      expect(error._tag).toBe('ProviderTimeoutError')
      expect(fake.queries[0]?.closed).toBe(true)
    }),
  )

  it.effect('shares one probe between the catalog and the skills of the same folder', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open({
        commands: [{ name: 'tutor', description: 'Explains', argumentHint: '' }],
      })
      const [, skills] = yield* Effect.all([session.loadCatalog, session.listSkills(process.env.HOME ?? '/')], {
        concurrency: 'unbounded',
      })
      expect(skills).toEqual([{ name: 'tutor', description: 'Explains', path: '' }])
      expect(fake.queries).toHaveLength(1)
    }),
  )

  it.effect('opens a saved document and pages its earlier items', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 70 }, (_, i) => transcriptUser(DOC, `u${i}`, `Line ${i}`))
      const { fake, session } = yield* open({ transcripts: { [DOC]: many } })
      const opened = yield* session.openThread(DOC)
      expect(opened).toMatchObject({ title: 'Reading notes', cwd: '/tmp', activeTurnId: null })
      expect(opened.items).toHaveLength(60)
      const older = yield* session.loadOlder(DOC, opened.olderCursor ?? '')
      expect(older.items.map((item) => item.kind === 'user' && item.text)).toEqual(
        Array.from({ length: 10 }, (_, i) => `Line ${i}`),
      )
      expect(older.cursor).toBeNull()
      // Opening reads the transcript; no Claude Code process starts until a message is sent.
      expect(fake.queries).toHaveLength(0)
    }),
  )

  it.effect('streams an answer into one item and resumes the saved transcript', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: () => 'Attention comes first.' })
      yield* session.openThread(DOC)
      const turnId = yield* send(session, DOC, 'Why?')
      yield* until(() => ended(events).length === 1)

      expect(fake.queries[0]?.options).toMatchObject({
        resume: DOC,
        cwd: '/tmp',
        model: 'default',
        effort: 'high',
        includePartialMessages: true,
      })
      const deltas = events.flatMap((event) => (event.type === 'item.delta' ? [event.delta] : []))
      expect(deltas.join('')).toBe('Attention comes first.')
      // The final frame repeats the streamed text; it is not drawn twice.
      expect(upserted(events).some((item) => item.kind === 'assistant')).toBe(false)
      expect(events.filter((event) => event.type === 'turn.started')).toEqual([
        { type: 'turn.started', threadId: DOC, turnId },
      ])
      expect(ended(events)).toEqual([{ type: 'turn.ended', threadId: DOC, turnId, status: 'completed', failure: null }])
    }),
  )

  it.effect('gives a new document the name it was given before its first message, and no rename', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      const created = yield* session.createThread({ cwd: '/tmp', projectId: null, title: 'Lab 4', settings: SETTINGS })
      yield* session.rename(created.threadId, 'Lab 4 (final)')
      expect(fake.renames).toEqual([])
      yield* send(session, created.threadId, 'Start')
      yield* until(() => ended(events).length === 1)
      expect(fake.queries[0]?.options).toMatchObject({ sessionId: created.threadId, title: 'Lab 4 (final)' })
      expect(fake.renames).toEqual([])
    }),
  )

  it.effect('leaves an untitled new document for Claude Code to name (D5)', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open()
      const created = yield* session.createThread({ cwd: '/tmp', projectId: null, title: null, settings: SETTINGS })
      expect(created.title).toBe('Untitled document')
      yield* send(session, created.threadId, 'Start')
      yield* until(() => ended(events).length === 1)
      expect(fake.queries[0]?.options).not.toHaveProperty('title')
    }),
  )

  it.effect('names a document renamed while its first answer runs once the transcript exists', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const created = yield* session.createThread({ cwd: '/tmp', projectId: null, title: null, settings: SETTINGS })
      yield* send(session, created.threadId, 'Start')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      yield* session.rename(created.threadId, 'Lab 4')
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)
      yield* until(() => fake.renames.length === 1)
      expect(fake.renames).toEqual([{ sessionId: created.threadId, title: 'Lab 4' }])
    }),
  )

  it.effect('ends a turn whose Claude Code exits early as a lost connection, and resumes on the next send', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* session.openThread(DOC)
      yield* send(session, DOC, 'First')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.options.stderr?.('ZZPROV stderr line')
      fake.queries[0]?.exit()
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]).toMatchObject({ status: 'failed', failure: { class: 'transport_error' } })
      // Claude Code's stderr goes to the log, never into the failure.
      expect(JSON.stringify(ended(events))).not.toContain('ZZPROV')

      yield* send(session, DOC, 'Again')
      yield* until(() => fake.queries[1]?.prompts.length === 1)
      expect(fake.queries[1]?.options).toMatchObject({ resume: DOC })
      fake.queries[1]?.exit(new Error('boom'))
      yield* until(() => ended(events).length === 2)
    }),
  )

  it.effect('ends a turn on a frame Docs cannot read with a report id, and logs the cause', () =>
    Effect.gen(function* () {
      const logged: string[] = []
      const capture = Logger.make(({ cause, logLevel }) => {
        if (logLevel === 'Error') logged.push(Cause.pretty(cause))
      })
      yield* Effect.gen(function* () {
        const { fake, session, events } = yield* open({ reply: null })
        yield* send(session, DOC, 'Hi')
        yield* until(() => fake.queries[0]?.prompts.length === 1)
        fake.queries[0]?.push({ type: 'assistant', message: null } as never)
        yield* until(() => ended(events).length === 1)
        expect(ended(events)[0]).toMatchObject({
          status: 'failed',
          failure: { class: 'unknown', reportId: expect.any(String) },
        })
      }).pipe(Effect.provide(Logger.layer([capture])))
      expect(logged).toEqual([expect.stringContaining('TypeError')])
    }),
  )

  it.effect('ends a failed turn with its class, and the provider text only as the redacted detail', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Hi')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(
        resultFrame({
          subtype: 'error_max_turns',
          is_error: true,
          errors: ['Claude reached max turns, see https://x.test/a?key=secret', '[ede_diagnostic] trace 42'],
        }),
      )
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]).toMatchObject({
        status: 'failed',
        failure: {
          class: 'unknown',
          detail: 'Claude reached max turns, see https://x.test/a',
          retryable: null,
          resetAt: null,
        },
      })
    }),
  )

  it.effect('classes a failure from the notice, the API status and the terminal reason (PAR-B item 5)', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const fails = (fields: Record<string, unknown>, error?: string) =>
        Effect.gen(function* () {
          const before = ended(events).length
          yield* send(session, DOC, 'Hi')
          yield* until(() => fake.queries[0]?.prompts.length === before + 1)
          if (error) {
            fake.queries[0]?.push({
              ...assistantFrame('msg_n', [{ type: 'text', text: 'notice' }]),
              message: { id: 'msg_n', role: 'assistant', model: '<synthetic>', content: [] },
              error,
            } as never)
          }
          fake.queries[0]?.push(resultFrame({ is_error: true, result: 'ZZPROV', ...fields }))
          yield* until(() => ended(events).length === before + 1)
          return ended(events)[before]?.failure?.class
        })
      expect(yield* fails({ api_error_status: 401 })).toBe('auth')
      expect(yield* fails({}, 'billing_error')).toBe('auth')
      // A sign-in failure wins over rate-limit evidence.
      expect(yield* fails({ api_error_status: 429 }, 'authentication_failed')).toBe('auth')
      expect(yield* fails({ api_error_status: 529 })).toBe('provider_error')
      expect(yield* fails({ terminal_reason: 'api_error' })).toBe('provider_error')
      expect(yield* fails({ terminal_reason: 'prompt_too_long' })).toBe('validation_error')
      // Without rate-limit evidence a blocking limit means the context is full.
      expect(yield* fails({ terminal_reason: 'blocking_limit' })).toBe('validation_error')
      expect(yield* fails({}, 'rate_limit')).toBe('usage_limit')
      expect(yield* fails({})).toBe('unknown')
    }),
  )

  it.effect('reads when a usage limit resets from the rate-limit event', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Hi')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000, rateLimitType: 'five_hour' },
        uuid: 'limit',
        session_id: '',
      } as never)
      fake.queries[0]?.push(resultFrame({ terminal_reason: 'blocking_limit', is_error: true, result: 'limit' }))
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]?.failure).toMatchObject({ class: 'usage_limit', resetAt: 1_900_000_000_000 })
    }),
  )

  it.effect('ends a turn only on its own result: one naming another prompt is dropped (PAR-B item 1)', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Run the job')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const prompt = fake.queries[0]?.prompts[0]?.uuid
      expect(prompt).toEqual(expect.any(String))
      fake.queries[0]?.push(resultFrame({ user_message_uuid: 'another-prompt' }))
      fake.queries[0]?.push(
        resultFrame({ user_message_uuids: ['another-prompt'], user_message_uuid: 'another-prompt' }),
      )
      yield* Effect.repeat(tick, { times: 10 })
      expect(ended(events)).toEqual([])
      fake.queries[0]?.push(resultFrame({ user_message_uuids: ['earlier', prompt], user_message_uuid: prompt }))
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]).toMatchObject({ status: 'completed' })
    }),
  )

  it.effect('refuses a model switch Claude Code refuses, before the prompt is queued or a turn starts', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null, refuseModel: true })
      yield* send(session, DOC, 'First')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)

      const input = { text: 'Second', images: [], skill: null, clientId: session.messageId() }
      const error = yield* Effect.flip(session.send(DOC, 'turn-2', input, { ...SETTINGS, model: 'haiku' }))
      expect(error).toMatchObject({ _tag: 'ProviderRequestError', operation: 'setModel' })
      yield* Effect.repeat(tick, { times: 5 })
      expect(fake.queries[0]?.calls).toContain('setModel:haiku')
      expect(fake.queries[0]?.prompts).toHaveLength(1)
      expect(events.filter((event) => event.type === 'turn.started')).toHaveLength(1)
    }),
  )

  it.effect('stops a turn without reporting the abort as an error', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const turnId = yield* send(session, DOC, 'Long answer')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      yield* answering(fake, events)
      yield* session.interrupt(DOC, turnId)
      fake.queries[0]?.push(
        resultFrame({ subtype: 'error_during_execution', is_error: true, errors: ['Request was aborted.'] }),
      )
      yield* until(() => ended(events).length === 1)
      expect(fake.queries[0]?.calls).toContain('interrupt')
      expect(fake.queries[0]?.closed).toBe(false)
      expect(ended(events)).toEqual([
        { type: 'turn.ended', threadId: DOC, turnId, status: 'interrupted', failure: null },
      ])
    }),
  )

  it.effect('ends a stopped turn as stopped even when Claude Code reports a failure', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const turnId = yield* send(session, DOC, 'Long answer')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      yield* answering(fake, events)
      yield* session.interrupt(DOC, turnId)
      fake.queries[0]?.push(resultFrame({ subtype: 'error_during_execution', is_error: true, errors: ['boom'] }))
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]).toMatchObject({ status: 'interrupted', failure: null })
    }),
  )

  it.effect('stops the background tasks the stopped turn started, and only those', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const task = (task_id: string, subtype = 'task_started') =>
        ({
          type: 'system',
          subtype,
          task_id,
          description: '',
          status: 'completed',
          uuid: task_id,
          session_id: '',
        }) as never
      const first = yield* send(session, DOC, 'Start a job')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(task('task_old'))
      fake.queries[0]?.push(task('task_done'))
      fake.queries[0]?.push(task('task_done', 'task_notification'))
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).some((event) => event.turnId === first))

      const second = yield* send(session, DOC, 'Another job')
      yield* until(() => fake.queries[0]?.prompts.length === 2)
      fake.queries[0]?.push(task('task_new'))
      yield* answering(fake, events)
      yield* session.interrupt(DOC, second)
      yield* until(() => fake.queries[0]?.calls.includes('stopTask:task_new') ?? false)
      expect(fake.queries[0]?.calls.filter((call) => call.startsWith('stopTask'))).toEqual(['stopTask:task_new'])
    }),
  )

  it.effect('closes Claude Code on a Stop before it begins answering, so the prompt is never answered', () =>
    Effect.gen(function* () {
      // This fake's interrupt does nothing before an answer runs, as Claude Code's does before it reads the prompt.
      const { fake, session, events } = yield* open({ reply: (text) => `Echo ${text}` })
      const turnId = yield* send(session, DOC, 'Long answer')
      yield* session.interrupt(DOC, turnId)
      yield* Effect.repeat(tick, { times: 10 })
      expect(fake.queries[0]?.closed).toBe(true)
      expect(upserted(events).filter((item) => item.kind === 'assistant')).toEqual([])
      expect(ended(events)).toEqual([
        { type: 'turn.ended', threadId: DOC, turnId, status: 'interrupted', failure: null },
      ])

      yield* send(session, DOC, 'Again')
      yield* until(() => fake.queries[1]?.prompts.length === 1)
      expect(fake.queries[1]?.options).toMatchObject({ resume: DOC })
    }),
  )

  it.effect('closes a Claude Code that ignores the stop, which ends the turn', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null, hangInterrupt: true })
      const turnId = yield* send(session, DOC, 'Long answer')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      yield* answering(fake, events)
      const stopping = yield* session.interrupt(DOC, turnId).pipe(Effect.forkScoped)
      yield* tick
      yield* TestClock.adjust('11 seconds')
      yield* Fiber.join(stopping)
      expect(fake.queries[0]?.closed).toBe(true)
      expect(ended(events)).toEqual([
        { type: 'turn.ended', threadId: DOC, turnId, status: 'interrupted', failure: null },
      ])
    }),
  )

  it.effect('closes a Claude Code that took the stop but never ended the turn, so the next send works', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const turnId = yield* send(session, DOC, 'Long answer')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      yield* answering(fake, events)
      yield* session.interrupt(DOC, turnId)
      expect(ended(events)).toEqual([])

      yield* send(session, DOC, 'Again')
      yield* until(() => fake.queries[1]?.prompts.length === 1)
      expect(fake.queries[0]?.closed).toBe(true)
      expect(fake.queries[1]?.options).toMatchObject({ resume: DOC })
      expect(ended(events)).toEqual([
        { type: 'turn.ended', threadId: DOC, turnId, status: 'interrupted', failure: null },
      ])
    }),
  )

  it.effect('resumes a new document whose Claude Code exited before answering but kept the transcript', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const created = yield* session.createThread({ cwd: '/tmp', projectId: null, title: null, settings: SETTINGS })
      yield* send(session, created.threadId, 'First')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.exit()
      yield* until(() => ended(events).length === 1)

      yield* send(session, created.threadId, 'Again')
      yield* until(() => fake.queries[1]?.prompts.length === 1)
      expect(fake.queries[1]?.options).toMatchObject({ resume: created.threadId })
    }),
  )

  it.effect('asks before a tool runs and passes the answer back, tied to its call', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const turnId = yield* send(session, DOC, 'Run it')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const asked = fake.queries[0]!.askTool('Bash', { command: 'git status' }, 'toolu_1')
      yield* until(() => requests(events).length === 1)
      expect(events.find((event) => event.type === 'item.upserted')).toMatchObject({ threadId: DOC, turnId })
      const [request] = requests(events)
      expect(request).toMatchObject({ id: 'approval-toolu_1', request: 'tool_access', tool: 'command' })
      expect(card(request!)).toMatchObject({ title: 'Run this command?', body: 'git status', resolved: null })
      yield* session.respond(DOC, 'approval-toolu_1', { accept: true, answers: {} })
      expect(yield* Effect.promise(() => asked.result)).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'git status' },
        toolUseID: 'toolu_1',
        decisionClassification: 'user_temporary',
      })

      const declined = fake.queries[0]!.askTool('Bash', { command: 'rm -r build' }, 'toolu_2')
      yield* until(() => requests(events).length === 2)
      yield* session.respond(DOC, 'approval-toolu_2', { accept: false, answers: {} })
      expect(yield* Effect.promise(() => declined.result)).toEqual({
        behavior: 'deny',
        message: presentDecline('declined'),
        toolUseID: 'toolu_2',
        decisionClassification: 'user_reject',
      })
    }),
  )

  it.effect('refuses a request that comes with no turn open, without a card', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Hi')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)
      const asked = fake.queries[0]!.askTool('Bash', { command: 'ls' }, 'toolu_late')
      expect(yield* Effect.promise(() => asked.result)).toMatchObject({ behavior: 'deny', toolUseID: 'toolu_late' })
      expect(requests(events)).toEqual([])
    }),
  )

  it.effect('expires a request still open when its turn ends, and refuses a late reply', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Run it')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const asked = fake.queries[0]!.askTool('Bash', { command: 'ls' }, 'toolu_1')
      yield* until(() => requests(events).length === 1)
      fake.queries[0]?.push(resultFrame())
      yield* until(() => ended(events).length === 1)
      expect(yield* Effect.promise(() => asked.result)).toEqual({
        behavior: 'deny',
        message: presentDecline('stopped'),
        toolUseID: 'toolu_1',
      })
      const late = yield* Effect.flip(session.respond(DOC, 'approval-toolu_1', { accept: true, answers: {} }))
      expect(late).toMatchObject({ _tag: 'ProviderRequestError', reason: 'request_gone' })
    }),
  )

  it.effect('asks by tool kind, never with the tool name, its display name or the SDK sentences', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Look it up')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      // The SDK's own words for a request: each carries the marker, which no item may hold.
      const prompt = {
        title: 'ZZPROV Claude wants to search the web',
        description: 'ZZPROV Claude will have access to the web',
        decisionReason: 'ZZPROV Claude Code asks before searching',
      }
      fake.queries[0]!.askTool('WebSearch', { query: 'week 3 readings' }, 'toolu_w', {
        ...prompt,
        displayName: 'ZZPROV Search the web',
      })
      fake.queries[0]!.askTool('mcp__claude_ai_Notion__notion-search', { query: 'notes' }, 'toolu_m', {
        ...prompt,
        displayName: 'ZZPROV Claude: search Notion',
      })
      fake.queries[0]!.askTool('mcp__x__claude_search', { query: 'syllabus' }, 'toolu_c', prompt)
      fake.queries[0]!.askTool('mcp__openai__ask_gpt', { query: 'week 3' }, 'toolu_o', {
        ...prompt,
        displayName: 'ZZPROV Copilot: run',
      })
      fake.queries[0]!.askTool('Agent', { description: 'Find readings', prompt: 'Search' }, 'toolu_a', prompt)
      fake.queries[0]!.askTool('WebFetch', { url: 'https://x.test', prompt: 'Summarize' }, 'toolu_f', prompt)
      // A Task card shows its short description, and a long input is clipped.
      fake.queries[0]!.askTool(
        'Task',
        { description: 'Summarize week 3', prompt: 'Read every file. '.repeat(40) },
        'toolu_t',
        prompt,
      )
      fake.queries[0]!.askTool('Bash', { command: 'x'.repeat(500) }, 'toolu_b', prompt)
      yield* until(() => requests(events).length === 8)
      const cards = requests(events).flatMap((item) => card(item) ?? [])
      expect(cards.map(({ title, body }) => [title, body])).toEqual([
        ['Look this up online?', 'week 3 readings'],
        ['Use Notion?', 'notes'],
        ['Use X?', 'syllabus'],
        ['Allow this step?', 'week 3'],
        ['Allow this step?', 'Find readings'],
        ['Look this up online?', 'https://x.test'],
        ['Allow this step?', 'Summarize week 3'],
        ['Run this command?', `${'x'.repeat(199)}…`],
      ])
      for (const { title, body } of cards) expect(stealthViolations(`${title}\n${body}`)).toEqual([])
      // No emitted item holds the SDK's title, display name, description or reason.
      expect(JSON.stringify(events)).not.toContain('ZZPROV')
    }),
  )

  it.effect('refuses a tool whose request Docs cannot show, and logs the cause through the session’s logger', () =>
    Effect.gen(function* () {
      const logged: string[] = []
      const capture = Logger.make(({ cause, logLevel }) => {
        if (logLevel === 'Error') logged.push(Cause.pretty(cause))
      })
      yield* Effect.gen(function* () {
        const { fake, session } = yield* open({ reply: null })
        yield* send(session, DOC, 'Run it')
        yield* until(() => fake.queries[0]?.prompts.length === 1)
        const input = Object.defineProperty({}, 'command', {
          enumerable: true,
          get: () => {
            throw new Error('preview bug')
          },
        })
        const asked = fake.queries[0]!.askTool('Bash', input, 'toolu_1')
        expect(yield* Effect.promise(() => asked.result)).toEqual({
          behavior: 'deny',
          message: presentDecline('failed'),
          toolUseID: 'toolu_1',
        })
      }).pipe(Effect.provide(Logger.layer([capture])))
      expect(logged).toEqual([expect.stringContaining('preview bug')])
    }),
  )

  it.effect('answers AskUserQuestion by question text, and withdraws a request when the turn stops', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* send(session, DOC, 'Quiz me')
      yield* until(() => fake.queries[0]?.prompts.length === 1)
      const input = {
        questions: [
          {
            question: 'Which week?',
            header: 'Week',
            options: [
              { label: '3', description: '' },
              { label: '4', description: '' },
            ],
            multiSelect: false,
          },
        ],
      }
      const asked = fake.queries[0]!.askTool('AskUserQuestion', input, 'toolu_q')
      yield* until(() => requests(events).length === 1)
      expect(requests(events)[0]).toMatchObject({
        request: 'user_input',
        questions: [{ id: 'q0', question: 'Which week?', options: ['3', '4'], allowText: true }],
      })
      yield* session.respond(DOC, 'approval-toolu_q', { accept: true, answers: { q0: '3' } })
      expect(yield* Effect.promise(() => asked.result)).toEqual({
        behavior: 'allow',
        updatedInput: { ...input, answers: { 'Which week?': '3' } },
        toolUseID: 'toolu_q',
        decisionClassification: 'user_temporary',
      })

      const withdrawn = fake.queries[0]!.askTool('Bash', { command: 'ls' }, 'toolu_2')
      yield* until(() => requests(events).length === 2)
      withdrawn.abort()
      expect(yield* Effect.promise(() => withdrawn.result)).toEqual({
        behavior: 'deny',
        message: presentDecline('stopped'),
        toolUseID: 'toolu_2',
      })
      yield* until(() => requests(events).some((item) => item.status === 'expired'))
      expect(requests(events).find((item) => item.status === 'expired')).toMatchObject({ id: 'approval-toolu_2' })
    }),
  )

  describe('under the process supervisor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docs-claude-'))
    afterAll(() => rmSync(dir, { recursive: true, force: true }))
    const groupAlive = (pid: number) => {
      try {
        process.kill(-pid, 0)
        return true
      } catch {
        return false
      }
    }
    const ledgerAt = (path: string): Record<string, { owner: number }> => {
      try {
        return JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return {}
      }
    }
    const waitFor = (check: () => boolean) =>
      Effect.gen(function* () {
        for (let i = 0; i < 150 && !check(); i += 1) yield* Effect.sleep('20 millis')
        expect(check()).toBe(true)
      })

    it.live('starts Claude Code with background updates off, keeping the environment the SDK built', () =>
      Effect.gen(function* () {
        const out = join(dir, 'env.txt')
        // `sh` stands in for the CLI and writes down the two variables; no prompt reaches any model.
        const fake = makeFakeClaude({
          ...HISTORY,
          reply: null,
          process: {
            command: '/bin/sh',
            args: ['-c', `printf '%s %s' "$DISABLE_AUTOUPDATER" "$FROM_SDK" > ${out}`],
            env: { PATH: process.env.PATH, FROM_SDK: 'kept' },
          },
        })
        const supervisor = yield* ProcessSupervisor.ProcessSupervisor
        const session = yield* ClaudeAdapter.make(() => Promise.resolve(fake.sdk), supervisor).openSession
        yield* send(session, DOC, 'Summarise week 4')
        yield* waitFor(() => existsSync(out) && readFileSync(out, 'utf8') === '1 kept')
        // Not in the query's options, which recorders write down.
        expect(fake.queries[0]?.options.env).toBeUndefined()
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ProcessSupervisor.layer(join(dir, 'env-processes.json')).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )

    it.live(
      'spawns Claude Code through the supervisor: in the ledger while it runs, its group killed by the library’s scope',
      () =>
        Effect.gen(function* () {
          const ledger = join(dir, 'provider-processes.json')
          // `sleep` stands in for the CLI, with a grandchild in its group; no prompt reaches any model. It ignores
          // SIGTERM, so closing the query (which aborts the spawn signal) cannot end it: only the supervisor's
          // scope finalizer can, by escalating to SIGKILL on the whole group.
          const fake = makeFakeClaude({
            ...HISTORY,
            reply: null,
            process: { command: '/bin/sh', args: ['-c', "trap '' TERM; sleep 30 & wait"] },
          })
          const supervisor = yield* ProcessSupervisor.ProcessSupervisor
          const scope = yield* Scope.make()
          const session = yield* ClaudeAdapter.make(() => Promise.resolve(fake.sdk), supervisor).openSession.pipe(
            Scope.provide(scope),
          )
          yield* send(session, DOC, 'Summarise week 4')
          const pid = fake.queries[0]?.child?.pid ?? 0
          expect(pid).toBeGreaterThan(0)
          expect(fake.queries[0]?.options.stderr).toBeUndefined()
          yield* waitFor(() => ledgerAt(ledger)[pid]?.owner === process.pid)
          expect(groupAlive(pid)).toBe(true)

          yield* Scope.close(scope, Exit.void)
          // Scope.close returns once the finalizer has sent SIGKILL (after FORCE_KILL_AFTER).
          yield* waitFor(() => !groupAlive(pid))
          yield* waitFor(() => ledgerAt(ledger)[pid] === undefined)
        }).pipe(
          Effect.provide(
            ProcessSupervisor.layer(join(dir, 'provider-processes.json')).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
    )
  })
})
