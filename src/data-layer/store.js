// src/data-layer/store.js
//
// Chunk: C2 — see docs/specs/C2-data-layer.md §4.2/§6 for the contract.
//
// Holds the last server progress_snapshot verbatim, the derived view
// (snapshot/envelope -> the legacy DEFAULT_PROGRESS-shaped object screens
// already read, §6.1), per-action status, and lastError — plus the
// generation-fencing and retry machinery §6.7 requires.
//
// store.js may NOT import the supabase client (§4.1: only io.js, useAuth.js
// and AdminScreen.jsx may). Identity transitions are observed through the
// `user` argument passed in from useAuth's own onAuthStateChange-driven
// state, not through a second subscription here — see useProgressEngine's
// header comment for why that still satisfies spec §6.7's "taken from
// supabase-js's auth-state subscription, not the local signOut() call"
// requirement.

import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  createContext,
  useContext,
  createElement,
} from 'react'
import { TOPIC_UNLOCK_ORDER } from '../data/registry.js'
import { TOPICS } from '../data/topics.js'
import * as io from './io.js'
import { DataLayerError } from './io.js'
import * as guestRules from './guest-rules.js'
import * as migrate from './migrate.js'
import { loadEnvelope, saveEnvelope } from './guest.js'

// ─── shape helpers ──────────────────────────────────────────────────────────

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x)
}

// Deep-merge overlay onto base, leaf by leaf. A shallow per-topic overlay is
// wrong (spec §6.3 rule 2): overlaying {levels:{...}} onto
// {unlocked:true, levels:{...}} would drop `unlocked`. Keys present only in
// overlay are passed through untouched (spec §6.3 rule 4 — an unknown
// topic/OB key is never dropped).
function deepMerge(base, overlay) {
  if (!isPlainObject(base) || !isPlainObject(overlay)) {
    return overlay !== undefined ? overlay : base
  }
  const result = { ...base }
  for (const key of Object.keys(overlay)) {
    result[key] = deepMerge(base[key], overlay[key])
  }
  return result
}

// ─── §6.3 scaffolding ────────────────────────────────────────────────────────
// The scaffold's exact contents are the legacy DEFAULT_PROGRESS object
// (useProgress.js:29-60, pre-C2) — transcribed here rather than reinvented,
// generated from TOPIC_UNLOCK_ORDER (registry.js) and the content JSON's
// opinionBuilders lists so it can never drift from either single source.

function scaffoldTopics() {
  const topics = {}
  TOPIC_UNLOCK_ORDER.forEach((topicId, idx) => {
    topics[topicId] =
      idx === 0
        ? {
            unlocked: true,
            currentLevel: 1,
            levels: { '1': { flashcardsComplete: false, quizComplete: false, quizScore: null } },
          }
        : { unlocked: false, currentLevel: null, levels: {} }
  })
  return topics
}

function scaffoldOpinionBuilders() {
  const obs = {}
  Object.values(TOPICS).forEach((topic) => {
    ;(topic.opinionBuilders ?? []).forEach((ob) => {
      obs[ob.id] = { completed: false }
    })
  })
  return obs
}

export function buildScaffold() {
  return { topics: scaffoldTopics(), opinionBuilders: scaffoldOpinionBuilders() }
}

// The view is ALWAYS scaffolding deep-merged with the raw snapshot/envelope
// topics, on EVERY mapping, for both guest and signed-in paths (spec §6.3).
// Position-0 is unlocked unconditionally, mirroring public.topic_unlocked()
// — never inferred from the presence of an `unlocked` key, because the
// server never writes one for the topic currently in progress.
export function mapTopics(rawTopics) {
  const merged = deepMerge(scaffoldTopics(), rawTopics ?? {})
  const first = TOPIC_UNLOCK_ORDER[0]
  if (first) {
    merged[first] = { ...(merged[first] ?? {}), unlocked: true }
  }
  return merged
}

// obExtrasByObId: obId -> { coldTake, evolvedTake, xpEarned }, merged onto
// each completed OB's flag entry — signed-in from evolved_takes.xp_earned
// (§6.2), guest derived at mapping time (§6.4).
export function mapOpinionBuilders(rawOpinionBuilders, obExtrasByObId = {}) {
  const merged = deepMerge(scaffoldOpinionBuilders(), rawOpinionBuilders ?? {})
  for (const [obId, extra] of Object.entries(obExtrasByObId)) {
    merged[obId] = { ...(merged[obId] ?? { completed: false }), ...extra }
  }
  return merged
}

