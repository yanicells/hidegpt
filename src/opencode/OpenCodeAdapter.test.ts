import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Logger from 'effect/Logger'
import * as References from 'effect/References'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'

import { BinaryMissingError } from '../provider/errors'
import type { AdapterEvent, ProviderSession } from '../provider/ProviderAdapter'
import type { ProcessSupervisor, SpawnOptions } from '../provider/ProcessSupervisor'
import {
  agentMessage,
  makeFakeOpenCode,
  stubSession,
  userMessage,
  type FakeOpenCode,
  type FakeOpenCodeOptions,
} from './FakeOpenCode'
import { providerFailure, toDoc } from './mapping'
import * as OpenCodeAdapter from './OpenCodeAdapter'

const SETTINGS = { model: 'fake/model-a', effort: null, serviceTier: null, mode: 'build' }
const SESSION = 'ses_1'
const HISTORY = {
  sessions: [stubSession(SESSION, 'Reading notes', '/tmp/course')],
  messages: {
    [SESSION]: [
      userMessage(SESSION, 'msg_000000000001u', 'Summarise week 3'),
      agentMessage(SESSION, 'msg_000000000002a', 'Week 3 covers attention.'),
    ],
  },
}

/** Real time for the fake's promise-based HTTP and SSE to run; the TestClock still owns timeouts. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
const until = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !check(); i += 1) yield* tick
    expect(check()).toBe(true)
  })

/** Opens a session against the in-process server; events are collected as they arrive. */
const open = (options: FakeOpenCodeOptions = {}) =>
  Effect.gen(function* () {
    const fake = makeFakeOpenCode({ ...HISTORY, ...options })
    const session = yield* OpenCodeAdapter.make(fake.connect).openSession
    const events: AdapterEvent[] = []
    yield* Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event))).pipe(Effect.forkScoped)
    return { fake, session, events }
  })

/** `open`, with the document open: only an open document's turns are reported, as in the app. */
const openDoc = (options: FakeOpenCodeOptions = {}) =>
  Effect.gen(function* () {
    const opened = yield* open(options)
    yield* opened.session.openThread(SESSION)
    return opened
  })

let turns = 0
/** Sends `text` as a new turn; returns the turn's id and the message id Docs sent. */
const send = (session: ProviderSession, text: string, images: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const clientId = session.messageId()
    const turnId = `turn-${(turns += 1)}`
    yield* session.send(SESSION, turnId, { text, images, skill: null, clientId }, SETTINGS)
    return { turnId, clientId }
  })

const ended = (events: ReadonlyArray<AdapterEvent>) => events.filter((event) => event.type === 'turn.ended')
const items = (events: ReadonlyArray<AdapterEvent>) =>
  events.flatMap((event) => (event.type === 'item.upserted' ? [event.item] : []))

const requested = (fake: FakeOpenCode, method: string, path: string) =>
  fake.requests.filter((request) => request.method === method && request.path === path)

const permission = (id: string, sessionID = SESSION) => ({
  id,
  sessionID,
  permission: 'bash',
  patterns: ['git status'],
  metadata: {},
  always: [],
})

/** A supervisor that records what it was asked to spawn, then fails as if the binary were missing. */
const recordingSupervisor = () => {
  const spawned: SpawnOptions[] = []
  const spawn = (options: SpawnOptions) => {
    spawned.push(options)
    return Effect.fail(new BinaryMissingError({ provider: options.provider, command: options.command }))
  }
  return { spawned, supervisor: { spawn } as unknown as ProcessSupervisor['Service'] }
}

