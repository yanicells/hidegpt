# Third-party notices

HideGPT includes code copied or adapted from, or assets bundled from, the
projects below. Each copied or adapted file carries a header naming its source.

## T3 Code

Adapted from T3 Code commits 8a14762c and 5c6f2f12; each item says which.

- Source: https://github.com/pingdotgg/t3code (commits 8a14762c and 5c6f2f12)
- What: `src/vendor/effect-codex-app-server/` (the Effect client, JSON-RPC
  protocol, replay harness, errors, stdio helpers, mock peer, and schema
  generator for `codex app-server`; commit 8a14762c), and patterns adapted throughout
  `src/provider/` and `src/main/` (provider adapters, session manager,
  process supervision, replay tests; commit 8a14762c). Smaller adaptations, each marked in
  place:
  - `src/vendor/effect-codex-app-server/*.test.ts` and `_internal/*.test.ts`:
    the package's own tests, plus the newer `_internal/stdio.ts` that keeps a
    launcher error ahead of an exit summary, from commit 5c6f2f12.
  - Local change, not in T3: `src/vendor/effect-codex-app-server/protocol.ts`
    ends the protocol on a defect in its reader or writer, as on a transport
    error, and answers a request handler's defect with an internal error
    (marked `HideGPT:`; tested in `protocol.defect.test.ts`).
  - Local change, not in T3: the schema generator emits only the methods in
    `scripts/allowlist.ts` and the schemas they reach, without `description`
    annotations (marked `HideGPT:`; tested in `scripts/allowlist.test.ts`).
  - Replay fixtures, from commit 5c6f2f12: `scripts/record-codex-replay.ts`
    and `src/codex/replay.ts` (the recording protocol logger), from
    `apps/server/scripts/record-codex-app-server-replay-fixture.ts`;
    `scripts/record-claude-replay.ts` and `src/claude/replay.ts` (recording
    and replaying Agent SDK calls), from
    `apps/server/scripts/record-claude-agent-sdk-replay-fixture.ts` and
    `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts`;
    and the scrubbing in `src/provider/replayFixture.ts`, from
    `apps/server/scripts/codexReplayRecordingRecords.ts`.
  - `src/codex/client.ts`: naming the client in `initialize` and setting
    `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` at spawn, from
    `codexAppServerEnvironment` and `buildCodexInitializeParams` in
    `apps/server/src/provider/CodexProvider.ts` (commit 5c6f2f12).
  - `src/provider/randomUuid.ts`: v4 UUIDs drawn from Effect's `Random`, from
    `packages/provider-core/src/server/randomUuid.ts` (commit 5c6f2f12).
  - `src/codex/mapping.ts`: turning Codex errors into Docs sentences and the
    usage-limit reset time (`codexErrorInfoCode`, `codexUsageLimitError` in
    `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`;
    `apps/server/src/provider/codexUsageLimits.ts`), MCP elicitation app names
    and replies, including the one-time choice picked on Allow
    (`apps/server/src/provider/CodexMcpElicitation.ts`),
    MCP tool titles (`apps/server/src/provider/CodexToolPresentation.ts`), and
    the managed sharing error codes (`apps/server/src/provider/CodexManagedErrors.ts`),
    from commit 5c6f2f12.
  - `src/codex/CodexAdapter.ts`: subagent threads linked to their parent, with
    their requests and Stop routed to the document that started them, a stopped
    document's end held until its subagents end, a turn's failure kept with
    that turn, and the notifications it opts out of in `initialize`
    (`optOutNotificationMethods`), from `CodexAdapterV2.ts` (commit 5c6f2f12).
  - `src/opencode/OpenCodeAdapter.ts`: message ids in OpenCode's format
    (`makeMessageIds`) and a set of busy sessions like `busySessionIds`, used
    here so a repeated busy status starts no new turn, both from
    `packages/provider-opencode/src/server/adapter.ts`; and reading the
    server's "listening" line (`parseServerUrl`, from
    `packages/provider-opencode/src/server/OpenCodeRuntime.ts`) (commit 8a14762c).
    Also finding a subagent request's document through the server
    (`resolveRoot` and `routeRequest`, from `resolveSessionOwner` and
    `routeRuntimeRequest`) and stopping subagent sessions on Stop
    (`abortDescendants`), from the same `adapter.ts` (commit 5c6f2f12).
  - `src/opencode/mapping.ts`: `readableProviderError`, from
    `packages/provider-opencode/src/server/providerErrorMessage.ts` (commit 8a14762c).
  - `src/claude/ClaudeAdapter.ts`: the streaming-input query per document, the
    capabilities probe that sends no prompt, and approvals as one Deferred per
    request, from `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`
    and `apps/server/src/provider/ClaudeProvider.ts` (commit 8a14762c).
  - `src/claude/ClaudeAdapter.ts` (commit 5c6f2f12): permission replies tied to
    their tool call (`decisionOf`, from `permissionResultFromDecision`), stopping
    a stopped turn's background tasks with `stopTask`, closing the query after
    the interrupt of a Stop sent before Claude Code began answering, adopting a
    turn Claude Code starts on its own (a background task waking it), refusing
    a picture type Claude can't read before sending
    (`SUPPORTED_CLAUDE_IMAGE_MIME_TYPES`), and naming a new session through the
    query's title, from
    `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`.
  - `src/claude/mapping.ts`: `isSignedIn`, from the same two files (commit
    8a14762c); `resultOutcome` and `isForeignResult` (commit 5c6f2f12), from
    `terminalStatusFromResult`, `terminalResultError`,
    `isClaudeResultForOtherTurn` and `isClaudeEmptyTaskNotificationSuccess`, and
    the retry, compaction and usage-limit notices in `readMessage`, from its
    `api_retry`, `compact_boundary` and `rate_limit_event` handling, in
    `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`.
  - Tool kinds and failure classes (commit 5c6f2f12): `toolKind` in
    `src/claude/mapping.ts` (`CLAUDE_KNOWN_TOOL_CLASSIFICATIONS`) and the
    `<synthetic>` notice and `[ede_diagnostic]` handling in `resultOutcome`, from
    `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`; `toolKind`
    and `readOutput` in `src/opencode/mapping.ts`, from
    `packages/provider-opencode/src/server/toolItems.ts`, and its permission
    card titles, from `openCodePermissionRequestKind` in
    `packages/provider-opencode/src/server/adapter.ts`.
  - `src/main/index.ts`: booting through a small entry that turns on Node's
    compile cache before the app loads, from `apps/desktop/src/boot.ts` and
    `apps/desktop/src/compileCache.ts` (commit 8a14762c); and the About panel
    options, from `apps/desktop/src/app/DesktopAppIdentity.ts` (commit 5c6f2f12).
  - `src/main/app.ts`: quitting after shutdown (cancel the first
    `before-quit`, close every scope, then quit; exit if shutdown stalls; open
    no window on activation meanwhile), from
    `apps/desktop/src/app/DesktopLifecycle.ts` (commit 8a14762c).
  - `src/main/lifecycle.ts`: the fatal path (log, one error box, then quit),
    from `handleFatalStartupError` in `apps/desktop/src/app/DesktopApp.ts`, and
    logging a stalled shutdown before exiting without it, from
    `exitIfShutdownStalled` in `apps/desktop/src/app/DesktopLifecycle.ts`
    (commit 5c6f2f12).
  - `src/provider/ProcessSupervisor.ts` and `src/provider/ProcessLedger.ts`:
    Claude Code spawned in its own process group with stderr drained
    (`spawnClaudeProcessGroup`) and pid plus start time from `ps`
    (`parseClaudeProcessTable`), and recording a CLI's process tree to stop
    only what is still the same process, after the CLI exits too
    (`trackDescendants` and its `stop`, `claudeDescendants`), from
    `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`; the
    atomic ledger write (`packages/shared/src/atomicWrite.ts`), the hard
    `ps` timeout (`apps/server/src/processRunner.ts`), and one app per
    profile in `src/main/app.ts` (`apps/desktop/src/app/DesktopClerk.ts`), at
    commit 5c6f2f12.
  - `src/main/window.ts` and `window.test.ts` (commit 5c6f2f12): bounded
    reloads after a renderer crash, from `apps/desktop/src/window/DesktopWindow.ts`;
    the static page shown once reloads run out, from
    `apps/desktop/src/app/DesktopStartupRecovery.ts`;
    the CSP response header and serving local files only under allowed roots,
    from `apps/desktop/src/electron/ElectronProtocol.ts`; deny-by-default
    permission handlers, from `apps/desktop/src/preview/BrowserSession.ts`; and
    the test shape of `ElectronProtocol.test.ts` and `ElectronShell.test.ts`.
  - `src/main/menu.ts` and `menu.test.ts` (commit 5c6f2f12): the View menu's
    hidden zoom items, from `apps/desktop/src/window/DesktopApplicationMenu.ts`;
    walking the menu template for roles and accelerators, from
    `apps/desktop/src/window/DesktopApplicationMenu.test.ts`.
  - `src/renderer/src/components/layout/RenderErrorBoundary.tsx` (commit
    5c6f2f12): from `apps/web/src/components/RenderErrorBoundary.tsx`.
  - `src/renderer/src/fontMenu.ts` (commit 5c6f2f12): bundled faces added
    through `.woff2?url` imports, `new FontFace` and `document.fonts.add`, from
    `apps/web/src/terminal/ghostty/surface.ts`.
  - `src/main/ProviderSessionManager.ts` and `src/opencode/OpenCodeAdapter.ts`:
    handling a defect in a long-lived fiber with `Effect.catchCause` and
    re-interrupting on interruption, from
    `packages/provider-opencode/src/server/adapter.ts` (commit 8a14762c).
  - `src/main/session/TurnController.ts` (commit 5c6f2f12): commands that name
    their document and act there or refuse, a stop whose result is checked,
    and the unresponsive-stop case, from
    `apps/server/src/orchestration-v2/ProviderTurnControlService.ts`,
    `ProviderTurnStartService.ts` and `RuntimeRequestService.ts`.
  - `src/renderer/src/session-bridge.ts` and `components/document/Approval.tsx`:
    failed commands kept as a local error and replies tracked while they are
    on their way, from `apps/web/src/components/chat/usePendingThreadRequests.ts`
    and `ComposerPendingApprovalActions.tsx` (commit 8a14762c).
  - `src/renderer/src/components/document/Approval.tsx`: suggestion cards
    worded by a fixed table per request kind rather than the request's own
    text, from `apps/web/src/components/chat/TimelinePendingApprovalRow.tsx`
    (commit 5c6f2f12).
  - `src/renderer/src/components/document/ToolMenuPanels.tsx`: the align palette's
    radio group and radio items, from `MenuRadioGroup` and `MenuRadioItem` in
    `apps/web/src/components/ui/menu.tsx` (commit 5c6f2f12).
  - `src/renderer/src/components/layout/Banners.tsx`: one lane of notices and
    a dismissal that clears the error, from
    `apps/web/src/components/chat/ChatBannerLane.tsx` and `ThreadErrorBanner.tsx`
    (commit 5c6f2f12).
  - `src/renderer/src/session-bridge.ts`: selector subscriptions that skip
    streamed text, after `packages/client-runtime/src/state/threadDetail.ts`
    (commit 8a14762c).
  - `src/renderer/src/session-bridge.ts`: the row list that holds while text
    streams and a subscription per block (`useBlockRows`, `useBlock`), after the
    timeline items and per-message text atoms in
    `packages/client-runtime/src/state/threadDetail.ts`; and
    `src/renderer/src/test/renderCounter.ts`, from `apps/web/test/renderCounter.ts`
    (commit 5c6f2f12).
  - `src/shared/channels.ts`, the IPC tables in `src/shared/contracts.ts`,
    `src/main/ipc.ts` (with its test), the sender guard in `src/main/app.ts`
    and `src/preload/index.ts`: channel names, typed invoke and sync channels
    with result encoding and the trusted-sender check, and the preload bridge, from
    `apps/desktop/src/ipc/channels.ts`, `apps/desktop/src/ipc/DesktopIpc.ts`,
    `packages/contracts/src/ipc.ts` and `apps/desktop/src/preload.ts` (commit
    5c6f2f12).
  - `src/shared/snapshot-patch.ts`: `applyPatchOnce`, skipping patches a read
    already includes by sequence number, from
    `apps/web/src/components/guest/guestStream.logic.ts` (commit 5c6f2f12).
  - `src/renderer/src/components/ui/markdownRenderer.ts` and
    `markdownStreamBlocks.ts`, with their tests: the cached Markdown renderer and
    the streaming block splitter, from `apps/web/src/components/chat/` (commit
    8a14762c).
  - `markdownStreamBlocks.ts` (commit 5c6f2f12): resuming a streamed text from its
    previous result, and falling back on CR and BOM, from
    `apps/web/src/markdown-incremental.ts`.
  - `src/renderer/src/components/document/useFollowBottom.ts`: letting go of the
    bottom on upward input (wheel, up keys, a scrollbar press) unless a nested
    box scrolls, and on any other upward scroll (the upward-scroll detector),
    from `apps/web/src/components/chat/timelineViewport.ts` and
    `timelineScrollTarget.ts` (commit 8a14762c); following on while a chunk
    carries the end out of view, and the reduced-motion scroll, from
    `timelineViewport.ts` and `useTimelineFollow.ts` (commit 5c6f2f12).
  - `scripts/bench/probe.cjs`: counting React commits and component renders
    through a stand-in DevTools hook (`installReactCounter`), from
    `apps/web/test/renderCounter.ts` at commit 5c6f2f12.
  - `src/renderer/src/shortcuts.ts` (commit 5c6f2f12): matching a shortcut
    by exact modifiers, with Mod as Cmd on macOS and Ctrl elsewhere, and by
    physical key code as a fallback, from `matchesKeybindingShortcut` in
    `packages/shared/src/keybindingMatching.ts`.
  - `src/renderer/src/components/document/DocContextMenu.tsx` and
    `DocContextPopup.tsx` (commit 5c6f2f12): reading the right-clicked target
    (selection, editable field) and enabling only the rows that apply, from
    the context-menu handler in `apps/desktop/src/window/DesktopWindow.ts` and
    `apps/web/src/contextMenuFallback.ts`; giving focus back to the element
    focused before the menu, only while focus is still in it, from
    `showContextMenuFallback` in `contextMenuFallback.ts`.
  - `src/renderer/src/chunkReload.ts` (commit 5c6f2f12): reloading the
    window when a lazy chunk fails to load, at most once every five minutes,
    guarded by a `sessionStorage` timestamp, from `apps/web/src/lib/chunkReloadGuard.ts` and its
    `vite:preloadError` listener in `apps/web/src/main.tsx`.
  - `src/renderer/src/components/ui/`: these Base UI wrappers, adapted from
    `apps/web/src/components/ui/` at commit 8a14762c (each keeps a header
    pointing to its source):

    | HideGPT file             | Adapted from             |
    | ------------------------ | ------------------------ |
    | `closing-positioner.tsx` | `closing-positioner.tsx` |
    | `menu.tsx`               | `menu.tsx`               |
    | `popover.tsx`            | `popover.tsx`            |
    | `dialog.tsx`             | `dialog.tsx`             |
    | `tooltip.tsx`            | `tooltip.tsx`            |

  - Tooling, adapted from T3 Code's repository root (commit 5c6f2f12):
    `.oxlintrc.json` from the `lint` block of `vite.config.ts`; `knip.jsonc`
    from `knip.jsonc`; `tsconfig.effect.json` (trimmed) and
    `tsconfig.effect-strict.json` (whole) from `tsconfig.effect.json`, run
    with `effect-tsgo tsrs` as in `apps/server/package.json`; `.github/workflows/ci.yml` from
    `.github/workflows/ci.yml`; `lint-staged.config.js` with
    `.githooks/pre-commit` from the `staged` block of `vite.config.ts` and
    `.vite-hooks/pre-commit`; and `.vscode/settings.json`,
    `.vscode/extensions.json` and the `.vscode/tsdk/tsgo` language-server shim
    from `.vscode/`.
  - `tools/oxlint-plugin-hidegpt/` (commit 5c6f2f12): a JS plugin for
    oxlint with the plugin and rule shape of `oxlint-plugin-t3code/index.ts`
    and `rules/no-global-process-runtime.ts`, and
    `rules/require-suppression-reason.ts` with its tests, adapted; the "Background work" and
    "Callback bridges" conventions in `docs/architecture.md` follow
    `docs/internals/effect-services.md`.
  - `src/main/logging/` (commit 5c6f2f12): the rotating file sink, from
    `packages/shared/src/logging.ts` (`makeAsyncRotatingFileSink`); the main
    NDJSON logger, after `apps/server/src/serverLogger.ts` and
    `observability/Observability.ts`; the provider event log with its batching
    writer, schema-encoded lines and skipped text deltas, after
    `apps/server/src/provider/EventNdjsonLogger.ts`, and its replay through the
    reducer (`src/main/session/replay.ts`), after
    `apps/server/src/orchestration-v2/testkit/ProjectionReplay.ts`; and logging only defects,
    from `apps/server/src/observability/DefectReporter.ts`, now in
    `src/provider/DefectReport.ts`; and redacting logged causes
    (`src/main/logging/redact.ts`), from `redactCauseCredentials` in
    `packages/shared/src/observability.ts` and its use in
    `apps/server/src/serverLogger.ts`, extended to the home folder, the
    account name, emails, a 2 KB cap, and more credential shapes, whose
    patterns live in `src/shared/redact.ts` and are shared with the replay
    scrubbing.
  - `scripts/dist.ts`, `scripts/builder-config.ts` and
    `scripts/verify-preload-bundle.ts`: the electron-builder config built in
    code, signing only when asked and dropping empty signing variables, and the
    sandboxed preload check, from `scripts/build-desktop-artifact.ts` and
    `apps/desktop/scripts/verify-preload-bundle.mjs` (commit 5c6f2f12).
  - The canonical turn contract (commit 5c6f2f12): `src/provider/events.ts`,
    the terminal event and typed items after
    `packages/provider-core/src/server/ProviderAdapter.ts` and the failure
    classes of `packages/contracts/src/orchestrationV2.ts`;
    `src/provider/failure.ts`, redaction and bounding from
    `packages/provider-core/src/server/failure.ts`; the typed refusal reasons
    (`Rejection` in `src/provider/errors.ts`) and the curated page sentence for
    every error (`presentError` in `src/main/session/present.ts`), never the
    provider's own text, from that file's `ProviderAdapterFailureReason` and
    `curatedCauseMessages`; Codex's writer-conflict check (`isWriterConflict` in
    `src/codex/mapping.ts`) from `isCodexActiveWriterError` in
    `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`; and
    `src/provider/turnTracker.ts`, the pending-turn registration (`pendingRootTurns`,
    `registerRootTurn`) from
    `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`, and stopping a
    native turn that starts after its send was given up, from
    `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`;
    `src/provider/turnGate.ts`, pairing a Stop with its send by turn id and ending
    a send that a Stop caught before its provider start, from
    `ProviderTurnStartService.ts` (`shouldStartProviderTurn`) and
    `RunExecutionService.ts`.
  - `src/main/loginShellPath.ts`: reading PATH from the login shell between
    markers (`-ilc`, a detached probe with a timeout, clearing a DEBUG trap),
    trying the shell candidates in order, merging it ahead of the inherited
    PATH, and not blocking launch on it, from `packages/shared/src/shell.ts`,
    `apps/server/src/os-jank.ts` and
    `apps/desktop/src/shell/DesktopShellEnvironment.ts` (commit 5c6f2f12).
    Caching that PATH in `userData` keyed by `$SHELL` and `ZDOTDIR`, written
    through a temp file and a rename, refreshing it in the background, and
    replacing the cache only on an answer from the person's own shell
    (`fromUserShell`), from the same `DesktopShellEnvironment.ts` (commit 5c6f2f12).
  - `src/provider/helperBinary.ts`: finding a command on PATH (an explicit path
    taken as is, entries unquoted and de-duplicated, a regular file with the
    execute bit), from `packages/shared/src/shell.ts`
    `resolveCommandPathForPlatform` and `canExecuteFile` (commit 5c6f2f12).
  - `src/provider/contract.testkit.ts`: the adapter contract suite, with one
    test per scenario per adapter (`itRunsReplayFixtures`), the scenario names, and
    the hold-and-release start gate, from
    `apps/server/src/orchestration-v2/testkit/ProviderReplayFixtures.ts` and its
    `fixtures/` and `packages/provider-testing/src/replayGate.ts`; its traps
    come from `docs/orchestration-v2/testing-strategy.md` and
    `docs/internals/adding-a-provider.md` (commit 5c6f2f12).
  - `src/provider/contract.checks.ts`: the suite's stream checker and known-gap
    guard, split out of `contract.testkit.ts` (same sources, commit 5c6f2f12).
- License: MIT

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Material Symbols (Apache-2.0)

https://github.com/google/material-design-icons

`src/renderer/src/components/ui/symbols.ts` holds outlines that
`scripts/material-symbols.py` extracts from the Material Symbols Outlined font.
The full license text is in `src/renderer/src/components/ui/symbols.LICENSE.txt`.

## Fonts (SIL Open Font License 1.1)

Google Sans Flex (`@fontsource-variable/google-sans-flex`) and Roboto
(`@fontsource/roboto`) are installed as npm packages and bundled at build time.
So are the unmodified faces the font menu previews (`src/renderer/src/fontMenu.ts`):
Amatic SC, Caladea, Carlito, Caveat, Comfortaa, EB Garamond, Lexend, Lobster,
Lora, Merriweather, Montserrat, Nunito, Open Sans, Oswald, Pacifico, Playfair
Display, Roboto Mono and Spectral. Each package ships its license as `LICENSE`.
