/*
 * Adapted from T3 Code (apps/web/src/lib/chunkReloadGuard.ts, and its `vite:preloadError`
 * listener in apps/web/src/main.tsx) at commit 5c6f2f12.
 * Copyright (c) 2026 T3 Tools Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

// Visible in DevTools, so it carries no real name (stealth scan).
const RELOADED_KEY = 'docs:chunk-reloaded'

/**
 * Reloads the window for a lazy chunk that failed to load (an update replaced
 * the app's files under a running window), at most once per window session.
 * Unlike T3 Code, the flag is never cleared on a good start: main reopens the
 * same document after a reload, so a chunk that still fails would otherwise
 * reload again and again. After the one reload, the chunk's boundary keeps
 * the page without it instead. Returns whether it reloaded.
 */
export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
): boolean {
  try {
    const storage = getStorage()
    if (storage.getItem(RELOADED_KEY) === '1') return false
    storage.setItem(RELOADED_KEY, '1')
  } catch {
    // Without storage nothing stops a reload loop, so don't reload.
    return false
  }
  reload()
  return true
}

/** Listens for Vite's failed-chunk event for the window's life; call once at startup. */
export function reloadOnChunkLoadError(): void {
  window.addEventListener('vite:preloadError', (event) => {
    // Handled: the window is reloading, so the failed import isn't thrown to a boundary.
    if (reloadOnceForChunkLoadError()) event.preventDefault()
  })
}
