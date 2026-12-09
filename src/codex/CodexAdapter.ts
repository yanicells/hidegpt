import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'

import { CAPABILITIES } from '../shared/model'
import type { ApprovalReply, DocSummary, Skill } from '../shared/model'
import {
  type BinaryMissingError,
  ProcessExitedError,
  ProviderDefectError,
  ProviderRequestError,
  type ProviderError,
  ProviderTimeoutError,
} from '../provider/errors'
import { reportDefect } from '../provider/DefectReport'
import type { Failure, Item, RequestItem, TurnStatus } from '../provider/events'
import { failureOf } from '../provider/failure'
import { forkObservedIn } from '../provider/observed'
import type { ProcessSupervisor } from '../provider/ProcessSupervisor'
import { randomUuidV4 } from '../provider/randomUuid'
import type {
  AdapterEvent,
  Catalog,
  OpenedThread,
  ProviderAdapter,
  ProviderSession,
  TurnSettings,
} from '../provider/ProviderAdapter'
import { makeTurnGate } from '../provider/turnGate'
import { makeTurnTracker, type TurnOutcome, type TurnTracker } from '../provider/turnTracker'
import { presentFailure, presentRefusal, UNTITLED_DOCUMENT } from '../main/session/present'
import * as CodexClient from '../vendor/effect-codex-app-server/client.ts'
import * as CodexError from '../vendor/effect-codex-app-server/errors.ts'
import type * as CodexRpc from '../vendor/effect-codex-app-server/rpc.ts'
import { CODEX_CLIENT_INFO, CODEX_ENV } from './client'
import {
  APPROVAL_METHODS,
  APPROVALS,
  type ApprovalMethod,
  type ApprovalSpec,
  codexFailure,
  formatCodexError,
  isWriterConflict,
  isHiddenReply,
  itemsFromTurns,
  itemToItem,
  type McpServer,
  type Project,
  type RateLimits,
  retryProgress,
  type ThreadItem,
  toAccount,
  toDoc,
  toModelOption,
  toProject,
  toReasoningEffort,
  toTool,
  usageLimitResetAt,
} from './mapping'

/**
 * Codex `app-server` (JSON-RPC over stdio) as a `ProviderAdapter` on the
 * canonical contract (`../provider/events`). One process serves every thread.
 * The typed client is vendored from T3 Code (`effect-codex-app-server`); this
 * module maps it onto typed items and turns, the way T3's `CodexAdapterV2`
 * maps it onto orchestration events. Turn bookkeeping is the shared tracker's
 * (`turnTracker`), the order of sends and Stops the shared gate's (`turnGate`),
 * and every word the page shows is `present.ts`'s. The wire-to-model mapping
 * itself lives in `./mapping`.
 */

export type Client = CodexClient.CodexAppServerClient['Service']
type Method = CodexRpc.ClientRequestMethod
type Params<M extends Method> = CodexRpc.ClientRequestParamsByMethod[M]
type Result<M extends Method> = CodexRpc.ClientRequestResponsesByMethod[M]
type Notification<M extends CodexRpc.ServerNotificationMethod> = CodexRpc.ServerNotificationParamsByMethod[M]

type Mode = Result<'collaborationMode/list'>['data'][number]
type UserInput = Params<'turn/start'>['input'][number]

/** Opens a connected client in the caller's scope: the real process, or a fake peer in tests and demo mode. */
export type Connect = Effect.Effect<Client, BinaryMissingError | ProviderRequestError, Scope.Scope>

/** Seconds each request may take. Resume replays a whole thread, so it gets the longest. */
const DEADLINES: Partial<Record<Method, number>> = {
  initialize: 20,
  'thread/resume': 90,
  'thread/start': 60,
  'turn/start': 60,
  'thread/turns/list': 60,
}
const DEFAULT_DEADLINE = 30

const INTERACTIVE_SOURCES: Params<'thread/list'>['sourceKinds'] = ['cli', 'vscode', 'appServer']
const PAGE = 30
const DOC_PAGE = 50
const MAX_DOC_PAGES = 20

// Adapted from T3 Code (https://github.com/pingdotgg/t3code),
// apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:250 (`optOutNotificationMethods`)
// at commit 5c6f2f12. Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
/**
 * Notifications the adapter drops, so Codex never sends them: streamed reasoning, plans and
 * progress that stay off the page, and token counts. Each name is a method of the generated
 * schema (`UPSTREAM_METHODS`) that the protocol allowlist leaves out; `CodexAdapter.test.ts`
 * checks both.
 */
export const OPT_OUT_NOTIFICATIONS = [
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta',
  'item/plan/delta',
  'item/mcpToolCall/progress',
  'item/fileChange/outputDelta',
  'turn/plan/updated',
  'thread/tokenUsage/updated',
] as const

