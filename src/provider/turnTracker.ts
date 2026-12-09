// The pending-turn registration (a turn exists before its start request returns, and the start
// response and the start notification race to confirm it) is adapted from T3 Code
// (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts
// (`pendingRootTurns`, `registerRootTurn`) at commit 5c6f2f12.
// Stopping a native turn that starts after its run was given up follows
// apps/server/src/orchestration-v2/ProviderTurnStartService.ts:760-770 (recovering an abandoned
// provider turn with `interruptTurn`) at the same commit.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Semaphore from 'effect/Semaphore'

import type { ProviderId } from '../shared/model'
import { ProviderRequestError, ProviderTimeoutError } from './errors'
import type { Failure, ThreadEvent, TurnId, TurnStatus } from './events'
import { randomUuidV4 } from './randomUuid'

/**
 * The turn bookkeeping every adapter shares, so none keeps its own: which turn
 * is open on each thread, its provider-native id, whether it has started, and
 * whether the person asked to stop it. It emits `turn.started` and
 * `turn.ended` itself, so each turn gets exactly one of each.
 *
 * State is a plain Map behind a one-permit semaphore rather than a `Ref`, so
 * `current` can stay synchronous for adapters stamping items. Every change and
 * the event it emits happen under the permit, so events leave in the same order
 * as the changes they report.
 */
export interface TurnTracker {
  /** `send` calls this before the native request. Fails if a turn is already running on the thread. */
  readonly begin: (threadId: string, turnId: TurnId) => Effect.Effect<void, ProviderRequestError>
  /**
   * The native start signal: the start response or the start notification, whichever comes
   * first. Idempotent. Without `turnId` (a notification), a thread with no open turn adopts
   * one (a turn started elsewhere), unless `nativeTurnId` names a turn that already ended
   * here. With it (the start response, which knows its turn), only that turn is confirmed,
   * and its `nativeTurnId` is the one that counts, even over an id remembered as ended. If
   * that turn already closed, the id is remembered as ended, so the turn's later events can't
   * come back as the next turn's, except when an adopted turn already holds that id: no
   * response is coming to correct an adopted turn, so the id is its own. That covers only the
   * response arriving first: a closed turn's start notification that beats its response gives
   * the next turn the wrong id until that turn's own response corrects it; the id it displaces
   * is then remembered as ended (and stopped, when its send was given up).
   *
   * The same window, stated plainly: the late start of a given-up send that arrives while the
   * next send is still starting borrows the next turn's id. Until the next start response
   * lands, that late turn's events show under the next turn, and a Stop pressed then targets
   * it. Nothing here can tell the two apart before that response; T3's `CodexAdapterV2` has the
   * same window.
   */
  readonly started: (threadId: string, nativeTurnId: string | null, turnId?: TurnId) => Effect.Effect<void>
  /**
   * For Stop pressed right after send: resolves with the native turn id once the provider knows
   * the turn. Fails when that turn is not open (it already ended) or does not start in time.
   */
  readonly awaitStarted: (
    threadId: string,
    turnId: TurnId,
    timeout: Duration.Input,
  ) => Effect.Effect<string | null, ProviderTimeoutError | ProviderRequestError>
  /** Marks the open turn as stopped by the person. False when `turnId` is not the open turn. */
  readonly requestStop: (threadId: string, turnId: TurnId) => Effect.Effect<boolean>
  /**
   * Exactly-once: ends the open turn and emits `turn.ended`. A call with no open turn, or whose
   * `nativeTurnId` names a different native turn or one that already ended here, is dropped
   * and logged. A turn the person stopped that ends without a failure is `interrupted`,
   * whatever the provider called it. True when it ended the open turn.
   */
  readonly end: (threadId: string, outcome: TurnOutcome) => Effect.Effect<boolean>
  /**
   * Ends a turn that Stop caught before it began (still waiting to be sent): it emits that turn's
   * only terminal, `interrupted`, and the turn is never sent. A no-op for the open turn, which
   * ends through `end` instead.
   */
  readonly endUnbegun: (threadId: string, turnId: TurnId) => Effect.Effect<void>
  /**
   * The native send failed: forget the turn without a terminal (the manager rolls back its echo).
   * A start that already came is stopped now (its turn ends as interrupted). When the failure
   * leaves it unknown whether the provider took the send (`mayStillStart`: a timeout, a lost
   * connection), a start that comes later is stopped then, through `stopLate`, never adopted. A
   * refusal never starts a turn, so nothing is remembered: the provider's own next turn is
   * adopted as usual, as T3 interrupts only a turn it saw start.
   */
  readonly abandon: (threadId: string, turnId: TurnId, mayStillStart: boolean) => Effect.Effect<void>
  /**
   * Whether events of this native turn come too late for the page: the turn already ended here,
   * or it started after its send was given up. The adapter drops them.
   */
  readonly isEnded: (threadId: string, nativeTurnId: string) => boolean
  /** The open turn's id, to stamp items with. */
  readonly current: (threadId: string) => TurnId | null
  /** A turn found already running (opened mid-answer, or after a re-sync). Returns its id, allocating one if new. */
  readonly adopt: (threadId: string, nativeTurnId: string | null) => Effect.Effect<TurnId>
  /** The session is closing: end every open turn as failed with `transport_error`. */
  readonly failAll: (detail: string) => Effect.Effect<void>
}

