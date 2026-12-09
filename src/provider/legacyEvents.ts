import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Queue from 'effect/Queue'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'

import type { ApprovalBlock, Block, Capabilities, DocSummary, ProviderId, Skill } from '../shared/model'
import type { ProviderError } from './errors'
import type { AssistantItem, Failure, Item, RequestItem, RequestKind, ToolItem, TurnId } from './events'
import { classify } from './failure'
import type {
  AdapterEvent,
  Catalog,
  CatalogPart,
  CreateThreadOptions,
  OpenedThread,
  ProviderAdapter,
  ProviderSession,
  TurnInput,
  TurnSettings,
} from './ProviderAdapter'
import { makeTurnTracker, type TurnTracker } from './turnTracker'

/**
 * The contract adapters spoke before `./events`, and the wrapper that turns
 * one of those sessions into a canonical one, so the canonical contract could
 * land without touching an adapter. Each adapter moves off it in ARCH-4; ARCH-7
 * deletes this file and the `legacy` field on items.
 *
 * What the wrapper adds over the old behaviour, for all three adapters at once:
 * - every turn has the app id the manager allocated, and one terminal (the
 *   tracker drops a provider's duplicate `turnEnded`);
 * - Stop pressed before the provider confirmed the turn waits for that
 *   confirmation instead of being lost;
 * - a failure is typed (`classify`) and its provider text stays in the log.
 */

export type TextTarget = { readonly kind: 'agent' } | { readonly kind: 'callout'; readonly title: string }

/**
 * `nativeTurnId`, when the provider names its turn (Codex), lets the tracker drop a late event
 * from a turn that already ended. Claude and OpenCode leave it out: one of their late events
 * can still reach the next turn, until ARCH-4b and ARCH-4c move them onto the tracker.
 */
export type LegacyThreadEvent =
  | { readonly type: 'turnStarted'; readonly threadId: string; readonly nativeTurnId?: string }
  /** The turn's end. The tracker drops it when it names a turn that is not the open one. */
  | {
      readonly type: 'turnEnded'
      readonly threadId: string
      /** The provider's own text, classed here by pattern. */
      readonly error?: string
      /** A failure the adapter classed itself from typed fields; wins over `error`. */
      readonly failure?: Failure
      readonly nativeTurnId?: string
    }
  /** Insert or replace by id; `replaces` names the optimistic echo a server user message confirms. */
  | { readonly type: 'block'; readonly threadId: string; readonly block: Block; readonly replaces?: string | null }
  | {
      readonly type: 'text'
      readonly threadId: string
      readonly blockId: string
      readonly delta: string
      readonly create?: TextTarget
    }
  | {
      readonly type: 'resolved'
      readonly threadId: string
      readonly blockId: string
      readonly resolved: 'accepted' | 'skipped'
    }
  /** Replace the thread's blocks (after a reconnect); open approvals are kept. */
  | {
      readonly type: 'reset'
      readonly threadId: string
      readonly blocks: ReadonlyArray<Block>
      readonly streaming?: boolean
    }
  | { readonly type: 'title'; readonly threadId: string; readonly title: string }
  /** The thread is gone (deleted, archived) and cannot be used. */
  | { readonly type: 'closed'; readonly threadId: string }

export type LegacyAdapterEvent =
  | LegacyThreadEvent
  | { readonly type: 'invalidate'; readonly part: CatalogPart }
  | { readonly type: 'notice'; readonly message: string }
  | { readonly type: 'clearNotice'; readonly message: string }
  | { readonly type: 'loginUrl'; readonly url: string | null }

export type LegacyOpenedThread = {
  readonly threadId: string
  readonly title: string
  readonly blocks: ReadonlyArray<Block>
  readonly olderCursor: string | null
  readonly cwd: string
  readonly settings?: Partial<TurnSettings>
  /** A turn is already running (opened mid-answer). */
  readonly streaming?: boolean
}

export type LegacyOlderPage = { readonly blocks: ReadonlyArray<Block>; readonly cursor: string | null }

