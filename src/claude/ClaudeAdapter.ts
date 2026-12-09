import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname } from 'node:path'

import type * as ClaudeAgentSdk from '@anthropic-ai/claude-agent-sdk'
import type {
  CanUseTool,
  EffortLevel,
  PermissionResult,
  Query,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SpawnOptions as ClaudeSpawnOptions,
} from '@anthropic-ai/claude-agent-sdk'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type * as Exit from 'effect/Exit'
import * as FiberSet from 'effect/FiberSet'
import * as Queue from 'effect/Queue'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'

import { presentDecline, UNTITLED_DOCUMENT, type Decline } from '../main/session/present'
import { logDefects, reportDefect } from '../provider/DefectReport'
import {
  BinaryMissingError,
  NotLoggedInError,
  ProviderRequestError,
  ProviderTimeoutError,
  type ProviderError,
  type Rejection,
} from '../provider/errors'
import type { Failure, Item, TurnId } from '../provider/events'
import { failureOf } from '../provider/failure'
import type { ProcessSupervisor } from '../provider/ProcessSupervisor'
import type {
  AdapterEvent,
  OpenedThread,
  ProviderAdapter,
  ProviderSession,
  TurnInput,
  TurnSettings,
} from '../provider/ProviderAdapter'
import { makeTurnGate } from '../provider/turnGate'
import { makeTurnTracker, type TurnOutcome } from '../provider/turnTracker'
import { CAPABILITIES, type ApprovalReply, type DocSummary } from '../shared/model'
import {
  askedQuestions,
  emptyStreamState,
  isForeignResult,
  isSignedIn,
  itemsFromSessionMessages,
  permissionRequest,
  questionAnswers,
  questionRequest,
  readMessage,
  requestId,
  resultOutcome,
  sessionTitle,
  SYNTHETIC_MODEL,
  toDoc,
  toModels,
  toSkills,
  type AskedQuestion,
  type StreamState,
} from './mapping'
import { packagedClaudeExecutable } from './executable'

/**
 * The Claude Agent SDK as a HideGPT provider. The SDK runs Anthropic's
 * unmodified Claude Code with the person's own login; Docs never reads,
 * stores, or offers Claude credentials, and has no sign-in flow.
 *
 * Each document that is answering owns one long-lived `query()` fed by a
 * prompt queue (T3 Code's streaming-input pattern). It starts on the first
 * send. It speaks the canonical contract (`src/provider/events.ts`): turns go
 * through the shared tracker and gate, a turn ends on the `result` that echoes
 * its prompt, and as a lost connection if Claude Code exits first; the next
 * send then resumes the transcript.
 *
 * The streaming-input query per document, the probe and the approval bridge are
 * adapted from T3 Code (apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts
 * and apps/server/src/provider/ClaudeProvider.ts) at commit 8a14762c.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */

/** The SDK functions the adapter uses; tests and demo mode pass an in-process fake. */
export type ClaudeSdk = Pick<
  typeof ClaudeAgentSdk,
  'query' | 'listSessions' | 'getSessionMessages' | 'getSessionInfo' | 'renameSession'
>

const provider = 'claude' as const
const DEFAULT_DEADLINE = 30
/** Claude Code can block at startup (a slow MCP server, an auth prompt); T3 Code waits 25 s. */
export const PROBE_SECONDS = 25
const PAGE = 60
const MAX_DOCS = 500
const SIGN_IN = 'Claude signs in outside Docs. Run `claude` in a terminal and log in, then use Tools → Refresh.'
const EFFORTS: ReadonlyArray<EffortLevel> = ['low', 'medium', 'high', 'xhigh', 'max']
const effortOf = (value: string | null): EffortLevel | null => EFFORTS.find((effort) => effort === value) ?? null
const IMAGE_TYPES: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

const errorDetail = (cause: unknown) =>
  (cause instanceof Error && cause.message.trim()) || 'Claude Code could not do that.'

