import { CAPABILITIES, HOME, NO_BLOCKS } from '../../shared/model'
import { accountAddress } from '../../shared/labels'
import type { AccountSummary, DocSummary, ProviderId, Route, Skill, Snapshot } from '../../shared/model'
import type { FailureReport } from '../../provider/DefectReport'
import type { Item, ThreadEvent, TurnId } from '../../provider/events'
import { EMPTY_CATALOG, type Catalog, type OpenedThread, type TurnSettings } from '../../provider/ProviderAdapter'
import { appendDelta, clearRetrying, expireRequests, isOpenRequest, openRequests, upsertItem } from './items'
import { splitReport } from '../../shared/report'
import { presentFailure, presentItems, presentReport, presentTitle } from './present'

/**
 * The session manager's state as plain immutable data, plus the pure
 * functions that change it. The Effect service in `ProviderSessionManager`
 * owns one `SubscriptionRef<State>` and only ever calls these, so every rule
 * about what the window shows is testable without a runtime.
 *
 * A document stores typed items and its open turn; `toSnapshot` presents the
 * items as blocks (`./present`). Turn events carry the turn's app id, so a
 * terminal for any turn but the open one changes nothing.
 */

/** `starting`: sent, not yet confirmed by the provider. `stopping`: Stop was pressed; the turn has not ended. */
export type TurnPhase = 'starting' | 'running' | 'stopping'
export type OpenTurn = { readonly id: TurnId; readonly phase: TurnPhase }

/** One document kept in memory: open, or recently open and still streaming or waiting. */
export type ThreadRuntime = {
  readonly provider: ProviderId
  readonly threadId: string
  readonly title: string
  readonly items: ReadonlyArray<Item>
  /** The turn in progress, or null when the document is idle. */
  readonly turn: OpenTurn | null
  readonly olderCursor: string | null
  readonly loadingOlder: boolean
  readonly cwd: string
  readonly touchedAt: number
  /** A background turn's failure, shown when the document is opened. */
  readonly error: string | null
  /** The provider lost this thread's server state (crash); reopening reloads it. */
  readonly stale: boolean
  /**
   * The turn a stop deadline ended here while the provider may still run it, until the next turn
   * starts. Its late `turn.started` must not reopen it, its late output must not reach the page,
   * and its send failing later keeps its question.
   */
  readonly settledTurnId?: TurnId
}

/** Everything Home and the toolbar show for one provider. */
export type Library = {
  readonly id: ProviderId
  readonly status: Snapshot['status']
  readonly error: string | null
  /**
   * Why connecting failed, while `status` is 'error'. A command that waits on the library reads
   * this, never `error`, which an adapter's notice can also set.
   */
  readonly connectFailure: FailureReport | null
  readonly loginUrl: string | null
  readonly catalog: Catalog
  readonly docs: ReadonlyArray<DocSummary>
  readonly skills: ReadonlyArray<Skill>
  readonly skillsCwd: string | null
  readonly settings: TurnSettings
  readonly search: string
  readonly cwd: string
  readonly route: Route
  readonly opening: string | null
}

export type State = {
  readonly active: ProviderId
  readonly libraries: Readonly<Record<ProviderId, Library>>
  readonly runtimes: ReadonlyMap<string, ThreadRuntime>
}

export const keyOf = (provider: ProviderId, threadId: string) => `${provider}:${threadId}`

const NO_SETTINGS: TurnSettings = { model: null, effort: null, serviceTier: null, mode: null }

const library = (id: ProviderId, cwd: string): Library => ({
  id,
  status: 'connecting',
  error: null,
  connectFailure: null,
  loginUrl: null,
  catalog: EMPTY_CATALOG,
  docs: [],
  skills: [],
  skillsCwd: null,
  settings: NO_SETTINGS,
  search: '',
  cwd,
  route: HOME,
  opening: null,
})

export const initialState = (active: ProviderId, defaultCwd: (id: ProviderId) => string): State => ({
  active,
  libraries: {
    codex: library('codex', defaultCwd('codex')),
    opencode: library('opencode', defaultCwd('opencode')),
    claude: library('claude', defaultCwd('claude')),
  },
  runtimes: new Map(),
})

