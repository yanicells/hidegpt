import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Logger from 'effect/Logger'
import * as References from 'effect/References'

import { describeFailure, errorLogFields, logDefects, reportDefect } from './DefectReport'
import { presentReport } from '../main/session/present'
import { splitReport } from '../shared/report'
import {
  CommandRejectedError,
  isRefusal,
  ProcessExitedError,
  ProviderNotReadyError,
  ProviderRequestError,
  Rejection,
} from './errors'

type Logged = { readonly level: string; readonly text: string }

/** Runs `effect` with a logger that keeps each line's level and everything it wrote (message, cause, annotations). */
const capturing = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const logged: Logged[] = []
    const capture = Logger.make(({ cause, fiber, logLevel, message }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations)
      logged.push({ level: logLevel, text: `${JSON.stringify({ message, annotations })} ${Cause.pretty(cause)}` })
    })
    const result = yield* Effect.exit(effect.pipe(Effect.provide(Logger.layer([capture]))))
    return { result, logged }
  })

/** The banner for the cause `effect` fails with (its sentence and report id), and what was logged. */
const failWith = <E>(effect: Effect.Effect<unknown, E>) =>
  capturing(effect.pipe(Effect.as('no failure'), Effect.catchCause(describeFailure))).pipe(
    Effect.map(({ result, logged }) => ({
      ...splitReport(result._tag === 'Success' && typeof result.value !== 'string' ? presentReport(result.value) : ''),
      logged,
    })),
  )

const DEFECT = 'Something went wrong. Docs saved a report.'

describe('describeFailure', () => {
  it.effect('words a tagged error by its tag, never its text, and logs its tag and operation under the shown id', () =>
    Effect.gen(function* () {
      const error = new ProviderRequestError({
        provider: 'codex',
        operation: 'turn/start',
        detail: 'invalid input: Prompt-81aa',
      })
      const { sentence, reportId, logged } = yield* failWith(Effect.fail(error))
      expect(sentence).toBe('Docs couldn’t finish. Try again.')
      expect(reportId).toMatch(/^[0-9a-f]{8}$/)
      expect(logged).toEqual([{ level: 'Warn', text: expect.stringContaining('"operation":"turn/start"') }])
      expect(logged[0]!.text).toContain(`"reportId":"${reportId}"`)
      expect(logged[0]!.text).toContain('ProviderRequestError')
      expect(logged[0]!.text).not.toContain('Prompt-81aa')
    }),
  )

  it.effect('does not log a request that simply could not happen', () =>
    Effect.gen(function* () {
      const { sentence, reportId, logged } = yield* failWith(
        Effect.fail(new CommandRejectedError({ reason: 'nothing_to_send' })),
      )
      expect([sentence, reportId]).toEqual(['There’s nothing to send.', null])
      expect(logged).toEqual([])
    }),
  )

  it.effect('treats a provider refusal the person can fix like a rejection, and reports one that went wrong', () =>
    Effect.gen(function* () {
      const refusal = (reason: 'no_model' | 'busy' | 'answer_refused') =>
        failWith(
          Effect.fail(new ProviderRequestError({ provider: 'claude', operation: 'send', detail: reason, reason })),
        )
      const noModel = yield* refusal('no_model')
      expect([noModel.sentence, noModel.reportId, noModel.logged]).toEqual(['Choose a text style first.', null, []])
      // From an adapter, busy means main and the adapter disagree about the turn, so it is logged.
      const busy = yield* refusal('busy')
      expect(busy.reportId).toMatch(/^[0-9a-f]{8}$/)
      const refused = yield* refusal('answer_refused')
      expect(refused.reportId).toMatch(/^[0-9a-f]{8}$/)
      expect(refused.logged).toEqual([
        { level: 'Warn', text: expect.stringContaining(`"reportId":"${refused.reportId}"`) },
      ])
    }),
  )

  it('treats exactly these provider reasons as refusals the person can fix', () => {
    const refusals = Rejection.literals.filter((reason) =>
      isRefusal(new ProviderRequestError({ provider: 'codex', operation: 'send', detail: reason, reason })),
    )
    expect(refusals).toEqual([
      'nothing_to_send',
      'document_gone',
      'stop_failed',
      'needs_folder',
      'needs_git_folder',
      'sign_in_elsewhere',
      'tools_in_terminal',
      'attachment_unsupported',
      'request_gone',
      'no_model',
      'open_elsewhere',
      'sign_in_unsupported',
    ])
  })

  it.effect('reuses a failed library’s report id for a command waiting on it, without logging again', () =>
    Effect.gen(function* () {
      const waiting = (reportId?: string) =>
        failWith(
          Effect.fail(
            new ProviderNotReadyError({
              provider: 'opencode',
              detail: 'This account isn’t set up on this computer yet.',
              ...(reportId ? { reportId } : {}),
            }),
          ),
        )
      expect(yield* waiting('3f2a9c1e')).toEqual({
        sentence: 'This account isn’t set up on this computer yet.',
        reportId: '3f2a9c1e',
        logged: [],
      })
      expect((yield* waiting()).reportId).toBeNull()
    }),
  )

  it.effect('hides a defect’s raw text behind a plain sentence and logs the cause', () =>
    Effect.gen(function* () {
      const { sentence, reportId, logged } = yield* failWith(
        Effect.die(new TypeError("Cannot read properties of undefined (reading 'id')")),
      )
      expect(sentence).toBe(DEFECT)
      expect(reportId).toMatch(/^[0-9a-f]{8}$/)
      expect(logged).toEqual([{ level: 'Error', text: expect.stringContaining("reading 'id'") }])
    }),
  )

  it.effect('reports a defect that arrives beside a tagged error, instead of showing only the tagged one', () =>
    Effect.gen(function* () {
      const tagged = new ProviderRequestError({ provider: 'codex', operation: 'turn/start', detail: 'Prompt-81aa' })
      const { sentence, reportId, logged } = yield* failWith(
        Effect.failCause(Cause.combine(Cause.fail(tagged), Cause.die(new Error('bad frame')))),
      )
      expect(sentence).toBe(DEFECT)
      expect(reportId).toMatch(/^[0-9a-f]{8}$/)
      expect(logged).toEqual([{ level: 'Error', text: expect.stringContaining('bad frame') }])
      expect(logged[0]!.text).not.toContain('Prompt-81aa')
    }),
  )

  it.effect('treats a rejected promise as a defect, not as a sentence to show', () =>
    Effect.gen(function* () {
      const { sentence, reportId, logged } = yield* failWith(
        Effect.promise(() => Promise.reject(new Error('EACCES: /Users/x/images'))),
      )
      expect(sentence).toBe(DEFECT)
      expect(reportId).toMatch(/^[0-9a-f]{8}$/)
      expect(logged).toEqual([{ level: 'Error', text: expect.stringContaining('EACCES') }])
    }),
  )
})

