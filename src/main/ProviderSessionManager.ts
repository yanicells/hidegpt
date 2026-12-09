import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FiberHandle from 'effect/FiberHandle'
import * as FiberMap from 'effect/FiberMap'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Ref from 'effect/Ref'
import * as Schedule from 'effect/Schedule'
import * as Stream from 'effect/Stream'
import * as SubscriptionRef from 'effect/SubscriptionRef'

import type { Command } from '../shared/contracts'
import { HOME, type ProviderId, type Snapshot } from '../shared/model'
import { withReport } from '../shared/report'
import {
  CommandRejectedError,
  endsConnection,
  isExpectedError,
  type ProviderError,
  ProviderDefectError,
  ProviderNotReadyError,
  type Rejection,
} from '../provider/errors'
import {
  describeFailure,
  type FailureReport,
  logDefects,
  newReportId,
  reportDefect,
  reportError,
} from '../provider/DefectReport'
import { forkObserved, observed, undoOnFailure } from '../provider/observed'
import type { AdapterEvent, CatalogPart, OpenedThread, ProviderSession } from '../provider/ProviderAdapter'
import { isThreadEvent } from '../provider/ProviderAdapter'
import { ProviderEventLog } from './logging/ProviderEventLog'
import { ProviderRegistry } from './ProviderRegistry'
import { mergeOlderItems } from './session/items'
import { DEFECT_SENTENCE, presentError, presentReport } from './session/present'
import * as S from './session/state'
import * as TurnController from './session/TurnController'

/**
 * The one owner of UI state in main (T3 Code's `ProviderSessionManager`,
 * reduced to what a single window needs). It keeps a runtime per open
 * document, so a turn keeps streaming and approvals keep waiting while the
 * window shows Home or another document; it releases idle runtimes, and it
 * restarts a crashed provider with backoff. All state lives in one
 * `SubscriptionRef`; the IPC layer turns its changes into snapshot patches.
 *
 * Concurrency is fibers, not tokens: navigation runs in a `FiberHandle`, so a
 * newer open interrupts a slower one; refreshes, debounced invalidations and
 * connections run in `FiberMap`s keyed by what they update, so a newer run
 * replaces the older one and nothing stale ever lands. Sending, stopping and
 * answering live in `session/TurnController`; commands for a document name
 * it, so they never land on another one. Turns carry an app id the controller
 * allocates before sending, and the manager ignores an event for any turn but
 * the open one. Which turn a provider's event belongs to is the adapter's call
 * (its `TurnTracker`): Codex names its native turns, so its late events are
 * dropped; Claude and OpenCode don't yet (ARCH-4b, ARCH-4c).
 */

export type ManagerError = ProviderError | CommandRejectedError

export interface ManagerOptions {
  /** Where documents start when nothing else says so. */
  readonly defaultCwd: (provider: ProviderId) => string
  /** Opens sign-in and connect URLs in the system browser. */
  readonly openExternal: (url: string) => Effect.Effect<void>
  readonly idleRelease?: Duration.Input
}

export class ProviderSessionManager extends Context.Service<
  ProviderSessionManager,
  {
    readonly snapshot: Effect.Effect<Snapshot>
    /** The current snapshot, then one per state change. */
    readonly snapshots: Stream.Stream<Snapshot>
    /** Connects the first library. Connection problems land on the banner; this never fails. */
    readonly start: (provider: ProviderId) => Effect.Effect<void>
    readonly dispatch: (command: Exclude<Command, { op: 'openFolder' }>) => Effect.Effect<void, ManagerError>
    /** File → Open folder: where the next document starts. */
    readonly setFolder: (cwd: string) => Effect.Effect<void>
    /** Banner text for failures with no other place to show (menu commands). */
    readonly notify: (message: string) => Effect.Effect<void>
    /** Documents kept in memory (tests and diagnostics). */
    readonly runtimeCount: Effect.Effect<number>
  }
>()('hidegpt/ProviderSessionManager') {}

/** 500 ms, doubling to at most 10 s, six times. A session that stayed up 60 s starts the count over. */
export const RESTART_SCHEDULE = Schedule.exponential('500 millis').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(10)))),
  Schedule.upTo({ times: 6 }),
)
const STABLE_AFTER = Duration.seconds(60)
const READY_DEADLINE = Duration.seconds(45)
const INVALIDATE_DEBOUNCE = Duration.millis(400)
const SWEEP_EVERY = Duration.seconds(60)
const MAX_IDLE_RUNTIMES = 12
export const IDLE_RELEASE = Duration.minutes(30)

