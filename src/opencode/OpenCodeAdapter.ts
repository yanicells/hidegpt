import { randomBytes, randomInt } from 'node:crypto'

import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import { createOpencodeClient, type GlobalEvent, type OpencodeClient, type Part } from '@opencode-ai/sdk/v2/client'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'

import { CAPABILITIES } from '../shared/model'
import type { DocSummary, Skill } from '../shared/model'
import {
  NotLoggedInError,
  ProcessExitedError,
  ProviderDefectError,
  ProviderRequestError,
  type ProviderError,
  ProviderTimeoutError,
  type Rejection,
} from '../provider/errors'
import { logDefects, newReportId, reportDefect } from '../provider/DefectReport'
import type { ProcessSupervisor } from '../provider/ProcessSupervisor'
import type { Failure, Item, RequestItem } from '../provider/events'
import { permissionBlockId, questionId, readImage } from '../provider/media'
import { forkObservedIn } from '../provider/observed'
import type {
  AdapterEvent,
  Catalog,
  OpenedThread,
  ProviderAdapter,
  ProviderSession,
  TurnInput,
  TurnSettings,
} from '../provider/ProviderAdapter'
import { makeTurnGate } from '../provider/turnGate'
import { makeTurnTracker, type TurnOutcome } from '../provider/turnTracker'
import { presentFailure, UNTITLED_DOCUMENT } from '../main/session/present'
import {
  defaultMode,
  imagePart,
  isContextOverflow,
  itemsFromMessages,
  joinAgentText,
  type MessageWithParts,
  modelKey,
  namedTitle,
  permissionRequest,
  providerFailure,
  questionRequest,
  sessionTitle,
  skillPart,
  splitModelKey,
  toDoc,
  toModels,
  toModes,
  toolItem,
  toProjects,
  userItem,
} from './mapping'

/**
 * OpenCode (`opencode serve`, REST + SSE) as a `ProviderAdapter`, over the
 * official SDK the way T3 Code's OpenCode adapter uses it: every call is an
 * `Effect.tryPromise` with an abort signal and a deadline, the global event
 * stream is one scoped subscription, and its end (or the process exiting)
 * ends the session so the manager reconnects. See docs/architecture.md §3.
 *
 * It speaks the canonical contract (`src/provider/events.ts`) directly. Turns
 * go through the shared tracker and turn gate, so each has one terminal and a
 * Stop pressed before OpenCode took the prompt waits for it. OpenCode names no
 * turns, so a turn's native id is the id of the prompt Docs sent: an answer
 * names it as its `parentID`, which is how a late answer to a turn that ended
 * (or was given up) is told apart and dropped.
 */

/** A running server: its URL, auth headers, and how to notice it died. Tests pass an in-process `fetch`. */
export type Server = {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: typeof fetch
  readonly awaitExit: Effect.Effect<never, ProviderError>
}

export type Connect = Effect.Effect<Server, ProviderError, Scope.Scope>

const provider = 'opencode' as const
const DEFAULT_DEADLINE = 30
/** Messages per page when opening a document or loading earlier text. */
const PAGE = 60
const DOC_PAGE = 100
const MAX_DOC_PAGES = 10
/** The server heartbeats every 10 s; three missed beats mean the stream stalled. */
export const WATCHDOG = Duration.seconds(30)
/** Quick re-subscribes before giving up and restarting the server. Resets once events flow again. */
const RESUBSCRIBE = Schedule.exponential('250 millis').pipe(Schedule.upTo({ times: 5 }))
const SERVER_READY = 20
/** How far up a subagent's parents `resolveRoot` asks the server. */
const ROUTE_HOPS = 5
/**
 * Each parent lookup's deadline. Lookups run inside the event loop so a request stays in order
 * with the events around it; a stuck one therefore stalls every document's events, by design,
 * for up to 5 s per level. T3 Code sets no deadline at all.
 */
const LOOKUP_SECONDS = 5
/** Retries for a request whose document is still unknown: 200 ms doubling to 2 s, about 5 s in all. */
const ROUTE_RETRIES = 5
/** Stop's walk over subagent sessions: its deadline and how many requests run at once. */
const ABORT_DESCENDANTS_SECONDS = 15
const ABORT_CONCURRENCY = 8
/** Status reads that settle an idle held during admission; a failed read waits 250 ms (T3 Code's pause). */
const RECONCILE_READS = 5
/** How many given-up prompt ids each session keeps, to drop the late answers to them. */
const ABANDONED_MEMORY = 16
/** For the log only (`NotLoggedInError.message`); the page words it by its tag. */
const NO_MODELS =
  'OpenCode has no model providers set up. Run `opencode auth login` in a terminal, then use Tools → Refresh.'

type Client = OpencodeClient
/** `throwOnError` makes every SDK result `{ data, response }` and every failure a rejection. */
const opts = (signal: AbortSignal) => ({ signal, throwOnError: true as const })

/** The `cause` the SDK's `throwOnError` attaches to an error response; `status` is absent on other errors. */
const ResponseFailure = Schema.Struct({
  status: Schema.UndefinedOr(Schema.Number),
  body: Schema.optionalKey(Schema.Unknown),
})
/** OpenCode's error body: a named error with `data.message`, or a plain `message`. */
const ErrorBody = Schema.Union([
  Schema.Struct({ data: Schema.Struct({ message: Schema.String }) }),
  Schema.Struct({ message: Schema.String }),
])
/** A Node network error, as the `cause` of fetch's own `TypeError`. */
const NetworkFailure = Schema.Struct({ code: Schema.String })
const decodeResponseFailure = Schema.decodeUnknownOption(ResponseFailure)
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody)
const decodeNetworkFailure = Schema.decodeUnknownOption(NetworkFailure)

/**
 * An SDK rejection as a tagged error. With `throwOnError` the SDK wraps an error response in an
 * `Error` whose `cause` holds `{ body, status }`; a network failure is fetch's own `TypeError`.
 * `detail` is what the server said, for the log only; the page words the error by its `reason`
 * (`presentError` in `present.ts`), and a 404 is a document Docs can't find.
 */
export function requestError(operation: string, cause: unknown): ProviderRequestError {
  const failed = (detail: string, reason?: Rejection) =>
    new ProviderRequestError({ provider, operation, detail, ...(reason ? { reason } : {}) })
  if (!(cause instanceof Error)) return failed('OpenCode did not accept that request.')
  const response = Option.getOrUndefined(decodeResponseFailure(cause.cause))
  if (response) {
    const body = Option.getOrUndefined(decodeErrorBody(response.body))
    const text = body ? ('data' in body ? body.data.message : body.message).trim() : ''
    const detail = text || `OpenCode did not accept that request (HTTP ${response.status ?? 'unknown'}).`
    return failed(detail, response.status === 404 ? 'document_missing' : undefined)
  }
  const network = Option.getOrUndefined(decodeNetworkFailure(cause.cause))
  if (cause.message === 'fetch failed' || network?.code === 'ECONNREFUSED') return failed('OpenCode is not responding.')
  return failed(cause.message || 'OpenCode could not do that.')
}