function obExtrasFromEvolvedTakeRows(rows) {
  const extras = {}
  for (const row of rows ?? []) {
    extras[row.opinion_builder_id] = {
      coldTake: row.cold_take,
      evolvedTake: row.evolved_take,
      xpEarned: row.xp_earned,
    }
  }
  return extras
}

function obExtrasFromGuestTakes(takes) {
  const extras = {}
  for (const take of takes ?? []) {
    extras[take.opinion_builder_id] = {
      coldTake: take.cold_take,
      evolvedTake: take.evolved_take,
      xpEarned: guestRules.deriveObXp(take),
    }
  }
  return extras
}

// ─── snapshot/envelope -> view (§6.1) ───────────────────────────────────────

export function mapSnapshotToView(snapshot, evolvedTakeRows = []) {
  return {
    user: {
      totalXP: snapshot.total_xp,
      streak: snapshot.streak,
      lastLoginDate: snapshot.last_login_date,
    },
    topics: mapTopics(snapshot.topics),
    opinionBuilders: mapOpinionBuilders(
      snapshot.opinion_builders,
      obExtrasFromEvolvedTakeRows(evolvedTakeRows),
    ),
  }
}

// Guest streak is pinned to 1 — the frozen envelope (D-016) has no field for
// a streak or last-login date, and adding one is a frozen-interface change
// out of scope here (spec §6.4). This is a deliberate, recorded regression.
export function mapGuestStateToView(state) {
  return {
    user: {
      totalXP: state.total_xp ?? 0,
      streak: 1,
      lastLoginDate: null,
    },
    topics: mapTopics(state.topics),
    opinionBuilders: mapOpinionBuilders(
      state.opinion_builders,
      obExtrasFromGuestTakes(state.evolved_takes),
    ),
  }
}

export function defaultView() {
  const scaffold = buildScaffold()
  return {
    user: { totalXP: 0, streak: 1, lastLoginDate: null },
    topics: mapTopics({}),
    opinionBuilders: scaffold.opinionBuilders,
  }
}

function emptyGuestState() {
  return { total_xp: 0, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: false }
}

// ─── reducer ─────────────────────────────────────────────────────────────────

// The C3 carry-over banner's state (spec §5). It lives in THIS reducer rather
// than a second useState container for two reasons: every other piece of
// per-identity state here is already fenced by `generation`, and a RESET must
// wipe the banner along with everything else — a "your guest progress was
// saved" banner surviving a user switch would be describing the wrong account.
export function idleCarryover() {
  return { status: 'idle', noticeVariant: null, xpAwarded: null }
}

export function createInitialState(generation = 0) {
  return {
    generation,
    snapshot: null,
    evolvedTakeRows: [],
    guestState: null,
    view: defaultView(),
    status: 'idle',
    lastError: null,
    carryover: idleCarryover(),
  }
}

// Among responses of the current generation, an arriving snapshot strictly
// older than the applied one is discarded; on an equal timestamp the later
// arrival wins (spec §6.7 Ordering).
function isStrictlyOlder(candidate, current) {
  return Date.parse(candidate.updated_at) < Date.parse(current.updated_at)
}