export function displayedRuntime(state: State, provider: ProviderId = state.active): ThreadRuntime | undefined {
  const route = state.libraries[provider].route
  return route.kind === 'doc' ? state.runtimes.get(keyOf(provider, route.threadId)) : undefined
}

/**
 * The document its own library shows. Each library keeps its route while
 * another one is active, so a switch back lands on that document again: it
 * must not be released, and its errors belong on that library's banner.
 */
export function isDisplayed(state: State, runtime: ThreadRuntime): boolean {
  const route = state.libraries[runtime.provider].route
  return route.kind === 'doc' && route.threadId === runtime.threadId
}

/** Libraries with no account of their own. Claude reports one after it loads, so it never borrows. */
const HAS_NO_ACCOUNT: ReadonlySet<ProviderId> = new Set(['opencode'])

/**
 * A library that reports no account (OpenCode) shows the first library account
 * that has a real address, the way one Google session covers every Docs tab.
 * Returns that library's own object, so the reference stays stable across patches.
 */
function borrowedAccount(state: State): AccountSummary | null {
  for (const library of Object.values(state.libraries)) {
    if (accountAddress(library.catalog.account)) return library.catalog.account
  }
  return null
}

/** What the window draws. Unchanged parts keep their references, so patches stay small. */
export function toSnapshot(state: State): Snapshot {
  const lib = state.libraries[state.active]
  const runtime = displayedRuntime(state)
  return {
    provider: lib.id,
    capabilities: CAPABILITIES[lib.id],
    status: lib.status,
    error: lib.error,
    account: lib.catalog.account ?? (HAS_NO_ACCOUNT.has(lib.id) ? borrowedAccount(state) : null),
    requiresAuth: lib.catalog.requiresAuth,
    loginUrl: lib.loginUrl,
    models: lib.catalog.models,
    model: lib.settings.model,
    effort: lib.settings.effort,
    serviceTier: lib.settings.serviceTier,
    collaborationModes: lib.catalog.modes,
    collaborationMode: lib.settings.mode,
    projects: lib.catalog.projects,
    threads: lib.docs,
    cwd: runtime?.cwd ?? lib.cwd,
    search: lib.search,
    mcpServers: lib.catalog.tools,
    skills: lib.skills,
    route: lib.route,
    title: runtime ? presentTitle(runtime.title) : 'Docs',
    blocks: runtime ? presentItems(runtime.items) : NO_BLOCKS,
    streaming: Boolean(runtime?.turn),
    stopping: runtime?.turn?.phase === 'stopping',
    hasOlder: Boolean(runtime?.olderCursor),
    loadingOlder: runtime?.loadingOlder ?? false,
    openingThreadId: lib.opening,
  }
}

export const updateLibrary = (state: State, id: ProviderId, update: (lib: Library) => Library): State => ({
  ...state,
  libraries: { ...state.libraries, [id]: update(state.libraries[id]) },
})

export function updateRuntime(state: State, key: string, update: (runtime: ThreadRuntime) => ThreadRuntime): State {
  const runtime = state.runtimes.get(key)
  if (!runtime) return state
  const runtimes = new Map(state.runtimes)
  runtimes.set(key, update(runtime))
  return { ...state, runtimes }
}

export function removeRuntime(state: State, key: string): State {
  if (!state.runtimes.has(key)) return state
  const runtimes = new Map(state.runtimes)
  runtimes.delete(key)
  return { ...state, runtimes }
}

/**
 * True when the reducer ignores the event: a turn event for a turn other than the open one, or
 * output from a turn the stop deadline settled. With no turn open, a delta (which names no turn)
 * can only be that turn's.
 */
export function isStaleTurnEvent(runtime: ThreadRuntime, event: ThreadEvent): boolean {
  if (runtime.turn === null && runtime.settledTurnId !== undefined) {
    if (event.type === 'item.delta') return true
    if (event.type === 'item.upserted' && event.turnId === runtime.settledTurnId) return true
  }
  if (event.type === 'turn.started') {
    return runtime.turn === null ? runtime.settledTurnId === event.turnId : runtime.turn.id !== event.turnId
  }
  if (event.type === 'turn.ended') return runtime.turn?.id !== event.turnId
  return false
}