/** Whether an SDK rejection is the server's 404 (the session is gone). */
const isNotFound = (cause: unknown) =>
  cause instanceof Error && Option.getOrUndefined(decodeResponseFailure(cause.cause))?.status === 404

/** One SDK request with its deadline; failures become HideGPT's tagged errors. */
const request = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>, seconds = DEFAULT_DEADLINE) =>
  Effect.tryPromise({
    try: run,
    catch: (cause): ProviderError => requestError(operation, cause),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(seconds),
      orElse: () => Effect.fail(new ProviderTimeoutError({ provider, operation, seconds })),
    }),
  )

/** A request refused here, or one the server answered without a usable error; the page words it by `reason`. */
const rejected = (operation: string, reason: Rejection) =>
  new ProviderRequestError({ provider, operation, detail: reason, reason })
const streamLost = (detail: string) => new ProcessExitedError({ provider, code: null, signal: null, stderr: detail })

/**
 * Ascending `msg_` ids in OpenCode's own format, so a message Docs sends sorts
 * after everything already in the session and its echo keeps its id.
 * Adapted from T3 Code (packages/provider-opencode/src/server/adapter.ts, makeOpenCodeMessageId) at commit 8a14762c.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export function makeMessageIds(now: () => number = Date.now): () => string {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  let clock = { at: 0, counter: 0 }
  return () => {
    const at = now()
    clock = at === clock.at ? { at, counter: clock.counter + 1 } : { at, counter: 1 }
    const time = BigInt.asUintN(48, BigInt(at) * 0x1000n + BigInt(clock.counter))
      .toString(16)
      .padStart(12, '0')
    const random = Array.from({ length: 28 }, () => alphabet[randomInt(alphabet.length)]).join('')
    return `msg_${time}${random}`
  }
}

/** What streams in for one open document. Reset when it is reloaded or released. */
type Live = {
  readonly roles: Map<string, 'user' | 'assistant'>
  /** Assistant message id → the prompt it answers (its `parentID`): the turn it belongs to. */
  readonly prompts: Map<string, string>
  /** Assistant message id → its visible text parts, in order. Reasoning parts are never added. */
  readonly texts: Map<string, Map<string, string>>
  /** User messages from another client (the TUI), built from their parts. */
  readonly foreign: Map<string, Map<string, Part>>
  /** User messages Docs sent; their echo is already on the page. */
  readonly own: Set<string>
  pendingEcho: string | null
}

type PendingApproval = {
  readonly kind: 'permission' | 'question'
  readonly requestId: string
  readonly sessionId: string
  readonly questions: number
  /** As shown; re-sent with its new status when another client answers it. */
  readonly item: RequestItem
  /** The document it shows on, once known (a subagent's request is routed to its document). */
  threadId: string | null
}

/**
 * A prompt Docs sent that OpenCode has not yet both accepted (the `prompt_async` response) and
 * been seen working on (busy, the prompt's own user message, or a finished answer to it). Until
 * then an idle is held, not taken as this turn's end: it may be the previous turn's, landing
 * late. Once both are in, a held idle is settled by reading the session's status.
 * Adapted from T3 Code (packages/provider-opencode/src/server/adapter.ts, advanceOpenCodePromptAdmission
 * and reconcileOpenCodePromptAdmissionStatus) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
type Admission = {
  readonly messageId: string
  accepted: boolean
  observed: boolean
  idleHeld: boolean
}
type AdmissionSignal = 'accepted' | 'observed' | 'idle'

const completed: TurnOutcome = { status: 'completed', failure: null }
const interrupted: TurnOutcome = { status: 'interrupted', failure: null }
const lostConnection = (detail: string): TurnOutcome => ({
  status: 'failed',
  failure: { class: 'transport_error', detail, retryable: true, resetAt: null },
})

/**
 * `fileSystem` reads attachments and skill files off the main thread; tests may pass their own.
 */
