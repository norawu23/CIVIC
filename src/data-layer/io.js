// src/data-layer/io.js
//
// Chunk: C2 — see docs/specs/C2-data-layer.md for the contract.
//
// Every Supabase call in the app (outside useAuth.js's auth calls and
// AdminScreen.jsx, §9) goes through this module. It wraps exactly the nine
// RPCs frozen by docs/specs/WS-B-signatures.md §3/§5 — no more, no fewer —
// plus the own-row `profiles`/`evolved_takes` reads/writes ARCHITECTURE §2.3
// permits directly (§4.1). `io.js` and `useAuth.js` are the only modules in
// `src/` that may import the supabase client (AdminScreen.jsx excepted, §9).
//
// The ninth wrapper is `importGuestSnapshot` (C3 spec §2). C2 §4.1 wrapped
// eight and explicitly deferred this one to C3, the chunk that owns the
// carry-over flow; the count in the line above moved with it. The other two
// RPCs C2 deferred (`submit_nuance_session`, `delete_account`) still belong
// to their own chunks and are still absent.
//
// Error convention (contract §6, spec §3.1): every failure — RPC or direct
// table op — surfaces to the caller as a DataLayerError with exactly one of
// the 14 registry codes, or 'internal'. `retryable` is true ONLY for a
// transport failure that never reached PostgREST; a deterministic server
// refusal (any recognised or unrecognised code) is never retryable, because
// retrying it produces the same answer and would mask a bug.
//
// How we tell them apart (spec §3.1's discriminator, corrected in v4.1 by
// D-034): the pinned @supabase/postgrest-js@2.108.2 **never throws** on a
// dropped connection. It catches the fetch rejection internally and RESOLVES
// to `{ data: null, error: { message, code: '' }, status: 0 }`
// (PostgrestBuilder.ts:390-456). So the discriminator is the **absence of a
// PostgREST answer**: `status === 0` (no HTTP response reached us) and no
// registry token in `error.message`. Anything carrying a non-zero status is a
// server answer, however unrecognisable, and is never retryable.
//
// Two things this deliberately does NOT do, both banned by §3.1:
//   - classify by JavaScript error type (`instanceof TypeError` never matches
//     this client's resolved shape, so the check silently never fired);
//   - match on message text (locale- and runtime-dependent).
// A *thrown* error is therefore `internal`, non-retryable: with this client a
// throw means a client-side fault, not a dropped connection, and retrying it
// cannot help. Misclassifying either way is a defect — retrying a
// deterministic refusal masks a bug, and not retrying a dropped connection
// loses the user's work.

import { z } from 'zod'
import { supabase } from '../lib/supabase.js'

// ─── Error type ─────────────────────────────────────────────────────────────

// The frozen 14-code registry (WS-B-signatures.md §6). Additions are
// decisions.md events — this list is not ours to extend.
export const ERROR_CODES = [
  'not_authenticated',
  'invalid_params',
  'unknown_topic',
  'locked_topic',
  'invalid_answers',
  'unknown_ob',
  'rate_limited',
  'anon_id_linked',
  'baseline_missing',
  'baseline_too_recent',
  'progress_not_empty',
  'invalid_snapshot',
  'event_not_allowed',
  'event_quota_exceeded',
]

const ERROR_CODE_SET = new Set(ERROR_CODES)

export class DataLayerError extends Error {
  constructor(code, retryable, cause) {
    super(code)
    this.name = 'DataLayerError'
    this.code = code
    this.retryable = retryable === true
    this.cause = cause
  }
}

// The §3.1 discriminator, applied to a RESOLVED PostgREST result: no HTTP
// response reached the client (`status === 0`) and the error carries no
// registry token. The token check is a guard, not decoration — a registry
// token proves PostgREST answered, so it is a deterministic refusal even if
// the status somehow reads 0, and retrying it would mask a bug.
function isTransportFailure(status, error) {
  return status === 0 && !ERROR_CODE_SET.has(error?.message)
}

function codeFromMessage(message) {
  return ERROR_CODE_SET.has(message) ? message : 'internal'
}

