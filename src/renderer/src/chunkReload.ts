/*
 * Adapted from T3 Code (apps/web/src/lib/chunkReloadGuard.ts, and its `vite:preloadError`
 * listener in apps/web/src/main.tsx) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

// Visible in DevTools, so it carries no real name (stealth scan).
const RELOADED_AT_KEY = 'docs:chunk-reloaded-at'

/** After a reload, how long another failed chunk is left to its boundary instead of reloading again. */
export const RELOAD_AGAIN_MS = 5 * 60_000

/**
 * Reloads the window for a lazy chunk that failed to load (an update replaced
 * the app's files under a running window), at most once in `RELOAD_AGAIN_MS`.
 * Unlike T3 Code, a good start doesn't clear the guard: main reopens the same
 * document after a reload, so a chunk that still fails would reload again and
 * again. Within the window the chunk's boundary keeps the page without it;
 * after it, a later failure (another update) can reload again. Returns whether
 * it reloaded.
 */
export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
  now = Date.now(),
): boolean {
  try {
    const storage = getStorage()
    const last = Number(storage.getItem(RELOADED_AT_KEY))
    if (last && now - last < RELOAD_AGAIN_MS) return false
    storage.setItem(RELOADED_AT_KEY, String(now))
  } catch {
    // Without storage nothing stops a reload loop, so don't reload.
    return false
  }
  reload()
  return true
}

/**
 * Listens for Vite's failed-chunk event for the window's life; call once at startup.
 * The event is not cancelled, unlike T3 Code: a cancelled failure resolves the import
 * to `undefined`, which every loader would have to guard. Uncancelled, each loader sees
 * the rejection it already handles (a boundary, or a load tried again) while the window reloads.
 */
export function reloadOnChunkLoadError(onError: () => unknown = reloadOnceForChunkLoadError): void {
  window.addEventListener('vite:preloadError', () => void onError())
}