/** What Docs tells Codex it supports, in `initialize`. */
export const CLIENT_CAPABILITIES = {
  experimentalApi: true,
  optOutNotificationMethods: [...OPT_OUT_NOTIFICATIONS],
}

const signalOf = (error: unknown): string | null =>
  /signal: '([A-Z0-9]+)'/.exec(error instanceof Error ? error.message : String(error))?.[1] ?? null

/** How the connection ended, as the shared error the session manager restarts after. */
export function exitError(error: CodexError.CodexAppServerError): ProcessExitedError {
  if (error._tag === 'CodexAppServerProcessExitedError') {
    return new ProcessExitedError({
      provider: 'codex',
      code: error.code ?? null,
      signal: null,
      ...(error.stderr ? { stderr: error.stderr } : {}),
    })
  }
  const cause = 'cause' in error ? error.cause : undefined
  return new ProcessExitedError({ provider: 'codex', code: null, signal: signalOf(cause) })
}

const refused = (operation: string, detail: string) =>
  new ProviderRequestError({ provider: 'codex', operation, detail })

function requestError(method: string, error: CodexError.CodexAppServerError): ProviderError {
  if (error._tag === 'CodexAppServerRequestError') {
    return new ProviderRequestError({
      provider: 'codex',
      operation: method,
      detail: formatCodexError(error.message),
      ...(isWriterConflict(error.code, error.errorMessage) ? { reason: 'open_elsewhere' as const } : {}),
    })
  }
  if (error._tag === 'CodexAppServerProtocolParseError') return refused(method, presentRefusal('failed'))
  return exitError(error)
}

/** A typed request with its deadline; failures become HideGPT's tagged errors. */
export const call =
  (client: Client) =>
  <M extends Method>(method: M, params: Params<M>): Effect.Effect<Result<M>, ProviderError> => {
    const seconds = DEADLINES[method] ?? DEFAULT_DEADLINE
    return client.request(method, params).pipe(
      Effect.mapError((error) => requestError(method, error)),
      Effect.timeoutOrElse({
        duration: Duration.seconds(seconds),
        orElse: () => Effect.fail(new ProviderTimeoutError({ provider: 'codex', operation: method, seconds })),
      }),
    )
  }

type PendingApproval = {
  readonly threadId: string
  readonly answer: Deferred.Deferred<ApprovalReply>
  readonly item: RequestItem
}

