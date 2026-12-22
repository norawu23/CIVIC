// src/data-layer/migrate.js
//
// Chunk: C3 — see docs/specs/C3-signup-carryover.md for the contract.
//
// Guest -> account carry-over POLICY: when an attempt may fire, what each
// server outcome means, when the local guest storage may be destroyed, the
// terminal-refusal marker, and the legacy v1 blob retirement (D-035).
//
// What lives here and what deliberately does not:
//
//   here      trigger gating (§4.1), the outcome table (§4.2), the marker
//             (§4.3), the three-check clearing gate (§4.4), the funnel
//             emissions (§4.5), storage retirement (§4.7), and the signup
//             stamp `useAuth.signUp` writes.
//   store.js  generation fencing, retry, snapshot application ordering, the
//             §4.6 write-serialization gate, and the per-generation attempt
//             latch. This module never imports React, never imports io.js and
//             never imports the supabase client: the transport calls arrive as
//             injected callables (`callImport`, `fetchTakes`) that the engine
//             has ALREADY wrapped in C2's `callWithRetry` fencing, and the
//             live generation arrives as `isCurrent()`. That keeps every
//             fencing decision in the one module C2 put it in, and keeps this
//             module a plain policy object a test can drive directly.
//
// The one rule the whole file exists to protect: local guest work is destroyed
// in exactly two of the nine §4.2 outcomes, and never on an unconfirmed,
// unparsed, or stale-generation answer.

import { loadEnvelope, clearEnvelope } from './guest.js'
import { logEvent } from './events.js'

// ─── storage keys ───────────────────────────────────────────────────────────

// The RAW envelope key. §4.1 tests for THIS key's presence directly and never
// calls loadEnvelope() to find out whether a guest envelope exists: while
// signed in, loadEnvelope() upgrades the legacy v1 blob into a brand-new
// envelope AND persists it (guest.js:315-330), manufacturing the very artifact
// the gate is supposed to be inspecting.
const V2_KEY = 'civic_envelope_v2'

// The legacy v1 blob, retired on the two clearing rows (§4.7). The name is
// duplicated here rather than exported from frozen guest.js (D-016) — D-035
// records why the duplication is the lesser evil, and the retirement test pins
// the string so drift is caught. The v1 BACKUP keys
// (`civic_progress_v1_backup`, the corrupt-quarantine key) are never touched.
const V1_KEY = 'civic_progress'

// Terminal-refusal marker, per user id, deliberately OUTSIDE the frozen
// envelope (§4.3).
const MARKER_PREFIX = 'civic_carryover_v1:'

export const STORAGE_KEYS = { V2_KEY, V1_KEY, MARKER_PREFIX }

// ─── localStorage helpers (never throw) ─────────────────────────────────────