export function progressReducer(state, action) {
  if (action.type === 'RESET') {
    return createInitialState(action.generation)
  }

  // Every other action is fenced: a response/dispatch captured before a
  // reset is silently discarded, never applied (spec §6.7).
  if (action.generation !== state.generation) return state

  switch (action.type) {
    case 'GUEST_LOADED':
      return {
        ...state,
        guestState: action.state,
        snapshot: null,
        view: mapGuestStateToView(action.state),
        status: 'idle',
        lastError: null,
      }

    case 'GUEST_WRITE_START':
      return { ...state, status: 'pending' }

    case 'GUEST_WRITE_DONE':
      return {
        ...state,
        guestState: action.state,
        view: mapGuestStateToView(action.state),
        status: action.error ? 'error' : 'idle',
        lastError: action.error ?? null,
      }

    case 'BOOT_PENDING':
      return { ...state, status: 'pending' }

    case 'SNAPSHOT_APPLIED':
      if (state.snapshot && isStrictlyOlder(action.snapshot, state.snapshot)) return state
      return {
        ...state,
        snapshot: action.snapshot,
        view: mapSnapshotToView(action.snapshot, state.evolvedTakeRows),
        status: 'idle',
        lastError: null,
      }

    case 'BOOT_FAILED':
      return {
        ...state,
        snapshot: null,
        view: defaultView(),
        status: 'error',
        lastError: action.error,
      }

    case 'EVOLVED_TAKES_APPLIED':
      return {
        ...state,
        evolvedTakeRows: action.rows,
        view: state.snapshot ? mapSnapshotToView(state.snapshot, action.rows) : state.view,
      }

    case 'WRITE_PENDING':
      return { ...state, status: 'pending' }

    case 'WRITE_SUCCESS':
      if (state.snapshot && isStrictlyOlder(action.snapshot, state.snapshot)) return state
      return {
        ...state,
        snapshot: action.snapshot,
        view: mapSnapshotToView(action.snapshot, state.evolvedTakeRows),
        status: 'idle',
        lastError: null,
      }

    // C3 §5. Fenced like every other action: a carry-over outcome captured
    // before an identity change is discarded, never rendered.
    case 'CARRYOVER_SET':
      return { ...state, carryover: action.carryover }

    case 'WRITE_ERROR':
      // Rollback leaves prior state exactly — nothing was optimistically
      // changed (spec §6.7: "Optimistic XP is not predicted"), so only
      // status/lastError move.
      return { ...state, status: 'error', lastError: action.error }

    default:
      return state
  }
}

// ─── retry (spec §6.7) ───────────────────────────────────────────────────────

const RETRY_ATTEMPTS = 3
const RETRY_BASE_MS = 300
const RETRY_CAP_MS = 2000

export function backoffDelay(attempt) {
  const exp = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_CAP_MS)
  return Math.random() * exp // full jitter
}

// Thrown (never surfaced to a dispatch or a caller) when a generation change
// is observed before a request would go out. Not a DataLayerError: it never
// reached the transport, so it is not a user-visible failure at all.
export class GenerationAbortedError extends Error {}

// Re-checks the generation immediately before every send AND every re-send
// (spec §6.7) — a retry is a fresh request signed with whatever session is
// current when it fires, so fencing only the *response* is not enough (a
// scheduled retry could otherwise fire under a different user's session).
export async function callWithRetry({ fn, generationRef, myGeneration, timerSet }) {
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    if (generationRef.current !== myGeneration) {
      throw new GenerationAbortedError('generation changed — request abandoned before send')
    }
    try {
      return await fn()
    } catch (err) {
      const retryable = err instanceof DataLayerError && err.retryable
      if (!retryable || attempt === RETRY_ATTEMPTS) throw err
      await cancellableSleep(backoffDelay(attempt), timerSet)
    }
  }
  /* istanbul ignore next -- unreachable: the loop always returns or throws */
  throw new Error('unreachable')
}

// A pending retry timer is cancelled on reset (spec §6.7) by clearing every
// id in `timerSet` — a cleared timer's resolve() never fires, so the
// awaiting callWithRetry loop simply never wakes up and no further send is
// attempted. That is the desired outcome, not a leak: the generation that
// queued it is already gone.
function cancellableSleep(ms, timerSet) {
  return new Promise((resolve) => {
    const id = setTimeout(() => {
      timerSet.delete(id)
      resolve()
    }, ms)
    timerSet.add(id)
  })
}

export function cancelPendingRetries(timerSet) {
  for (const id of timerSet) clearTimeout(id)
  timerSet.clear()
}

// ─── write orchestration ─────────────────────────────────────────────────────

// Strips `snapshot` from an S1 result before it reaches a screen — the view
// already reflects it via the dispatched WRITE_SUCCESS; screens only need
// `xp_awarded` (+ any addendum, e.g. `n_correct`), per spec §4.3.
function stripSnapshot(result) {
  const rest = { ...result }
  delete rest.snapshot
  return rest
}

