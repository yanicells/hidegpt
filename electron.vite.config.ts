import { resolve } from 'node:path'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

import { woff2Only } from './scripts/woff2-only.ts'

// `HIDEGPT_PERSONAL` decides whether the Claude library is compiled in. Runs from
// source keep it; `pnpm dist` passes 0 unless the builder sets HIDEGPT_PERSONAL=1,
// so a build shared with others carries no Claude code (see scripts/dist.ts).
const define = { __HIDEGPT_PERSONAL__: JSON.stringify(process.env.HIDEGPT_PERSONAL !== '0') }

export default defineConfig({
  main: {
    define,
    // Effect and the OpenCode SDK are bundled, as T3 Code's desktop main bundles its
    // dependencies: one file loads faster than hundreds of package modules. The Claude
    // SDK stays external because it starts the CLI that ships inside its package.
    plugins: [externalizeDepsPlugin({ exclude: ['effect', '@effect/platform-node', '@opencode-ai/sdk'] })],
    // Less to read and parse at launch. `keepNames` keeps function and class names, so
    // stack traces in defect reports stay readable. Chunks are named by hash, not by module:
    // `CodexAdapter-….js` in the app's archive would name a vendor (the stealth scan in
    // `pnpm dist` checks).
    esbuild: { keepNames: true },
    build: { minify: 'esbuild', rollupOptions: { output: { chunkFileNames: 'chunk-[hash].js' } } },
  },
  preload: {
    define,
    plugins: [externalizeDepsPlugin()],
    build: {
      minify: 'esbuild',
      rollupOptions: {
        output: {
          format: 'cjs',
          inlineDynamicImports: true,
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    root: resolve('src/renderer'),
    define,
    plugins: [woff2Only(), react(), tailwindcss()],
    server: {
      fs: {
        allow: [resolve('.')],
      },
    },
    build: {
      minify: 'esbuild',
      // Fonts stay files: an inlined data: font would need a looser CSP (no font-src).
      assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined),
      rollupOptions: {
        input: resolve('src/renderer/index.html'),
      },
    },
  },
})
