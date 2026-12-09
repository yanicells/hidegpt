import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

import { dropWoffSources, woff2Only } from './woff2-only.ts'

const require = createRequire(import.meta.url)
const fontsourceCss = (path: string) => readFileSync(require.resolve(path), 'utf8')

describe('dropWoffSources', () => {
  it('keeps every face and its .woff2 source, and no .woff', () => {
    const css = fontsourceCss('@fontsource/roboto/400.css')
    const faces = css.match(/@font-face/g)?.length
    const woff2 = css.match(/\.woff2\) format\('woff2'\)/g)?.length
    expect(css).toMatch(/\.woff\)/)

    const out = dropWoffSources(css)
    expect(out).not.toMatch(/\.woff\)/)
    expect(out.match(/@font-face/g)?.length).toBe(faces)
    expect(out.match(/\.woff2\) format\('woff2'\)/g)?.length).toBe(woff2)
    expect(out).toContain("src: url(./files/roboto-latin-400-normal.woff2) format('woff2');")
  })

  it('leaves a woff2-only variable package unchanged', () => {
    const css = fontsourceCss('@fontsource-variable/google-sans-flex/opsz.css')
    expect(dropWoffSources(css)).toBe(css)
  })
})

describe('woff2Only', () => {
  const css = "@font-face { src: url(./a.woff2) format('woff2'), url(./a.woff) format('woff'); }"
  const transform = (id: string) => (woff2Only().transform as (code: string, id: string) => unknown)(css, id)

  it('strips fontsource CSS', () => {
    expect(transform('/repo/node_modules/.pnpm/x/node_modules/@fontsource/lora/latin-400.css')).toEqual({
      code: "@font-face { src: url(./a.woff2) format('woff2'); }",
      map: null,
    })
  })

  it('leaves other CSS alone', () => {
    expect(transform('/repo/src/renderer/src/styles/base.css')).toBeNull()
  })
})