// ─── §4.6 carry-over write serialization (C3 — the only new machinery) ──────
//
// The race this closes: the import fails on transport -> the user, now signed
// in, completes a lesson -> the progress row is no longer at default state ->
// every later retry hits `progress_not_empty` -> the carry-over the account
// was created for is forfeited, permanently and invisibly.
//
// The gate is a promise created at GENERATION START (not when the attempt
// becomes pending): a boot read on hanging Wi-Fi can pend for minutes over a
// default-scaffold UI that actively invites redoing lessons, and a gate opened
// only at attempt time leaves that entire window unguarded.
//
// It is bounded by construction — it resolves when the attempt settles (any
// §4.2 row, including exhaustion of the three fenced retries), when §4.1
// gating disqualifies the attempt, or when a generation reset abandons it. It
// never spans the manual-retry wait. After a settled failure writes proceed
// normally, and a LATER manual retry that then hits `progress_not_empty` lands
// on notice B honestly: the account by then genuinely has its own progress.

export function openCarryoverGate(gateRef, generation) {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  gateRef.current = { generation, promise, resolve }
  return gateRef.current
}

// Passing `generation` releases only a gate belonging to it — a late settle
// from an abandoned generation must not resolve the gate a NEW generation has
// since opened. Omitting it releases whatever is there (the reset path).
export function releaseCarryoverGate(gateRef, generation) {
  const gate = gateRef?.current
  if (!gate) return
  if (generation !== undefined && gate.generation !== generation) return
  gateRef.current = null
  gate.resolve()
}

export async function performWrite({ dispatch, generationRef, myGeneration, timerSet, fn, carryoverGateRef }) {
  dispatch({ type: 'WRITE_PENDING', generation: myGeneration })
  try {
    // §4.6: wait for a carry-over attempt of THIS generation to settle before
    // the first send. A gate belonging to another generation is ignored — it
    // is already abandoned, and awaiting it would be an unbounded wait.
    const gate = carryoverGateRef?.current
    if (gate && gate.generation === myGeneration) {
      await gate.promise
    }
    const result = await callWithRetry({ fn, generationRef, myGeneration, timerSet })
    // Re-check the generation AFTER the await. callWithRetry fences every
    // *send*, and the reducer fences every *dispatch* — but neither fences the
    // value returned to the caller. Without this, a write that resolved after
    // a sign-out or user-switch handed user A's `{ xp_awarded, ... }` to a
    // screen now rendering for user B. Abandoned writes resolve `undefined`,
    // which every caller must treat as "no state change" (see
    // OpinionBuilderScreen's completion handler).
    if (generationRef.current !== myGeneration) return undefined
    dispatch({ type: 'WRITE_SUCCESS', generation: myGeneration, snapshot: result.snapshot })
    return stripSnapshot(result)
  } catch (err) {
    if (err instanceof GenerationAbortedError) {
      // Abandoned silently: the generation that queued this write is gone,
      // there is no caller left that queued it under the current identity,
      // and the reducer would discard a stale dispatch anyway.
      return undefined
    }
    dispatch({ type: 'WRITE_ERROR', generation: myGeneration, error: err })
    throw err
  }
}

// Guest writes are synchronous (no network round trip), so there is no
// in-flight window for a generation change to race — the generation is
// still threaded through so a stale dispatch is a no-op via the reducer's
// fence, consistent with every other action type.
export function performGuestWrite({ dispatch, myGeneration, guestState, ruleFn }) {
  dispatch({ type: 'GUEST_WRITE_START', generation: myGeneration })

  const { state: nextState, ...rest } = ruleFn(guestState)

  let error = null
  try {
    const envelope = loadEnvelope()
    saveEnvelope({ ...envelope, state: nextState })
  } catch (err) {
    // saveEnvelope can throw (spec §6.4, e.g. no crypto.randomUUID -> null
    // anon_id -> validateEnvelope throws). Keep the completion in-memory,
    // set lastError, never crash the completion flow.
    error = new DataLayerError('internal', false, err)
  }

  dispatch({ type: 'GUEST_WRITE_DONE', generation: myGeneration, state: nextState, error })

  const { xpAwarded, nCorrect } = rest
  return {
    xp_awarded: xpAwarded,
    ...(nCorrect !== undefined ? { n_correct: nCorrect } : {}),
  }
}

