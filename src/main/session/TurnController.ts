// Adapted from T3 Code (apps/server/src/orchestration-v2/ProviderTurnControlService.ts,
// ProviderTurnStartService.ts and RuntimeRequestService.ts) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FiberMap from 'effect/FiberMap'
import * as Option from 'effect/Option'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import * as SubscriptionRef from 'effect/SubscriptionRef'

import type { Command } from '../../shared/contracts'
import type { ProviderId } from '../../shared/model'
import { errorLogFields } from '../../provider/DefectReport'
import { CommandRejectedError, type ProviderError, ProviderNotReadyError } from '../../provider/errors'
import type { RequestStatus, TurnId, UserItem } from '../../provider/events'
import { observed, undoOnFailure } from '../../provider/observed'
import type { ProviderSession, TurnSettings } from '../../provider/ProviderAdapter'
import { randomUuidV4 } from '../../provider/randomUuid'
import { setRequestStatus } from './items'
import * as S from './state'

/**
 * Starts, stops and answers turns (T3 Code's turn start, turn control and
 * runtime request services, reduced to one document per provider thread).
 *
 * - Every command names its document. A handler acts on that runtime or
 *   rejects; it never falls back to whatever the window shows now (T3's
 *   invariant: every command targets app ids).
 * - Opening a turn is one state write that checks no turn is open, opens it
 *   and adds the echo, so two sends can never both pass the check.
 * - Stop is answered. A refused stop restores the turn and fails the command
 *   with `STOP_FAILED`; the provider's text goes to the log only. Otherwise
 *   (accepted, unanswered or timed out) the turn waits `STOP_SETTLE` from the
 *   click for the provider's terminal. Past that it ends here as interrupted
 *   and the document re-reads on its next open, since the provider's work may
 *   still be running (T3's `unresponsive` case).
 *
 * What an adapter's `interrupt(threadId, turnId)` owes this controller, for
 * adapters leaving the legacy wrapper (ARCH-4b for Claude first):
 *
 * - Succeed once the provider took the stop, or quietly when that turn has
 *   already ended (nothing left to stop). The wrapper does both today; a
 *   native adapter keeps it, along with waiting for the turn's start first.
 * - Fail with a typed error when the provider refuses. Never die for it: a
 *   defect skips the refusal handling and reaches the banner as a bug. A stop
 *   the provider did not answer in time is a `ProviderTimeoutError`, which
 *   leaves the turn to the deadline instead of putting it back to running.
 *   Only for a stop actually sent: a stop pressed before the start is held
 *   until the start lands (no clock of its own), never timed out unsent, and
 *   the thread's next send waits until that held stop has gone out and the
 *   previous send was answered. A stop on a send still waiting there ends
 *   that turn as interrupted at once (through the tracker's `endUnbegun`),
 *   and it is never sent. `send` reads its `stopped` option in the same step
 *   that registers the send, so a Stop pressed before the session took it is
 *   seen there.
 * - End the turn with `turn.ended` for that turn id. A terminal within
 *   `REFUSED_STOP_GRACE` of a refusal cancels the refusal's banner.
 * - Keep no stop timer of its own (ARCH-4b deletes Claude's
 *   `INTERRUPT_SECONDS`). `STOP_SETTLE` here is the only one, and it runs from
 *   the click even if `interrupt` never returns.
 * - After a settled stop the runtime is `stale`, so the next open re-reads
 *   the thread: that read must show the provider's real state.
 */

/** How long a stop waits for the provider to end the turn. */
export const STOP_SETTLE = Duration.seconds(10)

/**
 * How long a refused stop waits for the turn's own end before it counts as an error. A provider
 * whose answer just finished refuses the stop, and its terminal reaches the state a moment after
 * the refusal.
 */
export const REFUSED_STOP_GRACE = Duration.seconds(1)

/** A command's document: the fields every targeted command carries. */
export type Target = { readonly provider: ProviderId; readonly threadId: string }

