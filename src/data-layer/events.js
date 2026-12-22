// src/data-layer/events.js
//
// Chunk: C2 — see docs/specs/C2-data-layer.md §4.4 for the contract.
//
// logEvent(name, props, options) — fire-and-forget analytics transport. Never
// throws, never rejects into a caller, never blocks a UI path: a screen calls
// this and moves on, full stop. `event_not_allowed` (and every other failure)
// is swallowed here, not surfaced — whether the client toasts on an analytics
// failure is a policy call the contract deliberately leaves to C2, and the
// answer is "no" (spec §4.4).
//
// ─── Identity: OMISSION NEVER INJECTS ───────────────────────────────────────
//
//   logEvent(name, props)                        -> sends props verbatim
//   logEvent(name, props, { anonymous: true })   -> sends props + anon_id
//
// The anonymous guest id is injected ONLY on an explicit `{ anonymous: true }`
// signal. This is a default-safety rule, not a style choice: an earlier
// revision injected whenever a third argument was falsy, so the entirely
// natural authenticated call `logEvent('x', {})` attached the guest's
// anonymous UUID to an authenticated event — linking the two identities in
// the analytics store, which is precisely what the anonymous id exists to
// prevent. Forgetting the signal must therefore degrade to "no anon_id", never
// to "leak the anon_id".
//
// The spec's requirement is unchanged and still met: anonymous callers MUST
// get `props.anon_id` injected — the server requires it and raises
// `invalid_params` without it (0008:585-594, D-012 §6) — while authenticated
// and unspecified callers must not. A guest-path caller passes the signal; if
// it is ever dropped, the server rejects that event loudly rather than the
// client silently mislabelling it.

import { logEvent as rpcLogEvent } from './io.js'
import { getAnonId } from './guest.js'

// options.anonymous === true is the ONLY thing that injects anon_id. Any other
// third argument — undefined, null, {}, or a stray legacy user object — sends
// props verbatim. Kept as an explicit options object (rather than importing
// useAuth) so this module has no React dependency and stays trivially
// testable.
export function logEvent(name, props, options) {
  const finalProps =
    options?.anonymous === true
      ? { ...(props ?? {}), anon_id: getAnonId() }
      : (props ?? null)

  // Fire-and-forget: swallow every outcome. A caller that wants to know
  // whether an event was accepted is not this module's contract — logEvent
  // must never surface a rejection into whatever UI path called it.
  try {
    return rpcLogEvent(name, finalProps)
      .catch(() => undefined)
  } catch {
    return Promise.resolve(undefined)
  }
}
