/** @vitest-environment jsdom */

import { describe, expect, it, vi } from 'vitest'

import { RELOAD_AGAIN_MS, reloadOnceForChunkLoadError, reloadOnChunkLoadError } from './chunkReload'

/** A Storage with only what the guard uses. */
function memoryStorage(): Storage {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  } as Partial<Storage> as Storage
}

describe('reloadOnceForChunkLoadError', () => {
  it('reloads once, leaves failures to the boundary for five minutes, then may reload again', () => {
    const storage = memoryStorage()
    const reload = vi.fn()
    const start = 1_700_000_000_000
    expect(reloadOnceForChunkLoadError(() => storage, reload, start)).toBe(true)
    expect(reloadOnceForChunkLoadError(() => storage, reload, start + RELOAD_AGAIN_MS - 1)).toBe(false)
    expect(reload).toHaveBeenCalledOnce()
    expect(reloadOnceForChunkLoadError(() => storage, reload, start + RELOAD_AGAIN_MS)).toBe(true)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('never reloads without storage, which could not stop a loop', () => {
    const reload = vi.fn()
    const broken = () => {
      throw new Error('storage disabled')
    }
    expect(reloadOnceForChunkLoadError(broken, reload)).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })
})

describe('reloadOnChunkLoadError', () => {
  it('reloads on a failed chunk without cancelling the failure, so the import still rejects', () => {
    const onError = vi.fn()
    reloadOnChunkLoadError(onError)
    const event = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(event)
    expect(onError).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(false)
  })
})