// ─── carry-over attempt orchestration (C3 §4) ───────────────────────────────
//
// migrate.js owns the POLICY (may this fire, what does this outcome mean, what
// may be destroyed); this function owns the WIRING (fencing, retry, ordering,
// the §4.6 gate). Kept at module scope, not inside the engine, so the boot
// effect and the user-initiated [Save]/[Retry] callbacks share one code path
// and cannot drift.
//
// `userInitiated` is the §4.1 latch exemption: [Save] and [Retry] re-run every
// OTHER gate condition but never refuse on "this generation already tried".
// Without the exemption the §5 Retry button is dead by construction.
export async function runCarryoverFlow({
  dispatch,
  generationRef,
  myGeneration,
  timerSet,
  carryoverGateRef,
  userId,
  mode,
  userInitiated,
}) {
  const isCurrent = () => generationRef.current === myGeneration
  const setCarryover = (carryover) => {
    if (!isCurrent()) return
    dispatch({ type: 'CARRYOVER_SET', generation: myGeneration, carryover })
  }

  try {
    if (!isCurrent()) return undefined

    const gate = migrate.evaluateGate(userId)
    if (!gate.ok) {
      // Every other disqualification is silent by design (nothing happened
      // that the user could act on). A null anon_id is the exception: no RPC
      // can be made, but §1's never-silent-loss rule admits no exceptions, so
      // the user is told the data stays in guest mode. No event — §4.5 does
      // not enumerate this skip.
      if (gate.reason === 'null_anon_id') {
        setCarryover({ status: 'notice', noticeVariant: 'C', xpAwarded: null })
      }
      return undefined
    }

    // Consent mode on an effect-initiated pass: offer, never absorb. On a
    // shared device, kid B's guest progress must not silently land in kid A's
    // account and vanish from the device.
    if (mode === 'consent' && !userInitiated) {
      setCarryover({ status: 'offer', noticeVariant: null, xpAwarded: null })
      return undefined
    }

    setCarryover({ status: 'pending', noticeVariant: null, xpAwarded: null })

    const result = await migrate.runAttempt({
      userId,
      envelope: gate.envelope,
      callImport: (envelope) =>
        callWithRetry({
          fn: () => io.importGuestSnapshot(envelope),
          generationRef,
          myGeneration,
          timerSet,
        }),
      fetchTakes: () =>
        callWithRetry({
          fn: () => io.fetchOwnEvolvedTakes(),
          generationRef,
          myGeneration,
          timerSet,
        }),
      isCurrent,
    })

    // Fenced application: the S1 snapshot goes through the SAME
    // SNAPSHOT_APPLIED ordering path as every other server answer (older
    // snapshots are discarded there), and take rows follow it so the view has
    // a snapshot to merge them onto.
    if (!isCurrent()) return result
    if (result.snapshot) {
      dispatch({ type: 'SNAPSHOT_APPLIED', generation: myGeneration, snapshot: result.snapshot })
    }
    if (result.takeRows) {
      dispatch({ type: 'EVOLVED_TAKES_APPLIED', generation: myGeneration, rows: result.takeRows })
    }
    setCarryover({
      status: result.status,
      noticeVariant: result.noticeVariant,
      xpAwarded: result.xpAwarded,
    })
    return result
  } finally {
    // Unconditional: every exit — disqualified, offered, settled, thrown —
    // releases the §4.6 gate, so a queued write can never wait forever.
    releaseCarryoverGate(carryoverGateRef, myGeneration)
  }
}

// ─── React engine ─────────────────────────────────────────────────────────────
//
// useProgressEngine(user) is the one place all of the above is wired
// together into the §4.3 hook surface. Identity transitions are read from
// the `user` argument rather than a second supabase.auth.onAuthStateChange
// subscription here, because store.js may not import the supabase client
// (§4.1 — only io.js/useAuth.js/AdminScreen.jsx may). `user` already comes
// from useAuth's own onAuthStateChange-driven state (not from a
// locally-called signOut()), including the cross-tab-propagated case spec
// §6.7 calls out, so keying this engine's effects off `user?.id` satisfies
// "taken from supabase-js's auth-state subscription rather than the local
// signOut() call" transitively rather than literally.