describe('reportDefect', () => {
  it.effect('logs only the defect parts of a cause, as T3 Code’s DefectReporter does', () =>
    Effect.gen(function* () {
      const tagged = new ProviderRequestError({ provider: 'codex', operation: 'turn/start', detail: 'Prompt-81aa' })
      const cause = Cause.combine(Cause.fail(tagged), Cause.die(new Error('bad frame')))
      const { result, logged } = yield* capturing(reportDefect(cause))
      expect(result._tag === 'Success' && result.value).toMatch(/^[0-9a-f]{8}$/)
      expect(logged).toEqual([{ level: 'Error', text: expect.stringContaining('bad frame') }])
      expect(logged[0]!.text).not.toContain('Prompt-81aa')
    }),
  )

  it.effect('reports one defect once, however often it is reported, and returns the same id', () =>
    Effect.gen(function* () {
      const bug = new Error('bad frame')
      const { result, logged } = yield* capturing(
        Effect.all([
          reportDefect(Cause.die(bug)),
          reportDefect(Cause.die(bug)),
          // A cause with a defect not seen before is a new report.
          reportDefect(Cause.combine(Cause.die(bug), Cause.die(new Error('another')))),
        ]).pipe(Effect.provideService(References.MinimumLogLevel, 'Debug')),
      )
      const [first, again, mixed] = result._tag === 'Success' ? result.value : []
      expect(again).toBe(first)
      expect(mixed).not.toBe(first)
      // The repeat is a Debug line under the first id, not a second report.
      expect(logged.map(({ level }) => level)).toEqual(['Error', 'Debug', 'Error'])
      expect(logged[1]!.text).toContain(`"reportId":"${first}"`)
    }),
  )
})

describe('logDefects', () => {
  it.effect('logs a defect in work nobody awaits, and keeps it', () =>
    Effect.gen(function* () {
      const { result, logged } = yield* capturing(logDefects(Effect.die(new Error('refresh bug'))))
      expect(result._tag).toBe('Failure')
      expect(logged).toEqual([{ level: 'Error', text: expect.stringContaining('refresh bug') }])
    }),
  )

  it.effect('logs every defect in the cause, not only the first', () =>
    Effect.gen(function* () {
      const cause = Cause.combine(Cause.die(new Error('first bug')), Cause.die(new Error('second bug')))
      const { logged } = yield* capturing(logDefects(Effect.failCause(cause)))
      expect(logged).toEqual([{ level: 'Error', text: expect.stringContaining('first bug') }])
      expect(logged[0]!.text).toContain('second bug')
    }),
  )
})

describe('errorLogFields', () => {
  it('says whether a stopped process explained itself, and how much, never what it printed', () => {
    const exited = new ProcessExitedError({
      provider: 'codex',
      code: 1,
      signal: null,
      stderr: 'panic near Prompt-81aa',
    })
    const fields = errorLogFields(exited)
    expect(fields).toEqual({
      error: 'ProcessExitedError',
      provider: 'codex',
      code: 1,
      signal: null,
      hasStderr: true,
      stderrLength: 'panic near Prompt-81aa'.length,
    })
    expect(JSON.stringify(fields)).not.toContain('Prompt-81aa')
    expect(errorLogFields(new ProcessExitedError({ provider: 'codex', code: null, signal: 'SIGKILL' }))).toMatchObject({
      hasStderr: false,
      stderrLength: 0,
    })
  })

  it('logs a request error’s failure class beside its reason, never its detail', () => {
    const error = new ProviderRequestError({
      provider: 'codex',
      operation: 'turn/start',
      detail: 'ZZPROV quota text',
      failure: 'usage_limit',
    })
    const fields = errorLogFields(error)
    expect(fields).toMatchObject({ operation: 'turn/start', failure: 'usage_limit' })
    expect(JSON.stringify(fields)).not.toContain('ZZPROV')
  })
})