export interface LegacyProviderSession {
  readonly events: Stream.Stream<LegacyAdapterEvent>
  readonly awaitExit: Effect.Effect<never, ProviderError>
  readonly loadCatalog: Effect.Effect<Catalog, ProviderError>
  readonly listDocs: (search: string) => Stream.Stream<ReadonlyArray<DocSummary>, ProviderError>
  readonly listSkills: (cwd: string) => Effect.Effect<ReadonlyArray<Skill>, ProviderError>
  readonly openThread: (threadId: string, hint?: DocSummary) => Effect.Effect<LegacyOpenedThread, ProviderError>
  readonly createThread: (options: CreateThreadOptions) => Effect.Effect<LegacyOpenedThread, ProviderError>
  readonly loadOlder: (threadId: string, cursor: string) => Effect.Effect<LegacyOlderPage, ProviderError>
  readonly messageId: () => string
  /** Codex returns the native turn id from its start response, so the turn knows it before any event. */
  readonly send: (
    threadId: string,
    input: TurnInput,
    settings: TurnSettings,
  ) => Effect.Effect<string | void, ProviderError>
  readonly interrupt: (threadId: string) => Effect.Effect<void, ProviderError>
  readonly respond: ProviderSession['respond']
  readonly rename: ProviderSession['rename']
  readonly releaseThread: ProviderSession['releaseThread']
  readonly createProject?: ProviderSession['createProject']
  readonly login?: ProviderSession['login']
  readonly logout?: ProviderSession['logout']
  readonly connectTool?: ProviderSession['connectTool']
}

export interface LegacyProviderAdapter {
  readonly id: ProviderId
  readonly capabilities: Capabilities
  readonly openSession: Effect.Effect<LegacyProviderSession, ProviderError, Scope.Scope>
}

/**
 * Stop waits for the provider to confirm a turn it was just sent, with no clock of its own. The
 * wait is still bounded: a start that never comes fails the send at the `turn/start` deadline (or
 * as the session dies), and the send abandons its turn, which ends the wait. A timer here would drop the stop before the start
 * lands, and the turn would run on unstopped (T3 keeps such a stop the same way).
 */
const STOP_WAITS_FOR_START = Duration.infinity

/** A send the tracker does not know yet: waiting for the sends and stops ahead, then beginning. */
type QueuedSend = {
  readonly threadId: string
  phase: 'waiting' | 'stopped' | 'beginning'
  /** Done once `begin` finished (or the send ended without it). */
  readonly begun: Deferred.Deferred<void>
}

/** A legacy approval's suggestion verb, as the request kind it stands for. */
const REQUEST_OF: Record<ApprovalBlock['suggestion'], RequestKind> = {
  add: 'tool_access',
  replace: 'file_change',
  format: 'permissions',
  question: 'user_input',
}

/** A legacy block as an item. Tool and request wording rides along in `legacy` until the adapter moves. */
export function blockToItem(block: Block): Item {
  switch (block.kind) {
    case 'user':
      return block
    case 'agent':
      return { kind: 'assistant', id: block.id, text: block.text, phase: block.commentary ? 'commentary' : 'final' }
    case 'callout':
      return {
        kind: 'tool',
        id: block.id,
        tool: 'other',
        status: 'completed',
        subject: null,
        output: block.body,
        legacy: { title: block.title },
      }
    case 'approval':
      return {
        kind: 'request',
        id: block.id,
        request: block.plan ? 'plan' : REQUEST_OF[block.suggestion],
        status:
          block.resolved === 'accepted'
            ? 'accepted'
            : block.resolved === 'skipped'
              ? 'declined'
              : block.pending
                ? 'sending'
                : 'pending',
        subject: null,
        detail: block.body,
        fields: block.fields,
        questions: block.questions,
        legacy: { title: block.title },
      }
  }
}

/** What a legacy delta creates when its block is not on the page yet. */
function deltaTarget(id: string, target: TextTarget | undefined): AssistantItem | ToolItem {
  return target?.kind === 'callout'
    ? { kind: 'tool', id, tool: 'other', status: 'running', subject: null, output: '', legacy: { title: target.title } }
    : { kind: 'assistant', id, text: '', phase: 'final' }
}