/** One SDK call with its deadline; failures become HideGPT's tagged errors. */
const request = <A>(operation: string, run: () => Promise<A>, seconds = DEFAULT_DEADLINE) =>
  Effect.tryPromise({
    try: run,
    catch: (cause): ProviderError => new ProviderRequestError({ provider, operation, detail: errorDetail(cause) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(seconds),
      orElse: () => Effect.fail(new ProviderTimeoutError({ provider, operation, seconds })),
    }),
  )

/** A request refused here, before the SDK sees it; the page words it by `reason`. */
const rejected = (operation: string, reason: Rejection) =>
  new ProviderRequestError({ provider, operation, detail: reason, reason })

/** A prompt that never yields, so a probe starts Claude Code without sending anything to the model. */
// oxlint-disable-next-line require-yield -- it must never yield
async function* silentPrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

const imageType = (path: string) => IMAGE_TYPES[extname(path).toLowerCase()]

async function imageBlock(path: string) {
  const media_type = imageType(path) ?? 'image/png'
  const data = (await readFile(path)).toString('base64')
  return { type: 'image' as const, source: { type: 'base64' as const, media_type, data } }
}

const lastLine = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
    ?.slice(0, 300)

/** A document whose Claude Code process is running. */
type Live = {
  readonly threadId: string
  readonly query: Query
  readonly prompts: Queue.Queue<SDKUserMessage, Cause.Done>
  readonly state: StreamState
  model: string | null
  effort: EffortLevel | null
  /** The turn this process is answering (sent here, or started by Claude Code itself), until its result. */
  turn: TurnId | null
  /** The uuid of that turn's prompt, which its result echoes; null for a turn Claude Code started. */
  prompt: string | null
  /** Claude Code has begun answering that turn, so it has the prompt and a Stop can interrupt it. */
  answering: boolean
  /** Background tasks (subagents, shells) still running, with the turn that started each. */
  readonly tasks: Map<string, TurnId | null>
  settled: boolean
  /** Claude Code's last stderr line, for the log only. */
  stderr: string | undefined
}

/** What Docs knows about a document between turns. */
type ThreadInfo = {
  cwd: string
  /** A transcript exists, so the next process resumes it instead of starting it. */
  saved: boolean
  /** A name given before the first message: the new session takes it, or it is applied once the transcript exists. */
  pendingTitle: string | null
}

type PendingApproval = {
  readonly threadId: string
  readonly toolUseID: string
  readonly input: Record<string, unknown>
  readonly questions: ReadonlyArray<AskedQuestion> | null
  readonly decision: Deferred.Deferred<PermissionResult>
}

const loadRealSdk = (): Promise<ClaudeSdk> => import('@anthropic-ai/claude-agent-sdk')

const deny = (decline: Decline, toolUseID?: string): PermissionResult => ({
  behavior: 'deny',
  message: presentDecline(decline),
  ...(toolUseID ? { toolUseID } : {}),
})

/**
 * The person's answer, as Claude Code takes it: tied to its tool call, and classed as their own
 * decision for this call only. Adapted from T3 Code (apps/server/src/orchestration-v2/Adapters/
 * ClaudeAdapterV2.ts, `permissionResultFromDecision`) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
 */
function decisionOf(pending: PendingApproval, reply: ApprovalReply): PermissionResult {
  const toolUseID = pending.toolUseID
  if (!reply.accept) {
    const declined = deny(pending.questions ? 'questions_declined' : 'declined', toolUseID)
    return { ...declined, decisionClassification: 'user_reject' }
  }
  const allowed = pending.questions
    ? questionAnswers(pending.input, pending.questions, reply.answers)
    : ({ behavior: 'allow', updatedInput: pending.input } as const)
  return { ...allowed, toolUseID, decisionClassification: 'user_temporary' }
}

/** A frame that shows Claude Code answering: what starts a turn when none is open. */
const startsAnswer = (message: SDKMessage) =>
  (message.type === 'stream_event' && message.parent_tool_use_id === null && message.event.type === 'message_start') ||
  (message.type === 'assistant' && message.parent_tool_use_id === null && message.message.model !== SYNTHETIC_MODEL)

/**
 * `loadSdk` defaults to a lazy import, so the SDK loads only when the Claude library connects.
 * With a `supervisor`, every Claude Code process is spawned through it (own process group,
 * orphan ledger, stopped with the session); without one (tests, demo) the SDK spawns its own.
 */
export function make(
  loadSdk: () => Promise<ClaudeSdk> = loadRealSdk,
  supervisor?: ProcessSupervisor['Service'],
): ProviderAdapter {
  return {
    id: provider,
    capabilities: CAPABILITIES.claude,
    openSession: Effect.gen(function* () {
      const sdk = yield* Effect.tryPromise({
        try: loadSdk,
        catch: () => new BinaryMissingError({ provider, command: '@anthropic-ai/claude-agent-sdk' }),
      })
      // Set only in a packaged app, where the binary sits outside app.asar.
      const executable = packagedClaudeExecutable()
      const binary = executable ? { pathToClaudeCodeExecutable: executable } : {}
      const events = yield* Queue.unbounded<AdapterEvent>()
      yield* Effect.addFinalizer(() => Queue.shutdown(events))
      const emit = (event: AdapterEvent) => Queue.offer(events, event).pipe(Effect.asVoid)
      const scope = yield* Scope.Scope
      const fork = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.asVoid(Effect.forkIn(logDefects(Effect.ignore(effect)), scope))
      // SDK callbacks run in the session scope with its services (its logger and log
      // annotations), so closing the library interrupts them.
      const runPromise = yield* FiberSet.makeRuntimePromise()
      const spawn = supervisor ? yield* supervisor.callbackSpawner : null
      /**
       * Starts Claude Code under the supervisor, with `DISABLE_AUTOUPDATER=1`
       * added to the environment the SDK built: a copy Docs starts never
       * updates itself in the background (https://code.claude.com/docs/en/env-vars).
       * It goes here, not in the query's `env`, which would replace the
       * inherited environment and be recorded with the query's options. Only
       * stderr is read, for the log when Claude Code stops.
       */
      const spawnOptions = (onStderr: (text: string) => void) =>
        spawn
          ? {
              spawnClaudeCodeProcess: (options: ClaudeSpawnOptions) =>
                spawn({ ...options, env: { ...options.env, DISABLE_AUTOUPDATER: '1' }, onStderr }),
            }
          : { stderr: onStderr }

      // A Claude turn's native id is its prompt's uuid, queued as the start's last step, so a
      // start never fails after Claude Code has its prompt: no given-up turn can start late.
      const tracker = yield* makeTurnTracker({ provider, emit })
      const gate = makeTurnGate(tracker)

      const threads = new Map<string, ThreadInfo>()
      const lives = new Map<string, Live>()
      const approvals = new Map<string, PendingApproval>()
      /** Turns the person stopped, so a failure Claude Code reports for one ends it as interrupted. */
      const stopped = new Set<TurnId>()
      /** Every item of each open document, for "Load earlier". */
      const history = new Map<string, ReadonlyArray<Item>>()
      const probes = new Map<string, Deferred.Deferred<SDKControlInitializeResponse, ProviderError>>()

      const infoOf = (threadId: string): ThreadInfo => {
        let info = threads.get(threadId)
        if (!info) {
          info = { cwd: homedir(), saved: true, pendingTitle: null }
          threads.set(threadId, info)
        }
        return info
      }
      const dirOption = (threadId: string) => {
        const cwd = threads.get(threadId)?.cwd
        return cwd ? { dir: cwd } : {}
      }

      // ---- probe ------------------------------------------------------------------

      /**
       * Starts Claude Code just long enough to read its models, commands and login.
       * Adapted from T3 Code (apps/server/src/provider/ClaudeProvider.ts) at commit 8a14762c.
       * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
       */
      const probe = (cwd: string) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const abort = new AbortController()
            const query = sdk.query({
              prompt: silentPrompt(abort.signal),
              options: {
                ...binary,
                cwd,
                abortController: abort,
                // As in T3 Code's capabilities probe: no tools, hooks or MCP servers start.
                allowedTools: [],
                mcpServers: {},
                strictMcpConfig: true,
                settings: { disableAllHooks: true },
                ...spawnOptions(() => {}),
              },
            })
            return { abort, query }
          }),
          ({ query }) => request('initialize', () => query.initializationResult(), PROBE_SECONDS),
          ({ abort, query }) =>
            Effect.sync(() => {
              abort.abort()
              query.close()
            }),
        )

      /**
       * One probe per folder at a time (a refresh asks for the catalog and the skills
       * together). It runs in the session scope, so a caller that gives up cannot
       * strand the others, and closing the library stops it.
       */
      const probeIn = (cwd: string) =>
        Effect.gen(function* () {
          let pending = probes.get(cwd)
          if (!pending) {
            const created = Deferred.makeUnsafe<SDKControlInitializeResponse, ProviderError>()
            probes.set(cwd, created)
            pending = created
            yield* Effect.forkIn(
              probe(cwd).pipe(
                Effect.exit,
                Effect.flatMap((exit) =>
                  Effect.sync(() => probes.delete(cwd)).pipe(Effect.andThen(Deferred.done(created, exit))),
                ),
              ),
              scope,
            )
          }
          return yield* Deferred.await(pending)
        })

      // ---- approvals ----------------------------------------------------------------

      /**
       * Bridges `canUseTool` to a request item, one Deferred per request. A request with no turn
       * open has no one to answer it, so Claude Code is told no at once (PAR-B item 7).
       * Adapted from T3 Code (apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts) at commit 8a14762c.
       * Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
       */
      const askPermission = (
        threadId: string,
        tool: string,
        input: Record<string, unknown>,
        options: Parameters<CanUseTool>[2],
      ) => {
        const id = requestId(options.toolUseID)
        return Effect.gen(function* () {
          const turnId = tracker.current(threadId)
          if (turnId === null) return deny('declined', options.toolUseID)
          const questions = tool === 'AskUserQuestion' ? askedQuestions(input) : null
          const item = questions ? questionRequest(id, questions) : permissionRequest(id, tool, input)
          const decision = yield* Deferred.make<PermissionResult>()
          approvals.set(id, { threadId, toolUseID: options.toolUseID, input, questions, decision })
          yield* emit({ type: 'item.upserted', threadId, turnId, item })
          // Claude Code withdraws the request when the turn stops; the card then waits on no one.
          const withdrawn = Effect.callback<PermissionResult>((resume) => {
            const abort = () =>
              resume(
                emit({
                  type: 'item.upserted',
                  threadId,
                  turnId: tracker.current(threadId),
                  item: { ...item, status: 'expired' },
                }).pipe(Effect.as(deny('stopped', options.toolUseID))),
              )
            if (options.signal.aborted) abort()
            else options.signal.addEventListener('abort', abort, { once: true })
            return Effect.sync(() => options.signal.removeEventListener('abort', abort))
          })
          return yield* Effect.raceFirst(Deferred.await(decision), withdrawn)
        }).pipe(Effect.ensuring(Effect.sync(() => approvals.delete(id))))
      }

      /** Requests still waiting no longer wait: Claude Code is told no, and a late reply is refused. */
      const expireApprovals = (threadId: string, decline: Decline) =>
        Effect.forEach(
          [...approvals].filter(([, pending]) => pending.threadId === threadId),
          ([id, pending]) => {
            approvals.delete(id)
            return Deferred.succeed(pending.decision, deny(decline, pending.toolUseID))
          },
          { discard: true },
        )

      // ---- turns ------------------------------------------------------------------

      /** Ends `turnId` if it is still the open turn; its requests expire with it. */
      const endTurn = (threadId: string, turnId: TurnId, outcome: TurnOutcome) =>
        Effect.gen(function* () {
          // A turn the person stopped ends as stopped, whatever Claude Code made of the interruption.
          const wasStopped = stopped.delete(turnId)
          const ending: TurnOutcome =
            wasStopped && outcome.status === 'failed' ? { status: 'interrupted', failure: null } : outcome
          if (tracker.current(threadId) === turnId) yield* tracker.end(threadId, ending)
          yield* expireApprovals(threadId, 'stopped')
        })

      // ---- live queries -----------------------------------------------------------

      /**
       * Ends a document's process once. The turn it was answering ends with `outcome`, so the page
       * never stays on "Working…" after Claude Code is gone; null leaves the turn to the caller.
       */
      const settle = (live: Live, outcome: TurnOutcome | null) =>
        Effect.gen(function* () {
          if (live.settled) return
          live.settled = true
          if (lives.get(live.threadId) === live) lives.delete(live.threadId)
          yield* Queue.end(live.prompts)
          live.query.close()
          const turnId = live.turn
          live.turn = null
          live.prompt = null
          if (turnId !== null && outcome) yield* endTurn(live.threadId, turnId, outcome)
          // A turn left to the caller already ended in the tracker (a Stop never confirmed).
          else if (turnId !== null) stopped.delete(turnId)
          yield* expireApprovals(live.threadId, 'closed')
        })

      /** Claude Code stopped mid-turn, as the connection lost (PAR-B item 5); its own words stay in the log. */
      const stoppedEarly = (exit: Exit.Exit<void, unknown>): TurnOutcome => {
        const cause = exit._tag === 'Failure' ? errorDetail(Cause.squash(exit.cause)) : 'Claude Code stopped'
        return { status: 'failed', failure: failureOf('transport_error', cause) }
      }

      const afterTurn = (live: Live) =>
        Effect.gen(function* () {
          const info = infoOf(live.threadId)
          info.saved = true
          const title = info.pendingTitle
          if (!title) return
          info.pendingTitle = null
          yield* Effect.ignore(
            request('renameSession', () => sdk.renameSession(live.threadId, title, dirOption(live.threadId))),
          )
        })

      /** A `result`: it ends the process's turn, unless it is another turn's or a task's bookkeeping. */
      const onResult = (live: Live, message: SDKResultMessage) =>
        Effect.gen(function* () {
          if (isForeignResult(message, live.prompt)) {
            return yield* Effect.logDebug('Dropped a result that ends no turn of this document').pipe(
              Effect.annotateLogs({ threadId: live.threadId }),
            )
          }
          yield* afterTurn(live)
          const outcome = resultOutcome(live.state, message)
          const turnId = live.turn
          live.turn = null
          live.prompt = null
          if (turnId !== null) yield* endTurn(live.threadId, turnId, outcome)
        })

      const onMessage = (live: Live, message: SDKMessage) =>
        Effect.gen(function* () {
          const { threadId } = live
          if (message.type === 'result') return yield* onResult(live, message)
          if (message.type === 'assistant') infoOf(threadId).saved = true
          // Claude Code answering with no turn open started one itself (a background task woke it):
          // the page shows it running, with Stop (PAR-B item 2).
          if (startsAnswer(message)) {
            if (live.turn === null) {
              live.turn = yield* tracker.adopt(threadId, null)
              live.prompt = null
            }
            live.answering = true
          }
          for (const emission of readMessage(live.state, message)) {
            const turnId = tracker.current(threadId)
            switch (emission.type) {
              case 'item':
                yield* emit({ type: 'item.upserted', threadId, turnId, item: emission.item })
                break
              case 'delta':
                // Text after its turn ended (a Stop's trailing frames) has no turn to stream into.
                if (turnId !== null) {
                  const { itemId, delta, create } = emission
                  yield* emit({ type: 'item.delta', threadId, itemId, delta, create })
                }
                break
              case 'task':
                if (emission.running) live.tasks.set(emission.taskId, live.turn)
                else live.tasks.delete(emission.taskId)
                break
            }
          }
        })

      /** Reads one process's frames until it exits, then ends whatever turn it left running. */
      const consume = (live: Live) =>
        Stream.fromAsyncIterable(live.query, (cause) => cause).pipe(
          Stream.runForEach((message) => onMessage(live, message)),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              // A die is a Docs bug reading a frame: reported, and its text stays off the page.
              if (exit._tag === 'Failure' && Cause.hasDies(exit.cause)) {
                const reportId = yield* reportDefect(exit.cause)
                const failure: Failure = { ...failureOf('unknown', `defect ${reportId}`), reportId }
                return yield* settle(live, { status: 'failed', failure })
              }
              if (live.stderr && !live.settled) {
                yield* Effect.logWarning('Claude Code stopped').pipe(
                  Effect.annotateLogs({ threadId: live.threadId, stderr: live.stderr }),
                )
              }
              yield* settle(live, stoppedEarly(exit))
            }),
          ),
        )

      const startLive = (threadId: string, settings: TurnSettings) =>
        Effect.gen(function* () {
          const info = infoOf(threadId)
          // A process that exited before any answer may still have written the transcript;
          // starting it again under the same id would then fail, so resume it instead.
          if (!info.saved) {
            const existing = yield* Effect.orElseSucceed(
              request('getSessionInfo', () => sdk.getSessionInfo(threadId, dirOption(threadId)), 10),
              () => undefined,
            )
            if (existing) info.saved = true
          }
          // A new session takes the name given before its first message, so Claude Code does not
          // name it (T3-C:1993-1994). Untitled, Claude Code names it from the content (D5).
          const title = info.saved ? null : info.pendingTitle
          if (title) info.pendingTitle = null
          const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>()
          const effort = effortOf(settings.effort)
          const live: Live = {
            threadId,
            prompts,
            state: emptyStreamState(),
            model: settings.model,
            effort,
            turn: null,
            prompt: null,
            answering: false,
            tasks: new Map(),
            settled: false,
            stderr: undefined,
            query: sdk.query({
              prompt: Stream.toAsyncIterable(Stream.fromQueue(prompts)),
              options: {
                ...binary,
                cwd: existsSync(info.cwd) ? info.cwd : homedir(),
                ...(info.saved ? { resume: threadId } : { sessionId: threadId }),
                ...(title ? { title } : {}),
                ...(settings.model ? { model: settings.model } : {}),
                ...(effort ? { effort } : {}),
                includePartialMessages: true,
                canUseTool: (tool, input, options) =>
                  runPromise(
                    askPermission(threadId, tool, input, options).pipe(
                      // A Docs bug building the request: report it and refuse the tool, so the turn goes on.
                      Effect.catchCauseIf(
                        (cause) => !Cause.hasInterruptsOnly(cause),
                        (cause) => Effect.as(reportDefect(cause), deny('failed', options.toolUseID)),
                      ),
                    ),
                  ),
                ...spawnOptions((data) => {
                  live.stderr = lastLine(data) ?? live.stderr
                }),
              },
            }),
          }
          lives.set(threadId, live)
          yield* fork(consume(live))
          return live
        })

      /** A running process adopts the toolbar's model and effort before the next turn. */
      const applySettings = (live: Live, settings: TurnSettings) =>
        Effect.gen(function* () {
          if (settings.model && settings.model !== live.model) {
            const model = settings.model
            yield* request('setModel', () => live.query.setModel(model), 10)
            live.model = model
          }
          const effort = effortOf(settings.effort)
          if (effort && effort !== live.effort) {
            yield* request('applyFlagSettings', () => live.query.applyFlagSettings({ effortLevel: effort }), 10)
            live.effort = effort
          }
        })

      // A picture Claude can't read is refused here, before anything is sent (T3-C:2529-2543).
      const userContent = (input: TurnInput) =>
        input.images.some((path) => !imageType(path))
          ? Effect.fail(rejected('send', 'attachment_unsupported'))
          : Effect.tryPromise({
              try: async (): Promise<SDKUserMessage['message']['content']> => {
                const pictures = await Promise.all(input.images.map(imageBlock))
                // Claude Code expands a leading /name into that skill, as it does when typed in the terminal.
                const prompt = input.skill ? `/${input.skill.name} ${input.text}`.trim() : input.text
                return [...pictures, ...(prompt ? [{ type: 'text' as const, text: prompt }] : [])]
              },
              catch: () => rejected('send', 'attachment_unreadable'),
            })

      /**
       * Queues turn `turnId`'s prompt, starting (or resuming) the document's process first, and
       * returns the prompt's uuid as the turn's native id: Claude Code echoes it on the turn's
       * result (PAR-B item 1). The prompt goes last, so a failed start never reaches Claude Code.
       */
      const startTurn = (threadId: string, turnId: TurnId, input: TurnInput, settings: TurnSettings) =>
        Effect.gen(function* () {
          const content = yield* userContent(input)
          const running = lives.get(threadId)
          // Still answering a turn the person stopped: Claude Code never confirmed the Stop, so its
          // process is closed, and a new one resumes the transcript.
          if (running && running.turn !== null) yield* settle(running, null)
          const reused = lives.get(threadId)
          const live = reused && !reused.settled ? reused : yield* startLive(threadId, settings)
          if (live === reused) yield* applySettings(live, settings)
          const uuid = randomUUID()
          const queued = yield* Queue.offer(live.prompts, {
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            uuid,
          })
          if (!queued) return yield* Effect.fail(rejected('send', 'session_ended'))
          live.turn = turnId
          live.prompt = uuid
          live.answering = false
          return uuid
        })

      /**
       * Stops the turn Claude Code is answering, and the background tasks that turn started, which
       * an interrupt leaves running (T3-C:8430-8445). Claude Code that does not take the Stop is
       * closed, which ends the turn.
       *
       * Before Claude Code begins answering it may not have read the prompt yet, and the interrupt
       * then does nothing while the whole answer runs (T3 adding-a-provider.md, "Stop sent before
       * the turn started"). The process is then closed after it, as T3 does (T3-C:12375-12383), so
       * the prompt is never answered and the next send resumes the transcript. A Stop during the
       * answer keeps the process, and the background tasks earlier turns started.
       */
      const stopTurn = (threadId: string, turnId: TurnId) =>
        Effect.gen(function* () {
          const live = lives.get(threadId)
          if (!live || live.turn !== turnId) return
          stopped.add(turnId)
          const early = !live.answering
          for (const [taskId, owner] of live.tasks) {
            if (owner === turnId) yield* fork(request('stopTask', () => live.query.stopTask(taskId), 15))
          }
          const interrupted = { status: 'interrupted', failure: null } as const
          yield* request('interrupt', () => live.query.interrupt(), 10).pipe(
            Effect.catch(() => settle(live, interrupted)),
          )
          if (early) yield* settle(live, interrupted)
        })

      const pageOf = (items: ReadonlyArray<Item>, end: number) => {
        const start = Math.max(0, end - PAGE)
        return { items: items.slice(start, end), cursor: start > 0 ? String(start) : null }
      }

      const readHistory = (threadId: string) =>
        request('getSessionMessages', () => sdk.getSessionMessages(threadId, dirOption(threadId))).pipe(
          Effect.map(itemsFromSessionMessages),
          Effect.tap((items) => Effect.sync(() => history.set(threadId, items))),
        )

      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...lives.values()],
          (live) =>
            settle(live, { status: 'failed', failure: failureOf('transport_error', 'Docs closed this library.') }),
          { discard: true },
        ),
      )

      const session: ProviderSession = {
        events: Stream.fromQueue(events),
        // There is no shared process: each document's Claude Code ends on its own.
        awaitExit: Effect.never,

        loadCatalog: Effect.gen(function* () {
          const init = yield* probeIn(homedir())
          if (!isSignedIn(init.account)) return yield* Effect.fail(new NotLoggedInError({ provider, hint: SIGN_IN }))
          return {
            account: { kind: 'local' as const, label: init.account.email || 'Claude Code' },
            requiresAuth: false,
            models: toModels(init.models),
            modes: [],
            defaultMode: null,
            projects: [],
            tools: [],
          }
        }),

        listDocs: (search) =>
          Stream.fromEffect(
            request('listSessions', () => sdk.listSessions({ limit: MAX_DOCS })).pipe(
              Effect.map((infos): ReadonlyArray<DocSummary> => {
                const needle = search.trim().toLowerCase()
                return infos.flatMap((info) => {
                  if (info.cwd && !threads.has(info.sessionId)) {
                    threads.set(info.sessionId, { cwd: info.cwd, saved: true, pendingTitle: null })
                  }
                  const haystack = `${info.customTitle ?? ''} ${info.summary} ${info.firstPrompt ?? ''}`.toLowerCase()
                  return !needle || haystack.includes(needle) ? [toDoc(info)] : []
                })
              }),
            ),
          ),

        // Project skills depend on the folder; a document's own process answers when it is running.
        listSkills: (cwd) => {
          const live = [...lives.values()].find((item) => threads.get(item.threadId)?.cwd === cwd)
          return live
            ? request('supportedCommands', () => live.query.supportedCommands(), 10).pipe(Effect.map(toSkills))
            : probeIn(existsSync(cwd) ? cwd : homedir()).pipe(Effect.map((init) => toSkills(init.commands)))
        },

        openThread: (threadId, hint) =>
          Effect.gen(function* () {
            if (hint?.cwd) infoOf(threadId).cwd = hint.cwd
            const known = threads.get(threadId)
            const [items, info] = yield* Effect.all(
              [
                readHistory(threadId),
                request('getSessionInfo', () => sdk.getSessionInfo(threadId, dirOption(threadId))),
              ],
              { concurrency: 'unbounded' },
            )
            // A document created here has no transcript until its first message.
            if (!info && !items.length && known?.saved !== false) {
              return yield* Effect.fail(rejected('getSessionInfo', 'document_missing'))
            }
            const thread = infoOf(threadId)
            thread.cwd = info?.cwd || thread.cwd
            if (info) thread.saved = true
            const page = pageOf(items, items.length)
            return {
              threadId,
              title: thread.pendingTitle || hint?.name || sessionTitle(info),
              items: page.items,
              olderCursor: page.cursor,
              cwd: thread.cwd,
              activeTurnId: tracker.current(threadId),
            } satisfies OpenedThread
          }),

        createThread: ({ cwd: folder, title: name }) =>
          Effect.sync(() => {
            const threadId = randomUUID()
            const cwd = existsSync(folder) ? folder : homedir()
            const title = name?.trim() || null
            threads.set(threadId, { cwd, saved: false, pendingTitle: title })
            history.set(threadId, [])
            return {
              threadId,
              title: title ?? UNTITLED_DOCUMENT,
              items: [],
              olderCursor: null,
              cwd,
              activeTurnId: null,
            } satisfies OpenedThread
          }),

        loadOlder: (threadId, cursor) =>
          Effect.gen(function* () {
            const end = Number(cursor)
            if (!Number.isInteger(end) || end <= 0) return { items: [], cursor: null }
            const items = history.get(threadId) ?? (yield* readHistory(threadId))
            return pageOf(items, end)
          }),

        messageId: () => randomUUID(),

        send: (threadId, turnId, input, settings, options) =>
          gate.send(threadId, turnId, options, startTurn(threadId, turnId, input, settings)),

        // A Stop that crosses the answer's natural end is not an error: there is nothing left to stop.
        interrupt: (threadId, turnId) => gate.interrupt(threadId, turnId, () => stopTurn(threadId, turnId)),

        respond: (_threadId, approvalId, reply) =>
          Effect.gen(function* () {
            const pending = approvals.get(approvalId)
            if (!pending) return yield* Effect.fail(rejected('respond', 'request_gone'))
            approvals.delete(approvalId)
            yield* Deferred.succeed(pending.decision, decisionOf(pending, reply))
          }),

        rename: (threadId, name) =>
          Effect.gen(function* () {
            const info = infoOf(threadId)
            // Before the first message there is no transcript to rename yet.
            if (!info.saved) {
              info.pendingTitle = name
              return
            }
            yield* request('renameSession', () => sdk.renameSession(threadId, name, dirOption(threadId)))
          }),

        releaseThread: (threadId) =>
          Effect.gen(function* () {
            history.delete(threadId)
            const live = lives.get(threadId)
            if (live && live.turn === null) yield* settle(live, null)
          }),
      }
      return session
    }),
  }
}