export function make(
  connect: Connect,
  fileSystem: Effect.Effect<FileSystem.FileSystem> = FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer)),
): ProviderAdapter {
  return {
    id: provider,
    capabilities: CAPABILITIES.opencode,
    openSession: Effect.gen(function* () {
      const fs = yield* fileSystem
      const server = yield* connect
      const client: Client = createOpencodeClient({
        baseUrl: server.url,
        ...(server.headers ? { headers: { ...server.headers } } : {}),
        ...(server.fetch ? { fetch: server.fetch } : {}),
      })
      yield* request('global.health', (signal) => client.global.health(opts(signal)), 10)

      const events = yield* Queue.unbounded<AdapterEvent>()
      yield* Effect.addFinalizer(() => Queue.shutdown(events))
      const emit = (event: AdapterEvent) => Queue.offer(events, event).pipe(Effect.asVoid)
      const emitAll = (list: ReadonlyArray<AdapterEvent>) => Effect.forEach(list, emit, { discard: true })
      const scope = yield* Scope.Scope

      /** Session directory: OpenCode routes every request to the instance for that folder. */
      const directories = new Map<string, string>()
      const titles = new Map<string, string>()
      /** Subagent session → the session that started it, so its questions reach the open document. */
      const parents = new Map<string, string>()
      /** Sessions the server says have no parent: documents, open or not. */
      const roots = new Set<string>()
      /** Documents this connection opened (resynced after a re-subscribe). Only these have turns. */
      const opened = new Set<string>()
      const live = new Map<string, Live>()
      const approvals = new Map<string, PendingApproval>()
      /** Requests whose document is still being looked up in the background; none is on screen yet. */
      const routing = new Set<string>()
      /** Requests Docs answered itself; their `replied` event is not news. */
      const answered = new Set<string>()
      const skillBodies = new Map<string, { location: string; content: string }>()
      const messageId = makeMessageIds()
      /** Each document's prompt still being admitted (see `Admission`). */
      const admissions = new Map<string, Admission>()
      /** A context overflow OpenCode is compacting its way out of; the turn fails if it idles first. */
      const overflows = new Map<string, Failure>()
      /** Prompts whose send failed, per document, newest last: what they start is never shown. */
      const abandoned = new Map<string, ReadonlyArray<string>>()
      /** Documents whose given-up prompt started late and was stopped, until the session idles. */
      const stoppedLate = new Set<string>()
      /** Set once the backend is gone: events still buffered must not open turns nobody will end. */
      let exited = false
      let notices = 0

      const dir = (sessionId: string) => directories.get(sessionId)
      /** Follows the parents already known, stopping at an open document. */
      const climb = (sessionId: string) => {
        let id = sessionId
        for (let depth = 0; depth < 8 && !opened.has(id) && parents.has(id); depth += 1) id = parents.get(id) ?? id
        return id
      }

      /**
       * The document a session belongs to: itself, or the document whose subagent started it.
       * Answers from memory when it can; otherwise asks the server for each parent, up to
       * five hops, and remembers every hop. `undefined` when a lookup fails or the chain runs out.
       * `directory` is where the event came from, for a session Docs has not seen yet.
       * Adapted from T3 Code (packages/provider-opencode/src/server/adapter.ts, resolveSessionOwner) at commit 5c6f2f12.
       * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
       */
      const resolveRoot = (sessionId: string, directory?: string): Effect.Effect<string | undefined> =>
        Effect.gen(function* () {
          const known = (id: string) => opened.has(id) || roots.has(id)
          let cursor = climb(sessionId)
          for (let hop = 0; hop < ROUTE_HOPS && !known(cursor); hop += 1) {
            const id = cursor
            const found = yield* request(
              'session.get',
              (signal) => client.session.get({ sessionID: id, directory: dir(id) ?? directory }, opts(signal)),
              LOOKUP_SECONDS,
            ).pipe(Effect.option)
            if (Option.isNone(found)) return undefined
            const info = found.value.data
            directories.set(id, info.directory)
            if (!info.parentID) roots.add(id)
            else {
              parents.set(id, info.parentID)
              cursor = climb(info.parentID)
            }
          }
          return known(cursor) ? cursor : undefined
        })

      /**
       * Shows a permission or question on its document. The lookup runs before the item is
       * emitted, so it stays in order with the events around it. A subagent's session can be
       * unknown for a moment after its first request: retry with backoff in the background, and in
       * the end give up, as T3 does (the document still shows it when it next opens, from
       * `pendingFor`). A request settled meanwhile is not shown.
       * Adapted from T3 Code (packages/provider-opencode/src/server/adapter.ts, routeRuntimeRequest) at commit 5c6f2f12.
       * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
       */
      const routeRequest = (sessionId: string, directory: string, item: RequestItem): Effect.Effect<void> => {
        const show = (threadId: string) =>
          Effect.suspend(() => {
            const pending = approvals.get(item.id)
            if (!pending) return Effect.void
            pending.threadId = threadId
            return emit({ type: 'item.upserted', threadId, turnId: tracker.current(threadId), item })
          })
        const retry = Effect.gen(function* () {
          for (let attempt = 0; attempt < ROUTE_RETRIES; attempt += 1) {
            yield* Effect.sleep(Duration.millis(Math.min(200 * 2 ** attempt, 2_000)))
            if (!approvals.has(item.id)) return
            const root = yield* resolveRoot(sessionId, directory)
            if (root) {
              // Shown from here on, so a later answer resolves it.
              routing.delete(item.id)
              return yield* show(root)
            }
          }
        }).pipe(Effect.ensuring(Effect.sync(() => routing.delete(item.id))))
        return resolveRoot(sessionId, directory).pipe(
          Effect.flatMap((root) => {
            if (root) return show(root)
            routing.add(item.id)
            return retry.pipe(logDefects, Effect.forkIn(scope), Effect.asVoid)
          }),
        )
      }

      /**
       * Stops every subagent session under `rootId`, breadth first. A session already gone (404)
       * is skipped; the first other failure is returned after the walk, within 15 s.
       * Adapted from T3 Code (packages/provider-opencode/src/server/adapter.ts, abortDescendants) at commit 5c6f2f12.
       * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
       */
      const abortDescendants = (rootId: string): Effect.Effect<void, ProviderError> =>
        Effect.gen(function* () {
          const visited = new Set([rootId])
          let failure: ProviderError | undefined
          /** Runs a request; a 404 answers `null` and any other failure is kept, so the walk goes on. */
          const attempt = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
            request(operation, (signal) =>
              run(signal).catch((cause: unknown) => {
                if (isNotFound(cause)) return null
                throw cause
              }),
            ).pipe(
              Effect.catch((error) => {
                failure ??= error
                return Effect.succeed(null)
              }),
            )
          const childrenOf = (sessionId: string) =>
            attempt('session.children', (signal) =>
              client.session.children({ sessionID: sessionId, directory: dir(sessionId) }, opts(signal)),
            ).pipe(
              Effect.map((result) =>
                (result?.data ?? []).filter((child) => {
                  if (visited.has(child.id)) return false
                  visited.add(child.id)
                  directories.set(child.id, child.directory)
                  parents.set(child.id, sessionId)
                  return true
                }),
              ),
            )
          let frontier = yield* childrenOf(rootId)
          while (frontier.length > 0) {
            const next = yield* Effect.forEach(
              frontier,
              (child) =>
                attempt('session.abort', (signal) =>
                  client.session.abort({ sessionID: child.id, directory: dir(child.id) }, opts(signal)),
                ).pipe(Effect.andThen(childrenOf(child.id))),
              { concurrency: ABORT_CONCURRENCY },
            )
            frontier = next.flat()
          }
          if (failure) return yield* Effect.fail(failure)
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(ABORT_DESCENDANTS_SECONDS),
            orElse: () =>
              Effect.fail(
                new ProviderTimeoutError({
                  provider,
                  operation: 'session.abort',
                  seconds: ABORT_DESCENDANTS_SECONDS,
                }),
              ),
          }),
        )

      /**
       * Stops a document's session, then every subagent under it (aborting a session leaves its
       * subagents running). Its admission ends here: the idle the abort brings is this turn's.
       */
      const stopSession = (threadId: string) =>
        Effect.suspend(() => {
          admissions.delete(threadId)
          return request('session.abort', (signal) =>
            client.session.abort({ sessionID: threadId, directory: dir(threadId) }, opts(signal)),
          ).pipe(Effect.andThen(abortDescendants(threadId)))
        })

      const tracker = yield* makeTurnTracker({
        provider,
        emit,
        // A given-up prompt that OpenCode started anyway: stop it, and keep the busy statuses it
        // still sends from opening a turn until the session idles.
        stopLate: (threadId) =>
          Effect.suspend(() => {
            stoppedLate.add(threadId)
            return forkObservedIn(scope, { name: 'opencode.stopLateTurn' })(stopSession(threadId))
          }).pipe(Effect.asVoid),
      })
      const gate = makeTurnGate(tracker)

      /**
       * Ends the document's open turn (the tracker drops a second terminal) and, when it did,
       * forgets every request still open on it, a subagent's included: the page shows them as
       * skipped, and a late reply is refused instead of reaching OpenCode (T3's `finalizeTurn`).
       */
      const endTurn = (threadId: string, outcome: TurnOutcome) =>
        Effect.gen(function* () {
          if (!(yield* tracker.end(threadId, outcome))) return
          admissions.delete(threadId)
          overflows.delete(threadId)
          expireRequests(threadId)
        })
      const expireRequests = (threadId: string | null) => {
        for (const [id, pending] of approvals) {
          if (threadId !== null && (pending.threadId ?? climb(pending.sessionId)) !== threadId) continue
          approvals.delete(id)
          routing.delete(id)
          answered.delete(pending.requestId)
        }
      }
      /** The backend is gone: every open turn fails as a lost connection, and nothing is left waiting. */
      const failAll = (detail: string) =>
        Effect.suspend(() => {
          exited = true
          admissions.clear()
          overflows.clear()
          expireRequests(null)
          return tracker.failAll(detail)
        })

      /** Settles an idle held during admission with one status read (more only when a read fails). */
      const reconcile = (threadId: string, admission: Admission) =>
        Effect.gen(function* () {
          for (let read = 0; read < RECONCILE_READS; read += 1) {
            if (admissions.get(threadId) !== admission) return
            admission.idleHeld = false
            const busy = yield* isBusy(threadId).pipe(Effect.option)
            if (admissions.get(threadId) !== admission) return
            if (Option.isNone(busy)) {
              admission.idleHeld = true
              yield* Effect.sleep(Duration.millis(250))
              continue
            }
            if (!busy.value) return yield* endTurn(threadId, completed)
            // Busy, and no idle came while the status was read: the held idle was another turn's.
            if (!admission.idleHeld) return void admissions.delete(threadId)
          }
          // Still unsure: the session went idle at least once since the prompt went in.
          if (admissions.get(threadId) === admission) yield* endTurn(threadId, completed)
        })

      /**
       * Moves the document's admission on. True when `signal` is an idle it holds back. Once the
       * prompt is accepted and seen, an idle held meanwhile is settled in the background.
       */
      const admit = (threadId: string, signal: AdmissionSignal, messageId?: string): Effect.Effect<boolean> =>
        Effect.suspend(() => {
          const admission = admissions.get(threadId)
          if (!admission || (messageId !== undefined && admission.messageId !== messageId)) return Effect.succeed(false)
          if (signal === 'idle') {
            admission.idleHeld = true
            return Effect.succeed(true)
          }
          if (signal === 'accepted') admission.accepted = true
          else admission.observed = true
          if (!admission.accepted || !admission.observed) return Effect.succeed(false)
          if (!admission.idleHeld) {
            admissions.delete(threadId)
            return Effect.succeed(false)
          }
          return forkObservedIn(scope, { name: 'opencode.reconcileAdmission' })(reconcile(threadId, admission)).pipe(
            Effect.as(false),
          )
        })

      const liveOf = (sessionId: string): Live => {
        let state = live.get(sessionId)
        if (!state) {
          state = {
            roles: new Map(),
            prompts: new Map(),
            texts: new Map(),
            foreign: new Map(),
            own: new Set(),
            pendingEcho: null,
          }
          live.set(sessionId, state)
        }
        return state
      }
      /** Seeds streaming state from fetched messages, so deltas for a part already running keep landing. */
      const seed = (sessionId: string, messages: ReadonlyArray<MessageWithParts>) => {
        const state = liveOf(sessionId)
        for (const message of messages) {
          state.roles.set(message.info.id, message.info.role)
          if (message.info.role !== 'assistant') continue
          state.prompts.set(message.info.id, message.info.parentID)
          const texts = new Map<string, string>()
          for (const part of message.parts) {
            if (part.type === 'text' && !part.synthetic && !part.ignored) texts.set(part.id, part.text)
          }
          state.texts.set(message.info.id, texts)
        }
      }

      const isAbandoned = (threadId: string, prompt: string) => abandoned.get(threadId)?.includes(prompt) ?? false
      /**
       * Whether a message belongs to a turn the page is done with: a prompt whose send failed, or
       * an answer to it or to a turn that already ended. Its events are dropped.
       */
      const isLate = (threadId: string, messageID: string) => {
        if (isAbandoned(threadId, messageID)) return true
        const prompt = live.get(threadId)?.prompts.get(messageID)
        return prompt !== undefined && (isAbandoned(threadId, prompt) || tracker.isEnded(threadId, prompt))
      }

      const messagesPage = (sessionId: string, before?: string) =>
        request(
          'session.messages',
          (signal) =>
            client.session.messages(
              { sessionID: sessionId, directory: dir(sessionId), limit: PAGE, ...(before ? { before } : {}) },
              opts(signal),
            ),
          60,
        ).pipe(
          Effect.map((result) => ({
            messages: result.data,
            cursor: result.response.headers.get('x-next-cursor') || null,
          })),
        )

      const isBusy = (sessionId: string) =>
        request('session.status', (signal) => client.session.status({ directory: dir(sessionId) }, opts(signal))).pipe(
          Effect.map((result) => {
            const status = result.data[sessionId]?.type
            return status === 'busy' || status === 'retry'
          }),
        )

      const register = (
        kind: PendingApproval['kind'],
        requestId: string,
        sessionId: string,
        item: RequestItem,
        threadId: string | null,
        questions = 0,
      ) => {
        approvals.set(permissionBlockId(requestId), { kind, requestId, sessionId, questions, item, threadId })
      }

      /** Requests already waiting when a document opens (asked while Docs was closed or on Home). */
      const pendingFor = (sessionId: string): Effect.Effect<ReadonlyArray<RequestItem>> =>
        Effect.all(
          [
            request('permission.list', (signal) => client.permission.list({ directory: dir(sessionId) }, opts(signal))),
            request('question.list', (signal) => client.question.list({ directory: dir(sessionId) }, opts(signal))),
          ],
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.flatMap(([permissions, questions]) => {
            // A subagent's request names the subagent's session: find the document it belongs to.
            const mine = (id: string) =>
              id === sessionId
                ? Effect.succeed(true)
                : resolveRoot(id, dir(sessionId)).pipe(Effect.map((root) => root === sessionId))
            const take = <T extends { readonly sessionID: string }>(items: ReadonlyArray<T>) =>
              Effect.filter(items, (item) => mine(item.sessionID), { concurrency: 4 })
            return Effect.all([take(permissions.data), take(questions.data)]).pipe(
              Effect.map(([ownPermissions, ownQuestions]) => {
                const items: RequestItem[] = []
                for (const asked of ownPermissions) {
                  const item = permissionRequest(asked)
                  register('permission', asked.id, asked.sessionID, item, sessionId)
                  items.push(item)
                }
                for (const asked of ownQuestions) {
                  const item = questionRequest(asked)
                  register('question', asked.id, asked.sessionID, item, sessionId, asked.questions.length)
                  items.push(item)
                }
                return items
              }),
            )
          }),
          // A document still opens when the pending lists are unavailable.
          Effect.orElseSucceed((): ReadonlyArray<RequestItem> => []),
        )

      /**
       * After a re-subscribe, events may have been missed: reload every open document from the
       * server. A turn the server still runs is adopted; one it finished ends here. A document that
       * can't be reloaded has lost its connection, so its open turn fails as one.
       */
      const resync = Effect.suspend(() =>
        Effect.forEach(
          [...opened],
          (threadId) =>
            Effect.all([messagesPage(threadId), isBusy(threadId), pendingFor(threadId)], {
              concurrency: 'unbounded',
            }).pipe(
              Effect.flatMap(([page, streaming, pending]) =>
                Effect.gen(function* () {
                  live.delete(threadId)
                  seed(threadId, page.messages)
                  if (!streaming && !admissions.has(threadId)) yield* endTurn(threadId, completed)
                  const activeTurnId = streaming ? yield* tracker.adopt(threadId, null) : tracker.current(threadId)
                  yield* emit({
                    type: 'thread.reset',
                    threadId,
                    items: [...itemsFromMessages(page.messages), ...pending],
                    activeTurnId,
                  })
                }),
              ),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  yield* Effect.logWarning('Could not reload a document after reconnecting').pipe(
                    Effect.annotateLogs({ threadId, error: error._tag }),
                  )
                  yield* endTurn(threadId, lostConnection(error.message))
                }),
              ),
            ),
          { concurrency: 4, discard: true },
        ),
      )

      const upsert = (threadId: string, item: Item): AdapterEvent => ({
        type: 'item.upserted',
        threadId,
        turnId: tracker.current(threadId),
        item,
      })

      const onPart = (part: Part): ReadonlyArray<AdapterEvent> => {
        const threadId = part.sessionID
        if (!opened.has(threadId) || isLate(threadId, part.messageID)) return []
        const state = liveOf(threadId)
        if (part.type === 'tool') {
          const item = toolItem(part)
          return item ? [upsert(threadId, item)] : []
        }
        if (part.type !== 'text' && part.type !== 'file') return []
        if (state.own.has(part.messageID)) return []
        if (state.roles.get(part.messageID) === 'user') {
          const parts = state.foreign.get(part.messageID) ?? new Map<string, Part>()
          parts.set(part.id, part)
          state.foreign.set(part.messageID, parts)
          const item = userItem(part.messageID, [...parts.values()])
          return item ? [upsert(threadId, item)] : []
        }
        if (part.type !== 'text' || part.synthetic || part.ignored) return []
        const texts = state.texts.get(part.messageID) ?? new Map<string, string>()
        texts.set(part.id, part.text)
        state.texts.set(part.messageID, texts)
        const text = joinAgentText(texts.values())
        return text ? [upsert(threadId, { kind: 'assistant', id: part.messageID, text, phase: 'final' })] : []
      }

      const onDelta = (
        sessionId: string,
        messageID: string,
        partID: string,
        delta: string,
      ): ReadonlyArray<AdapterEvent> => {
        if (isLate(sessionId, messageID)) return []
        // Only an announced, visible text part streams; reasoning deltas share `field: 'text'` and never show.
        const texts = live.get(sessionId)?.texts.get(messageID)
        const previous = texts?.get(partID)
        if (!texts || previous === undefined || !delta) return []
        texts.set(partID, previous + delta)
        const last = [...texts.keys()].pop() === partID
        // The tail grows in place when this part already shows, or when it is the only text so far.
        const appends = last && (previous !== '' || [...texts].every(([id, text]) => id === partID || !text))
        if (appends)
          return [
            {
              type: 'item.delta',
              threadId: sessionId,
              itemId: messageID,
              delta,
              create: { kind: 'assistant', id: messageID, text: '', phase: 'final' },
            },
          ]
        // A new paragraph (or an earlier part growing) changes more than the tail: send the whole item.
        return [
          upsert(sessionId, { kind: 'assistant', id: messageID, text: joinAgentText(texts.values()), phase: 'final' }),
        ]
      }

      const onUserMessage = (sessionId: string, id: string) => {
        const state = liveOf(sessionId)
        state.roles.set(id, 'user')
        if (state.pendingEcho === null) return
        // A server that ignored the id Docs sent still owns this message: the echo stands for it.
        if (id !== state.pendingEcho) state.own.add(id)
        state.pendingEcho = null
      }

      const onReplied = (requestID: string, status: 'accepted' | 'declined'): Effect.Effect<void> => {
        const blockId = permissionBlockId(requestID)
        const pending = approvals.get(blockId)
        approvals.delete(blockId)
        // A request still being routed was never shown: nothing to resolve, and no lookup needed.
        if (answered.delete(requestID) || !pending || routing.has(blockId)) return Effect.void
        return (pending.threadId === null ? resolveRoot(pending.sessionId) : Effect.succeed(pending.threadId)).pipe(
          Effect.flatMap((root) => emit(upsert(root ?? pending.sessionId, { ...pending.item, status }))),
        )
      }

      /** An idle (or a stop's abort) for a document: its turn ends, unless a prompt is still being admitted. */
      const onIdle = (threadId: string, outcome: TurnOutcome) =>
        Effect.gen(function* () {
          stoppedLate.delete(threadId)
          if (yield* admit(threadId, 'idle')) return
          const overflow = overflows.get(threadId)
          yield* endTurn(
            threadId,
            overflow && outcome.status === 'completed' ? { status: 'failed', failure: overflow } : outcome,
          )
        })

      /**
       * An error with no session: the server itself failed, so every open turn fails with it (T3
       * Code marks the thread broken). With no turn open, the banner says so in Docs' words, and
       * the log has the provider's text, both under one report id.
       */
      const failEveryTurn = (failure: Failure) =>
        Effect.gen(function* () {
          const running = [...opened].filter((threadId) => tracker.current(threadId) !== null)
          if (running.length > 0) {
            return yield* Effect.forEach(running, (threadId) => endTurn(threadId, { status: 'failed', failure }), {
              discard: true,
            })
          }
          const reportId = yield* newReportId
          yield* Effect.logWarning('Provider error').pipe(
            Effect.annotateLogs({ reportId, failureClass: failure.class, detail: failure.detail }),
          )
          yield* emit({ type: 'notice', message: presentFailure({ ...failure, reportId }) })
        })

      let subscribed = false
      const connected = yield* Deferred.make<void>()
      const toEvents = (envelope: GlobalEvent): Effect.Effect<void> => {
        const event = envelope.payload
        if (exited) return Effect.void
        switch (event.type) {
          case 'server.connected':
            if (subscribed) return logDefects(resync).pipe(Effect.forkIn(scope), Effect.asVoid)
            subscribed = true
            return Deferred.succeed(connected, undefined).pipe(Effect.asVoid)
          case 'message.updated': {
            const { sessionID, info } = event.properties
            if (!opened.has(sessionID)) return Effect.void
            if (info.role === 'user') {
              // A given-up prompt landing late is not the echo of the one being sent now.
              if (isAbandoned(sessionID, info.id)) return Effect.void
              onUserMessage(sessionID, info.id)
              return admit(sessionID, 'observed', info.id)
            }
            liveOf(sessionID).roles.set(info.id, 'assistant')
            liveOf(sessionID).prompts.set(info.id, info.parentID)
            // A finished answer to the prompt being admitted is proof OpenCode took it.
            return info.time.completed === undefined ? Effect.void : admit(sessionID, 'observed', info.parentID)
          }
          case 'message.part.updated':
            return emitAll(onPart(event.properties.part))
          case 'message.part.delta': {
            const { sessionID, messageID, partID, field, delta } = event.properties
            return field === 'text' && opened.has(sessionID)
              ? emitAll(onDelta(sessionID, messageID, partID, delta))
              : Effect.void
          }
          case 'session.status': {
            const { sessionID, status } = event.properties
            // A subagent's session, or a document not open here, keeps no turn.
            if (!opened.has(sessionID)) return Effect.void
            if (status.type === 'idle') return onIdle(sessionID, completed)
            // Busy or retrying. A late prompt Docs already stopped is still winding down: no new turn.
            if (stoppedLate.has(sessionID) && tracker.current(sessionID) === null) return Effect.void
            return Effect.andThen(admit(sessionID, 'observed'), tracker.started(sessionID, null))
          }
          case 'session.idle':
            return opened.has(event.properties.sessionID) ? onIdle(event.properties.sessionID, completed) : Effect.void
          case 'session.compacted': {
            const { sessionID } = event.properties
            if (!opened.has(sessionID)) return Effect.void
            overflows.delete(sessionID)
            notices += 1
            return emit(
              upsert(sessionID, {
                kind: 'notice',
                id: `notice-compacted-${notices}`,
                notice: 'compacted',
                detail: null,
              }),
            )
          }
          case 'session.error': {
            const { sessionID, error } = event.properties
            if (sessionID === undefined) return failEveryTurn(providerFailure(error))
            if (!opened.has(sessionID)) return Effect.void
            if (error?.name === 'MessageAbortedError') return onIdle(sessionID, interrupted)
            // OpenCode compacts and carries on; the turn fails only if it idles before that.
            if (isContextOverflow(error)) {
              return Effect.sync(() => {
                if (tracker.current(sessionID) !== null) overflows.set(sessionID, providerFailure(error))
              })
            }
            return endTurn(sessionID, { status: 'failed', failure: providerFailure(error) })
          }
          case 'permission.asked': {
            const asked = event.properties
            const item = permissionRequest(asked)
            register('permission', asked.id, asked.sessionID, item, null)
            return routeRequest(asked.sessionID, envelope.directory, item)
          }
          case 'question.asked': {
            const asked = event.properties
            const item = questionRequest(asked)
            register('question', asked.id, asked.sessionID, item, null, asked.questions.length)
            return routeRequest(asked.sessionID, envelope.directory, item)
          }
          case 'permission.replied':
            return onReplied(event.properties.requestID, event.properties.reply === 'reject' ? 'declined' : 'accepted')
          case 'question.replied':
            return onReplied(event.properties.requestID, 'accepted')
          case 'question.rejected':
            return onReplied(event.properties.requestID, 'declined')
          case 'session.created':
          case 'session.updated': {
            const info = event.properties.info
            directories.set(info.id, info.directory)
            if (info.parentID) {
              parents.set(info.id, info.parentID)
              return Effect.void
            }
            roots.add(info.id)
            if (event.type === 'session.created') return emit({ type: 'invalidate', part: 'docs' })
            const title = namedTitle(info.title)
            if (!title || titles.get(info.id) === title) return Effect.void
            titles.set(info.id, title)
            return emit({ type: 'thread.renamed', threadId: info.id, title })
          }
          case 'session.deleted': {
            const threadId = event.properties.info.id
            return Effect.gen(function* () {
              if (tracker.current(threadId) !== null) yield* endTurn(threadId, interrupted)
              expireRequests(threadId)
              opened.delete(threadId)
              parents.delete(threadId)
              live.delete(threadId)
              yield* emitAll([
                { type: 'thread.closed', threadId },
                { type: 'invalidate', part: 'docs' },
              ])
            })
          }
          case 'project.updated':
            return emit({ type: 'invalidate', part: 'projects' })
          default:
            return Effect.void
        }
      }

      // One subscription: an attempt ends (and is retried) when the stream closes, fails, or goes
      // quiet past the watchdog. Out of retries, the session ends and the manager restarts the server.
      const subscription = Stream.unwrap(
        Effect.gen(function* () {
          const controller = yield* Effect.acquireRelease(
            Effect.sync(() => new AbortController()),
            (abort) => Effect.sync(() => abort.abort()),
          )
          const result = yield* Effect.tryPromise({
            try: () => client.global.event({ signal: controller.signal, sseMaxRetryAttempts: 1 }),
            catch: () => streamLost('Docs could not subscribe to OpenCode updates'),
          })
          return Stream.fromAsyncIterable(result.stream, () => streamLost('OpenCode updates failed'))
        }),
      ).pipe(
        Stream.concat(Stream.fail(streamLost('OpenCode closed its update stream'))),
        Stream.timeoutOrElse({
          duration: WATCHDOG,
          orElse: () => Stream.fail(streamLost('OpenCode stopped sending updates')),
        }),
        Stream.retry(RESUBSCRIBE),
      )
      const streamEnded = yield* Deferred.make<never, ProviderError>()
      yield* subscription.pipe(
        Stream.runForEach(toEvents),
        // Any end but shutdown, a defect included, ends the session so the manager restarts it.
        Effect.catchCause((cause) => {
          const dies = Cause.hasDies(cause)
          if (Cause.hasInterrupts(cause) && !dies) return Effect.interrupt
          const error = Cause.findErrorOption(cause)
          if (Option.isSome(error) && !dies) return Deferred.fail(streamEnded, error.value)
          // A defect (say, in toEvents), even beside a failure, is logged under a report id;
          // the banner gets a plain sentence.
          return reportDefect(cause).pipe(
            Effect.flatMap((reportId) => Deferred.fail(streamEnded, new ProviderDefectError({ provider, reportId }))),
          )
        }),
        Effect.forkIn(scope),
      )
      yield* Deferred.await(connected).pipe(
        Effect.raceFirst(Deferred.await(streamEnded)),
        Effect.timeoutOrElse({
          duration: Duration.seconds(15),
          orElse: () => Effect.fail(new ProviderTimeoutError({ provider, operation: 'global.event', seconds: 15 })),
        }),
      )

      /** A message's parts: its text, a skill's instructions, and its images, each file read asynchronously. */
      const promptParts = (input: TurnInput) =>
        Effect.gen(function* () {
          const unreadable = () => rejected('session.prompt_async', 'attachment_unreadable')
          const skill = input.skill
          const skillBody = skill ? (skillBodies.get(skill.name) ?? { location: skill.path, content: '' }) : null
          const skillContent =
            skillBody && !skillBody.content
              ? yield* fs.readFileString(skillBody.location).pipe(Effect.mapError(unreadable))
              : (skillBody?.content ?? '')
          const images = yield* Effect.forEach(input.images, (path) =>
            readImage(fs, path).pipe(
              Effect.mapError((problem) =>
                problem === 'unsupported' ? rejected('session.prompt_async', 'attachment_unsupported') : unreadable(),
              ),
            ),
          )
          return [
            ...(input.text ? [{ type: 'text' as const, text: input.text }] : []),
            ...(skill && skillBody
              ? [skillPart({ name: skill.name, location: skillBody.location, content: skillContent })]
              : []),
            ...images.map(imagePart),
          ]
        })

      /**
       * The native start of a turn: the prompt, sent with Docs' own message id, which is the turn's
       * native id. A send that fails is given up: whatever it starts later is never shown.
       */
      const startPrompt = (threadId: string, input: TurnInput, settings: TurnSettings) =>
        Effect.gen(function* () {
          const model = settings.model ? splitModelKey(settings.model) : null
          if (!model) return yield* Effect.fail(rejected('session.prompt_async', 'no_model'))
          const parts = yield* promptParts(input)
          const clientId = input.clientId
          const state = liveOf(threadId)
          state.own.add(clientId)
          state.pendingEcho = clientId
          stoppedLate.delete(threadId)
          const admission: Admission = { messageId: clientId, accepted: false, observed: false, idleHeld: false }
          admissions.set(threadId, admission)
          yield* request(
            'session.prompt_async',
            (signal) =>
              client.session.promptAsync(
                {
                  sessionID: threadId,
                  directory: dir(threadId),
                  messageID: clientId,
                  model,
                  ...(settings.mode ? { agent: settings.mode } : {}),
                  parts,
                },
                opts(signal),
              ),
            60,
          ).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                state.own.delete(clientId)
                if (state.pendingEcho === clientId) state.pendingEcho = null
                abandoned.set(threadId, [...(abandoned.get(threadId) ?? []), clientId].slice(-ABANDONED_MEMORY))
                if (admissions.get(threadId) === admission) admissions.delete(threadId)
              }),
            ),
          )
          yield* admit(threadId, 'accepted', clientId)
          return clientId
        })

      const session: ProviderSession = {
        events: Stream.fromQueue(events),
        // Turns still open when the backend dies end as a lost connection, so nothing waits on them.
        awaitExit: server.awaitExit.pipe(
          Effect.raceFirst(Deferred.await(streamEnded)),
          Effect.onError((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void
            const error = Cause.squash(cause)
            return failAll(error instanceof Error ? error.message : 'OpenCode exited')
          }),
        ),

        loadCatalog: Effect.gen(function* () {
          const [providers, agents, projects] = yield* Effect.all(
            [
              request('config.providers', (signal) => client.config.providers({}, opts(signal))),
              request('app.agents', (signal) => client.app.agents({}, opts(signal))),
              request('project.list', (signal) => client.project.list({}, opts(signal))),
            ],
            { concurrency: 'unbounded' },
          )
          const models = toModels(providers.data.providers, providers.data.default)
          if (!models.length) return yield* Effect.fail(new NotLoggedInError({ provider, hint: NO_MODELS }))
          const modes = toModes(agents.data)
          return {
            account: null,
            requiresAuth: false,
            models,
            modes,
            defaultMode: defaultMode(modes),
            projects: toProjects(projects.data),
            tools: [],
          } satisfies Catalog
        }),

        listDocs: (search) =>
          Stream.paginate({ cursor: undefined as number | undefined, page: 0 }, ({ cursor, page }) =>
            request('experimental.session.list', (signal) =>
              client.experimental.session.list(
                {
                  roots: true,
                  limit: DOC_PAGE,
                  ...(search.trim() ? { search: search.trim() } : {}),
                  ...(cursor ? { cursor } : {}),
                },
                opts(signal),
              ),
            ).pipe(
              Effect.map((result) => {
                for (const item of result.data) {
                  directories.set(item.id, item.directory)
                  roots.add(item.id)
                }
                const nextCursor = Number(result.response.headers.get('x-next-cursor'))
                const next =
                  nextCursor && result.data.length === DOC_PAGE && page + 1 < MAX_DOC_PAGES
                    ? Option.some({ cursor: nextCursor, page: page + 1 })
                    : Option.none()
                return [[result.data.map(toDoc)], next] as const
              }),
            ),
          ).pipe(
            Stream.scan(
              (): ReadonlyArray<DocSummary> => [],
              (all, page: ReadonlyArray<DocSummary>) => [...all, ...page],
            ),
            Stream.drop(1),
          ),

        listSkills: (cwd) =>
          request('app.skills', (signal) => client.app.skills(cwd ? { directory: cwd } : {}, opts(signal))).pipe(
            Effect.map((result) => {
              const skills = new Map<string, Skill>()
              for (const skill of result.data) {
                skillBodies.set(skill.name, { location: skill.location, content: skill.content })
                if (!skills.has(skill.name)) {
                  skills.set(skill.name, {
                    name: skill.name,
                    description: skill.description ?? '',
                    path: skill.location,
                  })
                }
              }
              return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
            }),
          ),

        openThread: (threadId, hint) =>
          Effect.gen(function* () {
            if (hint?.cwd) directories.set(threadId, hint.cwd)
            const info = yield* request('session.get', (signal) =>
              client.session.get({ sessionID: threadId, directory: dir(threadId) }, opts(signal)),
            )
            directories.set(threadId, info.data.directory)
            if (!info.data.parentID) roots.add(threadId)
            const named = namedTitle(info.data.title)
            if (named) titles.set(threadId, named)
            const [page, streaming, pending] = yield* Effect.all(
              [messagesPage(threadId), isBusy(threadId), pendingFor(threadId)],
              { concurrency: 'unbounded' },
            )
            live.delete(threadId)
            seed(threadId, page.messages)
            opened.add(threadId)
            const model = info.data.model
            const agent = info.data.agent && info.data.agent.toLowerCase() !== 'plan' ? info.data.agent : null
            return {
              threadId,
              title: sessionTitle(info.data.title),
              items: [...itemsFromMessages(page.messages), ...pending],
              olderCursor: page.cursor,
              cwd: info.data.directory,
              settings: {
                ...(model ? { model: modelKey(model.providerID, model.id) } : {}),
                ...(agent ? { mode: agent } : {}),
              },
              // Opened mid-answer: the turn already running is adopted under an app id.
              activeTurnId: streaming ? yield* tracker.adopt(threadId, null) : null,
            } satisfies OpenedThread
          }),

        createThread: (options) =>
          Effect.gen(function* () {
            const model = options.settings.model ? splitModelKey(options.settings.model) : null
            const created = yield* request('session.create', (signal) =>
              client.session.create(
                {
                  directory: options.cwd,
                  ...(options.title ? { title: options.title } : {}),
                  ...(options.settings.mode ? { agent: options.settings.mode } : {}),
                  ...(model ? { model: { id: model.modelID, providerID: model.providerID } } : {}),
                },
                opts(signal),
              ),
            )
            const threadId = created.data.id
            directories.set(threadId, created.data.directory || options.cwd)
            opened.add(threadId)
            return {
              threadId,
              title: options.title || UNTITLED_DOCUMENT,
              items: [],
              olderCursor: null,
              cwd: created.data.directory || options.cwd,
              activeTurnId: null,
            } satisfies OpenedThread
          }),

        loadOlder: (threadId, cursor) =>
          messagesPage(threadId, cursor).pipe(
            Effect.map((page) => ({ items: itemsFromMessages(page.messages), cursor: page.cursor })),
          ),

        messageId,

        send: (threadId, turnId, input, settings, options) =>
          gate.send(threadId, turnId, options, startPrompt(threadId, input, settings)),

        // Waits for OpenCode to take the prompt (aborting an idle session does nothing, and the
        // prompt would then run), then stops the session and its subagents (T3's interruptTurn).
        interrupt: (threadId, turnId) => gate.interrupt(threadId, turnId, () => stopSession(threadId)),

        respond: (_threadId, approvalId, reply) =>
          Effect.gen(function* () {
            const pending = approvals.get(approvalId)
            if (!pending) return yield* Effect.fail(rejected('respond', 'request_gone'))
            const directory = dir(pending.sessionId) ?? dir(climb(pending.sessionId))
            const requestID = pending.requestId
            answered.add(requestID)
            const answers = Array.from({ length: pending.questions }, (_, index) => {
              const value = reply.answers[questionId(index)]?.trim()
              return value ? [value] : []
            })
            const taken = yield* (
              pending.kind === 'permission'
                ? request('permission.reply', (signal) =>
                    client.permission.reply(
                      { requestID, directory, reply: reply.accept ? 'once' : 'reject' },
                      opts(signal),
                    ),
                  )
                : reply.accept
                  ? request('question.reply', (signal) =>
                      client.question.reply({ requestID, directory, answers }, opts(signal)),
                    )
                  : request('question.reject', (signal) =>
                      client.question.reject({ requestID, directory }, opts(signal)),
                    )
            ).pipe(Effect.onError(() => Effect.sync(() => answered.delete(requestID))))
            // The server answers `false` when the request already settled or never existed.
            if (taken.data !== true) {
              answered.delete(requestID)
              return yield* Effect.fail(rejected('respond', 'answer_refused'))
            }
            approvals.delete(approvalId)
          }),

        rename: (threadId, name) =>
          request('session.update', (signal) =>
            client.session.update({ sessionID: threadId, directory: dir(threadId), title: name }, opts(signal)),
          ).pipe(
            Effect.tap(() => Effect.sync(() => titles.set(threadId, name))),
            Effect.asVoid,
          ),

        releaseThread: (threadId) =>
          Effect.sync(() => {
            opened.delete(threadId)
            live.delete(threadId)
            abandoned.delete(threadId)
          }),

        createProject: (name, cwd) =>
          Effect.gen(function* () {
            const current = yield* request('project.current', (signal) =>
              client.project.current({ directory: cwd }, opts(signal)),
            )
            if (current.data.id === 'global') {
              return yield* Effect.fail(rejected('project.update', 'needs_git_folder'))
            }
            yield* request('project.update', (signal) =>
              client.project.update({ projectID: current.data.id, directory: cwd, name }, opts(signal)),
            )
          }),
      }
      return session
    }),
  }
}