/** The turn after the provider confirms `turnId` started: a stop already pressed stays pressed. */
const startedTurn = (turn: OpenTurn | null, turnId: TurnId): OpenTurn | null => {
  if (!turn) return { id: turnId, phase: 'running' }
  if (turn.id !== turnId) return turn
  return turn.phase === 'starting' ? { ...turn, phase: 'running' } : turn
}

/**
 * What a command waiting on this library says: the connect failure's sentence and the id it
 * was logged under, while the library is in error. Never `error`, which an adapter's notice
 * can set; without a connect failure the command reads as "still connecting".
 */
export function notReadyDetail(lib: Library): { readonly detail: string | null; readonly reportId?: string } {
  const failure = lib.status === 'error' ? lib.connectFailure : null
  if (!failure) return { detail: null }
  const { sentence } = splitReport(presentReport(failure, 'connect'))
  return failure.reportId ? { detail: sentence, reportId: failure.reportId } : { detail: sentence }
}

/** Folds one provider event into the thread it names. Threads with no runtime are ignored here. */
export function applyThreadEvent(state: State, provider: ProviderId, event: ThreadEvent, now: number): State {
  const key = keyOf(provider, event.threadId)
  const runtime = state.runtimes.get(key)
  if (!runtime || isStaleTurnEvent(runtime, event)) return state
  const touched = { ...runtime, touchedAt: now }
  switch (event.type) {
    case 'turn.started':
      return updateRuntime(state, key, () => ({
        ...touched,
        turn: startedTurn(runtime.turn, event.turnId),
        settledTurnId: undefined,
      }))
    case 'turn.ended': {
      const error = event.failure ? presentFailure(event.failure) : null
      const shown = isDisplayed(state, runtime)
      const next = updateRuntime(state, key, () => ({
        ...touched,
        turn: null,
        items: expireRequests(clearRetrying(runtime.items)),
        error: error && !shown ? error : touched.error,
      }))
      return error && shown ? updateLibrary(next, provider, (lib) => ({ ...lib, error })) : next
    }
    case 'item.upserted':
      return updateRuntime(state, key, () => ({
        ...touched,
        items: upsertItem(
          event.item.kind === 'notice' ? runtime.items : clearRetrying(runtime.items),
          event.item,
          event.replaces,
        ),
      }))
    case 'item.delta':
      return updateRuntime(state, key, () => ({
        ...touched,
        items: appendDelta(clearRetrying(runtime.items), event.itemId, event.delta, event.create),
      }))
    case 'thread.reset': {
      const ids = new Set(event.items.map((item) => item.id))
      const items = [...event.items, ...openRequests(runtime.items).filter((item) => !ids.has(item.id))]
      const turn =
        event.activeTurnId === null
          ? null
          : runtime.turn?.id === event.activeTurnId
            ? runtime.turn
            : { id: event.activeTurnId, phase: 'running' as const }
      return updateRuntime(state, key, () => ({ ...touched, items, turn }))
    }
    case 'thread.renamed': {
      const next = updateRuntime(state, key, () => ({ ...touched, title: event.title }))
      return renameDoc(next, provider, event.threadId, event.title)
    }
    case 'thread.closed': {
      const next = removeRuntime(state, key)
      const route = next.libraries[provider].route
      return route.kind === 'doc' && route.threadId === event.threadId
        ? updateLibrary(next, provider, (lib) => ({
            ...lib,
            route: HOME,
            error: 'This document is no longer available.',
          }))
        : next
    }
  }
}

export const renameDoc = (state: State, provider: ProviderId, threadId: string, name: string): State =>
  updateLibrary(state, provider, (lib) => ({
    ...lib,
    docs: lib.docs.map((doc) => (doc.id === threadId ? { ...doc, name } : doc)),
  }))

/** Stores an opened (or reloaded) thread. Requests still waiting survive a reload. */
export function adopt(state: State, provider: ProviderId, opened: OpenedThread, now: number): State {
  const key = keyOf(provider, opened.threadId)
  const previous = state.runtimes.get(key)
  const ids = new Set(opened.items.map((item) => item.id))
  const runtimes = new Map(state.runtimes)
  const active = opened.activeTurnId
  runtimes.set(key, {
    provider,
    threadId: opened.threadId,
    title: opened.title,
    items: previous
      ? [...opened.items, ...openRequests(previous.items).filter((item) => !ids.has(item.id))]
      : opened.items,
    turn: active === null ? null : previous?.turn?.id === active ? previous.turn : { id: active, phase: 'running' },
    olderCursor: opened.olderCursor,
    loadingOlder: false,
    cwd: opened.cwd,
    touchedAt: now,
    error: null,
    stale: false,
  })
  return { ...state, runtimes }
}

