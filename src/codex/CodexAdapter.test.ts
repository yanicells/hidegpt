import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Logger from 'effect/Logger'
import * as References from 'effect/References'
import * as Random from 'effect/Random'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'

import { HIDDEN_REPLY, presentError, presentFailure, presentItem } from '../main/session/present'
import { BinaryMissingError } from '../provider/errors'
import type { Item } from '../provider/events'
import type { ProcessSupervisor, SpawnOptions } from '../provider/ProcessSupervisor'
import type { AdapterEvent, ProviderSession } from '../provider/ProviderAdapter'
import { stealthViolations } from '../shared/stealth'
import { PROTOCOL_ALLOWLIST } from '../vendor/effect-codex-app-server/scripts/allowlist'
import { UPSTREAM_METHODS } from '../vendor/effect-codex-app-server/_generated/upstream.gen.ts'
import type * as CodexRpc from '../vendor/effect-codex-app-server/rpc.ts'
import * as CodexAdapter from './CodexAdapter'
import {
  agentItem,
  makeFakeCodex,
  rpcFailure,
  stubThread,
  stubTurn,
  userItem,
  type FakeCodex,
  type FakeCodexOptions,
} from './FakeCodex'

const SETTINGS = { model: null, effort: null, serviceTier: null, mode: null }

/** Opens a session against the in-process peer; events are collected as they arrive. */
const open = (options: FakeCodexOptions = {}) =>
  Effect.gen(function* () {
    const peer = makeFakeCodex(options)
    const session = yield* CodexAdapter.make(peer.connect).openSession
    const events: AdapterEvent[] = []
    yield* Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event))).pipe(Effect.forkScoped)
    return { peer, session, events }
  })

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))

const send = (session: ProviderSession, text: string, clientId = 'local-1', turnId = 'turn-1') =>
  session.send('thr_1', turnId, { text, images: [], skill: null, clientId }, SETTINGS)

/** Params of every request the client sent with `method`, in order. */
const paramsOf = (peer: FakeCodex, method: string) =>
  peer.calls.filter((call) => call.method === method).map((call) => call.params)

/** Every item the adapter upserted, in order. */
const upserts = (events: ReadonlyArray<AdapterEvent>) =>
  events.flatMap((event) => (event.type === 'item.upserted' ? [event] : []))

/** User items the adapter emitted, with the draft each one confirms. */
const userEchoes = (events: ReadonlyArray<AdapterEvent>) =>
  upserts(events).filter((event) => event.item.kind === 'user')

/** Id of the newest request item, the handle `respond` takes. */
const requestId = (events: ReadonlyArray<AdapterEvent>) =>
  upserts(events).findLast((event) => event.item.kind === 'request')?.item.id ?? ''

/** Each turn's terminal. */
const ends = (events: ReadonlyArray<AdapterEvent>) => events.filter((event) => event.type === 'turn.ended')

/** Codex starts native turn `turnId` on the document (or `threadId`) on its own. */
const started = (peer: FakeCodex, turnId: string, threadId = 'thr_1') =>
  peer.notify('turn/started', { threadId, turn: stubTurn(turnId, [], 'inProgress') })

/** Sends a server request, lets its item appear, answers it, and returns what Codex got back. */
const answerRequest = <M extends CodexRpc.ServerRequestMethod>(
  opened: { peer: FakeCodex; session: ProviderSession; events: AdapterEvent[] },
  method: M,
  params: CodexRpc.ServerRequestParamsByMethod[M],
  reply: { accept: boolean; answers: Record<string, string> },
) =>
  Effect.gen(function* () {
    const answer = yield* opened.peer.request(method, params).pipe(Effect.forkScoped)
    yield* settle
    yield* opened.session.respond('thr_1', requestId(opened.events), reply)
    return yield* Fiber.join(answer)
  })

/** The items these events build: an upsert replaces the item with its id, a delta extends its text. */
const page = (events: ReadonlyArray<AdapterEvent>) => {
  const items: Item[] = []
  for (const event of events) {
    if (event.type === 'item.upserted') {
      const at = items.findIndex((item) => item.id === event.item.id)
      if (at === -1) items.push(event.item)
      else items[at] = event.item
    } else if (event.type === 'item.delta') {
      const at = items.findIndex((item) => item.id === event.itemId)
      const item = at === -1 ? event.create : items[at]
      if (!item) continue
      const grown =
        item.kind === 'assistant'
          ? { ...item, text: item.text + event.delta }
          : item.kind === 'tool'
            ? { ...item, output: item.output + event.delta }
            : item
      if (at === -1) items.push(grown)
      else items[at] = grown
    }
  }
  return items
}

const HUMANIZER = { name: 'humanizer', description: '', path: '/tmp/skills/humanizer/SKILL.md' }

/** A supervisor that records what it was asked to spawn, then fails as if the binary were missing. */
const recordingSupervisor = () => {
  const spawned: SpawnOptions[] = []
  const spawn = (options: SpawnOptions) => {
    spawned.push(options)
    return Effect.fail(new BinaryMissingError({ provider: options.provider, command: options.command }))
  }
  return { spawned, supervisor: { spawn } as unknown as ProcessSupervisor['Service'] }
}

const subagentStarted = {
  type: 'subAgentActivity' as const,
  id: 's1',
  agentPath: 'helper',
  agentThreadId: 'thr_child',
  kind: 'started' as const,
}
const childThread = {
  ...stubThread('thr_child', ''),
  source: { subAgent: { thread_spawn: { parent_thread_id: 'thr_1', depth: 1 } } },
}