export function useProgressEngine(user) {
  const [state, dispatch] = useReducer(progressReducer, undefined, () => createInitialState(0))

  const generationRef = useRef(0)
  const prevUserIdRef = useRef(null)
  const bootedGenerationsRef = useRef(new Set())
  const timerSetRef = useRef(new Set())
  // C3 §4.6: the live write-serialization gate, { generation, promise, resolve }
  // or null.
  const carryoverGateRef = useRef(null)
  // C3 §4.1: which trigger mode this generation is in — 'auto' only in the
  // session in which signUp succeeded for this user, 'consent' for a plain
  // sign-in OR a restored session on app load, null for a guest. Decided ONCE
  // per generation, at generation start, because reading the stamp consumes it.
  const carryoverModeRef = useRef({ generation: -1, mode: null })
  // C3 §4.1: the per-generation attempt latch — StrictMode's double effects
  // must not double-attempt. User-initiated [Save]/[Retry] bypass it.
  const carryoverAttemptedRef = useRef(new Set())
  // "Latest state" ref for the completeX callbacks below, which need the
  // freshest guestState without being re-created (and thus changing
  // identity) on every state change. Synced in an effect, not during
  // render, per the react-hooks/refs rule — a completion is always
  // triggered by a later, separate user interaction, so this is never
  // read stale in practice.
  const stateRef = useRef(state)
  useEffect(() => {
    stateRef.current = state
  }, [state])

  // Identity transitions: reset the store synchronously before any new
  // fetch, and cancel any retry timers queued under the old identity.
  useEffect(() => {
    const uid = user?.id ?? null
    if (uid === prevUserIdRef.current) return
    prevUserIdRef.current = uid
    // A gate belonging to the outgoing generation is abandoned here (C3 §4.6:
    // "generation reset resolves/abandons the gate"). Anything awaiting it
    // proceeds and is then refused by callWithRetry's own generation check —
    // which is the correct outcome, and never a deadlock.
    releaseCarryoverGate(carryoverGateRef)
    generationRef.current += 1
    cancelPendingRetries(timerSetRef.current)
    dispatch({ type: 'RESET', generation: generationRef.current })

    // C3 §4.1/§4.6, at generation start. Reading the signup stamp consumes it,
    // so the mode decision is made exactly once per generation and recorded.
    const myGeneration = generationRef.current
    const auto = uid !== null && migrate.consumeSignupStamp(uid)
    carryoverModeRef.current = {
      generation: myGeneration,
      mode: uid === null ? null : auto ? 'auto' : 'consent',
    }
    // The gate opens on SIGHT of the auto-mode preconditions — raw envelope
    // key present AND the stamp matched — not after the envelope has been
    // parsed and fully qualified. Qualification happens later, when the boot
    // read settles; the window this gate exists to cover is exactly the one in
    // between.
    if (auto && migrate.hasEnvelopeKey()) {
      openCarryoverGate(carryoverGateRef, myGeneration)
    }
  }, [user?.id])

  // Guest path: load the envelope whenever we are (re)entering guest mode.
  //
  // Deliberately keyed on `user?.id` alone, NOT `state.generation`: the
  // identity-change effect above (declared first, so it always runs first
  // within the same commit — React preserves per-component effect order)
  // may have just bumped generationRef.current and dispatched RESET this
  // same pass. Reading `state.generation` here would still see the
  // pre-RESET value until the resulting re-render lands, so `myGeneration`
  // is taken from the ref (already current) rather than from `state`.
  useEffect(() => {
    if (user) return
    const myGeneration = generationRef.current
    const envelope = loadEnvelope()
    dispatch({ type: 'GUEST_LOADED', generation: myGeneration, state: envelope.state })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id])

  // Signed-in path: the boot read. check_streak IS the login read — called
  // once per authenticated session (per sign-in), never once per app load
  // and never twice for the same session (spec §6.7). Fenced by generation,
  // not a plain boolean latch, so a second sign-in on a shared device gets
  // its own boot read. `myGeneration` is read from the ref for the same
  // same-commit-ordering reason as the guest-load effect above — on the
  // very first render of an already-signed-in session (a restored session
  // on app load), the identity effect's RESET dispatch and this effect's
  // read happen in the same pass, and `state.generation` would still be
  // stale by one render.
  useEffect(() => {
    if (!user) return
    const myGeneration = generationRef.current
    if (bootedGenerationsRef.current.has(myGeneration)) return
    bootedGenerationsRef.current.add(myGeneration)

    dispatch({ type: 'BOOT_PENDING', generation: myGeneration })

    const tzOffsetMinutes = -new Date().getTimezoneOffset()

    // The boot read goes through the same fenced retry wrapper as a write
    // (spec §6.7 groups "retry" under the same "Boot read, lifecycle,
    // ordering, retry" heading, and explicitly notes "a retry of a failed
    // boot call does not violate" the at-most-once-per-session rule — only
    // a second *successful* call would).
    callWithRetry({
      fn: () => io.checkStreak(tzOffsetMinutes),
      generationRef,
      myGeneration,
      timerSet: timerSetRef.current,
    })
      .then((result) => {
        if (generationRef.current !== myGeneration) return
        dispatch({ type: 'SNAPSHOT_APPLIED', generation: myGeneration, snapshot: result.snapshot })

        // The evolved-takes leg gets its OWN error handling and is deliberately
        // NOT chained into the boot .catch below. Sharing one .catch meant a
        // rejecting follow-up fetch dispatched BOOT_FAILED — which resets the
        // store to default scaffolding and so destroyed the snapshot that had
        // just been applied successfully, turning a cosmetic miss (no take
        // text) into total progress loss on screen. This is best-effort,
        // mirroring the post-completion refetch in completeOpinionBuilder:
        // BOOT_FAILED must stay reachable ONLY when the boot read itself fails.
        io.fetchOwnEvolvedTakes()
          .then((rows) => {
            if (generationRef.current !== myGeneration) return
            dispatch({ type: 'EVOLVED_TAKES_APPLIED', generation: myGeneration, rows })
          })
          .catch(() => {
            // The snapshot stands. Take text and bonus pills wait for the
            // next natural refresh (a completion refetch, or the next boot).
          })
      })
      .catch((err) => {
        if (err instanceof GenerationAbortedError) return
        if (generationRef.current !== myGeneration) return
        dispatch({ type: 'BOOT_FAILED', generation: myGeneration, error: err })
      })
      // C3 §4.1 ordering: the carry-over attempt runs after the boot read
      // SETTLES, either outcome — a failed boot does not gate it, because the
      // import's own S1 snapshot then becomes the recovery path that seeds the
      // store. Chained after the .catch (which swallows), so this runs on both
      // branches. It never blocks first paint: the boot read already resolved.
      .then(() => {
        if (generationRef.current !== myGeneration) return undefined
        const recorded = carryoverModeRef.current
        const mode = recorded.generation === myGeneration ? recorded.mode : null
        if (mode === null || carryoverAttemptedRef.current.has(myGeneration)) {
          // Disqualified before policy is even consulted — still release the
          // §4.6 gate, or a queued write waits forever.
          releaseCarryoverGate(carryoverGateRef, myGeneration)
          return undefined
        }
        // The §4.1 latch: effect-initiated attempts happen at most once per
        // generation, which is what makes StrictMode's double effects safe.
        carryoverAttemptedRef.current.add(myGeneration)
        return runCarryoverFlow({
          dispatch,
          generationRef,
          myGeneration,
          timerSet: timerSetRef.current,
          carryoverGateRef,
          userId: user.id,
          mode,
          userInitiated: false,
        })
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id])

  // ─── C3 §5 banner actions ────────────────────────────────────────────────
  //
  // [Save] (consent mode) and [Retry] (after a failure) are the SAME thing —
  // a user-initiated attempt, re-gated and re-fenced, exempt from the §4.1
  // attempt latch. They are exposed under two names because the banner shows
  // two different buttons, not because they do two different things.
  const startUserCarryover = useCallback(() => {
    const myGeneration = generationRef.current
    if (!user) return Promise.resolve(undefined)
    // Ignore a double-click while an attempt is already in flight.
    if (stateRef.current.carryover.status === 'pending') return Promise.resolve(undefined)

    // §4.6, consent mode: no gate exists until [Save] is clicked. Writes made
    // before consent simply make a later `progress_not_empty` honest, and
    // notice B surfaces it.
    const gate = carryoverGateRef.current
    if (!gate || gate.generation !== myGeneration) {
      openCarryoverGate(carryoverGateRef, myGeneration)
    }

    const recorded = carryoverModeRef.current
    return runCarryoverFlow({
      dispatch,
      generationRef,
      myGeneration,
      timerSet: timerSetRef.current,
      carryoverGateRef,
      userId: user.id,
      mode: recorded.generation === myGeneration ? recorded.mode : 'consent',
      userInitiated: true,
    })
  }, [user])

  // [Not now] — and the dismiss on an auto-dismissing success/notice banner.
  // Dismisses for THIS session only: no marker is written, so the offer may
  // recur next session. The §4.1 latch keeps it from recurring immediately.
  const dismissCarryover = useCallback(() => {
    dispatch({
      type: 'CARRYOVER_SET',
      generation: generationRef.current,
      carryover: idleCarryover(),
    })
  }, [])

  const completeFlashcards = useCallback(
    (topicId, level) => {
      const myGeneration = generationRef.current
      if (!user) {
        return Promise.resolve(
          performGuestWrite({
            dispatch,
            myGeneration,
            guestState: stateRef.current.guestState ?? emptyGuestState(),
            ruleFn: (s) => guestRules.completeFlashcards(s, topicId),
          }),
        )
      }
      return performWrite({
        dispatch,
        generationRef,
        myGeneration,
        timerSet: timerSetRef.current,
        carryoverGateRef,
        fn: () => io.completeFlashcards(topicId, level),
      })
    },
    [user],
  )

  const completeQuiz = useCallback(
    (topicId, level, answers) => {
      const myGeneration = generationRef.current
      if (!user) {
        return Promise.resolve(
          performGuestWrite({
            dispatch,
            myGeneration,
            guestState: stateRef.current.guestState ?? emptyGuestState(),
            ruleFn: (s) => guestRules.completeQuiz(s, topicId, level, answers),
          }),
        )
      }
      return performWrite({
        dispatch,
        generationRef,
        myGeneration,
        timerSet: timerSetRef.current,
        carryoverGateRef,
        fn: () => io.completeQuiz(topicId, level, answers),
      })
    },
    [user],
  )

  const completeOpinionBuilder = useCallback(
    (topicId, obId, coldTake, evolvedTake, isCustom) => {
      const myGeneration = generationRef.current
      if (!user) {
        return Promise.resolve(
          performGuestWrite({
            dispatch,
            myGeneration,
            guestState: stateRef.current.guestState ?? emptyGuestState(),
            ruleFn: (s) => guestRules.completeOpinionBuilder(s, topicId, obId, coldTake, evolvedTake, isCustom),
          }),
        )
      }
      return performWrite({
        dispatch,
        generationRef,
        myGeneration,
        timerSet: timerSetRef.current,
        carryoverGateRef,
        fn: () => io.completeOpinionBuilder(topicId, obId, coldTake, evolvedTake, isCustom),
      }).then((result) => {
        if (result === undefined) return result
        // A successful completion triggers a refetch so the take text and
        // bonus pill appear without a reload (spec §4.1) — fenced the same
        // way as the boot read.
        io.fetchOwnEvolvedTakes()
          .then((rows) => {
            if (generationRef.current !== myGeneration) return
            dispatch({ type: 'EVOLVED_TAKES_APPLIED', generation: myGeneration, rows })
          })
          .catch(() => {
            // Best-effort: the completion itself already succeeded and is
            // reflected in the snapshot-derived flags. A failed refetch
            // just means the take text/bonus pill wait for the next
            // natural refresh.
          })
        return result
      })
    },
    [user],
  )

  return {
    progress: state.view,
    status: state.status,
    lastError: state.lastError,
    // C3 §5. `save` and `retry` are deliberately the same function under two
    // names (see startUserCarryover).
    carryover: {
      status: state.carryover.status,
      noticeVariant: state.carryover.noticeVariant,
      xpAwarded: state.carryover.xpAwarded,
      save: startUserCarryover,
      retry: startUserCarryover,
      dismiss: dismissCarryover,
    },
    completeFlashcards,
    completeQuiz,
    completeOpinionBuilder,
  }
}

// ─── context (for D1/D2 — not wired into App.jsx by this chunk) ────────────

export const ProgressContext = createContext(undefined)

export function ProgressProvider({ user, children }) {
  const engine = useProgressEngine(user)
  // createElement, not JSX: this file is .js (per spec §2), and Vite's
  // esbuild JSX transform is only wired to .jsx/.tsx.
  return createElement(ProgressContext.Provider, { value: engine }, children)
}

export function useProgressContext() {
  const ctx = useContext(ProgressContext)
  if (ctx === undefined) {
    throw new Error('useProgressContext must be used within a ProgressProvider')
  }
  return ctx
}