type TurnError = ProviderError | CommandRejectedError

const rejected = (reason: string) => new CommandRejectedError({ reason })
const GONE = 'That document is no longer open.'
/** The page's sentence for any stop that failed. The tool's own text only goes to the log. */
export const STOP_FAILED = 'Docs could not stop this. Try again.'

/**
 * A stop that failed: logged by its fields (never its sentence, which can be the tool's own
 * text or name it), then a fixed rejection. A rejection, so the IPC boundary does not log it again.
 */
const stopFailed = (error: ProviderError) =>
  Effect.logWarning('Stop refused').pipe(
    Effect.annotateLogs(errorLogFields(error)),
    Effect.andThen(Effect.fail(rejected(STOP_FAILED))),
  )

/** The named runtime, or the rejection the renderer shows when it is gone. */
export const runtimeOf = (
  state: SubscriptionRef.SubscriptionRef<S.State>,
  target: Target,
): Effect.Effect<S.ThreadRuntime, CommandRejectedError> =>
  Effect.flatMap(SubscriptionRef.get(state), (current) => {
    const runtime = current.runtimes.get(S.keyOf(target.provider, target.threadId))
    return runtime ? Effect.succeed(runtime) : Effect.fail(rejected(GONE))
  })

export interface TurnControllerOptions {
  readonly state: SubscriptionRef.SubscriptionRef<S.State>
  /** Waits until the provider is connected, starting it if needed. */
  readonly ready: (provider: ProviderId) => Effect.Effect<ProviderSession, ProviderNotReadyError>
  /** The provider's session if it is connected now. A stop never waits for a reconnect. */
  readonly live: (provider: ProviderId) => ProviderSession | undefined
}

export interface TurnController {
  readonly send: (command: Extract<Command, { op: 'send' }>) => Effect.Effect<void, TurnError>
  readonly interrupt: (command: Extract<Command, { op: 'interrupt' }>) => Effect.Effect<void, TurnError>
  readonly resolveApproval: (command: Extract<Command, { op: 'resolveApproval' }>) => Effect.Effect<void, TurnError>
}

/** What a turn-opening write decided: the settings to send with, or why not. */
type Opened = { readonly ok: true; readonly settings: TurnSettings } | { readonly ok: false; readonly reason: string }

/** Whether anything followed the question `clientId` on the page: the provider began answering it. */
const answered = (items: ReadonlyArray<{ readonly id: string }>, clientId: string): boolean => {
  const at = items.findIndex((entry) => entry.id === clientId)
  return at !== -1 && at < items.length - 1
}