/** Shows a stored thread: route, no spinner, its pending background error on the banner. */
export function showThread(state: State, provider: ProviderId, threadId: string): State {
  const key = keyOf(provider, threadId)
  const runtime = state.runtimes.get(key)
  const shown = updateLibrary(state, provider, (lib) => ({
    ...lib,
    route: { kind: 'doc', threadId },
    opening: null,
    error: runtime?.error ?? null,
  }))
  return runtime?.error ? updateRuntime(shown, key, (item) => ({ ...item, error: null })) : shown
}

/** The toolbar adopts what the thread last ran with. */
export function adoptSettings(settings: TurnSettings, from: OpenedThread['settings']): TurnSettings {
  if (!from) return settings
  return {
    model: from.model || settings.model,
    effort: from.effort ?? settings.effort,
    serviceTier: from.serviceTier !== undefined ? from.serviceTier : settings.serviceTier,
    mode: from.mode || settings.mode,
  }
}

/** Fills unset settings from the catalog's defaults and drops a mode the provider no longer offers. */
export function applyDefaults(lib: Library): Library {
  const { models, modes, defaultMode } = lib.catalog
  const model = lib.settings.model ?? (models.find((item) => item.isDefault) ?? models[0])?.id ?? null
  const effort = lib.settings.effort ?? models.find((item) => item.id === model)?.defaultEffort ?? null
  const keepMode = lib.settings.mode && (!modes.length || modes.some((mode) => mode.id === lib.settings.mode))
  const mode = keepMode ? lib.settings.mode : (defaultMode ?? modes[0]?.id ?? null)
  return { ...lib, settings: { ...lib.settings, model, effort, mode } }
}

/** A new model keeps the effort when it supports it, and starts on the thread's default speed. */
export function withModel(lib: Library, model: string): Library {
  const entry = lib.catalog.models.find((item) => item.id === model)
  if (lib.catalog.models.length && !entry) return lib
  const effort =
    entry && lib.settings.effort && entry.efforts.includes(lib.settings.effort)
      ? lib.settings.effort
      : (entry?.defaultEffort ?? lib.settings.effort)
  return { ...lib, settings: { ...lib.settings, model, effort, serviceTier: null } }
}

/**
 * The provider process died: every running turn on it ends, requests can no
 * longer be answered, the shown document reloads on reconnect, and other
 * documents are dropped (they reopen from the provider).
 */
export function connectionLost(state: State, provider: ProviderId, message: string): State {
  const runtimes = new Map(state.runtimes)
  for (const [key, runtime] of state.runtimes) {
    if (runtime.provider !== provider) continue
    if (isDisplayed(state, runtime)) {
      runtimes.set(key, { ...runtime, turn: null, stale: true, items: expireRequests(runtime.items) })
    } else {
      runtimes.delete(key)
    }
  }
  return updateLibrary({ ...state, runtimes }, provider, (lib) => ({
    ...lib,
    status: 'connecting',
    error: message,
    opening: null,
  }))
}

const hasOpenRequest = (runtime: ThreadRuntime) => runtime.items.some(isOpenRequest)

/** Off-screen, settled runtimes to release: idle past `idleMs`, or the oldest beyond `maxIdle`. */
export function idleRuntimes(state: State, now: number, idleMs: number, maxIdle: number): ReadonlyArray<ThreadRuntime> {
  const idle = [...state.runtimes.values()]
    .filter((runtime) => !isDisplayed(state, runtime) && runtime.turn === null && !hasOpenRequest(runtime))
    .sort((a, b) => a.touchedAt - b.touchedAt)
  const excess = Math.max(0, idle.length - maxIdle)
  return idle.filter((runtime, index) => index < excess || now - runtime.touchedAt >= idleMs)
}