/** Builds the adapter over a way to connect (the spawned process by default). */
export function make(connect: Connect): ProviderAdapter {
  return {
    id: 'codex',
    capabilities: CAPABILITIES.codex,
    openSession: Effect.gen(function* () {
      const client = yield* connect
      const scope = yield* Effect.scope
      const services = yield* Effect.context<never>()
      const rpc = call(client)
      const events = yield* Queue.unbounded<AdapterEvent>()
      yield* Effect.addFinalizer(() => Queue.shutdown(events))
      const emit = (event: AdapterEvent) => Queue.offer(events, event).pipe(Effect.asVoid)

      /** Threads this connection resumed or started (server-side subscriptions). */
      const loaded = new Set<string>()
      const approvals = new Map<string, PendingApproval>()
      const lineage = makeLineage()
      let modes: ReadonlyArray<Mode> = []

      const tracker = yield* makeTurnTracker({
        provider: 'codex',
        emit,
        // A send given up whose turn Codex started anyway: it is stopped, off the notification
        // reader (which must not wait on a response it reads itself).
        stopLate: (threadId, nativeTurnId) =>
          nativeTurnId === null
            ? Effect.void
            : Effect.asVoid(
                forkObservedIn(scope, { name: 'codex.stopLateTurn', quiet: 'the turn may already have ended' })(
                  rpc('turn/interrupt', { threadId, turnId: nativeTurnId }),
                ),
              ),
      })
      const gate = makeTurnGate(tracker)

      /** Requests still waiting when their turn ends no longer wait: Codex gets a decline, and a late reply is refused. */
      const expireRequests = (threadId: string | null) =>
        Effect.forEach(
          [...approvals].filter(([, pending]) => threadId === null || pending.threadId === threadId),
          ([id, pending]) => {
            approvals.delete(id)
            return Deferred.succeed(pending.answer, { accept: false, answers: {} })
          },
          { discard: true },
        )
      /** Ends the thread's open turn; its requests expire with it. */
      const endTurn = (threadId: string, outcome: TurnOutcome) =>
        Effect.tap(tracker.end(threadId, outcome), (closed) => (closed ? expireRequests(threadId) : Effect.void))
      const failAll = (detail: string) => Effect.andThen(tracker.failAll(detail), expireRequests(null))

      // The vendored dispatch handles a handler's failure but not its die: a notification
      // reader would end silently, and a request would never be answered, leaving the turn
      // hanging. A die is a Docs bug, so it is reported, every open turn fails, and the session
      // ends here; the supervisor restarts it with a plain banner.
      const defect = yield* Deferred.make<never, ProviderError>()
      const endOnDefect = (cause: Cause.Cause<unknown>) =>
        reportDefect(cause).pipe(
          Effect.tap((reportId) => failAll(`defect ${reportId}`)),
          Effect.flatMap((reportId) => Deferred.fail(defect, new ProviderDefectError({ provider: 'codex', reportId }))),
          Effect.asVoid,
        )
      yield* registerNotifications(client, emit, { loaded, tracker, endTurn, lineage, endOnDefect })

      /**
       * `client.handleServerRequest`, with a die reported and the session ended. The error
       * reply is only for the types: the connection closes, and the restarted Codex starts over.
       *
       * Why restart rather than answer `internalError` and carry on: a die is a Docs bug partway
       * through a handler, so Docs' side may be half-updated (a request on the page with no
       * pending entry behind it, an elicitation counter raised but never lowered). A restart
       * reloads the document from Codex's own transcript and shows the banner; carrying on would
       * leave the page out of step with Codex and say nothing.
       */
      const handle = <M extends CodexRpc.ServerRequestMethod>(
        method: M,
        handler: (
          params: CodexRpc.ServerRequestParamsByMethod[M],
        ) => Effect.Effect<CodexRpc.ServerRequestResponsesByMethod[M], CodexError.CodexAppServerError>,
      ) =>
        client.handleServerRequest(method, (params) =>
          Effect.suspend(() => handler(params)).pipe(
            Effect.catchCauseIf(Cause.hasDies, (cause) =>
              endOnDefect(cause).pipe(
                Effect.andThen(
                  Effect.fail(
                    CodexError.CodexAppServerRequestError.internalError('Docs could not handle this request.'),
                  ),
                ),
              ),
            ),
          ),
        )

      // Answers Codex itself reads, never the page. The tool reply carries no `errorMessage`:
      // older CLIs reject it, though the current schema allows it.
      yield* handle('item/tool/call', () =>
        Effect.succeed({
          contentItems: [{ type: 'inputText' as const, text: 'This Docs window does not host that tool.' }],
          success: false,
        }),
      )
      yield* handle('attestation/generate', () =>
        Effect.fail(CodexError.CodexAppServerRequestError.internalError('attestation is not enabled')),
      )
      // Codex only asks for tokens a client supplied itself; Docs signs in through Codex's own
      // ChatGPT login, which Codex refreshes, so this should never come. If it does, sign in again.
      yield* handle('account/chatgptAuthTokens/refresh', (params) =>
        Effect.gen(function* () {
          yield* emit({ type: 'notice', message: presentFailure(failureOf('auth', params.reason)) })
          yield* emit({ type: 'invalidate', part: 'account' })
          return yield* Effect.fail(
            CodexError.CodexAppServerRequestError.internalError('Codex-managed ChatGPT auth has no refreshable tokens'),
          )
        }),
      )

      // A request holds its server request open on a Deferred until the person answers, or its
      // turn ends. Codex settles it itself (`serverRequest/resolved`) when the turn ends; the
      // vendored protocol then interrupts this fiber, and the request shows as expired. A
      // subagent's request shows in the document that started it, since only that one is on screen.
      const awaitApproval =
        <M extends ApprovalMethod>(method: M) =>
        (params: CodexRpc.ServerRequestParamsByMethod[M]) =>
          Effect.gen(function* () {
            const spec: ApprovalSpec<M> = APPROVALS[method]
            const immediate = spec.answerAtOnce?.(params)
            if (immediate) return immediate
            const threadId = lineage.rootOf(spec.threadId(params))
            const id = `approval-${yield* randomUuidV4}`
            const answer = yield* Deferred.make<ApprovalReply>()
            const item = spec.request(id, params)
            approvals.set(id, { threadId, answer, item })
            yield* emit({ type: 'item.upserted', threadId, turnId: tracker.current(threadId), item })
            const reply = yield* Deferred.await(answer).pipe(
              Effect.onInterrupt(() =>
                emit({
                  type: 'item.upserted',
                  threadId,
                  turnId: tracker.current(threadId),
                  item: { ...item, status: 'expired' },
                }),
              ),
              Effect.ensuring(Effect.sync(() => approvals.delete(id))),
            )
            return spec.response(params, reply)
          })
      const handleApproval = <M extends ApprovalMethod>(method: M) => handle(method, awaitApproval(method))
      yield* Effect.forEach(APPROVAL_METHODS, handleApproval, { discard: true })

      yield* rpc('initialize', { clientInfo: CODEX_CLIENT_INFO, capabilities: CLIENT_CAPABILITIES })
      yield* client
        .notify('initialized', undefined)
        .pipe(Effect.mapError((error) => requestError('initialized', error)))

      const listProjects = Effect.gen(function* () {
        const projects: Project[] = []
        let cursor: string | null = null
        do {
          const page: Result<'project/list'> = yield* rpc('project/list', { limit: 100, cursor, sortKey: 'recencyAt' })
          projects.push(...page.data)
          cursor = page.nextCursor ?? null
        } while (cursor)
        return projects
      })

      const turnOverrides = (settings: TurnSettings) => {
        const preset = modes.find((item) => item.name === settings.mode)
        if (preset?.mode) {
          return {
            collaborationMode: {
              mode: preset.mode,
              settings: {
                model: preset.model ?? settings.model ?? '',
                reasoning_effort: preset.reasoning_effort ?? null,
                developer_instructions: null,
              },
            },
            serviceTierForTurn: settings.serviceTier,
          }
        }
        // Null inherits the thread's tier; a tier id applies to this turn only.
        return {
          model: settings.model,
          effort: toReasoningEffort(settings.effort),
          serviceTierForTurn: settings.serviceTier,
        }
      }

      /** The native `turn/start`, resuming the thread first if this connection has not; succeeds with Codex's turn id. */
      const startTurn = (threadId: string, input: Parameters<ProviderSession['send']>[2], settings: TurnSettings) =>
        Effect.gen(function* () {
          // A thread the server unloaded (or this connection never resumed) resumes first.
          if (!loaded.has(threadId)) {
            yield* rpc('thread/resume', { threadId, excludeTurns: true })
            loaded.add(threadId)
          }
          const items: UserInput[] = [
            ...(input.text ? [{ type: 'text' as const, text: input.text, text_elements: [] }] : []),
            ...input.images.map((path) => ({ type: 'localImage' as const, path })),
            ...(input.skill ? [{ type: 'skill' as const, name: input.skill.name, path: input.skill.path }] : []),
          ]
          const started = yield* rpc('turn/start', {
            threadId,
            input: items,
            clientUserMessageId: input.clientId,
            ...turnOverrides(settings),
          })
          return started.turn.id
        })

      // Stop ends the document's turn and every subagent turn under it, as T3's `interruptTurn`
      // stops the whole lineage; a subagent left running would hold the document's turn open.
      const stopLineage = (threadId: string, nativeTurnId: string | null) =>
        Effect.suspend(() => {
          const targets = [
            ...(nativeTurnId === null ? [] : [[threadId, nativeTurnId] as const]),
            ...lineage.turnsUnder(threadId),
          ]
          if (!targets.length) return Effect.void
          // One turn that already ended must not stop the others; fail only if none stopped.
          return Effect.forEach(
            targets,
            ([thread, turnId]) => Effect.exit(rpc('turn/interrupt', { threadId: thread, turnId })),
            { concurrency: 'unbounded' },
          ).pipe(
            Effect.flatMap((exits) => {
              const failed = exits.filter(Exit.isFailure)
              return failed.length < exits.length ? Effect.void : Effect.failCause(failed[0]!.cause)
            }),
          )
        })

      const session: ProviderSession = {
        events: Stream.fromQueue(events),
        // Turns still open when the backend dies (a defect included) end as failed, so nothing waits on them.
        awaitExit: client.awaitTermination.pipe(
          Effect.mapError(exitError),
          Effect.raceFirst(Deferred.await(defect)),
          Effect.onError((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void
            const error = Cause.squash(cause)
            return failAll(error instanceof Error ? error.message : String(error))
          }),
        ),

        loadCatalog: Effect.gen(function* () {
          const [account, models, projects, modeList, tools] = yield* Effect.all(
            [
              rpc('account/read', { refreshToken: false }),
              rpc('model/list', {}),
              Effect.option(listProjects),
              rpc('collaborationMode/list', {}).pipe(Effect.orElseSucceed(() => ({ data: [] as Mode[] }))),
              rpc('mcpServerStatus/list', { detail: 'toolsAndAuthOnly' }).pipe(
                Effect.orElseSucceed(() => ({ data: [] as McpServer[] })),
              ),
            ],
            { concurrency: 'unbounded' },
          )
          const visible = models.data.filter((model) => !model.hidden)
          modes = modeList.data.filter((mode) => mode.mode !== 'plan' && mode.name.toLowerCase() !== 'plan')
          return {
            account: toAccount(account.account),
            requiresAuth: account.account == null,
            models: (visible.length ? visible : models.data).map(toModelOption),
            modes: modes.map((mode) => ({ id: mode.name, label: mode.name })),
            defaultMode: modes[0]?.name ?? null,
            projects: Option.getOrElse(
              Option.map(projects, (list) => list.map(toProject)),
              () => [],
            ),
            tools: tools.data.map(toTool),
          } satisfies Catalog
        }),

        listDocs: (search) =>
          Stream.paginate({ cursor: null as string | null, page: 0 }, ({ cursor, page }) =>
            rpc('thread/list', {
              cursor,
              limit: DOC_PAGE,
              sortKey: 'updated_at',
              sourceKinds: INTERACTIVE_SOURCES,
              searchTerm: search.trim() || null,
            }).pipe(
              Effect.map((listed) => {
                const next =
                  listed.nextCursor && page + 1 < MAX_DOC_PAGES
                    ? Option.some({ cursor: listed.nextCursor, page: page + 1 })
                    : Option.none()
                return [[listed.data.map(toDoc)], next] as const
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
          rpc('skills/list', { cwds: cwd ? [cwd] : [], forceReload: false }).pipe(
            Effect.map((listed) => {
              const skills = new Map<string, Skill>()
              for (const entry of listed.data) {
                for (const skill of entry.skills) {
                  if (!skill.enabled || skills.has(skill.name)) continue
                  skills.set(skill.name, {
                    name: skill.name,
                    description: skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description,
                    path: skill.path,
                  })
                }
              }
              return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
            }),
          ),

        openThread: (threadId) =>
          Effect.gen(function* () {
            const resumed = yield* rpc('thread/resume', {
              threadId,
              excludeTurns: true,
              initialTurnsPage: { limit: PAGE, sortDirection: 'desc', itemsView: 'full' },
            })
            const id = resumed.thread.id
            loaded.add(id)
            const page =
              resumed.initialTurnsPage ??
              (yield* Effect.option(
                rpc('thread/turns/list', { threadId: id, limit: PAGE, sortDirection: 'desc', itemsView: 'full' }),
              ).pipe(Effect.map(Option.getOrNull)))
            // A turn already running (opened mid-answer) is adopted under an app id.
            const running = page?.data.find((turn) => turn.status === 'inProgress')
            const activeTurnId =
              resumed.thread.status.type === 'active' ? yield* tracker.adopt(id, running?.id ?? null) : null
            return {
              threadId: id,
              title: resumed.thread.name?.trim() || UNTITLED_DOCUMENT,
              items: itemsFromTurns([...(page?.data ?? [])].reverse()),
              olderCursor: page?.backwardsCursor ?? resumed.turnsBackwardsCursor ?? null,
              cwd: resumed.cwd,
              settings: {
                model: resumed.model || null,
                effort: resumed.reasoningEffort ?? null,
                serviceTier: resumed.serviceTier ?? null,
              },
              activeTurnId,
            } satisfies OpenedThread
          }),

        createThread: (options) =>
          Effect.gen(function* () {
            const started = yield* rpc('thread/start', {
              cwd: options.cwd,
              projectId: options.projectId,
              model: options.settings.model,
              serviceTier: options.settings.serviceTier,
            })
            const id = started.thread.id
            loaded.add(id)
            if (options.title) yield* Effect.ignore(rpc('thread/name/set', { threadId: id, name: options.title }))
            return {
              threadId: id,
              title: options.title || UNTITLED_DOCUMENT,
              items: [],
              olderCursor: null,
              cwd: started.cwd,
              settings: {
                model: started.model || null,
                effort: started.reasoningEffort ?? null,
                serviceTier: started.serviceTier ?? null,
              },
              activeTurnId: null,
            } satisfies OpenedThread
          }),

        loadOlder: (threadId, cursor) =>
          rpc('thread/turns/list', { threadId, cursor, limit: PAGE, sortDirection: 'desc', itemsView: 'full' }).pipe(
            Effect.map((page) => ({
              items: itemsFromTurns([...page.data].reverse()),
              cursor: page.backwardsCursor ?? null,
            })),
          ),

        // Sync by contract, so it runs on the session's services (a seeded `Random` in tests).
        messageId: () => `local-${Effect.runSyncWith(services)(randomUuidV4)}`,

        send: (threadId, turnId, input, settings, options) =>
          gate.send(threadId, turnId, options, startTurn(threadId, input, settings)),

        // A Stop that crosses the answer's natural end is not an error: the session state may not
        // have seen the end yet, and there is nothing left to stop.
        interrupt: (threadId, turnId) => gate.interrupt(threadId, turnId, (native) => stopLineage(threadId, native)),

        respond: (_threadId, approvalId, reply) =>
          Effect.gen(function* () {
            const pending = approvals.get(approvalId)
            const taken = pending ? yield* Deferred.succeed(pending.answer, reply) : false
            if (!taken) return yield* Effect.fail(refused('respond', presentRefusal('request_closed')))
          }),

        rename: (threadId, name) => Effect.asVoid(rpc('thread/name/set', { threadId, name })),

        releaseThread: (threadId) =>
          Effect.suspend(() =>
            loaded.delete(threadId) ? Effect.ignore(rpc('thread/unsubscribe', { threadId })) : Effect.void,
          ),

        createProject: (name, cwd) =>
          randomUuidV4.pipe(
            Effect.flatMap((idempotencyKey) => rpc('project/create', { name, roots: [{ path: cwd }], idempotencyKey })),
            Effect.asVoid,
          ),

        login: rpc('account/login/start', { type: 'chatgpt', appBrand: 'chatgpt' }).pipe(
          Effect.flatMap((result) =>
            result.type === 'chatgpt'
              ? Effect.succeed(result.authUrl)
              : Effect.fail(refused('login', presentRefusal('sign_in_unsupported'))),
          ),
        ),

        logout: Effect.asVoid(rpc('account/logout', undefined)),

        connectTool: (name) =>
          rpc('mcpServer/oauth/login', { name }).pipe(Effect.map((result) => result.authorizationUrl)),
      }
      return session
    }),
  }
}

type Lineage = ReturnType<typeof makeLineage>

// Adapted from T3 Code (https://github.com/pingdotgg/t3code),
// apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts (child-to-parent links from
// `thread/started`, spawn items and subagent activity; requests routed to the root;
// interrupting descendant turns; deferred root terminals) at commit
// 5c6f2f12. Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.

/**
 * Which thread started which, and the subagent turns running now. Subagents run in threads of
 * their own; their requests and Stop belong to the document that spawned them, and their own
 * text stays off the page. The document's own turn is the tracker's.
 */
export function makeLineage() {
  const parents = new Map<string, string>()
  /** The running turn of each subagent thread. */
  const running = new Map<string, string>()
  const rootOf = (threadId: string) => {
    const seen = new Set<string>()
    let current = threadId
    for (let parent = parents.get(current); parent !== undefined && !seen.has(parent); parent = parents.get(current)) {
      seen.add(current)
      current = parent
    }
    return current
  }
  return {
    adopt: (child: string, parent: string) => {
      if (child !== parent) parents.set(child, parent)
    },
    isChild: (threadId: string) => parents.has(threadId),
    rootOf,
    started: (threadId: string, turnId: string) => void running.set(threadId, turnId),
    ended: (threadId: string, turnId: string) => {
      if (running.get(threadId) === turnId) running.delete(threadId)
    },
    /** The subagent turns running under `root`, as [thread, turn] pairs. */
    turnsUnder: (root: string): ReadonlyArray<readonly [string, string]> =>
      [...running].filter(([thread]) => rootOf(thread) === root),
  }
}

type SessionSource = Notification<'thread/started'>['thread']['source']

/** The parent a subagent thread names in its source, as the generated schema spells it. */
function spawnedBy(source: SessionSource): string | null {
  if (typeof source !== 'object' || !('subAgent' in source)) return null
  const agent = source.subAgent
  return typeof agent === 'object' && 'thread_spawn' in agent ? agent.thread_spawn.parent_thread_id : null
}

/** Codex's word for how a turn ended, as the turn's status; null while it runs. */
const TURN_STATUS: Readonly<Record<string, TurnStatus>> = {
  completed: 'completed',
  interrupted: 'interrupted',
  failed: 'failed',
}

type NotificationContext = {
  readonly loaded: Set<string>
  readonly tracker: TurnTracker
  readonly endTurn: (threadId: string, outcome: TurnOutcome) => Effect.Effect<boolean>
  readonly lineage: Lineage
  readonly endOnDefect: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
}

/** Codex notifications as canonical events. Every thread event names its thread; the manager routes it. */
function registerNotifications(
  client: Client,
  emit: (event: AdapterEvent) => Effect.Effect<void>,
  { loaded, tracker, endTurn, lineage, endOnDefect }: NotificationContext,
) {
  // A die here would end the vendored reader silently and leave the page waiting.
  const on = <M extends CodexRpc.ServerNotificationMethod>(
    method: M,
    handler: (params: Notification<M>) => Effect.Effect<void>,
  ) =>
    client.handleServerNotification(method, (params) =>
      Effect.suspend(() => handler(params)).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => endOnDefect(cause),
        ),
      ),
    )
  const emitAll = (events: ReadonlyArray<AdapterEvent>) => Effect.forEach(events, emit, { discard: true })
  /**
   * Whether a thread event reaches the page: never a subagent's own, and never one of a native
   * turn that already ended here (a stopped turn's tail, or one that started after its send was
   * given up).
   */
  const shown = (threadId: string, nativeTurnId: string | null) =>
    !lineage.isChild(threadId) && (nativeTurnId === null || !tracker.isEnded(threadId, nativeTurnId))

  /** A stopped document's end, held until its subagents' turns have ended too. */
  const heldEnds = new Map<string, TurnOutcome>()
  /** Replies Codex moderated to hide while they stream: their deltas never reach the page. */
  const hidden = new Set<string>()
  let rateLimits: RateLimits | null = null

  const upsert = (threadId: string, item: Item, replaces?: string | null) =>
    emit({
      type: 'item.upserted',
      threadId,
      turnId: tracker.current(threadId),
      item,
      ...(replaces === undefined ? {} : { replaces }),
    })
  const itemEvent = (p: { readonly threadId: string; readonly turnId: string; readonly item: ThreadItem }) =>
    Effect.suspend(() => {
      if (p.item.type === 'collabAgentToolCall' && p.item.tool === 'spawnAgent') {
        for (const child of p.item.receiverThreadIds) lineage.adopt(child, p.item.senderThreadId)
      }
      if (p.item.type === 'subAgentActivity' && p.item.kind === 'started')
        lineage.adopt(p.item.agentThreadId, p.threadId)
      if (!shown(p.threadId, p.turnId)) return Effect.void
      if (isHiddenReply(p.item)) hidden.add(p.item.id)
      const item = itemToItem(p.item)
      // An assistant message starts empty and grows by deltas; only its completed text replaces them.
      if (!item || (item.kind === 'assistant' && !item.text)) return Effect.void
      return upsert(p.threadId, item, p.item.type === 'userMessage' ? p.item.clientId : null)
    })
  const failureOfTurn = (error: Parameters<typeof codexFailure>[0]): Failure =>
    codexFailure(error, usageLimitResetAt(rateLimits))

  const docsChanged = { type: 'invalidate', part: 'docs' } as const
  const signedIn: ReadonlyArray<AdapterEvent> = [
    { type: 'loginUrl', url: null },
    { type: 'invalidate', part: 'account' },
  ]
  /** The thread is gone: its open turn ends, and the page learns it cannot be used. */
  const closed = (threadId: string) =>
    Effect.gen(function* () {
      loaded.delete(threadId)
      if (tracker.current(threadId) !== null) yield* endTurn(threadId, { status: 'interrupted', failure: null })
      yield* emitAll([{ type: 'thread.closed', threadId }, docsChanged])
    })

  return Effect.all(
    [
      on('item/agentMessage/delta', (p) =>
        shown(p.threadId, p.turnId) && !hidden.has(p.itemId)
          ? emit({
              type: 'item.delta',
              threadId: p.threadId,
              itemId: p.itemId,
              delta: p.delta,
              create: { kind: 'assistant', id: p.itemId, text: '', phase: 'final' },
            })
          : Effect.void,
      ),
      on('item/commandExecution/outputDelta', (p) =>
        shown(p.threadId, p.turnId)
          ? emit({
              type: 'item.delta',
              threadId: p.threadId,
              itemId: p.itemId,
              delta: p.delta,
              create: { kind: 'tool', id: p.itemId, tool: 'command', status: 'running', subject: null, output: '' },
            })
          : Effect.void,
      ),
      // The turn's changes so far, as one row that each update replaces.
      on('turn/diff/updated', (p) =>
        shown(p.threadId, p.turnId)
          ? upsert(p.threadId, {
              kind: 'tool',
              id: `diff-${p.turnId}`,
              tool: 'file_change',
              status: 'completed',
              subject: null,
              output: p.diff,
            })
          : Effect.void,
      ),
      on('item/started', itemEvent),
      on('item/completed', (p) =>
        Effect.ensuring(
          itemEvent(p),
          Effect.sync(() => hidden.delete(p.item.id)),
        ),
      ),
      on('turn/started', (p) => {
        if (lineage.isChild(p.threadId)) return Effect.sync(() => lineage.started(p.threadId, p.turn.id))
        // A new turn ends a stopped one whose end was still held for its subagents.
        const held = heldEnds.get(p.threadId)
        heldEnds.delete(p.threadId)
        const ended = held ? endTurn(p.threadId, held) : Effect.void
        return Effect.andThen(ended, tracker.started(p.threadId, p.turn.id))
      }),
      on('turn/completed', (p) =>
        Effect.gen(function* () {
          const status = TURN_STATUS[p.turn.status]
          if (status === undefined) return
          if (lineage.isChild(p.threadId)) {
            lineage.ended(p.threadId, p.turn.id)
            // The last subagent turn under a stopped document lets the document's end through.
            const root = lineage.rootOf(p.threadId)
            const held = heldEnds.get(root)
            if (!held || lineage.turnsUnder(root).length > 0) return
            heldEnds.delete(root)
            yield* endTurn(root, held)
            return
          }
          // `turn/completed` is the authoritative terminal (T3's probe-derived requirements); a
          // failed turn without its own error was already ended by its `error` notification.
          const outcome: TurnOutcome = {
            status,
            failure: status === 'failed' && p.turn.error ? failureOfTurn(p.turn.error) : null,
            nativeTurnId: p.turn.id,
          }
          // Stop interrupts the whole lineage; as in T3, the document ends once its subagents have.
          if (status === 'interrupted' && lineage.turnsUnder(p.threadId).length > 0) {
            heldEnds.set(p.threadId, outcome)
            return
          }
          yield* endTurn(p.threadId, outcome)
        }),
      ),
      // A final error ends its turn now, failed; the tracker drops the `turn/completed` that follows.
      // A retry shows a notice until Codex answers again (the session state drops it then).
      on('error', (p) => {
        if (!shown(p.threadId, p.turnId)) return Effect.void
        if (!p.willRetry) {
          return Effect.asVoid(
            endTurn(p.threadId, { status: 'failed', failure: failureOfTurn(p.error), nativeTurnId: p.turnId }),
          )
        }
        return upsert(p.threadId, {
          kind: 'notice',
          id: `retry-${p.turnId}`,
          notice: 'retrying',
          detail: retryProgress(p.error.message),
        })
      }),
      on('account/rateLimits/updated', (p) =>
        Effect.sync(() => {
          const update = p.rateLimits
          if (update.limitId && update.limitId !== 'codex') return
          // Updates are partial: an omitted window keeps what Codex said before.
          rateLimits = {
            ...rateLimits,
            ...update,
            primary: update.primary !== undefined ? update.primary : (rateLimits?.primary ?? null),
            secondary: update.secondary !== undefined ? update.secondary : (rateLimits?.secondary ?? null),
          }
        }),
      ),
      // Codex's warnings are its own words, so they go to the log, never the page.
      on('warning', () => Effect.logWarning('Codex sent a warning')),
      on('guardianWarning', () => Effect.logWarning('Codex sent a guardian warning')),
      on('configWarning', () => Effect.logWarning('Codex found a problem in its config')),
      on('thread/name/updated', (p) =>
        p.threadName && !lineage.isChild(p.threadId)
          ? emit({ type: 'thread.renamed', threadId: p.threadId, title: p.threadName })
          : Effect.void,
      ),
      // The server unloaded the thread; the next send resumes it.
      on('thread/closed', (p) => Effect.sync(() => loaded.delete(p.threadId))),
      on('thread/deleted', (p) => closed(p.threadId)),
      on('thread/archived', (p) => closed(p.threadId)),
      on('thread/started', (p) => {
        const parent = spawnedBy(p.thread.source)
        if (parent) lineage.adopt(p.thread.id, parent)
        return parent ? Effect.void : emit(docsChanged)
      }),
      on('thread/unarchived', () => emit(docsChanged)),
      on('account/updated', () => emitAll(signedIn)),
      on('account/login/completed', () => emitAll(signedIn)),
      on('skills/changed', () => emit({ type: 'invalidate', part: 'skills' })),
      on('project/changed', () => emit({ type: 'invalidate', part: 'projects' })),
      on('mcpServer/oauthLogin/completed', () =>
        emitAll([
          { type: 'loginUrl', url: null },
          { type: 'invalidate', part: 'tools' },
        ]),
      ),
    ],
    { discard: true },
  )
}

/**
 * Options for the vendored client. It can log every JSON-RPC frame at Debug,
 * and main's log file keeps Debug lines, but frames hold prompts and answers.
 * Never turn these on.
 */
export const CLIENT_OPTIONS = {
  logIncoming: false,
  logOutgoing: false,
} as const satisfies CodexClient.CodexAppServerClientOptions

/** The real backend: `codex app-server`, spawned under the process supervisor. */
export const spawnAppServer = (supervisor: ProcessSupervisor['Service']): Connect =>
  Effect.gen(function* () {
    const process = yield* supervisor.spawn({
      provider: 'codex',
      command: globalThis.process.env.CODEX_BIN || 'codex',
      args: ['app-server'],
      env: CODEX_ENV,
    })
    const context = yield* Layer.build(CodexClient.layerChildProcess(process.handle, CLIENT_OPTIONS))
    return Context.get(context, CodexClient.CodexAppServerClient)
  })