// Turns a resolved PostgREST `{ error, status }` pair into the DataLayerError
// the caller sees. Used by both the RPC path and the table-op paths so the
// two can never drift apart in how they classify retryability.
function errorFromPostgrestResult(error, status) {
  if (isTransportFailure(status, error)) {
    return new DataLayerError('internal', true, error)
  }
  return new DataLayerError(codeFromMessage(error?.message), false, error)
}

// ─── progress_snapshot — the canonical shape (contract §2) ─────────────────

export const progressSnapshotSchema = z.object({
  total_xp: z.number().int().nonnegative(),
  streak: z.number().int().nonnegative(),
  streak_freezes: z.union([z.literal(0), z.literal(1)]),
  last_login_date: z.string().nullable(),
  tz_offset_minutes: z.number().int().min(-840).max(840),
  topics: z.record(z.string(), z.any()),
  opinion_builders: z.record(z.string(), z.any()),
  schema_version: z.number().int(),
  updated_at: z.string(),
})

// ─── Return shapes (contract §3) ────────────────────────────────────────────

const s1Schema = z.object({
  snapshot: progressSnapshotSchema,
  xp_awarded: z.number().int().nonnegative(),
})

const s1QuizSchema = s1Schema.extend({
  n_correct: z.number().int().nonnegative(),
})

const s1StreakSchema = s1Schema.extend({
  streak_event: z.enum(['started', 'same_day', 'extended', 'freeze_spent', 'reset']),
  freeze_awarded: z.boolean(),
})

const s2AcceptedSchema = z.object({
  accepted: z.literal(true),
})

const s3Schema = z.union([
  z.object({ n: z.number().int(), gated: z.literal(true) }),
  z.object({
    n: z.number().int(),
    gated: z.literal(false),
    cold: z.object({ yes: z.number().int(), no: z.number().int() }),
    evolved: z.array(z.object({ take: z.string(), count: z.number().int() })),
    custom_count: z.number().int(),
  }),
])

// ─── RPC transport ───────────────────────────────────────────────────────────

async function callRpc(name, params, schema) {
  let data, error, status
  try {
    const result = await supabase.rpc(name, params)
    data = result.data
    error = result.error
    // `status` is the transport discriminator (§3.1) — capturing it is the
    // whole point: a dropped connection arrives here as a resolved result
    // with status 0, never as a throw.
    status = result.status
  } catch (err) {
    // NOT the transport path: this client resolves rather than throws on a
    // dropped connection (module header), so a throw is a client-side fault
    // that retrying cannot fix.
    throw new DataLayerError('internal', false, err)
  }

  if (error) {
    throw errorFromPostgrestResult(error, status)
  }

  const parsed = schema.safeParse(data)
  if (!parsed.success) {
    // A shape mismatch is a client-side `internal` error, never a corrupt
    // store (spec §4.1).
    throw new DataLayerError('internal', false, parsed.error)
  }
  return parsed.data
}

// ─── The nine wrapped RPCs (spec §4.1 + C3 §2 — no more, no fewer) ──────────

export function completeFlashcards(topicId, level) {
  return callRpc('complete_flashcards', { topic_id: topicId, level }, s1Schema)
}

export function completeQuiz(topicId, level, answers) {
  return callRpc('complete_quiz', { topic_id: topicId, level, answers }, s1QuizSchema)
}

export function completeLevel2(topicId) {
  return callRpc('complete_level2', { topic_id: topicId }, s1Schema)
}

export function completeLevel3Cards(topicId) {
  return callRpc('complete_level3_cards', { topic_id: topicId }, s1Schema)
}

export function checkStreak(tzOffsetMinutes) {
  return callRpc('check_streak', { tz_offset_minutes: tzOffsetMinutes }, s1StreakSchema)
}

export function completeOpinionBuilder(topicId, obId, coldTake, evolvedTake, isCustom) {
  return callRpc(
    'complete_opinion_builder',
    {
      topic_id: topicId,
      ob_id: obId,
      cold_take: coldTake,
      evolved_take: evolvedTake,
      is_custom: isCustom,
    },
    s1Schema,
  )
}

export function getObComparison(obId) {
  return callRpc('get_ob_comparison', { ob_id: obId }, s3Schema)
}

