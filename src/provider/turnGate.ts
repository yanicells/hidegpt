// Pairing a Stop with its send by turn id, and ending a send Stop caught before its provider
// start, follow T3 Code (https://github.com/pingdotgg/t3code),
// apps/server/src/orchestration-v2/ProviderTurnStartService.ts (`shouldStartProviderTurn`) and
// RunExecutionService.ts at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'

import type { ProviderError } from './errors'
import type { TurnId } from './events'
import type { SendOptions } from './ProviderAdapter'
import type { TurnTracker } from './turnTracker'

/**
 * The order of sends and Stops on each thread, shared by every adapter so none
 * keeps its own: a send waits for the send and the stop ahead of it, a Stop
 * pressed before the provider confirmed its turn waits for that confirmation
 * instead of being lost, and a Stop that catches a send still waiting ends it
 * unsent. The provider calls themselves are the adapter's (`start`, `stop`).
 */
export interface TurnGate {
  /**
   * Begins turn `turnId` in the tracker, then runs `start` (the native start request, which
   * succeeds with the provider's turn id when it names one). Fails as `start` fails, and the
   * turn is then forgotten without a terminal.
   */
  readonly send: (
    threadId: string,
    turnId: TurnId,
    options: SendOptions | undefined,
    start: Effect.Effect<string | null, ProviderError>,
  ) => Effect.Effect<void, ProviderError>
  /**
   * Stops turn `turnId`: once the provider has started it, `stop` is called with its native id.
   * A Stop that crosses the turn's natural end is not an error.
   */
  readonly interrupt: (
    threadId: string,
    turnId: TurnId,
    stop: (nativeTurnId: string | null) => Effect.Effect<void, ProviderError>,
  ) => Effect.Effect<void, ProviderError>
}

/**
 * Stop waits for the provider to confirm a turn it was just sent, with no clock of its own. The
 * wait is still bounded: a start that never comes fails the send at the start's deadline (or
 * as the session dies), and the send abandons its turn, which ends the wait. A timer here would
 * drop the stop before the start lands, and the turn would run on unstopped (T3 keeps such a
 * stop the same way).
 */
const STOP_WAITS_FOR_START = Duration.infinity

/** Failures that are the provider's answer: it refused the send, so it never starts that turn. */
const REFUSALS: ReadonlySet<ProviderError['_tag']> = new Set([
  'ProviderRequestError',
  'NotLoggedInError',
  'BinaryMissingError',
  'ProviderNotReadyError',
])

/**
 * Whether a failed start may still reach the provider: it timed out, the connection or process
 * went, the send was interrupted, or a bug cut it short. Only a refusal is certain.
 */
const mayStillStart = (cause: Cause.Cause<ProviderError>): boolean =>
  !cause.reasons.every((reason) => Cause.isFailReason(reason) && REFUSALS.has(reason.error._tag))

/** A send the tracker does not know yet: waiting for the sends and stops ahead, then beginning. */
type QueuedSend = {
  readonly threadId: string
  phase: 'waiting' | 'stopped' | 'beginning'
  /** Done once `begin` finished (or the send ended without it). */
  readonly begun: Deferred.Deferred<void>
}

export const makeTurnGate = (tracker: TurnTracker): TurnGate => {
  /**
   * Stops still owed to a turn, per thread, done once the stop went out or the turn is gone. The
   * next send waits for one: the tracker holds one turn per thread, so sending first would close
   * the stopped turn unsent and leave it running at the provider.
   */
  const owedStops = new Map<string, Deferred.Deferred<void>>()
  /**
   * Each thread's latest send, done once the provider answered it. The next send waits for it,
   * so a late start response cannot name the active turn after a newer one started.
   */
  const sending = new Map<string, Deferred.Deferred<void>>()
  /**
   * Sends in progress, by turn id (as T3 pairs a stop with its run). Stop finds one here: a
   * waiting send it ends at once, unsent; one in `begin` or past it, it waits for `begin`, then
   * stops through the tracker like any other turn.
   */
  const queued = new Map<TurnId, QueuedSend>()

  return {
    send: (threadId, turnId, options, start) =>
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
          const nativeTurnId = yield* start.pipe(
            Effect.onError((cause) => tracker.abandon(threadId, turnId, mayStillStart(cause))),
          )
          // The provider accepted it, so it knows the turn. Only this turn: it may already have ended.
          yield* tracker.started(threadId, nativeTurnId, turnId)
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

    // A Stop before the start is held until the start lands, then sent; one before the send even
    // began keeps it from being sent.
    interrupt: (threadId, turnId, stop) =>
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
        }
        // Owed from the moment Stop is taken, in the same step as the check above: a send that
        // comes while this Stop still waits for `begin` or for the start waits for it too.
        const owed = Deferred.makeUnsafe<void>()
        owedStops.set(threadId, owed)
        yield* Effect.gen(function* () {
          // Beginning (or sending): the tracker knows the turn once `begin` is done.
          if (queuedSend?.threadId === threadId) yield* Deferred.await(queuedSend.begun)
          if (!(yield* tracker.requestStop(threadId, turnId))) return
          const started = yield* tracker.awaitStarted(threadId, turnId, STOP_WAITS_FOR_START).pipe(
            Effect.map((nativeTurnId) => ({ nativeTurnId })),
            // It ended (or was abandoned) while Stop waited for it to start.
            Effect.catchTag('ProviderRequestError', () => Effect.succeed(null)),
          )
          if (started) yield* stop(started.nativeTurnId)
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (owedStops.get(threadId) === owed) owedStops.delete(threadId)
              return Deferred.succeed(owed, undefined)
            }),
          ),
        )
      }),
  }
}