describe('OpenCodeAdapter', () => {
  it.effect('starts OpenCode with self-update off, beside its password', () =>
    Effect.gen(function* () {
      const { spawned, supervisor } = recordingSupervisor()
      yield* Effect.flip(Effect.scoped(OpenCodeAdapter.spawnServer(supervisor)))
      expect(spawned[0]?.env).toEqual({
        OPENCODE_SERVER_PASSWORD: expect.any(String),
        OPENCODE_DISABLE_AUTOUPDATE: '1',
      })
    }),
  )

  it.effect('loads models, the default model and the primary agents', () =>
    Effect.gen(function* () {
      const { session } = yield* open()
      const catalog = yield* session.loadCatalog
      expect(catalog.models).toMatchObject([{ id: 'fake/model-a', label: 'Model A', isDefault: true }])
      expect(catalog.modes).toEqual([{ id: 'build', label: 'build' }])
      expect(catalog.defaultMode).toBe('build')
      expect(catalog.account).toBeNull()
    }),
  )

  it.effect('surfaces a library with no model providers instead of showing it empty', () =>
    Effect.gen(function* () {
      const { session } = yield* open({ providers: [] })
      const error = yield* Effect.flip(session.loadCatalog)
      expect(error._tag).toBe('NotLoggedInError')
      expect(error.message).toMatch(/opencode auth login/)
    }),
  )

  it.effect('streams a turn under the id Docs sent, without re-reading the messages', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: () => 'Attention comes first.' })
      yield* session.openThread(SESSION)
      const reads = requested(fake, 'GET', `/session/${SESSION}/message`).length
      const { clientId } = yield* send(session, 'Why?')
      yield* until(() => ended(events).length > 0)

      const prompt = requested(fake, 'POST', `/session/${SESSION}/prompt_async`)[0]
      expect(prompt?.body).toMatchObject({
        messageID: clientId,
        model: { providerID: 'fake', modelID: 'model-a' },
        agent: 'build',
      })
      expect(prompt?.query.get('directory')).toBe('/tmp/course')
      expect(clientId).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/)
      // The echo already shows the question: no user item, and no extra GET to reconcile it.
      expect(items(events).some((item) => item.kind === 'user')).toBe(false)
      expect(requested(fake, 'GET', `/session/${SESSION}/message`).length).toBe(reads)

      const deltas = events.flatMap((event) => (event.type === 'item.delta' ? [event.delta] : []))
      expect(deltas.join('')).toBe('Attention comes first.')
      expect(items(events).at(-1)).toMatchObject({ kind: 'assistant', text: 'Attention comes first.', phase: 'final' })
      expect(events.map((event) => event.type)).toContain('turn.started')
      expect(ended(events)).toEqual([
        { type: 'turn.ended', threadId: SESSION, turnId: expect.any(String), status: 'completed', failure: null },
      ])
    }),
  )

  it.effect('never shows reasoning, even though its deltas use the text field', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* openDoc({ reply: null })
      yield* send(session, 'Think')
      const part = {
        id: 'prt_r',
        sessionID: SESSION,
        messageID: 'msg_r',
        type: 'reasoning' as const,
        text: '',
        time: { start: 0 },
      }
      fake.push({ id: 'evt_1', type: 'message.part.updated', properties: { sessionID: SESSION, part, time: 0 } })
      fake.push({
        id: 'evt_2',
        type: 'message.part.delta',
        properties: { sessionID: SESSION, messageID: 'msg_r', partID: 'prt_r', field: 'text', delta: 'secret plan' },
      })
      fake.finish(SESSION)
      yield* until(() => ended(events).length > 0)
      expect(events.filter((event) => event.type === 'item.delta' || event.type === 'item.upserted')).toEqual([])
    }),
  )

  it.effect('shows a question typed in another client (the OpenCode TUI)', () =>
    Effect.gen(function* () {
      const { fake, events } = yield* openDoc({ reply: null })
      const message = userMessage(SESSION, 'msg_tui', 'Typed in the terminal')
      fake.push({ id: 'evt_m', type: 'message.updated', properties: { sessionID: SESSION, info: message.info } })
      fake.push({
        id: 'evt_p',
        type: 'message.part.updated',
        properties: { sessionID: SESSION, part: message.parts[0]!, time: 0 },
      })
      yield* until(() => items(events).length > 0)
      expect(items(events)[0]).toEqual({ kind: 'user', id: 'msg_tui', text: 'Typed in the terminal' })
    }),
  )

  it.effect('adds no duplicate question when the server ignores the id Docs sent', () =>
    Effect.gen(function* () {
      const { session, events } = yield* openDoc({ ignoreMessageIds: true, reply: () => 'Ok.' })
      yield* send(session, 'From Docs')
      yield* until(() => ended(events).length > 0)
      expect(items(events).some((item) => item.kind === 'user')).toBe(false)
    }),
  )

  it.effect('restores approvals that were already waiting when the document opens', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      fake.permissions.push(permission('per_1'), permission('per_other', 'ses_elsewhere'))
      const opened = yield* session.openThread(SESSION)
      const approvals = opened.items.filter((item) => item.kind === 'request')
      expect(approvals).toMatchObject([
        { id: 'approval-per_1', request: 'command', status: 'pending', subject: 'git status', detail: 'bash' },
      ])

      yield* session.respond(SESSION, 'approval-per_1', { accept: true, answers: {} })
      expect(requested(fake, 'POST', '/permission/per_1/reply')[0]?.body).toEqual({ reply: 'once' })
      yield* until(() => fake.permissions.length === 1)
      yield* Effect.repeat(tick, { times: 5 })
      // Docs answered it, so the server's `replied` event is not reported as news.
      expect(items(events)).toEqual([])
    }),
  )

  it.effect('keeps an approval open when OpenCode does not take the answer', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      fake.replyResult = false
      fake.permissions.push(permission('per_2'))
      fake.push({ id: 'evt_p', type: 'permission.asked', properties: permission('per_2') })
      yield* until(() => items(events).some((item) => item.kind === 'request'))

      const failed = yield* Effect.flip(session.respond(SESSION, 'approval-per_2', { accept: true, answers: {} }))
      expect(failed).toMatchObject({ _tag: 'ProviderRequestError', reason: 'answer_refused' })
      fake.replyResult = true
      yield* session.respond(SESSION, 'approval-per_2', { accept: true, answers: {} })
      expect(requested(fake, 'POST', '/permission/per_2/reply')).toHaveLength(2)
    }),
  )

  it.effect('answers questions in order, and routes a subagent question to the open document', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      const child = stubSession('ses_child', 'Subtask', '/tmp/course')
      fake.push({
        id: 'evt_c',
        type: 'session.created',
        properties: { sessionID: child.id, info: { ...child, parentID: SESSION } },
      })
      const request = {
        id: 'que_1',
        sessionID: 'ses_child',
        questions: [
          { question: 'Which week?', header: 'Week', options: [{ label: '3', description: '' }] },
          { question: 'Anything else?', header: 'Extra', options: [] },
        ],
      }
      fake.questions.push(request)
      fake.push({ id: 'evt_q', type: 'question.asked', properties: request })
      yield* until(() => items(events).some((item) => item.kind === 'request'))
      expect(events.find((event) => event.type === 'item.upserted')).toMatchObject({
        threadId: SESSION,
        item: { id: 'approval-que_1', request: 'user_input' },
      })

      yield* session.respond(SESSION, 'approval-que_1', { accept: true, answers: { q0: '3' } })
      expect(requested(fake, 'POST', '/question/que_1/reply')[0]?.body).toEqual({ answers: [['3'], []] })
    }),
  )

  it.effect('resubscribes when the update stream closes, and reloads the open document', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* open({ reply: null })
      yield* session.openThread(SESSION)
      fake.endStreams()
      yield* TestClock.adjust('1 second')
      yield* until(() => events.some((event) => event.type === 'thread.reset'))
      expect(fake.subscriptions()).toBe(2)
      expect(events.find((event) => event.type === 'thread.reset')).toMatchObject({
        threadId: SESSION,
        activeTurnId: null,
        items: [{ kind: 'user' }, { kind: 'assistant' }],
      })
    }),
  )

  it.effect('treats a silent stream as stalled and resubscribes', () =>
    Effect.gen(function* () {
      const { fake } = yield* open({ reply: null })
      yield* tick
      yield* TestClock.adjust(OpenCodeAdapter.WATCHDOG)
      yield* TestClock.adjust('1 second')
      yield* until(() => fake.subscriptions() === 2)
    }),
  )

  it.effect('ends the session when the server process exits', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open()
      const exit = yield* session.awaitExit.pipe(Effect.exit, Effect.forkScoped)
      fake.exit(1)
      const result = yield* Fiber.join(exit)
      expect(Exit.isFailure(result) && Exit.hasFails(result)).toBe(true)
      const error = yield* Effect.flip(session.awaitExit)
      expect(error._tag).toBe('ProcessExitedError')
    }),
  )

  it.effect('a defect while reading updates ends the session with a plain sentence and a logged report', () => {
    const logged: string[] = []
    const capture = Logger.make(({ cause, logLevel }) => {
      if (logLevel === 'Error') logged.push(Cause.pretty(cause))
    })
    return Effect.gen(function* () {
      const { fake, session } = yield* openDoc()
      // A malformed update: reading `info.role` throws inside the event mapping.
      fake.push({ id: 'evt_bad', type: 'message.updated', properties: { sessionID: SESSION } } as never)
      const error = yield* Effect.flip(session.awaitExit)
      expect(error).toMatchObject({
        _tag: 'ProviderDefectError',
        message: 'Something went wrong. Docs saved a report and is reconnecting.',
      })
      expect(logged).toEqual([expect.stringContaining("reading 'role'")])
    }).pipe(Effect.provide(Logger.layer([capture])))
  })

  it.effect('times out a request the server never answers', () =>
    Effect.gen(function* () {
      const hold = new Promise<void>(() => {})
      const { session } = yield* open({ hold: (method, path) => (path === `/session/${SESSION}` ? hold : undefined) })
      const opening = yield* Effect.flip(session.openThread(SESSION)).pipe(Effect.forkScoped)
      yield* tick
      yield* TestClock.adjust('31 seconds')
      const error = yield* Fiber.join(opening)
      expect(error._tag).toBe('ProviderTimeoutError')
    }),
  )

  it.effect('sends a chosen skill as a hidden part and shows its name when reopened', () =>
    Effect.gen(function* () {
      const skill = {
        name: 'tutor',
        description: 'Explains slowly',
        location: '/skills/tutor/SKILL.md',
        content: 'Go slowly.',
      }
      const { fake, session } = yield* open({ reply: null, skills: [skill] })
      const [listed] = yield* session.listSkills('/tmp/course')
      yield* session.send(
        SESSION,
        'turn-skill',
        { text: 'Explain', images: [], skill: listed ?? null, clientId: session.messageId() },
        SETTINGS,
      )

      const parts = (
        requested(fake, 'POST', `/session/${SESSION}/prompt_async`)[0]!.body as {
          parts: Array<{ synthetic?: boolean; text: string }>
        }
      ).parts
      expect(parts[1]).toMatchObject({ synthetic: true })
      expect(parts[1]?.text).toContain('Go slowly.')
      const reopened = yield* session.openThread(SESSION)
      expect(reopened.items.at(-1)).toMatchObject({ kind: 'user', text: 'Explain', skills: ['tutor'] })
    }),
  )

  it.effect('titles a document OpenCode has not named "Untitled document", not after its first message', () =>
    Effect.gen(function* () {
      // OpenCode's own default title for a session its title step has not renamed yet.
      const unnamed = 'New session - 2026-11-27T10:04:12.345Z'
      const { fake, session, events } = yield* open({ sessions: [stubSession(SESSION, unnamed, '/tmp/course')] })
      const opened = yield* session.openThread(SESSION)
      expect(opened.title).toBe('Untitled document')
      expect(opened.items[0]).toMatchObject({ kind: 'user', text: 'Summarise week 3' })
      // Home's list gives it no name either.
      expect(toDoc(stubSession(SESSION, unnamed))).toMatchObject({ name: null, preview: 'Untitled document' })
      expect(toDoc(stubSession(SESSION, ''))).toMatchObject({ name: null, preview: 'Untitled document' })
      // A new document's default title never reaches the header; the real name does once OpenCode sets it.
      const update = (id: string, title: string) =>
        fake.push({
          id,
          type: 'session.updated',
          properties: { sessionID: 'ses_new', info: stubSession('ses_new', title, '/tmp/course') },
        })
      update('evt_t1', 'New session - 2026-11-27T10:05:00.000Z')
      update('evt_t2', 'Week 4 plan')
      yield* until(() => events.some((event) => event.type === 'thread.renamed'))
      expect(events.filter((event) => event.type === 'thread.renamed')).toEqual([
        { type: 'thread.renamed', threadId: 'ses_new', title: 'Week 4 plan' },
      ])
    }),
  )
  it.effect('puts an error with no session on the banner in Docs words, and logs it under the same report id', () => {
    const logged: Array<Record<string, unknown>> = []
    const capture = Logger.make(({ fiber, logLevel, message }) => {
      if (logLevel === 'Warn' && String(message) === 'Provider error')
        logged.push({ ...fiber.getRef(References.CurrentLogAnnotations) })
    })
    return Effect.gen(function* () {
      const { fake, events } = yield* open({ reply: null })
      fake.push({
        id: 'evt_e',
        type: 'session.error',
        properties: { error: { name: 'ProviderAuthError', data: { providerID: 'openai', message: 'Bad key' } } },
      })
      yield* until(() => events.some((event) => event.type === 'notice'))
      const notice = events.find((event) => event.type === 'notice')
      const reportId =
        /^This account signs in outside Docs\. Sign in, then use Tools → Refresh\. \(Report ([0-9a-f]{8})\)$/.exec(
          notice?.type === 'notice' ? notice.message : '',
        )?.[1]
      expect(reportId).toBeDefined()
      expect(logged).toEqual([expect.objectContaining({ reportId, failureClass: 'auth', detail: 'Bad key' })])
    }).pipe(Effect.provide(Logger.layer([capture])))
  })

  it.effect('ends the turn with the model error, but not when Docs stopped it', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* openDoc({ reply: null })
      yield* send(session, 'First')
      fake.push({
        id: 'evt_e',
        type: 'session.error',
        properties: {
          sessionID: SESSION,
          error: { name: 'APIError', data: { message: 'Overloaded.', statusCode: 503, isRetryable: true } },
        },
      })
      fake.finish(SESSION)
      yield* until(() => ended(events).length > 0)
      expect(ended(events)).toMatchObject([
        { status: 'failed', failure: { class: 'provider_error', detail: 'Overloaded.', retryable: true } },
      ])

      events.length = 0
      const { turnId } = yield* send(session, 'Second')
      yield* session.interrupt(SESSION, turnId)
      yield* until(() => ended(events).length > 0)
      expect(requested(fake, 'POST', `/session/${SESSION}/abort`)).toHaveLength(1)
      expect(ended(events)).toEqual([
        { type: 'turn.ended', threadId: SESSION, turnId, status: 'interrupted', failure: null },
      ])
    }),
  )

  it.effect('starts a turn once, however often OpenCode repeats busy or retry', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* openDoc({ reply: null })
      const status = (id: string, type: 'busy' | 'retry' | 'idle') =>
        fake.push({
          id,
          type: 'session.status',
          properties: {
            sessionID: SESSION,
            status: type === 'retry' ? { type, attempt: 1, message: 'Overloaded', next: 0 } : { type },
          },
        })
      const started = () => events.filter((event) => event.type === 'turn.started').length
      yield* send(session, 'First')
      yield* until(() => started() === 1)
      status('evt_s1', 'retry')
      status('evt_s2', 'busy')
      status('evt_s3', 'idle')
      yield* until(() => ended(events).length === 1)
      expect(started()).toBe(1)

      // OpenCode starts working on its own (a queued prompt from another client): adopted as a new turn.
      status('evt_s4', 'busy')
      yield* until(() => started() === 2)
    }),
  )

  it.effect("reports no turn for a subagent's session, only for the open document", () =>
    Effect.gen(function* () {
      const { fake, events } = yield* openDoc({ reply: null })
      const child = { ...stubSession('ses_child', 'Subtask', '/tmp/course'), parentID: SESSION }
      fake.push({ id: 'evt_c', type: 'session.created', properties: { sessionID: child.id, info: child } })
      fake.push({
        id: 'evt_cb',
        type: 'session.status',
        properties: { sessionID: child.id, status: { type: 'busy' } },
      })
      fake.finish(child.id)
      fake.push({
        id: 'evt_ce',
        type: 'session.error',
        properties: {
          sessionID: child.id,
          error: { name: 'APIError', data: { message: 'x', statusCode: 500, isRetryable: true } },
        },
      })
      yield* Effect.repeat(tick, { times: 10 })
      expect(events.filter((event) => event.type.startsWith('turn.'))).toEqual([])
    }),
  )

  it.effect('fails every open turn on an error that names no session', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* openDoc({ reply: null })
      yield* send(session, 'First')
      yield* until(() => events.some((event) => event.type === 'turn.started'))
      fake.push({
        id: 'evt_e',
        type: 'session.error',
        properties: { error: { name: 'APIError', data: { message: 'Down.', statusCode: 502, isRetryable: true } } },
      })
      yield* until(() => ended(events).length > 0)
      expect(ended(events)).toMatchObject([{ status: 'failed', failure: { class: 'provider_error' } }])
      // The failure is the turn's: no banner besides it.
      expect(events.some((event) => event.type === 'notice')).toBe(false)
    }),
  )

  it.effect('rides out a context overflow OpenCode compacts, and fails a turn that idles before it does', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* openDoc({ reply: null })
      const overflow = (id: string) =>
        fake.push({
          id,
          type: 'session.error',
          properties: { sessionID: SESSION, error: { name: 'ContextOverflowError', data: { message: 'Too long' } } },
        })
      yield* send(session, 'First')
      overflow('evt_o1')
      fake.push({ id: 'evt_k', type: 'session.compacted', properties: { sessionID: SESSION } })
      fake.finish(SESSION)
      yield* until(() => ended(events).length === 1)
      expect(ended(events)[0]).toMatchObject({ status: 'completed' })
      expect(items(events)).toContainEqual({
        kind: 'notice',
        id: expect.any(String),
        notice: 'compacted',
        detail: null,
      })

      yield* send(session, 'Second')
      overflow('evt_o2')
      fake.finish(SESSION)
      yield* until(() => ended(events).length === 2)
      expect(ended(events)[1]).toMatchObject({ status: 'failed', failure: { class: 'validation_error' } })
    }),
  )

  it.effect('expires a request still open when its turn ends, and refuses a late answer', () =>
    Effect.gen(function* () {
      const { fake, session, events } = yield* openDoc({ reply: null })
      yield* send(session, 'First')
      fake.permissions.push(permission('per_late'))
      fake.push({ id: 'evt_p', type: 'permission.asked', properties: permission('per_late') })
      yield* until(() => items(events).some((item) => item.kind === 'request'))
      fake.finish(SESSION)
      yield* until(() => ended(events).length > 0)
      const late = yield* Effect.flip(session.respond(SESSION, 'approval-per_late', { accept: true, answers: {} }))
      expect(late).toMatchObject({ reason: 'request_gone' })
      expect(requested(fake, 'POST', '/permission/per_late/reply')).toEqual([])
    }),
  )

  it.effect('attaches an image read off disk, and refuses a type the model cannot take', () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), 'hidegpt-opencode-'))
      const png = join(dir, 'chart.png')
      writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const pdf = join(dir, 'notes.pdf')
      writeFileSync(pdf, 'notes')
      const { fake, session, events } = yield* openDoc({ reply: () => 'Seen.' })
      yield* send(session, 'Look', [png])
      yield* until(() => ended(events).length > 0)
      const parts = (
        requested(fake, 'POST', `/session/${SESSION}/prompt_async`)[0]!.body as {
          parts: Array<{ type: string; mime?: string; url?: string; filename?: string }>
        }
      ).parts
      expect(parts[1]).toEqual({
        type: 'file',
        mime: 'image/png',
        filename: 'chart.png',
        url: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`,
      })
      const refused = yield* Effect.flip(send(session, 'And this', [pdf]))
      expect(refused).toMatchObject({ _tag: 'ProviderRequestError', reason: 'attachment_unsupported' })
      const missing = yield* Effect.flip(send(session, 'And this', [join(dir, 'gone.png')]))
      expect(missing).toMatchObject({ reason: 'attachment_unreadable' })
      expect(requested(fake, 'POST', `/session/${SESSION}/prompt_async`)).toHaveLength(1)
    }),
  )

  it.effect('declines a permission with a reject reply and a question with reject', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open({ reply: null })
      fake.permissions.push(permission('per_3'))
      fake.questions.push({
        id: 'que_2',
        sessionID: SESSION,
        questions: [{ question: 'Go on?', header: 'Go', options: [] }],
      })
      yield* session.openThread(SESSION)
      yield* session.respond(SESSION, 'approval-per_3', { accept: false, answers: {} })
      yield* session.respond(SESSION, 'approval-que_2', { accept: false, answers: {} })
      expect(requested(fake, 'POST', '/permission/per_3/reply')[0]?.body).toEqual({ reply: 'reject' })
      expect(requested(fake, 'POST', '/question/que_2/reject')).toHaveLength(1)
      // A second answer for the same request is refused locally.
      const again = yield* Effect.flip(session.respond(SESSION, 'approval-per_3', { accept: true, answers: {} }))
      expect(again).toMatchObject({ reason: 'request_gone' })
    }),
  )

  it.effect('reports a turn the server refuses, in Docs words', () =>
    Effect.gen(function* () {
      const { session } = yield* open({ reply: null })
      const error = yield* Effect.flip(
        session.send(
          'ses_missing',
          'turn-missing',
          { text: 'Hi', images: [], skill: null, clientId: session.messageId() },
          SETTINGS,
        ),
      )
      expect(error).toMatchObject({ _tag: 'ProviderRequestError', reason: 'document_missing' })
    }),
  )

  it.effect('creates a document in the chosen folder and saves renames', () =>
    Effect.gen(function* () {
      const { fake, session } = yield* open({ reply: null })
      const created = yield* session.createThread({
        cwd: '/tmp/new',
        projectId: null,
        title: 'Lab 4',
        settings: SETTINGS,
      })
      const create = requested(fake, 'POST', '/session')[0]
      expect(create?.query.get('directory')).toBe('/tmp/new')
      expect(create?.body).toMatchObject({
        title: 'Lab 4',
        agent: 'build',
        model: { providerID: 'fake', id: 'model-a' },
      })
      yield* session.rename(created.threadId, 'Lab 4 (final)')
      expect(requested(fake, 'PATCH', `/session/${created.threadId}`)[0]?.body).toEqual({ title: 'Lab 4 (final)' })
    }),
  )

  it.effect('pages earlier messages with the server cursor', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 70 }, (_, i) =>
        userMessage(SESSION, `msg_${String(i).padStart(12, '0')}`, `Line ${i}`),
      )
      const { session } = yield* open({ messages: { [SESSION]: many } })
      const opened = yield* session.openThread(SESSION)
      expect(opened.items).toHaveLength(60)
      expect(opened.olderCursor).not.toBeNull()
      const older = yield* session.loadOlder(SESSION, opened.olderCursor ?? '')
      expect(older.items.map((item) => item.kind === 'user' && item.text)).toEqual(
        Array.from({ length: 10 }, (_, i) => `Line ${i}`),
      )
      expect(older.cursor).toBeNull()
    }),
  )
})

describe('OpenCode errors', () => {
  // The shapes the SDK's `throwOnError` and fetch produce (see the SDK's error-interceptor).
  const rejection = (cause: unknown, message = 'opencode server failed') => new Error(message, { cause })

  it('keeps what the server said for the log, and gives the page a reason only it words', () => {
    const cases: Array<[unknown, string, string | undefined]> = [
      [
        rejection({ status: 404, body: { name: 'NotFoundError', data: { message: 'Session not found: ses_1' } } }),
        'Session not found: ses_1',
        'document_missing',
      ],
      [
        rejection({ status: 400, body: { name: 'BadRequest', data: { message: ' Model is not set up. ' } } }),
        'Model is not set up.',
        undefined,
      ],
      [rejection({ status: 500, body: { message: 'Server broke.' } }), 'Server broke.', undefined],
      [
        rejection({ status: 500, body: { data: { message: 42 } } }),
        'OpenCode did not accept that request (HTTP 500).',
        undefined,
      ],
      [
        rejection(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }), 'request failed'),
        'OpenCode is not responding.',
        undefined,
      ],
      [rejection(undefined, 'fetch failed'), 'OpenCode is not responding.', undefined],
      [rejection(undefined, 'Something else.'), 'Something else.', undefined],
      ['not an error', 'OpenCode did not accept that request.', undefined],
    ]
    const errors = cases.map(([cause]) => OpenCodeAdapter.requestError('send', cause))
    expect(errors.filter((error) => error.reason === undefined)).toHaveLength(7)
    expect(errors).toMatchObject(cases.map(([, detail, reason]) => ({ detail, ...(reason ? { reason } : {}) })))
  })

  it("classes a model provider's error, and keeps its readable text for the log", () => {
    const html = '<html><title>Bad   Gateway</title></html>'
    const quota = 'Quota exceeded, see https://x.test/billing?token=abc'
    expect(providerFailure({ name: 'APIError', data: { message: quota, statusCode: 429 } })).toEqual({
      class: 'usage_limit',
      detail: 'Quota exceeded, see https://x.test/billing',
      retryable: false,
      resetAt: null,
    })
    expect(
      providerFailure({ name: 'APIError', data: { message: '<none>', statusCode: 502, responseBody: html } }),
    ).toMatchObject({ class: 'provider_error', detail: 'Bad Gateway (HTTP 502).' })
    expect(providerFailure({ name: 'ProviderAuthError', data: { providerID: 'x', message: 'Bad key' } })).toMatchObject(
      { class: 'auth', detail: 'Bad key' },
    )
    expect(providerFailure({ name: 'APIError', data: { statusCode: 403 } })).toMatchObject({ class: 'auth' })
    expect(providerFailure({ name: 'APIError', data: { message: 7 } })).toMatchObject({
      class: 'provider_error',
      detail: 'APIError',
    })
    expect(providerFailure({ name: 'ContextOverflowError', data: {} })).toMatchObject({ class: 'validation_error' })
    expect(providerFailure({ name: 'UnknownError', data: { message: 'x' } })).toMatchObject({ class: 'unknown' })
    expect(providerFailure(undefined)).toMatchObject({ class: 'unknown', detail: 'No error was given.' })
  })
})