/** Interruption means a newer navigation took over: the command still succeeded. */
const joinSuperseded = <A, E>(fiber: Fiber.Fiber<A, E>): Effect.Effect<void, E> =>
  Fiber.await(fiber).pipe(
    Effect.flatMap((exit) =>
      Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause) ? Effect.void : Effect.failCause(exit.cause),
    ),
  )

const rejected = (reason: Rejection) => Effect.fail(new CommandRejectedError({ reason }))

export const make = (options: ManagerOptions) =>
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry
    const eventLog = yield* ProviderEventLog
    const idleMs = Duration.toMillis(Duration.fromInputUnsafe(options.idleRelease ?? IDLE_RELEASE))
    const state = yield* SubscriptionRef.make(S.initialState('codex', options.defaultCwd))
    /** Live sessions by provider; set while a connection is up. */
    const sessions = new Map<ProviderId, ProviderSession>()

    const connections = yield* FiberMap.make<ProviderId>()
    const navigation = yield* FiberHandle.make()
    const refreshes = yield* FiberMap.make<string>()
    const invalidations = yield* FiberMap.make<string>()

    const read = SubscriptionRef.get(state)
    const update = (f: (state: S.State) => S.State) => SubscriptionRef.update(state, f)
    const updateLibrary = (id: ProviderId, f: (lib: S.Library) => S.Library) =>
      update((current) => S.updateLibrary(current, id, f))
    const setError = (id: ProviderId, error: string | null) => updateLibrary(id, (lib) => ({ ...lib, error }))

    /** A failed load: logged under a report id, and the library's banner says it in Docs' words. */
    const showError = (id: ProviderId) => (error: ProviderError) =>
      Effect.flatMap(reportError('Load failed', error), (reportId) =>
        setError(id, withReport(presentError(error), reportId)),
      )

    /** A dead or wedged connection: logged under a report id, and the library shows it reconnecting. */
    const connectionLost = (id: ProviderId, error: ProviderError) =>
      Effect.flatMap(reportError('Connection lost', error), (reportId) =>
        update((current) => S.connectionLost(current, id, withReport(presentError(error), reportId))).pipe(
          Effect.as({ error, reportId }),
        ),
      )
    const active = Effect.map(read, (current) => current.active)
    const now = Clock.currentTimeMillis

    // ---- connections ---------------------------------------------------------

    /** Waits until the provider is connected, starting it if needed. */
    const ready = (id: ProviderId): Effect.Effect<ProviderSession, ProviderNotReadyError> =>
      Effect.gen(function* () {
        yield* ensureConnection(id)
        const lib = yield* SubscriptionRef.changes(state).pipe(
          Stream.map((current) => current.libraries[id]),
          Stream.filter((lib) => lib.status === 'error' || (lib.status === 'ready' && sessions.has(id))),
          Stream.runHead,
          Effect.timeoutOrElse({ duration: READY_DEADLINE, orElse: () => Effect.succeedNone }),
        )
        const session = sessions.get(id)
        if (Option.isSome(lib) && lib.value.status === 'ready' && session) return session
        // A library that failed to connect: its banner's sentence and report id, so both read alike.
        const detail = Option.isSome(lib) ? S.notReadyDetail(lib.value) : { detail: null }
        return yield* Effect.fail(new ProviderNotReadyError({ provider: id, ...detail }))
      })

    const ensureConnection = (id: ProviderId) =>
      Effect.gen(function* () {
        if (yield* FiberMap.has(connections, id)) return
        yield* updateLibrary(id, (lib) => ({ ...lib, status: 'connecting' }))
        yield* FiberMap.run(connections, id, supervise(id), { onlyIfMissing: true })
      })

    /** One session's life: open, report ready, reload, then wait for the process to end. */
    const connectOnce = (id: ProviderId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* registry.adapter(id)
          const session = yield* adapter.openSession
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => sessions.delete(id)).pipe(
              // Refreshes run outside this scope; stop the ones still talking to the dead session.
              Effect.andThen(
                Effect.forEach(
                  ['all', 'docs', 'skills', 'catalog'],
                  (part) => FiberMap.remove(refreshes, `${id}:${part}`),
                  { discard: true },
                ),
              ),
            ),
          )
          // A defect while applying an event ends the session like a crash, so it restarts
          // instead of looking connected but frozen. The cause goes to the log, not the banner.
          // Adapted from T3 Code (packages/provider-opencode/src/server/adapter.ts) at commit 8a14762c.
          // Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
          const pump = yield* session.events.pipe(
            Stream.runForEach(onEvent(id)),
            Effect.andThen(Effect.never),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : reportDefect(cause).pipe(
                    Effect.flatMap((reportId) => Effect.fail(new ProviderDefectError({ provider: id, reportId }))),
                  ),
            ),
            // oxlint-disable-next-line hidegpt/no-unobserved-effect -- joined below (raced with awaitExit), which sees its defect as ProviderDefectError
            Effect.forkScoped,
          )
          sessions.set(id, session)
          const startedAt = yield* now
          yield* updateLibrary(id, (lib) => ({ ...lib, status: 'ready', error: null, connectFailure: null }))
          yield* Effect.logDebug('Connected')
          // A defect here would otherwise show "ready" with nothing loaded; say so instead.
          yield* Effect.all([refreshCatalog(id), reloadDisplayed(id, session)], {
            concurrency: 'unbounded',
            discard: true,
          }).pipe(
            forkObserved({
              name: 'manager.loadAfterConnect',
              onDefect: (reportId) => setError(id, withReport(DEFECT_SENTENCE, reportId)),
            }),
          )
          return yield* session.awaitExit.pipe(
            Effect.raceFirst(Fiber.join(pump)),
            // A session that ran a while ends "successfully", so the restart count starts over.
            Effect.catch((error) =>
              Effect.flatMap(now, (at) =>
                at - startedAt >= Duration.toMillis(STABLE_AFTER) ? Effect.succeed(error) : Effect.fail(error),
              ),
            ),
          )
        }),
      )

    const supervise = (id: ProviderId) =>
      Effect.gen(function* () {
        // The last lost connection, as logged. When the restarts run out, the banner reuses its
        // report id instead of logging the same failure twice.
        const lastLost = yield* Ref.make<FailureReport | null>(null)
        const lost = (error: ProviderError) =>
          Effect.flatMap(connectionLost(id, error), (report) => Ref.set(lastLost, report))
        return yield* connectOnce(id).pipe(
          // Only a dead or wedged process is worth restarting; a missing binary or a bad config is not,
          // and is shown once, by the catch below.
          // oxlint-disable-next-line hidegpt/no-unobserved-effect -- only logs a typed error; the catchCause below handles a defect
          Effect.tapError((error) => (endsConnection(error) ? lost(error) : Effect.void)),
          Effect.retry({ schedule: RESTART_SCHEDULE, while: endsConnection }),
          Effect.tap(lost),
          Effect.forever,
          // Anything else, a defect included, leaves the library in error; the next command or
          // library switch connects it again. The shown document is marked stale either way.
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.interrupt
            return Ref.get(lastLost).pipe(
              Effect.flatMap((last) =>
                last && !Cause.hasDies(cause) && Cause.squash(cause) === last.error
                  ? Effect.succeed(last)
                  : describeFailure(cause),
              ),
              // One update, so no snapshot shows the library reconnecting first.
              Effect.flatMap((report) => {
                const error = presentReport(report, 'connect')
                return update((current) =>
                  S.updateLibrary(S.connectionLost(current, id, error), id, (lib) => ({
                    ...lib,
                    status: 'error',
                    error,
                    connectFailure: report,
                    opening: null,
                  })),
                )
              }),
            )
          }),
        )
      }).pipe(Effect.annotateLogs({ provider: id }))

    /** After a (re)connect the document on screen reloads from the provider. */
    const reloadDisplayed = (id: ProviderId, session: ProviderSession) =>
      Effect.gen(function* () {
        const current = yield* read
        const route = current.libraries[id].route
        if (route.kind !== 'doc') return
        const runtime = current.runtimes.get(S.keyOf(id, route.threadId))
        if (runtime && !runtime.stale) return
        const opened = yield* session.openThread(route.threadId)
        const at = yield* now
        yield* update((latest) => S.adopt(latest, id, opened, at))
      }).pipe(Effect.catch(showError(id)))

    // ---- catalog ---------------------------------------------------------------

    /**
     * Runs `effect` as the only refresh of its kind; a newer one interrupts it. The fiber
     * is not joined unless the caller does so, so a refresh nobody joins goes in `logDefects`.
     */
    const refreshing = <E>(id: ProviderId, part: string, effect: Effect.Effect<void, E>) =>
      FiberMap.run(refreshes, `${id}:${part}`, effect)

    const refreshDocs = (id: ProviderId) =>
      Effect.gen(function* () {
        const session = sessions.get(id)
        if (!session) return
        const lib = (yield* read).libraries[id]
        // Home paints the first page when it is empty; later pages land together.
        const listing = session.listDocs(lib.search)
        const pages = lib.docs.length === 0 ? listing : Stream.takeRight(listing, 1)
        yield* pages.pipe(
          Stream.runForEach((docs) => updateLibrary(id, (latest) => ({ ...latest, docs }))),
          Effect.catch(showError(id)),
        )
      })

    const refreshSkills = (id: ProviderId, cwd: string, force = false) =>
      Effect.gen(function* () {
        const session = sessions.get(id)
        const lib = (yield* read).libraries[id]
        if (!session || (!force && lib.skillsCwd === cwd)) return
        yield* updateLibrary(id, (latest) => ({ ...latest, skillsCwd: cwd }))
        // Skills are optional; on failure the composer just offers none.
        const skills = yield* Effect.orElseSucceed(session.listSkills(cwd), () => null)
        if (skills) yield* updateLibrary(id, (latest) => ({ ...latest, skills }))
      })

    const skillsCwd = (current: S.State, id: ProviderId) =>
      S.displayedRuntime(current, id)?.cwd ?? current.libraries[id].cwd

    const refreshCatalog = (id: ProviderId) =>
      Effect.gen(function* () {
        const session = sessions.get(id)
        if (!session) return
        const cwd = skillsCwd(yield* read, id)
        const docs = yield* refreshing(id, 'docs', refreshDocs(id))
        const skills = yield* refreshing(id, 'skills', refreshSkills(id, cwd, true))
        const catalog = yield* refreshing(
          id,
          'catalog',
          session.loadCatalog.pipe(
            Effect.flatMap((loaded) => updateLibrary(id, (lib) => S.applyDefaults({ ...lib, catalog: loaded }))),
            Effect.catch(showError(id)),
          ),
        )
        yield* Effect.forEach([docs, skills, catalog], joinSuperseded, { discard: true })
      })

    /**
     * Debounced: a burst of invalidations becomes one refresh. The debounce only
     * starts the refresh (each runs in `refreshes`), so an invalidation that
     * arrives while one is running schedules another instead of being dropped.
     */
    const invalidate = (id: ProviderId, part: CatalogPart) =>
      FiberMap.run(
        invalidations,
        `${id}:${part}`,
        // Nobody joins the debounce or the refreshes it starts, so each logs its own defects.
        logDefects(
          Effect.sleep(INVALIDATE_DEBOUNCE).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (part === 'docs') yield* refreshing(id, 'docs', logDefects(refreshDocs(id)))
                else if (part === 'skills')
                  yield* refreshing(id, 'skills', logDefects(refreshSkills(id, skillsCwd(yield* read, id), true)))
                else yield* refreshing(id, 'all', logDefects(refreshCatalog(id)))
              }),
            ),
          ),
        ),
        { onlyIfMissing: true },
      ).pipe(Effect.asVoid)

    // ---- adapter events --------------------------------------------------------

    const onEvent =
      (id: ProviderId) =>
      (received: AdapterEvent): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* eventLog.record(id, received)
          // A failed turn gets a report id: the page shows it, and the log line below carries it.
          const event: AdapterEvent =
            received.type === 'turn.ended' && received.failure
              ? { ...received, failure: { ...received.failure, reportId: yield* newReportId } }
              : received
          if (isThreadEvent(event)) {
            const runtime = (yield* read).runtimes.get(S.keyOf(id, event.threadId))
            const at = yield* now
            if (runtime && S.isStaleTurnEvent(runtime, event)) {
              yield* Effect.logDebug('Ignored an event for a turn that is not open').pipe(
                Effect.annotateLogs({ event: event.type, threadId: event.threadId }),
              )
            } else if (runtime) yield* update((current) => S.applyThreadEvent(current, id, event, at))
            // The page shows a fixed sentence for the class; the provider's own words go to the log.
            if (event.type === 'turn.ended' && event.failure) {
              yield* Effect.logWarning('Turn failed').pipe(
                Effect.annotateLogs({
                  reportId: event.failure.reportId,
                  failureClass: event.failure.class,
                  detail: event.failure.detail,
                }),
              )
            }
            // A thread with no runtime (released, never opened here) only moves Home's ordering.
            if (event.type === 'turn.ended' || (!runtime && event.type === 'thread.renamed')) {
              yield* invalidate(id, 'docs')
            }
            return
          }
          switch (event.type) {
            case 'invalidate':
              return yield* invalidate(id, event.part)
            case 'notice':
              return yield* setError(id, event.message)
            case 'clearNotice':
              return yield* updateLibrary(id, (lib) => (lib.error === event.message ? { ...lib, error: null } : lib))
            case 'loginUrl':
              yield* updateLibrary(id, (lib) => ({ ...lib, loginUrl: event.url }))
              if (event.url) yield* options.openExternal(event.url)
              return
          }
        })

    // ---- idle release ------------------------------------------------------------

    const release = (runtime: S.ThreadRuntime) =>
      Effect.gen(function* () {
        yield* update((current) => S.removeRuntime(current, S.keyOf(runtime.provider, runtime.threadId)))
        const session = sessions.get(runtime.provider)
        if (session) yield* session.releaseThread(runtime.threadId)
      })

    const sweep = Effect.gen(function* () {
      const idle = S.idleRuntimes(yield* read, yield* now, idleMs, MAX_IDLE_RUNTIMES)
      yield* Effect.forEach(idle, release, { discard: true })
    })
    // A sweep that fails or dies is logged, and the next one still runs.
    yield* Effect.repeat(observed(sweep, { name: 'manager.sweep' }), Schedule.spaced(SWEEP_EVERY)).pipe(
      forkObserved({ name: 'manager.sweepLoop' }),
    )

    // ---- commands -------------------------------------------------------------------

    const turns = yield* TurnController.make({ state, ready, live: (id) => sessions.get(id) })

    const touchDisplayed = (id: ProviderId) =>
      Effect.gen(function* () {
        const runtime = S.displayedRuntime(yield* read, id)
        if (!runtime) return
        const at = yield* now
        yield* update((current) =>
          S.updateRuntime(current, S.keyOf(id, runtime.threadId), (item) => ({ ...item, touchedAt: at })),
        )
      })

    const goHome = (id: ProviderId) =>
      Effect.gen(function* () {
        yield* FiberHandle.clear(navigation)
        yield* touchDisplayed(id)
        yield* updateLibrary(id, (lib) => ({ ...lib, route: HOME, opening: null }))
      })

    /** Runs a navigation; starting another one (or going Home) interrupts it. */
    const navigate = <E>(effect: Effect.Effect<void, E>) =>
      FiberHandle.run(navigation, effect).pipe(Effect.flatMap(joinSuperseded))

    const showOpened = (id: ProviderId, opened: OpenedThread) =>
      Effect.gen(function* () {
        const at = yield* now
        yield* update((current) => {
          const adopted = S.adopt(current, id, opened, at)
          const shown = S.showThread(adopted, id, opened.threadId)
          return S.updateLibrary(shown, id, (lib) => ({
            ...lib,
            settings: S.adoptSettings(lib.settings, opened.settings),
          }))
        })
        yield* refreshing(id, 'skills', logDefects(refreshSkills(id, opened.cwd)))
      })

    const openThread = (id: ProviderId, threadId: string) =>
      Effect.gen(function* () {
        yield* touchDisplayed(id)
        const cached = (yield* read).runtimes.get(S.keyOf(id, threadId))
        if (cached && !cached.stale) {
          // Reopening is instant: the runtime kept streaming while the window was elsewhere.
          yield* FiberHandle.clear(navigation)
          const at = yield* now
          yield* update((current) =>
            S.showThread(
              S.updateRuntime(current, S.keyOf(id, threadId), (item) => ({ ...item, touchedAt: at })),
              id,
              threadId,
            ),
          )
          yield* refreshing(id, 'skills', logDefects(refreshSkills(id, cached.cwd)))
          return
        }
        yield* updateLibrary(id, (lib) => ({ ...lib, opening: threadId, error: null }))
        yield* navigate(
          Effect.gen(function* () {
            const session = yield* ready(id)
            const hint = (yield* read).libraries[id].docs.find((doc) => doc.id === threadId)
            const opened = yield* session.openThread(threadId, hint)
            yield* showOpened(id, opened)
          }).pipe(
            // The sentence only: whoever ran the command logs it once, under its report id, and the
            // banner shows that one beside this (same sentence, one snackbar).
            undoOnFailure((cause) => {
              const error = Cause.squash(cause)
              return updateLibrary(id, (lib) => ({
                ...lib,
                opening: null,
                error: !Cause.hasDies(cause) && isExpectedError(error) ? presentError(error) : DEFECT_SENTENCE,
              }))
            }),
            Effect.onInterrupt(() =>
              updateLibrary(id, (lib) => (lib.opening === threadId ? { ...lib, opening: null } : lib)),
            ),
          ),
        )
      })

    const newDocument = (id: ProviderId, request: Extract<Command, { op: 'newDocument' }>) =>
      navigate(
        Effect.gen(function* () {
          const session = yield* ready(id)
          const current = yield* read
          // The renderer picks the folder: the open document's folder or the one Home
          // shows. No folder means the library's default place, like Docs' My Drive.
          const cwd = request.cwd ?? options.defaultCwd(id)
          const opened = yield* session.createThread({
            cwd,
            projectId: request.projectId ?? null,
            title: request.title?.trim() || null,
            settings: current.libraries[id].settings,
          })
          yield* touchDisplayed(id)
          yield* showOpened(id, opened)
          yield* invalidate(id, 'docs')
        }),
      )

    const loadOlder = (target: TurnController.Target) =>
      Effect.gen(function* () {
        const runtime = yield* TurnController.runtimeOf(state, target)
        const session = sessions.get(target.provider)
        if (!runtime.olderCursor || runtime.loadingOlder || !session) return
        const key = S.keyOf(target.provider, target.threadId)
        yield* update((current) => S.updateRuntime(current, key, (item) => ({ ...item, loadingOlder: true })))
        // The older items and the end of loading go out in one snapshot, so the window
        // keeps your place in the same render that adds them above you.
        yield* session.loadOlder(runtime.threadId, runtime.olderCursor).pipe(
          Effect.flatMap((page) =>
            update((current) =>
              S.updateRuntime(current, key, (item) => ({
                ...item,
                items: mergeOlderItems(page.items, item.items),
                olderCursor: page.cursor,
                loadingOlder: false,
              })),
            ),
          ),
          Effect.onError(() =>
            update((current) => S.updateRuntime(current, key, (item) => ({ ...item, loadingOlder: false }))),
          ),
        )
      })

    const rename = (target: TurnController.Target, name: string) =>
      Effect.gen(function* () {
        const runtime = yield* TurnController.runtimeOf(state, target)
        const trimmed = name.trim()
        if (!trimmed || trimmed === runtime.title) return
        const session = yield* ready(target.provider)
        yield* session.rename(target.threadId, trimmed)
        yield* update((current) =>
          S.renameDoc(
            S.updateRuntime(current, S.keyOf(target.provider, target.threadId), (item) => ({
              ...item,
              title: trimmed,
            })),
            target.provider,
            target.threadId,
            trimmed,
          ),
        )
      })

    const createProject = (id: ProviderId, name: string, cwd: string) =>
      Effect.gen(function* () {
        const session = yield* ready(id)
        if (!session.createProject) {
          return yield* rejected('needs_folder')
        }
        yield* session.createProject(name.trim(), cwd)
        // The New document dialog reads the project right after this resolves.
        const catalog = yield* session.loadCatalog
        yield* updateLibrary(id, (lib) => ({ ...lib, catalog: { ...lib.catalog, projects: catalog.projects } }))
      })

    const refresh = (id: ProviderId) =>
      Effect.gen(function* () {
        const lib = (yield* read).libraries[id]
        if (lib.status === 'error' || !sessions.has(id)) {
          yield* updateLibrary(id, (latest) => ({ ...latest, status: 'connecting', error: null }))
          yield* FiberMap.run(connections, id, supervise(id))
          return
        }
        yield* setError(id, null)
        yield* refreshCatalog(id)
      })

    const login = (id: ProviderId) =>
      Effect.gen(function* () {
        const session = yield* ready(id)
        if (!session.login) return yield* rejected('sign_in_elsewhere')
        const url = yield* session.login
        yield* updateLibrary(id, (lib) => ({ ...lib, loginUrl: url }))
        yield* options.openExternal(url)
      })

    const logout = (id: ProviderId) =>
      Effect.gen(function* () {
        const session = yield* ready(id)
        if (!session.logout) return yield* rejected('sign_in_elsewhere')
        yield* session.logout
        yield* goHome(id)
        yield* refreshCatalog(id)
      })

    const connectTool = (id: ProviderId, name: string) =>
      Effect.gen(function* () {
        const session = yield* ready(id)
        if (!session.connectTool) return yield* rejected('tools_in_terminal')
        const url = yield* session.connectTool(name)
        yield* updateLibrary(id, (lib) => ({ ...lib, loginUrl: url, error: null }))
        yield* options.openExternal(url)
      })

    const setProvider = (next: ProviderId, home = false) =>
      Effect.gen(function* () {
        // Switching is one state write, so a slow start can never overwrite a newer choice.
        if (home) {
          yield* FiberHandle.clear(navigation)
          yield* touchDisplayed(next)
        }
        yield* update((current) => {
          const switched = { ...current, active: next }
          return home ? S.updateLibrary(switched, next, (lib) => ({ ...lib, route: HOME, opening: null })) : switched
        })
        yield* ensureConnection(next)
      })

    const dispatch = (command: Exclude<Command, { op: 'openFolder' }>): Effect.Effect<void, ManagerError> =>
      Effect.gen(function* () {
        const id = yield* active
        switch (command.op) {
          case 'setProvider':
            return yield* setProvider(command.provider, command.home)
          case 'newDocument':
            return yield* newDocument(id, command)
          case 'createProject':
            return yield* createProject(id, command.name, command.cwd)
          case 'openThread':
            return yield* openThread(id, command.threadId)
          case 'goHome':
            return yield* goHome(id)
          case 'send':
            return yield* turns.send(command)
          case 'interrupt':
            return yield* turns.interrupt(command)
          case 'login':
            return yield* login(id)
          case 'logout':
            return yield* logout(id)
          case 'connectMcp':
            return yield* connectTool(id, command.name)
          case 'setSearch':
            return yield* updateLibrary(id, (lib) => ({ ...lib, search: command.value }))
          case 'applySearch':
            return yield* refreshing(id, 'docs', refreshDocs(id)).pipe(Effect.flatMap(joinSuperseded))
          case 'setModel':
            return yield* updateLibrary(id, (lib) => S.withModel(lib, command.model))
          case 'setEffort':
            return yield* updateLibrary(id, (lib) => ({
              ...lib,
              settings: { ...lib.settings, effort: command.effort },
            }))
          case 'setServiceTier':
            return yield* updateLibrary(id, (lib) => ({
              ...lib,
              settings: { ...lib.settings, serviceTier: command.serviceTier },
            }))
          case 'setCollaborationMode':
            return yield* updateLibrary(id, (lib) =>
              lib.catalog.modes.length && !lib.catalog.modes.some((mode) => mode.id === command.name)
                ? lib
                : { ...lib, settings: { ...lib.settings, mode: command.name } },
            )
          case 'loadOlderTurns':
            return yield* loadOlder(command)
          case 'resolveApproval':
            return yield* turns.resolveApproval(command)
          case 'setDocumentName':
            return yield* rename(command, command.name)
          case 'refresh':
            return yield* refresh(id)
        }
      })

    return ProviderSessionManager.of({
      snapshot: Effect.map(read, S.toSnapshot),
      snapshots: SubscriptionRef.changes(state).pipe(Stream.map(S.toSnapshot)),
      start: (provider) =>
        Effect.gen(function* () {
          yield* update((current) => ({ ...current, active: provider }))
          yield* ensureConnection(provider)
        }),
      dispatch,
      setFolder: (cwd) =>
        Effect.gen(function* () {
          const id = yield* active
          yield* updateLibrary(id, (lib) => ({ ...lib, cwd }))
          if ((yield* read).libraries[id].route.kind === 'home')
            yield* refreshing(id, 'skills', logDefects(refreshSkills(id, cwd)))
        }),
      notify: (message) => Effect.flatMap(active, (id) => setError(id, message)),
      runtimeCount: Effect.map(read, (current) => current.runtimes.size),
    })
  })

export const layer = (options: ManagerOptions) => Layer.effect(ProviderSessionManager, make(options))
