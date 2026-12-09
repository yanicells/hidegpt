import { describe, expect, it, vi } from 'vitest'

import { reloadOnceForChunkLoadError } from './chunkReload'

/** A Storage with only what the guard uses. */
function memoryStorage(): Storage {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  } as Partial<Storage> as Storage
}

describe('reloadOnceForChunkLoadError', () => {
  it('reloads once per session, then leaves the failure to the boundary', () => {
    const storage = memoryStorage()
    const reload = vi.fn()
    expect(reloadOnceForChunkLoadError(() => storage, reload)).toBe(true)
    expect(reloadOnceForChunkLoadError(() => storage, reload)).toBe(false)
    expect(reload).toHaveBeenCalledOnce()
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