export type TurnOutcome = {
  readonly status: TurnStatus
  /** Required for `failed`; ignored otherwise. */
  readonly failure: Failure | null
  /** When the provider names the turn it ended, a terminal for another turn is dropped. */
  readonly nativeTurnId?: string | null
}

export type TurnTrackerOptions = {
  readonly provider: ProviderId
  readonly emit: (event: ThreadEvent) => Effect.Effect<void>
  /** Ids for adopted turns. Defaults to a `Random`-based UUID, so tests can seed it. */
  readonly allocateId?: Effect.Effect<TurnId>
  /**
   * Stops a native turn no app turn owns any more: its send was given up (a start that timed
   * out) but the provider started it anyway. Runs under the tracker's lock, so it must return
   * at once: fork the provider call. Null when the provider names no turn ids.
   */
  readonly stopLate?: (threadId: string, nativeTurnId: string | null) => Effect.Effect<void>
}

type OpenTurn = {
  readonly turnId: TurnId
  nativeTurnId: string | null
  phase: 'starting' | 'running'
  stopRequested: boolean
  /** Opened from a start notification with no send behind it, so no start response will name its id. */
  readonly adopted: boolean
  /** Succeeds with the native id on start; fails if the turn ends or is abandoned first. */
  readonly started: Deferred.Deferred<string | null, ProviderRequestError>
}

/** How many ended native turn ids each thread remembers, to drop their late events. */
const ENDED_MEMORY = 8

/**
 * How long after a send is given up its start still counts as late, and is stopped. Past this, a
 * start with no turn open is the provider's own (a background task waking it) and is adopted.
 */
const LATE_START_WINDOW_MS = 5 * 60_000

/** Used when a provider reports a failed turn without saying why. */
const UNKNOWN_FAILURE: Failure = { class: 'unknown', detail: '', retryable: null, resetAt: null }