// import_guest_snapshot takes the ENTIRE guest envelope v2 as its single
// `snapshot` param — not `envelope.state` (WS-B §5 freeze inventory, D-011
// ruling 1; the function reads `snapshot->'v'` and `snapshot->'anon_id'` at
// 0008:152-175, both of which live on the envelope, not on state). The
// parameter is named `snapshot` on the wire and the argument is named
// `envelope` here on purpose: the mismatch is the contract's, and hiding it
// behind a matching local name would make the wrong shape look right.
// Returns S1 — the same schema as every other awarding RPC (C3 §3).
export function importGuestSnapshot(envelope) {
  return callRpc('import_guest_snapshot', { snapshot: envelope }, s1Schema)
}

// logEvent's anon_id injection lives in events.js (§4.4) — this wrapper is
// the raw transport only, so events.js can stay the single place that knows
// about anonymous identity.
export function logEvent(name, props) {
  return callRpc('log_event', { name, props }, s2AcceptedSchema)
}

// ─── Own-row profile / evolved-takes ops (§4.1) ─────────────────────────────
// Not RPCs — direct `profiles`/`evolved_takes` table ops, permitted by
// ARCHITECTURE §2.3 own-row policies, centralised here out of ProfileScreen.
// Each resolves the caller's own id via supabase.auth.getUser() rather than
// requiring it be threaded in from the caller, and wraps any failure into the
// same DataLayerError surface the RPC wrappers use, so callers never branch
// on two different error shapes.

async function ownUserId() {
  const { data, error } = await supabase.auth.getUser()
  if (error || !data?.user) {
    throw new DataLayerError('not_authenticated', false, error)
  }
  return data.user.id
}

// Table ops go through the identical postgrest-js builder as the RPCs, so a
// dropped connection resolves to the same `{ error, status: 0 }` shape and
// gets the same classification — hence tableFailure() below, which each op
// must use INSTEAD of `throw error`. Throwing the raw PostgrestError would
// drop `status` on the floor and lose the discriminator (§3.1).
function tableFailure(error, status) {
  // A table op never returns a registry token — the 14 codes are the RPCs'
  // vocabulary — so the code is always `internal`; only retryability varies.
  return new DataLayerError('internal', isTransportFailure(status, error), error)
}

function wrapTableError(err) {
  if (err instanceof DataLayerError) return err
  // A throw is a client-side fault, not a dropped connection (module header).
  return new DataLayerError('internal', false, err)
}

// fetchOwnProfile() selects `created_at` in addition to `username`/
// `avatar_id` — ProfileScreen renders "Member since" from it
// (ProfileScreen.jsx:264, 288); a minimal implementation silently blanks
// that line (spec §4.1).
export async function fetchOwnProfile() {
  try {
    const userId = await ownUserId()
    const { data, error, status } = await supabase
      .from('profiles')
      .select('username, avatar_id, created_at')
      .eq('id', userId)
      .single()
    if (error) throw tableFailure(error, status)
    return data
  } catch (err) {
    throw wrapTableError(err)
  }
}

export async function updateOwnProfile({ username, avatar_id }) {
  try {
    const userId = await ownUserId()
    const patch = {}
    if (username !== undefined) patch.username = username
    if (avatar_id !== undefined) patch.avatar_id = avatar_id
    const { data, error, status } = await supabase
      .from('profiles')
      .update(patch)
      .eq('id', userId)
      .select('username, avatar_id, created_at')
      .single()
    if (error) throw tableFailure(error, status)
    return data
  } catch (err) {
    throw wrapTableError(err)
  }
}

// fetchOwnEvolvedTakes() reads the server-written xp_earned column (§6.2) —
// the snapshot only carries completion flags, so this is the one place the
// view's per-OB xpEarned for signed-in users comes from. Called at boot AND
// after every successful completeOpinionBuilder (both generation-fenced by
// the caller in store.js) — a boot-only fetch would leave a just-completed
// opinion builder showing no take text/bonus pill until the next app load.
export async function fetchOwnEvolvedTakes() {
  try {
    const userId = await ownUserId()
    const { data, error, status } = await supabase
      .from('evolved_takes')
      .select('topic_id, opinion_builder_id, cold_take, evolved_take, is_custom, xp_earned, created_at')
      .eq('user_id', userId)
    if (error) throw tableFailure(error, status)
    return data ?? []
  } catch (err) {
    throw wrapTableError(err)
  }
}