describe('CodexAdapter', () => {
  it.effect('starts the app server under the docs-desktop originator', () =>
    Effect.gen(function* () {
      const { spawned, supervisor } = recordingSupervisor()
      yield* Effect.flip(Effect.scoped(CodexAdapter.spawnAppServer(supervisor)))
      expect(spawned[0]?.env).toEqual({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'docs-desktop' })
    }),
  )

  it.effect('opts out of the notifications it drops, each one Codex defines and Docs does not handle', () =>
    Effect.gen(function* () {
      const { peer } = yield* open()
      expect(paramsOf(peer, 'initialize')[0]).toMatchObject({
        capabilities: { optOutNotificationMethods: [...CodexAdapter.OPT_OUT_NOTIFICATIONS] },
      })
      const handled: ReadonlyArray<string> = PROTOCOL_ALLOWLIST.serverNotifications
      for (const method of CodexAdapter.OPT_OUT_NOTIFICATIONS) {
        expect(UPSTREAM_METHODS, method).toContain(method)
        expect(handled, method).not.toContain(method)
      }
    }),
  )

  it.effect('loads the catalog and hides the Plan mode', () =>
    Effect.gen(function* () {
      const { session } = yield* open()
      const catalog = yield* session.loadCatalog
      expect(catalog.account).toEqual({ kind: 'chatgpt', label: 'student@school.edu' })
      expect(catalog.models.map((model) => model.id)).toEqual(['gpt-5.6-sol'])
      expect(catalog.modes).toEqual([{ id: 'Default', label: 'Default' }])
      expect(catalog.defaultMode).toBe('Default')
    }),
  )

  it.effect('streams a turn: echo confirmed by client id, deltas, then the final text', () =>
    Effect.gen(function* () {
      const { session, events } = yield* open({ reply: () => 'Hello there.' })
      yield* send(session, 'Hi')
      yield* settle
      expect(events[0]).toEqual({ type: 'turn.started', threadId: 'thr_1', turnId: 'turn-1' })
      expect(userEchoes(events)[0]).toMatchObject({ replaces: 'local-1', item: { kind: 'user', text: 'Hi' } })
      const text = events.flatMap((event) => (event.type === 'item.delta' ? [event.delta] : [])).join('')
      expect(text).toBe('Hello there.')
      expect(events.at(-2)).toMatchObject({
        type: 'item.upserted',
        turnId: 'turn-1',
        item: { kind: 'assistant', text: 'Hello there.' },
      })
      expect(events.at(-1)).toEqual({
        type: 'turn.ended',
        threadId: 'thr_1',
        turnId: 'turn-1',
        status: 'completed',
        failure: null,
      })
    }),
  )

  it.effect('never logs protocol frames, which hold prompts and answers, even at Debug', () => {
    expect(CodexAdapter.CLIENT_OPTIONS).toEqual({ logIncoming: false, logOutgoing: false })
    const logged: string[] = []
    const capture = Logger.make(({ message, fiber }) => {
      logged.push(JSON.stringify({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) }))
    })
    return Effect.gen(function* () {
      const { session, events } = yield* open({ reply: () => 'Answer-5e2a about leaves.' })
      yield* send(session, 'Prompt-9c3f why are leaves green?')
      yield* settle
      expect(events.at(-1)).toMatchObject({ type: 'turn.ended', status: 'completed' })
      expect(logged.join('\n')).not.toMatch(/Prompt-9c3f|Answer-5e2a/)
    }).pipe(Effect.provide(Logger.layer([capture])), Effect.provideService(References.MinimumLogLevel, 'Debug'))
  })

  it.effect('interrupts the running turn by its native id', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({ reply: null })
      yield* send(session, 'Long answer please')
      yield* settle
      yield* session.interrupt('thr_1', 'turn-1')
      yield* settle
      expect(paramsOf(peer, 'turn/interrupt')).toEqual([{ threadId: 'thr_1', turnId: 'turn_1' }])
      expect(ends(events)).toEqual([
        { type: 'turn.ended', threadId: 'thr_1', turnId: 'turn-1', status: 'interrupted', failure: null },
      ])
    }),
  )

  it.effect('a start Codex refused leaves its own next turn alone: adopted, never stopped', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({
        handlers: { 'turn/start': () => Effect.fail(rpcFailure('model not found')) },
      })
      expect(Exit.isFailure(yield* Effect.exit(send(session, 'Hi')))).toBe(true)
      yield* TestClock.adjust('30 seconds')
      yield* started(peer, 'turn_bg')
      yield* settle
      expect(paramsOf(peer, 'turn/interrupt')).toEqual([])
      expect(events.filter((event) => event.type === 'turn.started')).toHaveLength(1)
    }),
  )

  it.effect('a turn Codex starts after its send was given up is stopped, and stays off the page', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({
        reply: () => 'Late answer.',
        before: (method) => (method === 'turn/start' ? Effect.sleep('2 minutes') : Effect.void),
      })
      const sending = yield* Effect.forkScoped(Effect.exit(send(session, 'Hi')))
      yield* settle
      yield* TestClock.adjust('61 seconds')
      expect(Exit.isFailure(yield* Fiber.join(sending))).toBe(true)
      yield* TestClock.adjust('2 minutes')
      yield* settle
      expect(paramsOf(peer, 'turn/interrupt')).toEqual([{ threadId: 'thr_1', turnId: 'turn_1' }])
      expect(page(events).filter((item) => item.kind === 'assistant')).toEqual([])
    }),
  )

  it.effect('holds a request until the person answers, then replies with their decision', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open()
      const answer = yield* peer
        .request('item/commandExecution/requestApproval', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'cmd_1',
          command: 'ls',
          reason: 'list the folder',
          startedAtMs: 1,
        })
        .pipe(Effect.forkScoped)
      yield* settle
      expect(upserts(events)[0]?.item).toMatchObject({
        kind: 'request',
        request: 'command',
        status: 'pending',
        subject: 'ls',
        detail: 'list the folder',
      })
      const id = requestId(events)
      yield* session.respond('thr_1', id, { accept: true, answers: {} })
      expect(yield* Fiber.join(answer)).toEqual({ decision: 'accept' })
      const again = yield* Effect.exit(session.respond('thr_1', id, { accept: true, answers: {} }))
      expect(Exit.isFailure(again)).toBe(true)
    }),
  )

  it.effect('marks a request expired when Codex settles it first', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* peer
        .request('item/fileChange/requestApproval', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'p_1',
          startedAtMs: 1,
        })
        .pipe(Effect.forkScoped)
      yield* settle
      const [pending] = peer.pendingRequests()
      yield* peer.notify('serverRequest/resolved', { threadId: 'thr_1', requestId: pending })
      yield* settle
      expect(events.at(-1)).toMatchObject({
        type: 'item.upserted',
        threadId: 'thr_1',
        item: { kind: 'request', request: 'file_change', status: 'expired' },
      })
    }),
  )

  it.effect('a request still open when its turn ends is declined, and a late reply is refused', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open()
      yield* started(peer, 'turn_1')
      const answer = yield* peer
        .request('item/commandExecution/requestApproval', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'cmd_1',
          command: 'ls',
          startedAtMs: 1,
        })
        .pipe(Effect.forkScoped)
      yield* settle
      const id = requestId(events)
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_1', [], 'completed') })
      yield* settle
      expect(yield* Fiber.join(answer)).toEqual({ decision: 'decline' })
      const late = yield* Effect.flip(session.respond('thr_1', id, { accept: true, answers: {} }))
      expect(late.message).toBe('This suggestion is no longer waiting for an answer.')
    }),
  )

  it.effect('fails a request that outlives its deadline with a timeout error', () =>
    Effect.gen(function* () {
      const { session } = yield* open({ handlers: { 'thread/resume': () => Effect.never } })
      const opening = yield* Effect.forkScoped(Effect.flip(session.openThread('thr_1')))
      yield* settle
      yield* TestClock.adjust('91 seconds')
      const error = yield* Fiber.join(opening)
      expect(error).toMatchObject({ _tag: 'ProviderTimeoutError', operation: 'thread/resume', seconds: 90 })
    }),
  )

  it.effect('reports a crash with the exit code and the stderr line, and fails the open turn', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({ reply: null })
      yield* send(session, 'Hi')
      yield* settle
      const exited = yield* Effect.forkScoped(Effect.flip(session.awaitExit))
      yield* peer.exit(1, 'Error: config.toml is invalid')
      const error = yield* Fiber.join(exited)
      expect(error).toMatchObject({ _tag: 'ProcessExitedError', code: 1, stderr: 'Error: config.toml is invalid' })
      yield* settle
      expect(ends(events)).toMatchObject([{ turnId: 'turn-1', status: 'failed' }])
    }),
  )

  it.effect('a notification Docs fails to handle ends the session and fails the open turn', () =>
    Effect.gen(function* () {
      const peer = makeFakeCodex({ reply: null })
      // The first finished item reaches Docs with a field that throws when read: a handler bug.
      let broken = true
      const poison = (name: string, params: object) =>
        name === 'item/completed' && broken
          ? ((broken = false),
            Object.defineProperty({ ...params }, 'item', {
              get: () => {
                throw new Error('bad frame')
              },
            }))
          : params
      const connect = Effect.map(peer.connect, (client): CodexAdapter.Client => ({
        ...client,
        handleServerNotification: (name, handler) =>
          client.handleServerNotification(name, (params) => handler(poison(name, params) as typeof params)),
      }))
      const session = yield* CodexAdapter.make(connect).openSession
      const events: AdapterEvent[] = []
      yield* Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event))).pipe(Effect.forkScoped)
      yield* send(session, 'Hi')
      const exited = yield* Effect.forkScoped(Effect.flip(session.awaitExit))
      yield* settle
      const error = yield* Fiber.join(exited)
      expect(error._tag).toBe('ProviderDefectError')
      yield* settle
      expect(ends(events)).toMatchObject([{ turnId: 'turn-1', status: 'failed' }])
    }),
  )

  it.effect('opening a document locked by another writer explains where it is open', () =>
    Effect.gen(function* () {
      const { session } = yield* open({
        handlers: {
          'thread/resume': () =>
            Effect.fail(rpcFailure('thread-store conflict: thr_1 already has an active writer', -32600)),
        },
      })
      const error = yield* Effect.flip(session.openThread('thr_1'))
      expect(error).toMatchObject({ _tag: 'ProviderRequestError', reason: 'open_elsewhere' })
      expect(presentError(error)).toBe('This document is open in another window. Close it there, then open it here.')
    }),
  )

  it.effect('opens a document with its recent turns in order, then loads older ones', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open({
        turns: [stubTurn('t-old', [userItem('u1', 'older question')]), stubTurn('t-new', [agentItem('a1', 'newer')])],
        olderTurns: [stubTurn('ancient', [userItem('u0', 'first question')])],
      })
      const opened = yield* session.openThread('thr_1')
      expect(paramsOf(peer, 'thread/resume')[0]).toMatchObject({
        threadId: 'thr_1',
        excludeTurns: true,
        initialTurnsPage: { sortDirection: 'desc', itemsView: 'full' },
      })
      expect(opened.items.map((item) => item.id)).toEqual(['u1', 'a1'])
      expect(opened.olderCursor).toBe('older')
      expect(opened.activeTurnId).toBeNull()

      const older = yield* session.loadOlder('thr_1', 'older')
      expect(older.items).toEqual([{ kind: 'user', id: 'u0', text: 'first question' }])
      expect(older.cursor).toBeNull()
    }),
  )

  it.effect('adopts the turn already running in a document it opens', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({
        turns: [stubTurn('t-live', [userItem('u1', 'question')], 'inProgress')],
        handlers: {},
      })
      peer.threads[0] = { ...peer.threads[0]!, status: { type: 'active', activeFlags: [] } }
      const opened = yield* session.openThread('thr_1')
      expect(opened.activeTurnId).not.toBeNull()
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('t-live', [], 'completed') })
      yield* settle
      expect(ends(events)).toMatchObject([{ turnId: opened.activeTurnId, status: 'completed' }])
    }),
  )

  it.effect('titles a document Codex has not named "Untitled document", not after its first prompt', () =>
    Effect.gen(function* () {
      const { session } = yield* open({
        threads: [
          stubThread('thr_1', 'Write a 500-word essay on photosynthesis'),
          stubThread('thr_2', 'x', 'Chem lab'),
        ],
      })
      expect((yield* session.openThread('thr_1')).title).toBe('Untitled document')
      expect((yield* session.openThread('thr_2')).title).toBe('Chem lab')
    }),
  )

  it.effect('shows only outputs: reasoning and plans stay off the page', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({
        turns: [
          stubTurn('t1', [
            userItem('u1', 'explain this'),
            { type: 'reasoning', id: 'r1', summary: ['thinking'], content: ['deep thought'] },
            { type: 'plan', id: 'p1', text: 'my plan' },
            agentItem('a1', 'the answer'),
          ]),
        ],
      })
      const opened = yield* session.openThread('thr_1')
      expect(opened.items.map((item) => item.id)).toEqual(['u1', 'a1'])

      const item = { type: 'reasoning' as const, id: 'r2', summary: ['more'], content: [] }
      yield* peer.notify('item/completed', { threadId: 'thr_1', turnId: 'turn_1', item, completedAtMs: 1 })
      yield* settle
      expect(events).toEqual([])
    }),
  )

  it.effect('closing an idle document unsubscribes from it once', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      yield* session.openThread('thr_1')
      yield* session.releaseThread('thr_1')
      yield* session.releaseThread('thr_1')
      expect(paramsOf(peer, 'thread/unsubscribe')).toEqual([{ threadId: 'thr_1' }])
    }),
  )

  it.effect('sends pasted images and a chosen skill as structured input', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open()
      yield* session.send(
        'thr_1',
        'turn-1',
        { text: 'make this sound like me', images: ['/tmp/a.png'], skill: HUMANIZER, clientId: 'local-1' },
        SETTINGS,
      )
      yield* settle
      expect(paramsOf(peer, 'turn/start')[0]).toMatchObject({
        clientUserMessageId: 'local-1',
        input: [
          { type: 'text', text: 'make this sound like me', text_elements: [] },
          { type: 'localImage', path: '/tmp/a.png' },
          { type: 'skill', name: 'humanizer', path: '/tmp/skills/humanizer/SKILL.md' },
        ],
      })
      expect(userEchoes(events)[0]).toMatchObject({
        replaces: 'local-1',
        item: { kind: 'user', text: 'make this sound like me', images: ['/tmp/a.png'], skills: ['humanizer'] },
      })
    }),
  )

  it.effect('sends an image-only message without an empty text part', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      yield* session.send(
        'thr_1',
        'turn-1',
        { text: '', images: ['/tmp/a.png'], skill: null, clientId: 'local-1' },
        SETTINGS,
      )
      expect(paramsOf(peer, 'turn/start')[0]).toMatchObject({ input: [{ type: 'localImage', path: '/tmp/a.png' }] })
    }),
  )

  it.effect('sends the chosen speed for each turn: a tier id, null for the default, unknown tiers as-is', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      for (const [index, serviceTier] of ['fast', null, 'mystery-tier'].entries()) {
        yield* session.send(
          'thr_1',
          `turn-${index}`,
          { text: 'go', images: [], skill: null, clientId: `local-${serviceTier}` },
          { ...SETTINGS, serviceTier },
        )
        yield* settle
      }
      const tiers = paramsOf(peer, 'turn/start').map(
        (params) => (params as { serviceTierForTurn?: unknown }).serviceTierForTurn,
      )
      expect(tiers).toEqual(['fast', null, 'mystery-tier'])
    }),
  )

  it.effect("sends a chosen effort, and inherits the thread's effort for one Codex would reject", () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      const input = { text: 'Hi', images: [], skill: null, clientId: 'local-1' }
      yield* session.send('thr_1', 'turn-1', input, { ...SETTINGS, effort: 'high' })
      yield* settle
      yield* session.send('thr_1', 'turn-2', { ...input, clientId: 'local-2' }, { ...SETTINGS, effort: '' })
      expect(paramsOf(peer, 'turn/start').map((params) => (params as { effort?: unknown }).effort)).toEqual([
        'high',
        null,
      ])
    }),
  )

  it.effect('draws message ids from Effect Random, so a seed pins them', () =>
    Effect.gen(function* () {
      const idWith = (seed: string) =>
        open().pipe(
          Effect.map(({ session }) => session.messageId()),
          Random.withSeed(seed),
        )
      const first = yield* idWith('pinned')
      expect(first).toMatch(/^local-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(yield* idWith('pinned')).toBe(first)
      expect(yield* idWith('other')).not.toBe(first)
    }),
  )

  it.effect('two identical messages each confirm their own draft', () =>
    Effect.gen(function* () {
      const { session, events } = yield* open()
      yield* send(session, 'same text', 'local-1', 'turn-1')
      yield* settle
      yield* send(session, 'same text', 'local-2', 'turn-2')
      yield* settle
      expect(userEchoes(events).map((event) => [event.replaces, event.item.id, event.turnId])).toEqual([
        ['local-1', 'user-turn_1', 'turn-1'],
        ['local-2', 'user-turn_2', 'turn-2'],
      ])
    }),
  )

  it.effect('a user message Codex did not tag with our id is added, not swapped for the draft', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      const item = userItem('u-server', 'different text')
      yield* peer.notify('item/started', { threadId: 'thr_1', turnId: 'turn_1', item, startedAtMs: 1 })
      yield* settle
      expect(userEchoes(events)).toEqual([
        {
          type: 'item.upserted',
          threadId: 'thr_1',
          turnId: null,
          replaces: null,
          item: { kind: 'user', id: 'u-server', text: 'different text' },
        },
      ])
    }),
  )

  it.effect("a failed turn ends once, with the limit's reset time and no link", () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* started(peer, 'turn_1')
      const resetsAt = 1_700_003_600
      yield* peer.notify('account/rateLimits/updated', {
        rateLimits: { limitId: 'codex', primary: { usedPercent: 100, resetsAt, windowDurationMins: 300 } },
      })
      const error = {
        message: 'You have hit your usage limit. Upgrade at https://chatgpt.com/pricing or try later.',
        codexErrorInfo: 'usageLimitExceeded' as const,
        additionalDetails: null,
        misalignment: null,
      }
      yield* peer.notify('error', { error, willRetry: false, threadId: 'thr_1', turnId: 'turn_1' })
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: { ...stubTurn('turn_1', [], 'failed'), error } })
      yield* settle
      expect(ends(events)).toEqual([
        expect.objectContaining({
          status: 'failed',
          failure: expect.objectContaining({ class: 'usage_limit', resetAt: resetsAt * 1000 }),
        }),
      ])
      const [end] = ends(events)
      expect(end?.type === 'turn.ended' && end.failure && presentFailure(end.failure)).not.toMatch(/https?:|chatgpt/i)
    }),
  )

  it.effect('a failure Docs has no sentence for ends the turn with a neutral one', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* started(peer, 'turn_1')
      const error = {
        message: 'Codex hit an internal model error',
        codexErrorInfo: 'other' as const,
        additionalDetails: null,
        misalignment: null,
      }
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: { ...stubTurn('turn_1', [], 'failed'), error } })
      yield* settle
      expect(ends(events)).toEqual([
        expect.objectContaining({ status: 'failed', failure: expect.objectContaining({ class: 'unknown' }) }),
      ])
    }),
  )

  it.effect("a retry is a notice with Codex's progress, never its words", () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* started(peer, 'turn_1')
      const error = {
        message: 'Reconnecting to chatgpt.com… 2/5',
        codexErrorInfo: null,
        additionalDetails: null,
        misalignment: null,
      }
      yield* peer.notify('error', { error, willRetry: true, threadId: 'thr_1', turnId: 'turn_1' })
      yield* settle
      expect(upserts(events).map((event) => event.item)).toEqual([
        { kind: 'notice', id: 'retry-turn_1', notice: 'retrying', detail: '2/5' },
      ])
      expect(ends(events)).toEqual([])
    }),
  )

  describe('a reply Codex moderated to hide', () => {
    const hiddenItem = (id: string) => ({
      ...agentItem(id, 'secret words'),
      moderation: {
        moderated: true,
        display: {
          mode: 'hide' as const,
          replacement: { kind: 'wellbeingPromptHelpline' as const },
          version: 1 as const,
        },
      },
    })
    const delta = (itemId: string, text: string) => ({ threadId: 'thr_1', turnId: 'turn_1', itemId, delta: text })
    const hidden = { kind: 'assistant', id: 'a1', text: HIDDEN_REPLY, phase: 'final' }

    it.effect('drops the deltas that follow a hidden start, while it streams and after', () =>
      Effect.gen(function* () {
        const { peer, events } = yield* open()
        yield* peer.notify('item/started', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: hiddenItem('a1'),
          startedAtMs: 1,
        })
        yield* peer.notify('item/agentMessage/delta', delta('a1', 'secret'))
        yield* peer.notify('item/agentMessage/delta', delta('a1', ' words'))
        yield* settle
        expect(page(events)).toEqual([hidden])
        yield* peer.notify('item/completed', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: hiddenItem('a1'),
          completedAtMs: 2,
        })
        yield* settle
        expect(page(events)).toEqual([hidden])
      }),
    )

    it.effect('replaces streamed text once the completed reply says to hide it', () =>
      Effect.gen(function* () {
        const { peer, events } = yield* open()
        yield* peer.notify('item/started', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: agentItem('a1', ''),
          startedAtMs: 1,
        })
        yield* peer.notify('item/agentMessage/delta', delta('a1', 'secret'))
        yield* peer.notify('item/agentMessage/delta', delta('a1', ' words'))
        yield* peer.notify('item/completed', {
          threadId: 'thr_1',
          turnId: 'turn_1',
          item: hiddenItem('a1'),
          completedAtMs: 2,
        })
        yield* settle
        expect(page(events)).toEqual([hidden])
      }),
    )
  })

  it.effect("a subagent's request shows in the document that started it, and Stop ends both turns", () =>
    Effect.gen(function* () {
      const opened = yield* open({ reply: null })
      const { peer, session, events } = opened
      yield* peer.notify('thread/started', { thread: childThread })
      yield* send(session, 'research this')
      yield* started(peer, 'turn_c', 'thr_child')
      yield* peer.notify('item/agentMessage/delta', {
        threadId: 'thr_child',
        turnId: 'turn_c',
        itemId: 'c1',
        delta: 'notes',
      })
      const answer = yield* peer
        .request('item/commandExecution/requestApproval', {
          threadId: 'thr_child',
          turnId: 'turn_c',
          itemId: 'cmd_1',
          command: 'ls',
          startedAtMs: 1,
        })
        .pipe(Effect.forkScoped)
      yield* settle
      expect(events.every((event) => !('threadId' in event) || event.threadId === 'thr_1')).toBe(true)
      expect(events.some((event) => event.type === 'item.delta' && event.itemId === 'c1')).toBe(false)
      yield* session.respond('thr_1', requestId(events), { accept: true, answers: {} })
      expect(yield* Fiber.join(answer)).toEqual({ decision: 'accept' })

      yield* session.interrupt('thr_1', 'turn-1')
      expect(paramsOf(peer, 'turn/interrupt')).toEqual([
        { threadId: 'thr_1', turnId: 'turn_1' },
        { threadId: 'thr_child', turnId: 'turn_c' },
      ])
      yield* settle
      expect(ends(events)).toEqual([
        { type: 'turn.ended', threadId: 'thr_1', turnId: 'turn-1', status: 'interrupted', failure: null },
      ])
    }),
  )

  it.effect('a subagent announced only by its activity item still belongs to the document', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* peer.notify('item/started', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        item: subagentStarted,
        startedAtMs: 1,
      })
      yield* peer.notify('item/agentMessage/delta', {
        threadId: 'thr_child',
        turnId: 'turn_c',
        itemId: 'c1',
        delta: 'notes',
      })
      yield* peer
        .request('item/commandExecution/requestApproval', {
          threadId: 'thr_child',
          turnId: 'turn_c',
          itemId: 'cmd_1',
          command: 'ls',
          startedAtMs: 1,
        })
        .pipe(Effect.forkScoped)
      yield* settle
      expect(events).toMatchObject([
        { type: 'item.upserted', threadId: 'thr_1', item: { kind: 'request', request: 'command' } },
      ])
    }),
  )

  it.effect('a stopped document ends only after its subagent turns have', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* peer.notify('item/started', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        item: subagentStarted,
        startedAtMs: 1,
      })
      yield* started(peer, 'turn_1')
      yield* started(peer, 'turn_c', 'thr_child')
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_1', [], 'interrupted') })
      yield* settle
      expect(ends(events)).toEqual([])
      yield* peer.notify('turn/completed', { threadId: 'thr_child', turn: stubTurn('turn_c', [], 'interrupted') })
      yield* settle
      expect(ends(events)).toMatchObject([{ threadId: 'thr_1', status: 'interrupted' }])
    }),
  )

  it.effect('a held end lands once the document starts its next turn', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* peer.notify('item/started', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        item: subagentStarted,
        startedAtMs: 1,
      })
      yield* started(peer, 'turn_1')
      yield* started(peer, 'turn_c', 'thr_child')
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_1', [], 'interrupted') })
      // The person sends again before the subagent settles.
      yield* started(peer, 'turn_2')
      yield* peer.notify('turn/completed', { threadId: 'thr_child', turn: stubTurn('turn_c', [], 'interrupted') })
      yield* settle
      const turnEvents = () =>
        events
          .filter((event) => event.type === 'turn.started' || event.type === 'turn.ended')
          .map((event) => event.type)
      expect(turnEvents()).toEqual(['turn.started', 'turn.ended', 'turn.started'])
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_2', [], 'completed') })
      yield* settle
      expect(turnEvents()).toEqual(['turn.started', 'turn.ended', 'turn.started', 'turn.ended'])
    }),
  )

  it.effect('Stop still interrupts the other turns when one has already ended', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open({
        reply: null,
        handlers: {
          'turn/interrupt': (params) =>
            params.threadId === 'thr_child' ? Effect.fail(rpcFailure('no running turn')) : Effect.succeed({}),
        },
      })
      yield* peer.notify('thread/started', { thread: childThread })
      yield* send(session, 'research this')
      yield* started(peer, 'turn_c', 'thr_child')
      yield* settle
      yield* session.interrupt('thr_1', 'turn-1')
      expect(paramsOf(peer, 'turn/interrupt')).toHaveLength(2)
    }),
  )

  it.effect('Stop fails when no turn could be interrupted', () =>
    Effect.gen(function* () {
      const { session } = yield* open({
        reply: null,
        handlers: { 'turn/interrupt': () => Effect.fail(rpcFailure('no running turn')) },
      })
      yield* send(session, 'Hi')
      yield* settle
      const exit = yield* Effect.exit(session.interrupt('thr_1', 'turn-1'))
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.effect('an error reported for another turn does not end the running one', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      const error = {
        message: 'stream lost',
        codexErrorInfo: 'other' as const,
        additionalDetails: null,
        misalignment: null,
      }
      yield* started(peer, 'turn_2')
      // Reported for an earlier turn, then turn_2 fails on its own: not that earlier error.
      yield* peer.notify('error', { error, willRetry: false, threadId: 'thr_1', turnId: 'turn_0' })
      yield* settle
      expect(ends(events)).toEqual([])
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_2', [], 'failed') })
      yield* settle
      expect(ends(events)).toEqual([
        expect.objectContaining({
          status: 'failed',
          failure: expect.objectContaining({ class: 'unknown', detail: '' }),
        }),
      ])
    }),
  )

  it.effect('an error that arrives before its turn/started still ends that turn', () =>
    Effect.gen(function* () {
      const { peer, session, events } = yield* open({
        handlers: { 'turn/start': () => Effect.succeed({ turn: stubTurn('turn_2', [], 'inProgress') }) },
      })
      const error = {
        message: 'Unauthorized',
        codexErrorInfo: 'unauthorized' as const,
        additionalDetails: null,
        misalignment: null,
      }
      const sending = yield* Effect.forkScoped(send(session, 'Hi'))
      yield* peer.notify('error', { error, willRetry: false, threadId: 'thr_1', turnId: 'turn_2' })
      yield* Fiber.join(sending)
      yield* started(peer, 'turn_2')
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_2', [], 'failed') })
      yield* settle
      expect(ends(events)).toEqual([
        expect.objectContaining({ turnId: 'turn-1', failure: expect.objectContaining({ class: 'auth' }) }),
      ])
    }),
  )

  it.effect("a late error for a finished turn does not replace the running turn's failure", () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      const raw = { additionalDetails: null, misalignment: null }
      yield* started(peer, 'turn_1')
      yield* peer.notify('error', {
        error: { ...raw, message: 'Unauthorized', codexErrorInfo: 'unauthorized' },
        willRetry: false,
        threadId: 'thr_1',
        turnId: 'turn_1',
      })
      yield* peer.notify('error', {
        error: { ...raw, message: 'old', codexErrorInfo: 'other' },
        willRetry: false,
        threadId: 'thr_1',
        turnId: 'turn_0',
      })
      yield* peer.notify('turn/completed', { threadId: 'thr_1', turn: stubTurn('turn_1', [], 'failed') })
      yield* settle
      expect(ends(events)).toEqual([
        expect.objectContaining({ status: 'failed', failure: expect.objectContaining({ class: 'auth' }) }),
      ])
    }),
  )

  it.effect('declines tools Docs does not host', () =>
    Effect.gen(function* () {
      const { peer } = yield* open()
      const tool = yield* peer.request('item/tool/call', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        callId: 'call_1',
        namespace: null,
        tool: 'calendar',
        arguments: {},
      })
      // Exactly this shape: older CLIs reject a reply that carries `errorMessage`.
      expect(tool).toEqual({
        contentItems: [{ type: 'inputText', text: 'This Docs window does not host that tool.' }],
        success: false,
      })
    }),
  )

  it.effect('an MCP form sends back what the person typed when they accept', () =>
    Effect.gen(function* () {
      const opened = yield* open()
      const answer = yield* answerRequest(
        opened,
        'mcpServer/elicitation/request',
        {
          threadId: 'thr_1',
          turnId: 'turn_1',
          serverName: 'notion',
          mode: 'form',
          _meta: null,
          message: 'Connect Notion',
          requestedSchema: { type: 'object', properties: { workspace: { type: 'string', title: 'Workspace' } } },
        },
        { accept: true, answers: { workspace: 'eva' } },
      )
      expect(upserts(opened.events)[0]?.item).toMatchObject({
        kind: 'request',
        request: 'tool_access',
        subject: 'notion',
        fields: [{ id: 'workspace', label: 'Workspace' }],
      })
      expect(answer).toEqual({ action: 'accept', content: { workspace: 'eva' }, _meta: null })
      // T3 never touches Codex's elicitation counter; a leaked count pauses its timeouts.
      expect(opened.peer.calls.map((call) => call.method)).not.toContain('thread/increment_elicitation')
    }),
  )

  it.effect('a URL request is declined without opening anything or asking', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      const answer = yield* peer.request('mcpServer/elicitation/request', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        serverName: 'notion',
        mode: 'url',
        _meta: null,
        message: 'Sign in to Notion',
        url: 'https://example.test/oauth',
        elicitationId: 'el_1',
      })
      yield* settle
      expect(answer).toEqual({ action: 'decline', content: null, _meta: null })
      expect(events).toEqual([])
    }),
  )

  it.effect('an openai/form MCP request also sends back the typed answers', () =>
    Effect.gen(function* () {
      const opened = yield* open()
      const answer = yield* answerRequest(
        opened,
        'mcpServer/elicitation/request',
        {
          threadId: 'thr_1',
          turnId: 'turn_1',
          serverName: 'notion',
          mode: 'openai/form',
          _meta: null,
          message: 'Pick a workspace',
          requestedSchema: { type: 'object', properties: { workspace: { type: 'string', title: 'Workspace' } } },
        },
        { accept: true, answers: { workspace: 'eva' } },
      )
      expect(answer).toEqual({ action: 'accept', content: { workspace: 'eva' }, _meta: null })
    }),
  )

  it.effect('answers every question the assistant asked, even ones left blank', () =>
    Effect.gen(function* () {
      const opened = yield* open()
      const question = { header: '', isOther: false, isSecret: false }
      const answer = yield* answerRequest(
        opened,
        'item/tool/requestUserInput',
        {
          threadId: 'thr_1',
          turnId: 'turn_1',
          itemId: 'input_1',
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            { ...question, id: 'q1', question: 'Pick one', options: [{ label: 'A', description: '' }] },
            { ...question, id: 'q2', question: 'Anything else?', options: null },
          ],
        },
        { accept: true, answers: { q1: 'A' } },
      )
      expect(answer).toEqual({ answers: { q1: { answers: ['A'] }, q2: { answers: [] } } })
    }),
  )

  it.effect('declining a command or a file edit answers decline', () =>
    Effect.gen(function* () {
      const opened = yield* open()
      const no = { accept: false, answers: {} }
      const base = { threadId: 'thr_1', turnId: 'turn_1', startedAtMs: 1 }
      const command = yield* answerRequest(
        opened,
        'item/commandExecution/requestApproval',
        { ...base, itemId: 'cmd_1', command: 'ls' },
        no,
      )
      const edit = yield* answerRequest(
        opened,
        'item/fileChange/requestApproval',
        { ...base, itemId: 'patch_1', reason: 'edit files' },
        no,
      )
      expect([command, edit]).toEqual([{ decision: 'decline' }, { decision: 'decline' }])
    }),
  )

  it.effect('does not ask to sign in when Codex already has an account', () =>
    Effect.gen(function* () {
      const account = { type: 'chatgpt' as const, email: 'student@school.edu', planType: 'plus' as const }
      const signedIn = yield* open({
        handlers: { 'account/read': () => Effect.succeed({ account, requiresOpenaiAuth: true }) },
      })
      expect((yield* signedIn.session.loadCatalog).requiresAuth).toBe(false)
      const signedOut = yield* open({ account: null })
      expect((yield* signedOut.session.loadCatalog).requiresAuth).toBe(true)
    }),
  )

  it.effect('a new project shows up in the catalog', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      yield* session.createProject!('Course notes', '/tmp/course')
      expect(paramsOf(peer, 'project/create')[0]).toMatchObject({ idempotencyKey: expect.any(String) })
      const catalog = yield* session.loadCatalog
      expect(catalog.projects).toEqual([{ id: 'proj-0', name: 'Course notes', roots: [{ path: '/tmp/course' }] }])
    }),
  )

  it.effect('a new document is filed under the chosen project and folder', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      const opened = yield* session.createThread({
        cwd: '/tmp/course',
        projectId: 'course',
        title: null,
        settings: SETTINGS,
      })
      expect(paramsOf(peer, 'thread/start')[0]).toMatchObject({ projectId: 'course', cwd: '/tmp/course' })
      expect(opened.cwd).toBe('/tmp/course')
    }),
  )

  it.effect('renaming a document saves the name in Codex', () =>
    Effect.gen(function* () {
      const { peer, session } = yield* open()
      yield* session.rename('thr_1', 'Lab report')
      expect(peer.threads.find((thread) => thread.id === 'thr_1')?.name).toBe('Lab report')
    }),
  )

  it.effect('lists the first page of documents before the rest arrive', () =>
    Effect.gen(function* () {
      const laterPages = yield* Deferred.make<void>()
      const { session } = yield* open({
        threads: Array.from({ length: 5 }, (_, index) => stubThread(`thr_${index}`, `Doc ${index}`)),
        threadPageSize: 2,
        before: (method, params) =>
          method === 'thread/list' && (params as { cursor: string | null }).cursor
            ? Deferred.await(laterPages)
            : Effect.void,
      })
      const seen: string[][] = []
      const listing = yield* Stream.runForEach(session.listDocs(''), (docs) =>
        Effect.sync(() => seen.push(docs.map((doc) => doc.id))),
      ).pipe(Effect.forkScoped)
      yield* settle
      expect(seen).toEqual([['thr_0', 'thr_1']])
      yield* Deferred.succeed(laterPages, undefined)
      yield* Fiber.join(listing)
      expect(seen.map((ids) => ids.length)).toEqual([2, 4, 5])
    }),
  )

  it.effect('nothing Docs shows names a provider, a model, or a link', () =>
    Effect.gen(function* () {
      const { peer, events } = yield* open()
      yield* started(peer, 'turn_1')
      const item = (item: CodexRpc.ServerNotificationParamsByMethod['item/completed']['item']) =>
        peer.notify('item/completed', { threadId: 'thr_1', turnId: 'turn_1', item, completedAtMs: 1 })
      const ask = <M extends CodexRpc.ServerRequestMethod>(
        method: M,
        params: CodexRpc.ServerRequestParamsByMethod[M],
      ) => peer.request(method, params).pipe(Effect.forkScoped)
      const raw = { additionalDetails: null, misalignment: null }

      yield* peer.notify('error', {
        error: {
          ...raw,
          message: 'Codex is reconnecting to https://chatgpt.com, the model is busy 1/5',
          codexErrorInfo: null,
        },
        willRetry: true,
        threadId: 'thr_1',
        turnId: 'turn_1',
      })
      yield* peer.notify('warning', {
        message: 'The gpt-5 model is deprecated, see https://openai.com/codex',
        threadId: 'thr_1',
      })
      yield* peer.notify('configWarning', { summary: 'Unknown key in your Codex config', details: null })
      yield* item({
        type: 'mcpToolCall',
        id: 'm1',
        server: 'codex_apps',
        tool: 'chatgpt_search',
        status: 'completed',
        arguments: {},
      })
      yield* item({
        type: 'mcpToolCall',
        id: 'm2',
        server: 'mcp',
        tool: 'mcp__github__search',
        status: 'failed',
        arguments: {},
        error: { message: 'MCP error -32000: Connection closed' },
      })
      yield* peer.notify('warning', { message: 'HIDEGPT can not reach the LLMs or A.I. tools', threadId: 'thr_1' })
      yield* item({
        type: 'dynamicToolCall',
        id: 'd1',
        tool: 'codex_helper',
        namespace: 'OpenAIAPI',
        status: 'completed',
        arguments: {},
      })
      yield* item({
        type: 'dynamicToolCall',
        id: 'd2',
        tool: 'ChatGPTPlus',
        namespace: 'gpt5',
        status: 'completed',
        arguments: {},
      })
      yield* item({ type: 'functionCallOutput', id: 'f1', name: 'GPT4o_lookup', namespace: 'codexTools', output: '' })
      yield* item({
        type: 'collabAgentToolCall',
        id: 'c1',
        tool: 'spawnAgent',
        senderThreadId: 'thr_1',
        receiverThreadIds: ['thr_2'],
        status: 'completed',
        prompt: 'Research the topic',
        model: 'gpt-5',
        agentsStates: {},
      })
      yield* item({ type: 'contextCompaction', id: 'k1' })
      yield* ask('mcpServer/elicitation/request', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        serverName: 'codex_apps',
        mode: 'form',
        _meta: { connector_name: 'Notion' },
        message: 'Allow ChatGPT to use Notion?',
        requestedSchema: {
          type: 'object',
          properties: {
            token: { type: 'string', title: 'API token' },
            server: {
              type: 'string',
              title: 'MCP server',
              enum: ['gpt5', 'local'],
              enumNames: ['Custom GPTs', 'Local'],
            },
          },
        },
      })
      yield* ask('item/tool/requestUserInput', {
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
            question: 'Which model should the subagent use?',
            options: [{ label: 'Claudes', description: '' }],
          },
        ],
      })
      yield* ask('item/commandExecution/requestApproval', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        itemId: 'x1',
        command: 'ls',
        startedAtMs: 1,
      })
      yield* ask('item/fileChange/requestApproval', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        itemId: 'p1',
        reason: 'The provider SDK wants to edit files',
        startedAtMs: 1,
      })
      yield* ask('item/permissions/requestApproval', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        itemId: 'q1',
        cwd: '/tmp',
        permissions: {},
        startedAtMs: 1,
      })
      yield* peer.notify('turn/completed', {
        threadId: 'thr_1',
        turn: {
          ...stubTurn('turn_1', [], 'failed'),
          error: {
            ...raw,
            message: 'You hit your ChatGPT usage limit, see https://chatgpt.com/codex',
            codexErrorInfo: 'usageLimitExceeded',
          },
        },
      })
      yield* settle

      // Everything a person could read: each item as the page shows it, and the failure's sentence.
      const blocks = page(events).map(presentItem)
      const failures = ends(events).flatMap((end) =>
        end.type === 'turn.ended' && end.failure ? [presentFailure(end.failure)] : [],
      )
      const hidden = new Set(['id', 'kind', 'suggestion'])
      const visible = JSON.stringify([blocks, failures], (key, value: unknown) => (hidden.has(key) ? undefined : value))
      const shown = visible
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([a-z])(\d)/gi, '$1 $2')
        .replace(/_/g, ' ')
      expect(blocks.some((block) => block.kind === 'approval')).toBe(true)
      expect(failures).toHaveLength(1)
      // The house list (src/shared/stealth.ts), the gate docsSafe uses, so a word missing there can't hide here.
      expect(stealthViolations(visible)).toEqual([])
      expect(stealthViolations(shown)).toEqual([])
      expect(visible).not.toMatch(/claude|codex|opencode|chatgpt|anthropic|openai|copilot|a\.i\./i)
      expect(shown).not.toMatch(/https?:|www\./i)
    }),
  )
})
