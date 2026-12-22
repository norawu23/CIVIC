// Vitest setup for DOM tests (C2 / D-029).
//
// @testing-library/react unmounts rendered components between tests by
// registering its own `afterEach` — but ONLY when a global `afterEach` exists,
// i.e. when Vitest runs with `globals: true`. This project runs with
// `globals: false` (so a file's imports say which runner it belongs to), which
// silently disables that auto-cleanup: every render stays in the document and
// the second test in a file fails with "Found multiple elements".
//
// Registering cleanup explicitly is the documented fix for the non-global
// setup, and keeps the import-explicit convention.
// jest-dom adds the DOM matchers the component tests already use
// (toBeInTheDocument, toHaveTextContent, …). Importing it here registers them
// with Vitest's expect for every suite.
import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

afterEach(() => {
  cleanup()
})