function safeGetItem(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSetItem(key, value) {
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function safeRemoveItem(key) {
  try {
    localStorage.removeItem(key)
  } catch {
    // ignore — a storage-less device is not a reason to fail a carry-over
  }
}

// ─── module state ───────────────────────────────────────────────────────────

// The signup stamp (§4.1 auto mode). `useAuth.signUp` writes it on success;
// the engine reads it once per generation. `onAuthStateChange` cannot
// substitute — supabase-js emits the same SIGNED_IN event for a signup and for
// a plain sign-in, so the two are indistinguishable there.
let signupUserId = null

// Marker-write failures (private mode, quota) suppress re-attempts for the
// REST OF THIS SESSION only (§4.3 best-effort rule): the user sees the notice
// once rather than on every screen, and the next session re-attempts and
// re-notices. Module state, so a reload clears it — which is the intent.
const sessionSuppressed = new Set()

export function recordSignup(userId) {
  signupUserId = userId ?? null
}

// Reading the stamp CONSUMES it: auto-import fires only in the session in
// which signUp succeeded (§4.1). A later sign-out and sign-in by the same user
// in the same page session is a genuinely new session and correctly falls back
// to consent mode.
export function consumeSignupStamp(userId) {
  const matched = userId != null && signupUserId === userId
  if (matched) signupUserId = null
  return matched
}

export function isSessionSuppressed(userId) {
  return sessionSuppressed.has(userId)
}

export function suppressForSession(userId) {
  sessionSuppressed.add(userId)
}

// Test seam only — module state would otherwise leak between cases.
export function __resetModuleState() {
  signupUserId = null
  sessionSuppressed.clear()
}

// ─── §4.1 gating ────────────────────────────────────────────────────────────

// The raw-key test. Presence of the KEY, not the truthiness of its contents:
// an empty-string value is still a key that exists.
export function hasEnvelopeKey() {
  return safeGetItem(V2_KEY) !== null
}

// "Non-trivial" (§4.1): at least one completion flag, a completed opinion
// builder, an evolved-take entry, OR baseline_done === true. The last is not
// padding — the import is also what links a guest's anonymous nuance baseline
// to the account (0008:472-475), so a baseline-only guest who never imports
// loses the 30-day pairing the project's core metric is built on.
export function isNonTrivial(state) {
  if (!state || typeof state !== 'object') return false

  if (state.baseline_done === true) return true

  if (Array.isArray(state.evolved_takes) && state.evolved_takes.length > 0) return true

  for (const ob of Object.values(state.opinion_builders ?? {})) {
    if (ob?.completed === true) return true
  }

  for (const topic of Object.values(state.topics ?? {})) {
    for (const level of Object.values(topic?.levels ?? {})) {
      if (level?.flashcardsComplete === true || level?.quizComplete === true) return true
    }
  }

  return false
}

export function markerKey(userId) {
  return `${MARKER_PREFIX}${userId}`
}

// Returns the parsed marker, or null when absent/unreadable/corrupt. A corrupt
// marker reads as ABSENT on purpose: the failure mode of a bad parse should be
// "offer the carry-over again", not "refuse forever on unreadable grounds".
export function readMarker(userId) {
  const raw = safeGetItem(markerKey(userId))
  if (raw == null) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

// Best-effort (§4.3): a failed write falls back to session-scoped suppression
// so a storage-less device shows the notice once instead of on every screen.
export function writeMarker(userId, outcome) {
  const ok = safeSetItem(
    markerKey(userId),
    JSON.stringify({ outcome, at: new Date().toISOString() }),
  )
  if (!ok) suppressForSession(userId)
  return ok
}

// The full §4.1 gate MINUS the per-generation attempt latch (which is the
// engine's, because it is generation-scoped state). Ordered so that
// loadEnvelope() is reached ONLY after the raw-key test passes — see V2_KEY.
//
// reason codes: 'no_envelope' | 'suppressed' | 'marker' | 'trivial' |
// 'null_anon_id'. Only 'null_anon_id' is user-visible (notice C, §4.1: the
// population is tiny but §1's never-silent-loss rule admits no exceptions).
export function evaluateGate(userId) {
  if (!hasEnvelopeKey()) return { ok: false, reason: 'no_envelope', envelope: null }
  if (isSessionSuppressed(userId)) return { ok: false, reason: 'suppressed', envelope: null }
  if (readMarker(userId)) return { ok: false, reason: 'marker', envelope: null }

  const envelope = loadEnvelope()
  if (!isNonTrivial(envelope?.state)) return { ok: false, reason: 'trivial', envelope }
  if (!envelope.anon_id) return { ok: false, reason: 'null_anon_id', envelope }

  return { ok: true, reason: null, envelope }
}

// ─── §4.7 retirement ────────────────────────────────────────────────────────

// Both storage layers, and ONLY these two keys. Without the v1 removal,
// loadEnvelope()'s upgrader resurrects a qualifying envelope from
// `civic_progress` on the next call and every pre-rebuild user enters an
// endless import -> clear -> resurrect -> banner loop (D-035).
export function retireGuestStorage() {
  clearEnvelope()
  safeRemoveItem(V1_KEY)
}

// ─── §4.4 clearing gate (the three checks) ──────────────────────────────────

// Called ONLY on an `xp_awarded === 0` success, which is ambiguous: either a
// lost-ack replay of an import that DID write (safe to clear), or an account
// that consumed its one-shot import earlier while this envelope has since
// gained NEW guest work (must not clear).
//
// Returns { ok, failed } where `failed` is 'baseline' | 'flags' | 'takes'.
export function coverageCheck(envelope, snapshot, takeRows) {
  const state = envelope?.state ?? {}

  // 0. Baseline third condition. The replay path returns at 0008:141-146,
  // BEFORE the baseline-linking step at 0008:472-475 — it writes nothing and
  // links nothing. So a replayed import can never have linked THIS envelope's
  // anon_id, while checks 1 and 2 pass vacuously for a baseline-only envelope
  // (no flags, no takes). Clearing here would sever the anon_id the 30-day
  // pairing keys on, silently, with the banner reading "success".
  if (state.baseline_done === true) return { ok: false, failed: 'baseline' }

  // 1. Flag coverage: every completion flag the envelope claims must come back
  // present-true in the server's snapshot. Read off the RAW snapshot, not the
  // mapped view — the view deep-merges scaffolding, which would supply
  // helpful-looking defaults the server never wrote.
  for (const [topicId, topic] of Object.entries(state.topics ?? {})) {
    for (const [levelKey, level] of Object.entries(topic?.levels ?? {})) {
      const serverLevel = snapshot?.topics?.[topicId]?.levels?.[levelKey]
      if (level?.flashcardsComplete === true && serverLevel?.flashcardsComplete !== true) {
        return { ok: false, failed: 'flags' }
      }
      if (level?.quizComplete === true && serverLevel?.quizComplete !== true) {
        return { ok: false, failed: 'flags' }
      }
    }
  }
  for (const [obId, ob] of Object.entries(state.opinion_builders ?? {})) {
    if (ob?.completed === true && snapshot?.opinion_builders?.[obId]?.completed !== true) {
      return { ok: false, failed: 'flags' }
    }
  }

  // 2. Take-text coverage. Flags alone cannot distinguish the two cases: the
  // dangerous one is a guest replaying old ground while writing a NEW take
  // text the server never stored, which passes flag coverage perfectly.
  // Exact text equality — an "equivalent" take is a different take.
  const rows = Array.isArray(takeRows) ? takeRows : []
  for (const take of state.evolved_takes ?? []) {
    const matched = rows.some(
      (row) =>
        row?.opinion_builder_id === take?.opinion_builder_id &&
        row?.evolved_take === take?.evolved_take,
    )
    if (!matched) return { ok: false, failed: 'takes' }
  }

  return { ok: true, failed: null }
}

// ─── §4.5 funnel events ─────────────────────────────────────────────────────
//
// Exactly these two allowlisted names (0008:544), codes only, never envelope
// content. `carryover_rejected` is NOT on the frozen allowlist and is never
// sent. These are authenticated calls, so no anonymous signal is passed —
// events.js injects anon_id ONLY on an explicit { anonymous: true }, and
// attaching the guest's anonymous id to an authenticated event would link the
// two identities in the analytics store.

function emitCompleted() {
  logEvent('import_completed', {})
}

function emitFailed(code) {
  logEvent('import_failed', { code })
}

// ─── §4.2 outcome table ─────────────────────────────────────────────────────

// The outcome descriptor handed back to the engine. `status`/`noticeVariant`/
// `xpAwarded` drive the §5 banner; `snapshot`/`takeRows` are what the engine
// applies through the standard SNAPSHOT_APPLIED / EVOLVED_TAKES_APPLIED
// ordering path (this module never touches the store).
function outcome(status, { noticeVariant = null, xpAwarded = null, snapshot = null, takeRows = null } = {}) {
  return { status, noticeVariant, xpAwarded, snapshot, takeRows }
}

// A generation changed mid-flight: keep everything, no marker, no banner, no
// event (an authed event after an identity change would fire under the wrong
// session or none). §4.2 row 9.
const SILENT = () => outcome('idle')

function failureOutcome(err, userId) {
  const code = err?.code

  if (code === 'progress_not_empty') {
    writeMarker(userId, code)
    emitFailed(code)
    return outcome('notice', { noticeVariant: 'B' })
  }

  if (code === 'invalid_snapshot' || code === 'invalid_params') {
    writeMarker(userId, code)
    emitFailed(code)
    return outcome('notice', { noticeVariant: 'C' })
  }

  // Session expired mid-attempt: the auth layer's problem, not a carry-over
  // refusal. No marker (so the next qualifying session re-offers), no banner,
  // and deliberately no event — it would fire under an expired session.
  if (code === 'not_authenticated') {
    return outcome('idle')
  }

  // Transport exhaustion vs a non-retryable internal fault. `retryable` is the
  // D-034 classification io.js already made; by the time callWithRetry
  // rethrows, a retryable error means all three fenced attempts were spent.
  // Neither writes a marker — both are worth re-attempting later.
  emitFailed(err?.retryable ? 'transport' : 'internal')
  return outcome('failed')
}

// Runs one carry-over attempt. Gating (§4.1) is the caller's — by the time
// this is called the envelope has already qualified.
//
//   callImport  (envelope) => Promise<S1>   — engine-fenced, retrying
//   fetchTakes  ()         => Promise<rows> — engine-fenced, retrying
//   isCurrent   ()         => boolean       — false once the generation moved
//
// Every `await` is followed by an isCurrent() re-check before anything
// irreversible happens: a stale success must never destroy local guest work.
export async function runAttempt({ userId, envelope, callImport, fetchTakes, isCurrent }) {
  let result
  try {
    result = await callImport(envelope)
  } catch (err) {
    if (!isCurrent()) return SILENT()
    return failureOutcome(err, userId)
  }

  if (!isCurrent()) return SILENT()

  const snapshot = result?.snapshot ?? null
  const xpAwarded = result?.xp_awarded ?? 0

  // ── Row 1: success with an award. The first import writes everything it
  // validated, so §4.4's coverage question cannot arise — the award IS the
  // proof that this envelope's contents were stored.
  if (xpAwarded > 0) {
    retireGuestStorage()
    emitCompleted()

    // §4.5b: without this refresh, imported take text and bonus pills are
    // invisible until the next boot. Best-effort and fenced — a failure here
    // must never downgrade a completed import.
    let takeRows = null
    try {
      const rows = await fetchTakes()
      // Fenced: rows fetched under a generation that has since moved describe
      // a different identity and must not reach the store.
      if (isCurrent()) takeRows = rows
    } catch {
      // Best-effort by design. The import is already committed and cleared;
      // take text and bonus pills wait for the next natural refresh.
    }

    return outcome('success', { xpAwarded, snapshot, takeRows })
  }

  // ── xp_awarded === 0: ambiguous. §4.4's three checks decide, and check 2
  // needs the account's real take rows.
  let takeRows
  try {
    takeRows = await fetchTakes()
  } catch (err) {
    if (!isCurrent()) return SILENT()
    // A fetch failure is NOT a coverage failure — the check simply did not
    // pass, so nothing is cleared and NO marker is written (§4.4). The retry
    // path re-runs the whole attempt; the replay is idempotent server-side.
    // The snapshot still applies: the import genuinely succeeded, and on this
    // path it wrote nothing, so it is just current account state.
    emitFailed(err?.retryable ? 'transport' : 'internal')
    return outcome('failed', { snapshot })
  }

  if (!isCurrent()) return SILENT()

  const coverage = coverageCheck(envelope, snapshot, takeRows)

  // ── Row 2: replay of an import that provably covered this envelope.
  if (coverage.ok) {
    retireGuestStorage()
    emitCompleted()
    return outcome('success', { xpAwarded: 0, snapshot, takeRows })
  }

  // ── Row 3: the account consumed its one-shot import earlier and this
  // envelope holds work the server never stored. Keep both storage layers.
  writeMarker(userId, 'coverage_failed')
  emitFailed('coverage_failed')
  return outcome('notice', { noticeVariant: 'A', snapshot, takeRows })
}