/**
 * A legacy adapter as a canonical one. Each session gets its own turn tracker. `options` is for
 * tests only; production passes none.
 */
export const fromLegacy = (adapter: LegacyProviderAdapter, options: LegacyOptions = {}): ProviderAdapter => ({
  id: adapter.id,
  capabilities: adapter.capabilities,
  openSession: Effect.flatMap(adapter.openSession, (legacy) => wrapSession(adapter.id, legacy, options)),
})

/** Test-only: `tracker` wraps the session's turn tracker, e.g. to hold a step open. */
export interface LegacyOptions {
  readonly tracker?: (tracker: TurnTracker) => TurnTracker
}

const wrapSession = (provider: ProviderId, legacy: LegacyProviderSession, options: LegacyOptions) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<AdapterEvent, Cause.Done>()
    const emit = (event: AdapterEvent) => Effect.asVoid(Queue.offer(queue, event))
    const made = yield* makeTurnTracker({ provider, emit })
    const tracker = options.tracker ? options.tracker(made) : made
    /**
     * Stops still owed to a turn, per thread, done once the stop went out or the turn is gone. The
     * next send waits for one: the tracker holds one turn per thread, so sending first would close
     * the stopped turn unsent and leave it running at the provider.
     */
    const owedStops = new Map<string, Deferred.Deferred<void>>()
    /**
     * Each thread's latest send, done once the provider answered it. The next send waits for it,
     * so a late `turn/start` response cannot name the active turn after a newer one started.
     */
    const sending = new Map<string, Deferred.Deferred<void>>()
    /**
     * Sends in progress, by turn id (as T3 pairs a stop with its run). Stop finds one here: a
     * waiting send it ends at once, unsent; one in `begin` or past it, it waits for `begin`, then
     * stops through the tracker like any other turn.
     */
    const queued = new Map<TurnId, QueuedSend>()
    const openRequests = makeOpenRequests()

    const toItems = (threadId: string, blocks: ReadonlyArray<Block>): Item[] =>
      blocks.map((block) => {
        const item = blockToItem(block)
        if (item.kind === 'request' && item.status === 'pending') openRequests.add(threadId, item)
        return item
      })

    const toOpened = (opened: LegacyOpenedThread) =>
      Effect.gen(function* () {
        const { blocks, streaming, ...rest } = opened
        const activeTurnId = streaming ? yield* tracker.adopt(opened.threadId, null) : null
        return { ...rest, items: toItems(opened.threadId, blocks), activeTurnId } satisfies OpenedThread
      })

    yield* legacy.events.pipe(
      Stream.runForEach((event) => translate(event, { tracker, emit, toItems, openRequests })),
      Effect.exit,
      // The consumer sees the end of the legacy stream, or its failure (a defect included), as its own.
      Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Queue.end(queue) : Queue.failCause(queue, exit.cause))),
      // oxlint-disable-next-line hidegpt/no-unobserved-effect -- its exit, a defect included, goes to the queue the consumer reads
      Effect.forkScoped,
    )

    return {
      events: Stream.fromQueue(queue),
      // Turns still open when the backend dies (a defect included) end as failed, so nothing waits on them.
      awaitExit: legacy.awaitExit.pipe(
        Effect.onError((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void
          const error = Cause.squash(cause)
          return tracker.failAll(error instanceof Error ? error.message : String(error))
        }),
      ),
      loadCatalog: legacy.loadCatalog,
      listDocs: legacy.listDocs,
      listSkills: legacy.listSkills,
      openThread: (threadId, hint) => Effect.flatMap(legacy.openThread(threadId, hint), toOpened),
      createThread: (options) => Effect.flatMap(legacy.createThread(options), toOpened),
      loadOlder: (threadId, cursor) =>
        Effect.map(legacy.loadOlder(threadId, cursor), (page) => ({
          items: toItems(threadId, page.blocks),
          cursor: page.cursor,
        })),
      messageId: legacy.messageId,
      send: (threadId, turnId, input, settings, options) =>
        Effect.suspend(() => {
          // Stopped before this call: never registered, never sent. Read in the same step that
          // registers it below, so a Stop either was seen here or finds the record.
          if (options?.stopped?.()) return tracker.endUnbegun(threadId, turnId)
          // Waits for a stop still owed to an earlier turn, and for the previous send's answer.
          // Bounded: an owed stop ends when its start lands and the stop goes out, or when that
          // start fails (at its own deadline, or as the session dies), which abandons the turn; a
          // send ends with its answer or its failure.
          const ahead = [owedStops.get(threadId), sending.get(threadId)].filter((d) => d !== undefined)
          const done = Deferred.makeUnsafe<void>()
          const mine: QueuedSend = { threadId, phase: 'waiting', begun: Deferred.makeUnsafe<void>() }
          sending.set(threadId, done)
          queued.set(turnId, mine)
          return Effect.gen(function* () {
            yield* Effect.forEach(ahead, Deferred.await, { discard: true })
            // Stop already ended this turn: it is never sent. The check and the move to `beginning`
            // run in one step, so a Stop sees one phase or the other.
            if (mine.phase === 'stopped') return
            mine.phase = 'beginning'
            yield* tracker.begin(threadId, turnId).pipe(Effect.ensuring(Deferred.succeed(mine.begun, undefined)))
            const nativeTurnId = yield* legacy
              .send(threadId, input, settings)
              .pipe(Effect.onError(() => tracker.abandon(threadId, turnId)))

            // The provider accepted it, so it knows the turn. Only this turn: it may already have ended.
            yield* tracker.started(threadId, typeof nativeTurnId === 'string' ? nativeTurnId : null, turnId)
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                if (queued.get(turnId) === mine) queued.delete(turnId)
                if (sending.get(threadId) === done) sending.delete(threadId)
                // `begun` again: a send interrupted after moving to `beginning` but before `begin`'s
                // `ensuring` was in place would otherwise leave a Stop waiting on it for good. Only
                // reachable when the scheduler yields between those two steps.
                return Effect.andThen(Deferred.succeed(mine.begun, undefined), Deferred.succeed(done, undefined))
              }),
            ),
          )
        }),
      // A Stop that crosses the answer's natural end is not an error: the session state may not
      // have seen the end yet, and there is nothing left to stop. A Stop before the start is held
      // until the start lands, then sent; one before the send even began keeps it from being sent.
      interrupt: (threadId, turnId) =>
        Effect.gen(function* () {
          const queuedSend = queued.get(turnId)
          if (queuedSend?.threadId === threadId) {
            if (queuedSend.phase === 'stopped') return
            // Still waiting: it ends here, as T3 interrupts a run before its provider start. The
            // send returns without beginning, so this is the turn's only terminal.
            if (queuedSend.phase === 'waiting') {
              queuedSend.phase = 'stopped'
              return yield* tracker.endUnbegun(threadId, turnId)
            }
            // Beginning (or sending): the tracker knows the turn once `begin` is done.
            yield* Deferred.await(queuedSend.begun)
          }
          if (!(yield* tracker.requestStop(threadId, turnId))) return
          const owed = yield* Deferred.make<void>()
          owedStops.set(threadId, owed)
          yield* Effect.gen(function* () {
            const started = yield* tracker.awaitStarted(threadId, turnId, STOP_WAITS_FOR_START).pipe(
              Effect.as(true),
              // It ended (or was abandoned) while Stop waited for it to start.
              Effect.catchTag('ProviderRequestError', () => Effect.succeed(false)),
            )
            if (started) yield* legacy.interrupt(threadId)
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                if (owedStops.get(threadId) === owed) owedStops.delete(threadId)
                return Deferred.succeed(owed, undefined)
              }),
            ),
          )
        }),
      respond: legacy.respond,
      rename: legacy.rename,
      releaseThread: legacy.releaseThread,
      ...(legacy.createProject ? { createProject: legacy.createProject } : {}),
      ...(legacy.login ? { login: legacy.login } : {}),
      ...(legacy.logout ? { logout: legacy.logout } : {}),
      ...(legacy.connectTool ? { connectTool: legacy.connectTool } : {}),
    } satisfies ProviderSession
  })