/**
 * The `opencode server listening on http://…` line `opencode serve` prints once it accepts requests.
 * Adapted from T3 Code (packages/provider-opencode/src/server/OpenCodeRuntime.ts) at commit 8a14762c.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
export function parseServerUrl(output: string): string | null {
  for (const line of output.split('\n')) {
    const match = /server listening on\s+(https?:\/\/[^\s]+)/i.exec(line)
    if (match?.[1]) return match[1].replace(/\/$/, '')
  }
  return null
}

/**
 * The real backend: `opencode serve` on a loopback port the OS picks, under the
 * process supervisor, protected by a per-launch password so no other local
 * process can drive it. Readiness is the "listening on" line (T3 Code's
 * approach); stdout keeps draining so a chatty server never blocks on a full pipe.
 */
export const spawnServer = (supervisor: ProcessSupervisor['Service']): Connect =>
  Effect.gen(function* () {
    const password = randomBytes(24).toString('base64url')
    const child = yield* supervisor.spawn(
      {
        provider,
        command: process.env.OPENCODE_BIN || 'opencode',
        args: ['serve', '--hostname=127.0.0.1', '--port=0'],
        cwd: process.env.HOME || undefined,
        // No self-update in a server Docs starts (OPENCODE_DISABLE_AUTOUPDATE: https://opencode.ai/docs/cli/).
        env: { OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: '1' },
      },
      true,
    )
    const ready = yield* Deferred.make<string>()
    let output: string | null = ''
    yield* child.handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          if (output === null) return Effect.void
          output = (output + chunk).slice(-64 * 1024)
          const url = parseServerUrl(output)
          if (!url) return Effect.void
          output = null
          return Deferred.succeed(ready, url)
        }),
      ),
      Effect.ignore,
      // A defect here is logged; the wait below then ends with the serve timeout.
      logDefects,
      Effect.forkScoped,
    )
    const url = yield* Deferred.await(ready).pipe(
      Effect.raceFirst(child.awaitExit),
      Effect.timeoutOrElse({
        duration: Duration.seconds(SERVER_READY),
        orElse: () => Effect.fail(new ProviderTimeoutError({ provider, operation: 'serve', seconds: SERVER_READY })),
      }),
    )
    return {
      url,
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
      awaitExit: child.awaitExit,
    } satisfies Server
  })
