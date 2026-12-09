import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Logger from 'effect/Logger'

import { CommandRejectedError } from '../provider/errors'
import { failedResult } from './failedResult'

/** What the page gets back when `effect` fails, with logging muted. */
const resultOf = <E>(effect: Effect.Effect<unknown, E>) =>
  effect.pipe(Effect.as({ ok: true } as const), Effect.catchCause(failedResult), Effect.provide(Logger.layer([])))

describe('failedResult', () => {
  it.effect('words a rejection by its reason, with no report id (nothing was logged)', () =>
    Effect.gen(function* () {
      const rejected = new CommandRejectedError({ reason: 'busy' })
      expect(yield* resultOf(Effect.fail(rejected))).toEqual({
        ok: false,
        error: 'Wait for the current answer to finish, or stop it first.',
      })
    }),
  )

  it.effect('hides a failed image save, as app.ts runs it, behind the defect sentence', () =>
    Effect.gen(function* () {
      const save = Effect.promise(() => Promise.reject(new Error('EACCES: ~/.claude/images/paste.png')))
      expect(yield* resultOf(save)).toEqual({
        ok: false,
        error: expect.stringMatching(/^Something went wrong\. Docs saved a report\. \(Report [0-9a-f]{8}\)$/),
      })
    }),
  )
})