export const make = (options: TurnControllerOptions): Effect.Effect<TurnController, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { state } = options
    /** One settle deadline per stopped turn, keyed by runtime and turn id. */
    const deadlines = yield* FiberMap.make<string>()
    const update = (f: (current: S.State) => S.State) => SubscriptionRef.update(state, f)

    const send = (command: Extract<Command, { op: 'send' }>) =>
      Effect.gen(function* () {
        const { provider, threadId } = command
        const key = S.keyOf(provider, threadId)
        yield* runtimeOf(state, command)
        const text = command.text.trim()
        const images = command.images ?? []
        const skills = (yield* SubscriptionRef.get(state)).libraries[provider].skills
        const skill = command.skill ? (skills.find((item) => item.name === command.skill) ?? null) : null
        if (!text && images.length === 0 && !skill) return yield* Effect.fail(rejected('There is nothing to send.'))
        const session = yield* options.ready(provider)
        const clientId = session.messageId()
        // The turn's app id: every event for this turn carries it, so nothing from another turn can end it.
        const turnId = yield* randomUuidV4
        const echo: UserItem = {
          kind: 'user',
          id: clientId,
          text,
          ...(images.length ? { images } : {}),
          ...(skill ? { skills: [skill.name] } : {}),
        }
        const at = yield* Clock.currentTimeMillis
        // The check and the write are one step: a second send in the same tick sees this turn.
        const opened = yield* SubscriptionRef.modify(state, (current): readonly [Opened, S.State] => {
          const runtime = current.runtimes.get(key)
          if (!runtime) return [{ ok: false, reason: GONE }, current]
          if (runtime.turn) {
            return [{ ok: false, reason: 'Wait for the current answer to finish, or stop it first.' }, current]
          }
          const next = S.updateRuntime(current, key, (item) => ({
            ...item,
            items: [...item.items, echo],
            turn: { id: turnId, phase: 'starting' },
            touchedAt: at,
          }))
          const lib = current.libraries[provider]
          return [
            { ok: true, settings: lib.settings },
            S.updateLibrary(next, provider, (latest) => ({ ...latest, error: null })),
          ]
        })
        if (!opened.ok) return yield* Effect.fail(rejected(opened.reason))
        // Stop may land between the write above and the session taking the send. The session reads
        // this as it takes it, so that turn is never sent (T3's `shouldStartProviderTurn`).
        const stopped = () => {
          const turn = SubscriptionRef.getUnsafe(state).runtimes.get(key)?.turn
          return turn?.id !== turnId || turn.phase === 'stopping'
        }
        yield* session.send(threadId, turnId, { text, images, skill, clientId }, opened.settings, { stopped }).pipe(
          // A turn the stop deadline already settled keeps its question: the page showed it as
          // asked and stopped, and the provider may still have run it. So does one the provider
          // began answering before the send was given up: the answer stays, so the question does.
          undoOnFailure(() =>
            update((current) =>
              S.updateRuntime(current, key, (item) =>
                item.settledTurnId === turnId
                  ? item
                  : {
                      ...item,
                      turn: item.turn?.id === turnId ? null : item.turn,
                      items: answered(item.items, clientId)
                        ? item.items
                        : item.items.filter((entry) => entry.id !== clientId),
                    },
              ),
            ),
          ),
        )
      })

    /** The stopped turn, if it is still open past the deadline, ends here and the document re-reads next time. */
    const settle = (key: string, provider: ProviderId, threadId: string, turnId: TurnId) =>
      Effect.gen(function* () {
        yield* Effect.sleep(STOP_SETTLE)
        const at = yield* Clock.currentTimeMillis
        const settled = yield* SubscriptionRef.modify(state, (current): readonly [boolean, S.State] => {
          if (current.runtimes.get(key)?.turn?.id !== turnId) return [false, current]
          const ended = S.applyThreadEvent(
            current,
            provider,
            { type: 'turn.ended', threadId, turnId, status: 'interrupted', failure: null },
            at,
          )
          return [true, S.updateRuntime(ended, key, (item) => ({ ...item, stale: true, settledTurnId: turnId }))]
        })
        if (settled) {
          yield* Effect.logWarning('Stop not confirmed; its processes may still be running').pipe(
            Effect.annotateLogs({ provider, threadId, turnId }),
          )
        }
      })

    const interrupt = (command: Extract<Command, { op: 'interrupt' }>) =>
      Effect.gen(function* () {
        const { provider, threadId } = command
        const key = S.keyOf(provider, threadId)
        // Nothing open, or already stopping: nothing to do, connected or not.
        const open = (yield* runtimeOf(state, command)).turn
        if (!open || open.phase === 'stopping') return
        const session = options.live(provider)
        if (!session) return yield* stopFailed(new ProviderNotReadyError({ provider, detail: null }))
        // One write moves the open turn to stopping. Nothing open, or already stopping: nothing to do,
        // so a Stop that crosses the answer's end is not an error.
        const stopping = yield* SubscriptionRef.modify(state, (current): readonly [S.OpenTurn | null, S.State] => {
          const turn = current.runtimes.get(key)?.turn
          if (!turn || turn.phase === 'stopping') return [null, current]
          return [turn, S.updateRuntime(current, key, (item) => ({ ...item, turn: { ...turn, phase: 'stopping' } }))]
        })
        if (!stopping) return
        const ended = SubscriptionRef.changes(state).pipe(
          Stream.filter((current) => current.runtimes.get(key)?.turn?.id !== stopping.id),
          Stream.runHead,
          Effect.timeoutOrElse({ duration: REFUSED_STOP_GRACE, orElse: () => Effect.succeedNone }),
          Effect.map(Option.isSome),
        )
        // The deadline starts at the click, so a stop request that never returns still settles.
        // Nobody joins it, so it reports its own failures.
        const deadline = `${key}#${stopping.id}`
        yield* FiberMap.run(
          deadlines,
          deadline,
          observed(settle(key, provider, threadId, stopping.id), { name: 'turns.settleStop' }),
          { onlyIfMissing: true },
        )
        yield* session.interrupt(threadId, stopping.id).pipe(
          // Unanswered (the stop request timed out) is not a refusal: the stop was sent and the
          // provider may still act on it, so the deadline settles the turn rather than putting it
          // back to running. T3 leaves an unresponsive stop to Force stop; Docs has none, so the
          // deadline ends it here and the document re-reads on its next open.
          Effect.catchTag('ProviderTimeoutError', (error) =>
            Effect.logWarning('Stop not answered; the deadline settles it').pipe(
              Effect.annotateLogs(errorLogFields(error)),
            ),
          ),
          // Refused: the turn runs on, if nothing has moved it since. It shows as running even if the
          // click came before the provider confirmed the start; that looks the same, and the start is
          // idempotent on a running turn.
          undoOnFailure(() =>
            FiberMap.remove(deadlines, deadline).pipe(
              Effect.andThen(
                update((current) =>
                  S.updateRuntime(current, key, (item) =>
                    item.turn?.id === stopping.id && item.turn.phase === 'stopping'
                      ? { ...item, turn: { ...stopping, phase: 'running' } }
                      : item,
                  ),
                ),
              ),
            ),
          ),
          // The answer ended on its own while the stop was on its way, so the provider had nothing
          // left to stop: not an error. Typed failures only; a defect still travels.
          Effect.catch((error) => Effect.flatMap(ended, (done) => (done ? Effect.void : stopFailed(error)))),
        )
      })

    const resolveApproval = (command: Extract<Command, { op: 'resolveApproval' }>) =>
      Effect.gen(function* () {
        const key = S.keyOf(command.provider, command.threadId)
        const request = (yield* runtimeOf(state, command)).items.find((item) => item.id === command.blockId)
        if (request?.kind !== 'request' || request.status !== 'pending') return
        const session = yield* options.ready(command.provider)
        /** Moves the request to `status`, unless it has moved on from `from` since (it expired). */
        const mark = (status: RequestStatus, from: RequestStatus) =>
          SubscriptionRef.modify(state, (current): readonly [boolean, S.State] => {
            const runtime = current.runtimes.get(key)
            const now = runtime?.items.find((entry) => entry.id === command.blockId)
            if (now?.kind !== 'request' || now.status !== from) return [false, current]
            return [
              true,
              S.updateRuntime(current, key, (item) => ({
                ...item,
                items: setRequestStatus(item.items, command.blockId, status),
              })),
            ]
          })
        // Claiming the request is one write, so two clicks in one tick send one reply.
        if (!(yield* mark('sending', 'pending'))) return
        yield* session
          .respond(command.threadId, command.blockId, { accept: command.accept, answers: command.answers ?? {} })
          .pipe(undoOnFailure(() => Effect.asVoid(mark('pending', 'sending'))))
        // A turn that ended while the reply was on its way already expired the request.
        yield* mark(command.accept ? 'accepted' : 'declined', 'sending')
      })

    return { send, interrupt, resolveApproval }
  })