export const makeTurnTracker = (options: TurnTrackerOptions): Effect.Effect<TurnTracker> =>
  Effect.gen(function* () {
    const { provider, emit } = options
    const allocateId = options.allocateId ?? randomUuidV4
    const stopLate = options.stopLate ?? (() => Effect.void)
    const lock = yield* Semaphore.make(1)
    const open = new Map<string, OpenTurn>()
    /** Native ids of the turns that ended on each thread, newest last. */
    const ended = new Map<string, ReadonlyArray<string>>()
    const remember = (threadId: string, nativeTurnId: string) =>
      void ended.set(threadId, [...(ended.get(threadId) ?? []), nativeTurnId].slice(-ENDED_MEMORY))
    const unremember = (threadId: string, nativeTurnId: string) =>
      void ended.set(
        threadId,
        (ended.get(threadId) ?? []).filter((id) => id !== nativeTurnId),
      )
    const hasEnded = (threadId: string, nativeTurnId: string | null | undefined) =>
      nativeTurnId != null && (ended.get(threadId)?.includes(nativeTurnId) ?? false)
    /** When each thread's given-up sends were given up (epoch ms), oldest first, until their start comes. */
    const givenUp = new Map<string, ReadonlyArray<number>>()
    /** Takes the oldest given-up send still within the window; false when there is none. */
    const takeGivenUp = (threadId: string, now: number) => {
      const recent = (givenUp.get(threadId) ?? []).filter((at) => now - at <= LATE_START_WINDOW_MS)
      if (recent.length > 0) givenUp.set(threadId, recent.slice(1))
      else givenUp.delete(threadId)
      return recent.length > 0
    }
    /** A native turn that started after its send was given up: its events are dropped, and it is stopped. */
    const stopLateTurn = (threadId: string, nativeTurnId: string | null) =>
      Effect.gen(function* () {
        if (nativeTurnId !== null) remember(threadId, nativeTurnId)
        yield* Effect.logWarning('A turn started after its send was given up; stopping it').pipe(
          Effect.annotateLogs({ threadId }),
        )
        yield* stopLate(threadId, nativeTurnId)
      })
    const dropped = (what: string, threadId: string) =>
      Effect.logDebug(`Dropped a ${what} for a turn that is not open`).pipe(Effect.annotateLogs({ threadId }))

    const notRunning = (operation: string) =>
      new ProviderRequestError({ provider, operation, detail: 'Nothing is running in this document.' })

    const close = (threadId: string, turn: OpenTurn, outcome: TurnOutcome) =>
      Effect.gen(function* () {
        open.delete(threadId)
        if (turn.nativeTurnId !== null) remember(threadId, turn.nativeTurnId)
        yield* Deferred.fail(turn.started, notRunning('interrupt'))
        const status: TurnStatus = outcome.status === 'completed' && turn.stopRequested ? 'interrupted' : outcome.status
        yield* emit({
          type: 'turn.ended',
          threadId,
          turnId: turn.turnId,
          status,
          failure: status === 'failed' ? (outcome.failure ?? UNKNOWN_FAILURE) : null,
        })
      })

    /** Moves the thread's turn to running (adopting one if none is open) and returns its id. */
    const markStarted = (threadId: string, nativeTurnId: string | null) =>
      Effect.gen(function* () {
        const turn = open.get(threadId)
        if (!turn) {
          const turnId = yield* allocateId
          const started = yield* Deferred.make<string | null, ProviderRequestError>()
          yield* Deferred.succeed(started, nativeTurnId)
          open.set(threadId, { turnId, nativeTurnId, phase: 'running', stopRequested: false, adopted: true, started })
          yield* emit({ type: 'turn.started', threadId, turnId })
          return turnId
        }
        if (nativeTurnId !== null && turn.nativeTurnId === null) turn.nativeTurnId = nativeTurnId
        if (turn.phase === 'starting') {
          turn.phase = 'running'
          yield* Deferred.succeed(turn.started, turn.nativeTurnId)
          yield* emit({ type: 'turn.started', threadId, turnId: turn.turnId })
        }
        return turn.turnId
      })

    const begin = (threadId: string, turnId: TurnId) =>
      lock.withPermit(
        Effect.gen(function* () {
          const previous = open.get(threadId)
          if (previous && !previous.stopRequested) {
            return yield* Effect.fail(
              new ProviderRequestError({
                provider,
                operation: 'send',
                detail: 'Wait for the current answer to finish, or stop it first.',
              }),
            )
          }
          // A stopped turn whose terminal never came must not block the next message.
          if (previous) {
            yield* Effect.logWarning('A stopped turn never ended; closing it for the next one').pipe(
              Effect.annotateLogs({ threadId, turnId: previous.turnId }),
            )
            yield* close(threadId, previous, { status: 'interrupted', failure: null })
          }
          const started = yield* Deferred.make<string | null, ProviderRequestError>()
          open.set(threadId, {
            turnId,
            nativeTurnId: null,
            phase: 'starting',
            stopRequested: false,
            adopted: false,
            started,
          })
        }),
      )

    const end = (threadId: string, outcome: TurnOutcome) =>
      lock.withPermit(
        Effect.gen(function* () {
          const turn = open.get(threadId)
          const otherTurn =
            turn !== undefined &&
            outcome.nativeTurnId != null &&
            turn.nativeTurnId !== null &&
            outcome.nativeTurnId !== turn.nativeTurnId
          if (!turn || otherTurn || hasEnded(threadId, outcome.nativeTurnId)) {
            yield* dropped('terminal', threadId)
            return false
          }
          yield* close(threadId, turn, outcome)
          return true
        }),
      )

    return {
      begin,
      started: (threadId, nativeTurnId, turnId) =>
        lock.withPermit(
          Effect.gen(function* () {
            const turn = open.get(threadId)
            if (turnId !== undefined) {
              if (turn?.turnId !== turnId) {
                // A late response for a turn that already closed: its native events must not land on the next one.
                // A sent turn that took the id from that turn's notification gets its own id from its own
                // response. An adopted turn has no response coming, so the id is its own: remembering it would
                // drop its terminal and leave it running.
                const ownedByAdopted = turn?.adopted === true && turn.nativeTurnId === nativeTurnId
                if (nativeTurnId !== null && !ownedByAdopted && !hasEnded(threadId, nativeTurnId))
                  remember(threadId, nativeTurnId)
                return
              }
              if (nativeTurnId !== null) {
                // The response is authoritative: an id it names is this turn's, even if remembered as ended.
                unremember(threadId, nativeTurnId)
                const displaced = turn.nativeTurnId
                turn.nativeTurnId = nativeTurnId
                // The id a start notification gave this turn was another turn's: one whose send was
                // given up is running unseen, so it is stopped; any other only has its events dropped.
                if (displaced !== null && displaced !== nativeTurnId) {
                  if (takeGivenUp(threadId, yield* Clock.currentTimeMillis)) yield* stopLateTurn(threadId, displaced)
                  else remember(threadId, displaced)
                }
              }
            } else if (hasEnded(threadId, nativeTurnId)) {
              return yield* dropped('start', threadId)
            } else if (!turn && takeGivenUp(threadId, yield* Clock.currentTimeMillis)) {
              // Nothing is open, and a send was given up: this is that send, started late. The page
              // showed it failed and took the message back, so it is stopped, never adopted.
              return yield* stopLateTurn(threadId, nativeTurnId)
            }
            yield* markStarted(threadId, nativeTurnId)
          }),
        ),
      adopt: (threadId, nativeTurnId) => lock.withPermit(markStarted(threadId, nativeTurnId)),
      awaitStarted: (threadId, turnId, timeout) =>
        Effect.suspend(() => {
          const turn = open.get(threadId)
          if (!turn || turn.turnId !== turnId) return Effect.fail(notRunning('interrupt'))
          return Deferred.await(turn.started).pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.fail(
                  new ProviderTimeoutError({
                    provider,
                    operation: 'interrupt',
                    seconds: Duration.toSeconds(Duration.fromInputUnsafe(timeout)),
                  }),
                ),
            }),
          )
        }),
      requestStop: (threadId, turnId) =>
        lock.withPermit(
          Effect.sync(() => {
            const turn = open.get(threadId)
            if (!turn || turn.turnId !== turnId) return false
            turn.stopRequested = true
            return true
          }),
        ),
      end,
      endUnbegun: (threadId, turnId) =>
        lock.withPermit(
          Effect.suspend(() =>
            open.get(threadId)?.turnId === turnId
              ? Effect.void
              : emit({ type: 'turn.ended', threadId, turnId, status: 'interrupted', failure: null }),
          ),
        ),
      abandon: (threadId, turnId, mayStillStart) =>
        lock.withPermit(
          Effect.gen(function* () {
            const turn = open.get(threadId)
            if (!turn || turn.turnId !== turnId) return
            open.delete(threadId)
            yield* Deferred.fail(turn.started, notRunning('interrupt'))
            if (turn.phase === 'starting') {
              if (mayStillStart) {
                givenUp.set(threadId, [...(givenUp.get(threadId) ?? []), yield* Clock.currentTimeMillis])
              }
              return
            }
            // Its start already came, so the page saw it start: it ends here, and it is stopped.
            yield* emit({ type: 'turn.ended', threadId, turnId, status: 'interrupted', failure: null })
            yield* stopLateTurn(threadId, turn.nativeTurnId)
          }),
        ),
      isEnded: hasEnded,
      current: (threadId) => open.get(threadId)?.turnId ?? null,
      failAll: (detail) =>
        lock.withPermit(
          Effect.forEach(
            [...open],
            ([threadId, turn]) =>
              close(threadId, turn, {
                status: 'failed',
                failure: { class: 'transport_error', detail, retryable: true, resetAt: null },
              }),
            { discard: true },
          ),
        ),
    }
  })
