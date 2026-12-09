import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'

import { makeTurnGate } from './turnGate'
import { makeTurnTracker } from './turnTracker'

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))

/**
 * A gate over a real tracker; `log` records each provider call as it goes out. `holdEmits` makes
 * the tracker's next emit wait (it emits under its lock, so the lock stays held) until released.
 */
const setup = Effect.gen(function* () {
  let held: Deferred.Deferred<void> | null = null
  const tracker = yield* makeTurnTracker({
    provider: 'codex',
    emit: () => (held ? Deferred.await(held) : Effect.void),
  })
  const gate = makeTurnGate(tracker)
  const log: string[] = []
  const start = (native: string) => Effect.sync(() => (log.push(`start ${native}`), native))
  const holdEmits = Effect.map(Deferred.make<void>(), (hold) => {
    held = hold
    return Effect.sync(() => (held = null)).pipe(Effect.andThen(Deferred.succeed(hold, undefined)))
  })
  /** A stop the provider is slow to take, until `release`. */
  const slowStop = Effect.map(Deferred.make<void>(), (release) => ({
    release: Deferred.succeed(release, undefined),
    stop: (native: string | null) =>
      Effect.sync(() => log.push(`stop ${native}`)).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(Effect.sync(() => log.push('stopped'))),
      ),
  }))
  return { tracker, gate, log, start, holdEmits, slowStop }
})

describe('turnGate', () => {
  it.effect('a send waits for the Stop still owed to the turn before it', () =>
    Effect.gen(function* () {
      const { gate, log, start, slowStop } = yield* setup
      yield* gate.send('t', 'turn-1', undefined, start('native-1'))
      const { stop, release } = yield* slowStop
      const stopping = yield* Effect.forkChild(gate.interrupt('t', 'turn-1', stop))
      const sending = yield* Effect.forkChild(gate.send('t', 'turn-2', undefined, start('native-2')))
      yield* settle
      expect(log).toEqual(['start native-1', 'stop native-1'])
      yield* release
      yield* Fiber.join(stopping)
      yield* Fiber.join(sending)
      expect(log).toEqual(['start native-1', 'stop native-1', 'stopped', 'start native-2'])
    }),
  )

  it.effect('a Stop is owed from the moment it is taken, even while it waits for the tracker', () =>
    Effect.gen(function* () {
      const { tracker, gate, log, start, holdEmits, slowStop } = yield* setup
      yield* gate.send('t', 'turn-1', undefined, start('native-1'))
      // Another document's event holds the tracker's lock as Stop is pressed and the next send made.
      const releaseEmits = yield* holdEmits
      const other = yield* Effect.forkChild(tracker.adopt('other', 'native-x'))
      yield* settle
      const { stop, release } = yield* slowStop
      const stopping = yield* Effect.forkChild(gate.interrupt('t', 'turn-1', stop))
      const sending = yield* Effect.forkChild(gate.send('t', 'turn-2', undefined, start('native-2')))
      yield* settle
      yield* releaseEmits
      yield* Fiber.join(other)
      yield* settle
      expect(log).toEqual(['start native-1', 'stop native-1'])
      yield* release
      yield* Fiber.join(stopping)
      yield* Fiber.join(sending)
      expect(log).toEqual(['start native-1', 'stop native-1', 'stopped', 'start native-2'])
    }),
  )
})
