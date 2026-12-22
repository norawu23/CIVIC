import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Client-side test runner (C2 / D-029). Two runners coexist in this repo, on
// purpose:
//
//   Vitest      — anything needing a DOM or React (`*.test.jsx`) and all new
//                 data-layer tests. Configured here.
//   node:test   — the two pre-existing pure-logic suites listed in `exclude`
//                 below. They pass today under `node --test` and are NOT
//                 migrated here: guest.test.js is C1's frozen deliverable
//                 (D-016) and rewriting a passing frozen test to change runners
//                 buys nothing. Migrating them is a follow-up, not this chunk.
//
// If you add a node:test-style file, add it to `exclude` — Vitest will
// otherwise try to run it and fail on the `node:test` import.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{js,jsx}'],
    exclude: [
      '**/node_modules/**',
      'src/data-layer/guest.test.js',
      'src/components/InstallPrompt.logic.test.js',
    ],
    // Explicit, not global: tests import { describe, it, expect } from 'vitest'
    // so a reader can tell which runner a file belongs to from its imports.
    // NOTE: with globals:false, @testing-library/react cannot self-register its
    // between-test cleanup, so src/test-setup.js does it explicitly. Without
    // that file every render accumulates in the DOM and the second test in a
    // file fails with "Found multiple elements".
    globals: false,
    setupFiles: ['./src/test-setup.js'],
    restoreMocks: true,
  },
})
