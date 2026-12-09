// The image allow-list and size cap follow T3 Code (https://github.com/pingdotgg/t3code),
// packages/provider-opencode/src/server/OpenCodeRuntime.ts (attachment parts) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
import { basename, extname } from 'node:path'

import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'

/**
 * What adapters share about attachments and request ids, so each provider reads an
 * image the same way and names its cards the same way. Claude still keeps its own
 * copy until it moves here (ARCH-4b, or ARCH-7).
 */

/** The image types a message may attach, by file extension. */
export const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
} as const
export type ImageType = (typeof IMAGE_TYPES)[keyof typeof IMAGE_TYPES]

/** The largest image a message may attach (T3 Code's cap). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** The image type of a path, or null when it is not one a message may attach. */
export function imageType(path: string): ImageType | null {
  const extension = extname(path).toLowerCase()
  return Object.hasOwn(IMAGE_TYPES, extension) ? IMAGE_TYPES[extension as keyof typeof IMAGE_TYPES] : null
}

/** An attached image, read and ready to send. */
export type Image = { readonly name: string; readonly mime: ImageType; readonly data: Uint8Array }

/**
 * Why an attachment can't be sent: a type or size the provider won't take
 * (`unsupported`), or a file that can't be read (`unreadable`).
 */
export type ImageProblem = 'unsupported' | 'unreadable'

/**
 * Reads an attached image off disk without blocking the main thread, refusing an
 * unknown type or a file over `MAX_IMAGE_BYTES` before reading it.
 */
export const readImage = (fs: FileSystem.FileSystem, path: string): Effect.Effect<Image, ImageProblem> =>
  Effect.gen(function* () {
    const mime = imageType(path)
    if (mime === null) return yield* Effect.fail('unsupported' as const)
    const info = yield* fs.stat(path).pipe(Effect.mapError(() => 'unreadable' as const))
    if (info.type !== 'File') return yield* Effect.fail('unreadable' as const)
    if (Number(info.size) > MAX_IMAGE_BYTES) return yield* Effect.fail('unsupported' as const)
    const data = yield* fs.readFile(path).pipe(Effect.mapError(() => 'unreadable' as const))
    return { name: basename(path), mime, data }
  })

/** The block id of a provider's request (a permission, a question), so a reply finds it. */
export const permissionBlockId = (requestId: string) => `approval-${requestId}`

/** The id of a request's `index`th question, as the card's answers are keyed. */
export const questionId = (index: number) => `q${index}`
