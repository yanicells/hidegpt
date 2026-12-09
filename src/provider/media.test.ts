import { describe, expect, it } from '@effect/vitest'
import * as ByteSize from 'effect/ByteSize'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as PlatformError from 'effect/PlatformError'

import { MAX_IMAGE_BYTES, readImage } from './media'

/** A file system holding one file per path, of `size` bytes (the bytes themselves are `data`). */
const files = (entries: Record<string, { readonly size: number; readonly data?: Uint8Array }>) =>
  FileSystem.makeNoop({
    stat: (path) => {
      const entry = entries[path]
      if (!entry)
        return Effect.fail(
          PlatformError.systemError({ _tag: 'NotFound', module: 'FileSystem', method: 'stat', pathOrDescriptor: path }),
        )
      return Effect.succeed({
        type: 'File',
        size: ByteSize.bytes(BigInt(entry.size)),
      } as FileSystem.File.Info)
    },
    readFile: (path) => Effect.succeed(entries[path]?.data ?? new Uint8Array()),
  })

describe('readImage', () => {
  it.effect('reads an allowed image with its type and name', () =>
    Effect.gen(function* () {
      const data = new Uint8Array([1, 2, 3])
      const image = yield* readImage(files({ '/tmp/Photo.JPG': { size: 3, data } }), '/tmp/Photo.JPG')
      expect(image).toEqual({ name: 'Photo.JPG', mime: 'image/jpeg', data })
    }),
  )

  it.effect('refuses a type outside the allow-list without touching the disk', () =>
    Effect.gen(function* () {
      const problem = yield* readImage(files({}), '/tmp/notes.pdf').pipe(Effect.flip)
      expect(problem).toBe('unsupported')
    }),
  )

  it.effect('refuses an image over the cap before reading it', () =>
    Effect.gen(function* () {
      const fs = files({ '/tmp/big.png': { size: MAX_IMAGE_BYTES + 1 } })
      expect(yield* readImage(fs, '/tmp/big.png').pipe(Effect.flip)).toBe('unsupported')
    }),
  )

  it.effect('reports a missing file as unreadable', () =>
    Effect.gen(function* () {
      expect(yield* readImage(files({}), '/tmp/gone.png').pipe(Effect.flip)).toBe('unreadable')
    }),
  )
})