/**
 * Approvals still open, so a legacy `resolved` (which names only the id) can re-send the whole
 * item. A thread's entries go when its turn ends: the session manager expires them then.
 */
function makeOpenRequests() {
  const open = new Map<string, { readonly threadId: string; readonly item: RequestItem }>()
  return {
    add: (threadId: string, item: RequestItem) => void open.set(item.id, { threadId, item }),
    take: (id: string): RequestItem | undefined => {
      const entry = open.get(id)
      open.delete(id)
      return entry?.item
    },
    forget: (threadId: string) => {
      for (const [id, entry] of open) if (entry.threadId === threadId) open.delete(id)
    },
  }
}

type Translation = {
  readonly tracker: TurnTracker
  readonly emit: (event: AdapterEvent) => Effect.Effect<void>
  readonly toItems: (threadId: string, blocks: ReadonlyArray<Block>) => Item[]
  readonly openRequests: ReturnType<typeof makeOpenRequests>
}

/** One legacy event as canonical ones. The tracker emits the turn events itself. */
function translate(event: LegacyAdapterEvent, { tracker, emit, toItems, openRequests }: Translation) {
  switch (event.type) {
    case 'turnStarted':
      return tracker.started(event.threadId, event.nativeTurnId ?? null)
    case 'turnEnded':
      return tracker
        .end(event.threadId, {
          ...(event.failure
            ? { status: 'failed', failure: event.failure }
            : event.error === undefined
              ? { status: 'completed', failure: null }
              : { status: 'failed', failure: classify({ message: event.error }) }),
          nativeTurnId: event.nativeTurnId ?? null,
        })
        .pipe(
          // Only a turn that really ended takes its approvals along; a dropped stale end is not one.
          Effect.tap((closed) => (closed ? Effect.sync(() => openRequests.forget(event.threadId)) : Effect.void)),
        )
    case 'block': {
      const [item] = toItems(event.threadId, [event.block])
      return emit({
        type: 'item.upserted',
        threadId: event.threadId,
        turnId: tracker.current(event.threadId),
        item: item!,
        ...(event.replaces !== undefined ? { replaces: event.replaces } : {}),
      })
    }
    case 'text':
      return emit({
        type: 'item.delta',
        threadId: event.threadId,
        itemId: event.blockId,
        delta: event.delta,
        create: deltaTarget(event.blockId, event.create),
      })
    case 'resolved': {
      const request = openRequests.take(event.blockId)
      if (!request) return Effect.logDebug('Resolved an approval this session never saw')
      // `skipped` from the provider means it settled the request itself (the turn ended, or it was stopped).
      const status = event.resolved === 'accepted' ? 'accepted' : 'expired'
      return emit({
        type: 'item.upserted',
        threadId: event.threadId,
        turnId: tracker.current(event.threadId),
        item: { ...request, status },
      })
    }
    case 'reset':
      return Effect.gen(function* () {
        const activeTurnId =
          event.streaming === undefined
            ? tracker.current(event.threadId)
            : event.streaming
              ? yield* tracker.adopt(event.threadId, null)
              : null
        yield* emit({
          type: 'thread.reset',
          threadId: event.threadId,
          items: toItems(event.threadId, event.blocks),
          activeTurnId,
        })
      })
    case 'title':
      return emit({ type: 'thread.renamed', threadId: event.threadId, title: event.title })
    case 'closed':
      return Effect.gen(function* () {
        openRequests.forget(event.threadId)
        if (tracker.current(event.threadId) !== null)
          yield* tracker.end(event.threadId, { status: 'interrupted', failure: null })
        yield* emit({ type: 'thread.closed', threadId: event.threadId })
      })
    case 'invalidate':
    case 'notice':
    case 'clearNotice':
    case 'loginUrl':
      return emit(event)
  }
}
