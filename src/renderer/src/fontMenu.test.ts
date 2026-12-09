import { afterEach, describe, expect, it, vi } from 'vitest'

import { fontRows, fontStack } from './components/document/toolbarMenus'
import { addFontMenuFaces } from './fontMenu'

/** Faces the menu can draw without fontMenu.ts: Roboto ships in fonts.ts, the rest come with macOS. */
const ELSEWHERE = [
  'Roboto',
  'Arial',
  'Comic Sans MS',
  'Courier New',
  'Georgia',
  'Impact',
  'Times New Roman',
  'Trebuchet MS',
  'Verdana',
]

/** Calibri and Cambria draw with their metric-compatible stand-ins. */
const STAND_INS: Record<string, string> = { Calibri: 'Carlito', Cambria: 'Caladea' }

afterEach(() => vi.unstubAllGlobals())

describe('addFontMenuFaces', () => {
  it('gives every font menu row its own face', () => {
    type Face = { family: string; source: string; descriptors: FontFaceDescriptors }
    // `new` on a plain function returns `this`, so each face keeps its constructor arguments.
    vi.stubGlobal('FontFace', function (this: Face, family: string, source: string, descriptors: FontFaceDescriptors) {
      Object.assign(this, { family, source, descriptors })
    })
    const added: Face[] = []
    vi.stubGlobal('document', { fonts: { add: (face: Face) => added.push(face) } })

    addFontMenuFaces()

    for (const { family, source, descriptors } of added) {
      // Each family gets its own fontsource file: `EB Garamond` -> `eb-garamond-latin-400-normal.woff2`.
      const file = `${family.toLowerCase().replace(/ /g, '-')}-latin-400-normal`
      expect(source, family).toMatch(new RegExp(`^url\\(".+/${file}\\.woff2"\\) format\\('woff2'\\)$`))
      expect(descriptors).toEqual({ weight: '400', display: 'swap' })
    }
    const families = new Set([...added.map((face) => face.family), ...ELSEWHERE])
    for (const { font } of fontRows([])) {
      const face = fontStack(font)
        .split(',')
        .map((name) => name.trim().replace(/'/g, ''))
        .find((name) => families.has(name))
      expect(face, font).toBe(STAND_INS[font] ?? font)
    }
  })
})
