// src/data-layer/migrate.test.js
//
// Chunk: C3. Covers spec §7's "migrate policy" bucket: every §4.2 outcome row,
// §4.1 gating, all three §4.4 coverage checks in both directions, §4.7 v1-blob
// retirement, the §4.3 marker (including its write-failure fallback), and the
// §4.5 emission enumeration.
//
// Deliberately runs against REAL guest.js and REAL localStorage (jsdom): the
// defects this chunk exists to prevent are storage-level — an envelope
// resurrected by loadEnvelope(), a v1 blob left behind, a key cleared on the
// wrong row — and a mocked storage layer cannot show any of them. Only
// events.js is mocked, because emissions are an assertion target rather than
// an effect under test.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../lib/supabase.js', () => ({
  supabase: { rpc: vi.fn(), auth: { getUser: vi.fn() }, from: vi.fn() },
}))

vi.mock('./events.js', () => ({ logEvent: vi.fn() }))

import { logEvent } from './events.js'
import { DataLayerError } from './io.js'
import * as migrate from './migrate.js'

const V2_KEY = 'civic_envelope_v2'
const V1_KEY = 'civic_progress'
const V1_BACKUP_KEY = 'civic_progress_v1_backup'
const V2_CORRUPT_BACKUP_KEY = 'civic_envelope_v2_corrupt_backup'

const ANON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_A = 'user-a'
const USER_B = 'user-b'

function envelope(stateOverrides = {}) {
  return {
    v: 2,
    anon_id: ANON,
    created_at: '2026-01-01T00:00:00.000Z',
    state: {
      total_xp: 0,
      topics: {},
      opinion_builders: {},
      evolved_takes: [],
      baseline_done: false,
      ...stateOverrides,
    },
  }
}

// A guest who finished topic-1 level-1 flashcards + quiz and one opinion
// builder — the ordinary signup-carry-over case.
function workedEnvelope() {
  return envelope({
    total_xp: 425,
    topics: {
      immigration: {
        unlocked: true,
        currentLevel: 2,
        levels: { '1': { flashcardsComplete: true, quizComplete: true, quizScore: 5 } },
      },
    },
    opinion_builders: { 'imm-ob-01': { completed: true } },
    evolved_takes: [
      {
        opinion_builder_id: 'imm-ob-01',
        topic_id: 'immigration',
        cold_take: 'yes',
        evolved_take: 'my considered take',
        is_custom: true,
      },
    ],
  })
}

// SPARSE, server-shaped (C2's fixture discipline): topic entries carry
// `levels` and NO `unlocked` key — the server never writes one for a topic in
// progress. A fixture that helpfully added `unlocked: true` would pass against
// coverage logic that reads the wrong field.
function snapshot(overrides = {}) {
  return {
    total_xp: 0,
    streak: 1,
    streak_freezes: 0,
    last_login_date: null,
    tz_offset_minutes: 0,
    topics: {},
    opinion_builders: {},
    schema_version: 2,
    updated_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

function coveringSnapshot() {
  return snapshot({
    total_xp: 425,
    topics: {
      immigration: {
        currentLevel: 2,
        levels: { '1': { flashcardsComplete: true, quizComplete: true, quizScore: 5 } },
      },
    },
    opinion_builders: { 'imm-ob-01': { completed: true } },
  })
}

function coveringRows() {
  return [
    {
      opinion_builder_id: 'imm-ob-01',
      topic_id: 'immigration',
      cold_take: 'yes',
      evolved_take: 'my considered take',
      is_custom: true,
      xp_earned: 300,
    },
  ]
}

function seedEnvelope(env) {
  localStorage.setItem(V2_KEY, JSON.stringify(env))
}

// Drives runAttempt with injected transport doubles, mirroring what store.js
// passes in (both already wrapped in callWithRetry there).
function attempt({
  userId = USER_A,
  env = workedEnvelope(),
  importResult,
  importError,
  takeRows = [],
  takesError,
  isCurrent = () => true,
} = {}) {
  return migrate.runAttempt({
    userId,
    envelope: env,
    callImport: () => (importError ? Promise.reject(importError) : Promise.resolve(importResult)),
    fetchTakes: () => (takesError ? Promise.reject(takesError) : Promise.resolve(takeRows)),
    isCurrent,
  })
}

beforeEach(() => {
  localStorage.clear()
  migrate.__resetModuleState()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ═══ §4.1 gating ═══════════════════════════════════════════════════════════

describe('migrate — §4.1 gating', () => {
  it('with no envelope key at all, the gate refuses', () => {
    expect(migrate.hasEnvelopeKey()).toBe(false)
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: false, reason: 'no_envelope' })
  })

  it('REGRESSION: a legacy v1 blob with no v2 key never manufactures an envelope', () => {
    // The v1 defect this pins: testing existence via loadEnvelope() upgrades
    // the legacy blob into a fresh v2 envelope AND PERSISTS it
    // (guest.js:315-330), so the gate would inspect an artifact it had just
    // created itself and import a signed-in user's own guest history back into
    // their account, forever. The raw-key test is what makes that impossible.
    localStorage.setItem(
      V1_KEY,
      JSON.stringify({
        user: { totalXP: 425 },
        topics: { immigration: { unlocked: true, currentLevel: 2, levels: { 1: { flashcardsComplete: true } } } },
        opinionBuilders: { 'imm-ob-01': { completed: true, coldTake: 'yes', evolvedTake: 'text' } },
      }),
    )

    const gate = migrate.evaluateGate(USER_A)

    expect(gate).toMatchObject({ ok: false, reason: 'no_envelope' })
    expect(gate.envelope).toBeNull()
    // The whole point: nothing was written.
    expect(localStorage.getItem(V2_KEY)).toBeNull()
  })

  it('an empty-string value still counts as a present key', () => {
    localStorage.setItem(V2_KEY, '')
    expect(migrate.hasEnvelopeKey()).toBe(true)
  })

  it('a trivial envelope is refused', () => {
    seedEnvelope(envelope())
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: false, reason: 'trivial' })
  })

  it.each([
    ['a completed flashcard set', { topics: { immigration: { levels: { 1: { flashcardsComplete: true } } } } }],
    ['a completed quiz', { topics: { immigration: { levels: { 1: { quizComplete: true } } } } }],
    ['a completed opinion builder', { opinion_builders: { 'imm-ob-01': { completed: true } } }],
    ['an evolved-take entry', { evolved_takes: [{ opinion_builder_id: 'imm-ob-01', evolved_take: 'x' }] }],
    ['baseline_done alone', { baseline_done: true }],
  ])('%s makes an envelope non-trivial', (_label, stateOverrides) => {
    seedEnvelope(envelope(stateOverrides))
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: true, reason: null })
  })

  it('a baseline-only guest qualifies — the import is what links the 30-day pairing', () => {
    // 0008:472-475 links nuance_sessions rows by anon_id inside the import. A
    // baseline-only guest who never imports reads `baseline_missing` at day 30
    // and the paired measurement — the project's core metric — is lost.
    seedEnvelope(envelope({ baseline_done: true }))
    const gate = migrate.evaluateGate(USER_A)
    expect(gate.ok).toBe(true)
    expect(gate.envelope.state.baseline_done).toBe(true)
  })

  it('a terminal-refusal marker gates that user and ONLY that user', () => {
    seedEnvelope(workedEnvelope())
    migrate.writeMarker(USER_A, 'progress_not_empty')

    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: false, reason: 'marker' })
    // A shared device: user B's own carry-over must be unaffected.
    expect(migrate.evaluateGate(USER_B)).toMatchObject({ ok: true })
    expect(localStorage.getItem(`civic_carryover_v1:${USER_A}`)).toContain('progress_not_empty')
    expect(localStorage.getItem(`civic_carryover_v1:${USER_B}`)).toBeNull()
  })

  it('a corrupt marker reads as absent rather than refusing forever', () => {
    seedEnvelope(workedEnvelope())
    localStorage.setItem(`civic_carryover_v1:${USER_A}`, '{not json')
    expect(migrate.readMarker(USER_A)).toBeNull()
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: true })
  })

  it('session suppression gates without a marker on disk', () => {
    seedEnvelope(workedEnvelope())
    migrate.suppressForSession(USER_A)
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: false, reason: 'suppressed' })
    expect(localStorage.getItem(`civic_carryover_v1:${USER_A}`)).toBeNull()
  })

  it('a null anon_id disqualifies with the user-visible reason (notice C), never silently', () => {
    // The only way an envelope reaches the gate with a null anon_id: a browser
    // without crypto.randomUUID (guest.js mints with CSPRNG only, no
    // fallback). Built here through the real upgrader rather than by hand,
    // because a hand-written {anon_id: null} envelope fails validateEnvelope
    // and would be quarantined before the gate ever saw it.
    vi.stubGlobal('crypto', {})
    localStorage.setItem(V2_KEY, '{corrupt')
    localStorage.setItem(
      V1_KEY,
      JSON.stringify({
        user: { totalXP: 100 },
        topics: { immigration: { unlocked: true, levels: { 1: { flashcardsComplete: true } } } },
        opinionBuilders: {},
      }),
    )

    const gate = migrate.evaluateGate(USER_A)

    expect(gate).toMatchObject({ ok: false, reason: 'null_anon_id' })
    expect(gate.envelope.anon_id).toBeNull()
  })

  it('the signup stamp is per-user and is CONSUMED on read (auto fires once)', () => {
    expect(migrate.consumeSignupStamp(USER_A)).toBe(false)

    migrate.recordSignup(USER_A)
    expect(migrate.consumeSignupStamp(USER_B)).toBe(false) // not this user's signup
    expect(migrate.consumeSignupStamp(USER_A)).toBe(true)
    // Consumed: a later sign-out/sign-in in the same page session is a new
    // session and must fall back to consent mode.
    expect(migrate.consumeSignupStamp(USER_A)).toBe(false)
  })

  it('recordSignup(null) — email confirmation ON — never arms auto mode', () => {
    migrate.recordSignup(null)
    expect(migrate.consumeSignupStamp(null)).toBe(false)
    expect(migrate.consumeSignupStamp(USER_A)).toBe(false)
  })
})

// ═══ §4.4 coverage — all three checks, both directions ═════════════════════

describe('migrate — §4.4 coverage check', () => {
  it('passes when flags and take text are both fully covered', () => {
    expect(migrate.coverageCheck(workedEnvelope(), coveringSnapshot(), coveringRows())).toEqual({
      ok: true,
      failed: null,
    })
  })

  it('BLOCKER: baseline_done never clears, even when flags and takes both pass', () => {
    // The v2 round-2 blocker. The replay path returns at 0008:141-146, before
    // the baseline linking at 0008:472-475 — it writes nothing and links
    // nothing, so a replayed import cannot have linked THIS envelope's
    // anon_id, while checks 1 and 2 pass vacuously. Clearing here severs the
    // anon_id the 30-day pairing keys on.
    const env = workedEnvelope()
    env.state.baseline_done = true

    const result = migrate.coverageCheck(env, coveringSnapshot(), coveringRows())

    expect(result).toEqual({ ok: false, failed: 'baseline' })
  })

  it('a baseline-only envelope fails vacuous coverage rather than passing it', () => {
    // No flags and no takes: checks 1 and 2 have nothing to disprove. Only
    // check 0 stands between this envelope and destruction.
    const env = envelope({ baseline_done: true })
    expect(migrate.coverageCheck(env, snapshot(), [])).toEqual({ ok: false, failed: 'baseline' })
  })

  it('fails when a claimed flashcard flag is absent from the snapshot', () => {
    const server = coveringSnapshot()
    server.topics.immigration.levels['1'].flashcardsComplete = false
    expect(migrate.coverageCheck(workedEnvelope(), server, coveringRows())).toEqual({
      ok: false,
      failed: 'flags',
    })
  })

  it('fails when a claimed quiz flag is absent from the snapshot', () => {
    const server = coveringSnapshot()
    delete server.topics.immigration.levels['1'].quizComplete
    expect(migrate.coverageCheck(workedEnvelope(), server, coveringRows())).toEqual({
      ok: false,
      failed: 'flags',
    })
  })

  it('fails when the snapshot has no entry for a topic the envelope claims', () => {
    const server = coveringSnapshot()
    server.topics = {}
    expect(migrate.coverageCheck(workedEnvelope(), server, coveringRows())).toEqual({
      ok: false,
      failed: 'flags',
    })
  })

  it('fails when a claimed opinion-builder completion is absent from the snapshot', () => {
    const server = coveringSnapshot()
    server.opinion_builders = {}
    expect(migrate.coverageCheck(workedEnvelope(), server, coveringRows())).toEqual({
      ok: false,
      failed: 'flags',
    })
  })

  it('BLOCKER-1 SHAPE: identical flags but a NEW take text fails coverage', () => {
    // The exact dangerous sequence: the guest replays ground the account
    // already covers (so every flag matches) while writing a take the server
    // never stored. Flags alone say "safe to clear"; the take text is the only
    // thing that says otherwise.
    const rows = coveringRows()
    rows[0].evolved_take = 'the take the server actually stored'
    expect(migrate.coverageCheck(workedEnvelope(), coveringSnapshot(), rows)).toEqual({
      ok: false,
      failed: 'takes',
    })
  })

  it('take matching is exact — whitespace is not equivalence', () => {
    const rows = coveringRows()
    rows[0].evolved_take = 'my considered take '
    expect(migrate.coverageCheck(workedEnvelope(), coveringSnapshot(), rows).failed).toBe('takes')
  })

  it('fails when the matching text sits under a DIFFERENT opinion builder', () => {
    const rows = coveringRows()
    rows[0].opinion_builder_id = 'imm-ob-02'
    expect(migrate.coverageCheck(workedEnvelope(), coveringSnapshot(), rows).failed).toBe('takes')
  })

  it('fails when the account has no take rows at all', () => {
    expect(migrate.coverageCheck(workedEnvelope(), coveringSnapshot(), []).failed).toBe('takes')
  })
})

// ═══ §4.2 outcome table — every row ════════════════════════════════════════

describe('migrate — §4.2 row 1: success with an award', () => {
  it('retires BOTH storage layers, applies the snapshot, emits import_completed only', async () => {
    seedEnvelope(workedEnvelope())
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')

    const result = await attempt({
      importResult: { snapshot: coveringSnapshot(), xp_awarded: 425 },
      takeRows: coveringRows(),
    })

    expect(result).toMatchObject({ status: 'success', xpAwarded: 425, noticeVariant: null })
    expect(result.snapshot.total_xp).toBe(425)
    expect(localStorage.getItem(V2_KEY)).toBeNull()
    expect(localStorage.getItem(V1_KEY)).toBeNull() // §4.7 / D-035
    expect(logEvent).toHaveBeenCalledTimes(1)
    expect(logEvent).toHaveBeenCalledWith('import_completed', {})
  })

  it('§4.5b: the post-success take refresh fires and its rows come back for the store', async () => {
    seedEnvelope(workedEnvelope())
    const fetchTakes = vi.fn().mockResolvedValue(coveringRows())

    const result = await migrate.runAttempt({
      userId: USER_A,
      envelope: workedEnvelope(),
      callImport: () => Promise.resolve({ snapshot: coveringSnapshot(), xp_awarded: 425 }),
      fetchTakes,
      isCurrent: () => true,
    })

    // Without this refresh, imported take text and bonus pills stay invisible
    // until the next boot.
    expect(fetchTakes).toHaveBeenCalledTimes(1)
    expect(result.takeRows).toEqual(coveringRows())
  })

  it('§4.5b is fenced: rows fetched after a generation change are dropped, the import still stands', async () => {
    seedEnvelope(workedEnvelope())
    let current = true

    const result = await migrate.runAttempt({
      userId: USER_A,
      envelope: workedEnvelope(),
      callImport: () => Promise.resolve({ snapshot: coveringSnapshot(), xp_awarded: 425 }),
      fetchTakes: () => {
        current = false // the identity moved while the refresh was in flight
        return Promise.resolve(coveringRows())
      },
      isCurrent: () => current,
    })

    expect(result.status).toBe('success')
    expect(result.takeRows).toBeNull()
    expect(localStorage.getItem(V2_KEY)).toBeNull() // the import itself is untouched
  })

  it('a failing §4.5b refresh never downgrades a completed import', async () => {
    seedEnvelope(workedEnvelope())

    const result = await attempt({
      importResult: { snapshot: coveringSnapshot(), xp_awarded: 425 },
      takesError: new DataLayerError('internal', true),
    })

    expect(result.status).toBe('success')
    expect(result.takeRows).toBeNull()
    expect(localStorage.getItem(V2_KEY)).toBeNull()
    expect(logEvent).toHaveBeenCalledTimes(1)
    expect(logEvent).toHaveBeenCalledWith('import_completed', {})
  })
})

describe('migrate — §4.2 row 2: replay whose coverage is proven', () => {
  it('retires both layers and reports success without an XP figure', async () => {
    seedEnvelope(workedEnvelope())
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')

    const result = await attempt({
      importResult: { snapshot: coveringSnapshot(), xp_awarded: 0 },
      takeRows: coveringRows(),
    })

    expect(result).toMatchObject({ status: 'success', xpAwarded: 0 })
    expect(localStorage.getItem(V2_KEY)).toBeNull()
    expect(localStorage.getItem(V1_KEY)).toBeNull()
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_completed', {})
  })
})

describe('migrate — §4.2 row 3: replay whose coverage fails', () => {
  it('KEEPS both layers, marks, and shows notice A', async () => {
    const env = workedEnvelope()
    seedEnvelope(env)
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')
    const rows = coveringRows()
    rows[0].evolved_take = 'what the server actually has'

    const result = await attempt({
      env,
      importResult: { snapshot: coveringSnapshot(), xp_awarded: 0 },
      takeRows: rows,
    })

    expect(result).toMatchObject({ status: 'notice', noticeVariant: 'A' })
    expect(localStorage.getItem(V2_KEY)).not.toBeNull() // the guest's work survives
    expect(localStorage.getItem(V1_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER_A)).toMatchObject({ outcome: 'coverage_failed' })
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_failed', { code: 'coverage_failed' })
  })

  it('a baseline-carrying envelope is kept on a zero-XP replay (the v2 blocker, end to end)', async () => {
    const env = workedEnvelope()
    env.state.baseline_done = true
    seedEnvelope(env)

    const result = await attempt({
      env,
      importResult: { snapshot: coveringSnapshot(), xp_awarded: 0 },
      takeRows: coveringRows(), // flags AND takes both cover — only check 0 saves it
    })

    expect(result).toMatchObject({ status: 'notice', noticeVariant: 'A' })
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    // The anon_id the 30-day pairing keys on is still on this device.
    expect(JSON.parse(localStorage.getItem(V2_KEY)).anon_id).toBe(ANON)
  })
})

describe('migrate — §4.2 rows 4-6: deterministic server refusals', () => {
  it('progress_not_empty keeps everything, marks, and shows notice B', async () => {
    seedEnvelope(workedEnvelope())

    const result = await attempt({ importError: new DataLayerError('progress_not_empty', false) })

    expect(result).toMatchObject({ status: 'notice', noticeVariant: 'B' })
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER_A)).toMatchObject({ outcome: 'progress_not_empty' })
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_failed', { code: 'progress_not_empty' })
  })

  it.each(['invalid_snapshot', 'invalid_params'])('%s keeps everything, marks, and shows notice C', async (code) => {
    seedEnvelope(workedEnvelope())

    const result = await attempt({ importError: new DataLayerError(code, false) })

    expect(result).toMatchObject({ status: 'notice', noticeVariant: 'C' })
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER_A)).toMatchObject({ outcome: code })
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_failed', { code })
  })

  it('not_authenticated keeps everything, writes NO marker, shows nothing, emits NOTHING', async () => {
    // A session that expired mid-attempt is the auth layer's problem. A marker
    // would permanently forfeit a carry-over that was never actually refused,
    // and an authed analytics event under an expired session is exactly what
    // §4.5 excludes.
    seedEnvelope(workedEnvelope())

    const result = await attempt({ importError: new DataLayerError('not_authenticated', false) })

    expect(result).toMatchObject({ status: 'idle', noticeVariant: null })
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER_A)).toBeNull()
    expect(logEvent).not.toHaveBeenCalled()
    // And the next session genuinely re-offers.
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: true })
  })
})

describe('migrate — §4.2 rows 7-8: failures worth retrying', () => {
  it('transport exhaustion keeps everything, writes no marker, and shows the failure banner', async () => {
    seedEnvelope(workedEnvelope())

    const result = await attempt({ importError: new DataLayerError('internal', true) })

    expect(result).toMatchObject({ status: 'failed', noticeVariant: null })
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER_A)).toBeNull()
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_failed', { code: 'transport' })
  })

  it('a non-retryable internal fault shows the same banner under the internal token', async () => {
    seedEnvelope(workedEnvelope())

    const result = await attempt({ importError: new DataLayerError('internal', false) })

    expect(result.status).toBe('failed')
    expect(migrate.readMarker(USER_A)).toBeNull()
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_failed', { code: 'internal' })
  })

  it('an unrecognised code is treated as internal, never as a refusal to mark', async () => {
    seedEnvelope(workedEnvelope())
    const result = await attempt({ importError: new DataLayerError('something_new', false) })
    expect(result.status).toBe('failed')
    expect(migrate.readMarker(USER_A)).toBeNull()
  })
})

describe('migrate — §4.2 row 9: generation change mid-flight', () => {
  it('keeps everything, marks nothing, emits nothing, and reports no banner', async () => {
    seedEnvelope(workedEnvelope())
    let current = true

    const result = await migrate.runAttempt({
      userId: USER_A,
      envelope: workedEnvelope(),
      callImport: () => {
        current = false // a sign-out / user switch landed while in flight
        return Promise.resolve({ snapshot: coveringSnapshot(), xp_awarded: 425 })
      },
      fetchTakes: () => Promise.resolve(coveringRows()),
      isCurrent: () => current,
    })

    expect(result).toMatchObject({ status: 'idle', noticeVariant: null, snapshot: null })
    // The decisive assertion: a stale success must never destroy local work.
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER_A)).toBeNull()
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('an abandoned request that rejects after the switch is equally silent', async () => {
    seedEnvelope(workedEnvelope())
    let current = true

    const result = await migrate.runAttempt({
      userId: USER_A,
      envelope: workedEnvelope(),
      callImport: () => {
        current = false
        return Promise.reject(new Error('generation changed — request abandoned before send'))
      },
      fetchTakes: () => Promise.resolve([]),
      isCurrent: () => current,
    })

    expect(result.status).toBe('idle')
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(logEvent).not.toHaveBeenCalled()
  })
})

describe('migrate — §4.4 fetch failure during check 2', () => {
  it('clears nothing, marks nothing, and shows the failure banner', async () => {
    seedEnvelope(workedEnvelope())
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')

    const result = await attempt({
      importResult: { snapshot: coveringSnapshot(), xp_awarded: 0 },
      takesError: new DataLayerError('internal', true),
    })

    expect(result.status).toBe('failed')
    // "The check did not pass" is NOT "the check failed": no marker, so the
    // retry path (a replay, idempotent server-side) can still succeed later.
    expect(migrate.readMarker(USER_A)).toBeNull()
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(localStorage.getItem(V1_KEY)).not.toBeNull()
    expect(logEvent).toHaveBeenCalledExactlyOnceWith('import_failed', { code: 'transport' })
  })
})

// ═══ §4.7 retirement + §4.3 marker mechanics ═══════════════════════════════

describe('migrate — §4.7 legacy v1 retirement (D-035)', () => {
  it('retires exactly the two live keys and never the backups', () => {
    seedEnvelope(workedEnvelope())
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')
    localStorage.setItem(V1_BACKUP_KEY, 'corrupt-v1-original')
    localStorage.setItem(V2_CORRUPT_BACKUP_KEY, 'corrupt-v2-original')
    localStorage.setItem('hasSeenWelcome', '1')

    migrate.retireGuestStorage()

    expect(localStorage.getItem(V2_KEY)).toBeNull()
    expect(localStorage.getItem(V1_KEY)).toBeNull()
    // Forensic copies and unrelated app keys are not ours to delete.
    expect(localStorage.getItem(V1_BACKUP_KEY)).toBe('corrupt-v1-original')
    expect(localStorage.getItem(V2_CORRUPT_BACKUP_KEY)).toBe('corrupt-v2-original')
    expect(localStorage.getItem('hasSeenWelcome')).toBe('1')
  })

  it('BLOCKER-2 DEAD: after a clearing row the next gate finds nothing to import', async () => {
    // Without the v1 removal, loadEnvelope() resurrects and PERSISTS a fresh
    // qualifying envelope from `civic_progress` on the next call, and every
    // pre-rebuild user loops import -> clear -> resurrect -> banner forever.
    seedEnvelope(workedEnvelope())
    localStorage.setItem(
      V1_KEY,
      JSON.stringify({
        user: { totalXP: 425 },
        topics: { immigration: { unlocked: true, levels: { 1: { flashcardsComplete: true, quizComplete: true } } } },
        opinionBuilders: { 'imm-ob-01': { completed: true, coldTake: 'yes', evolvedTake: 'text' } },
      }),
    )

    await attempt({ importResult: { snapshot: coveringSnapshot(), xp_awarded: 425 }, takeRows: coveringRows() })

    const gate = migrate.evaluateGate(USER_A)
    expect(gate).toMatchObject({ ok: false, reason: 'no_envelope' })
    expect(localStorage.getItem(V2_KEY)).toBeNull()
  })

  it('a non-clearing row leaves both layers exactly where they were', async () => {
    seedEnvelope(workedEnvelope())
    const v1 = '{"user":{"totalXP":425}}'
    localStorage.setItem(V1_KEY, v1)
    const before = localStorage.getItem(V2_KEY)

    await attempt({ importError: new DataLayerError('progress_not_empty', false) })

    expect(localStorage.getItem(V2_KEY)).toBe(before)
    expect(localStorage.getItem(V1_KEY)).toBe(v1)
  })
})

describe('migrate — §4.3 marker write failure', () => {
  it('falls back to session-scoped suppression so the notice shows once, not on every screen', async () => {
    seedEnvelope(workedEnvelope())
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    const result = await attempt({ importError: new DataLayerError('progress_not_empty', false) })

    expect(result).toMatchObject({ status: 'notice', noticeVariant: 'B' })
    expect(migrate.readMarker(USER_A)).toBeNull() // nothing on disk
    expect(migrate.isSessionSuppressed(USER_A)).toBe(true)

    setItem.mockRestore()

    // Suppressed for the rest of THIS session…
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: false, reason: 'suppressed' })
    // …and only this session: a reload clears module state and re-offers.
    migrate.__resetModuleState()
    expect(migrate.evaluateGate(USER_A)).toMatchObject({ ok: true })
  })

  it('suppression is per-user, like the marker', async () => {
    seedEnvelope(workedEnvelope())
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    await attempt({ importError: new DataLayerError('progress_not_empty', false) })
    setItem.mockRestore()

    expect(migrate.isSessionSuppressed(USER_A)).toBe(true)
    expect(migrate.isSessionSuppressed(USER_B)).toBe(false)
    expect(migrate.evaluateGate(USER_B)).toMatchObject({ ok: true })
  })
})

// ═══ §4.5 emission enumeration ═════════════════════════════════════════════

describe('migrate — §4.5 funnel emissions, enumerated', () => {
  it('emits only the two allowlisted names, and never envelope content', async () => {
    seedEnvelope(workedEnvelope())
    await attempt({ importResult: { snapshot: coveringSnapshot(), xp_awarded: 425 }, takeRows: coveringRows() })

    migrate.__resetModuleState()
    localStorage.clear()
    seedEnvelope(workedEnvelope())
    await attempt({ importError: new DataLayerError('progress_not_empty', false) })

    const names = logEvent.mock.calls.map(([name]) => name)
    expect(names).toEqual(['import_completed', 'import_failed'])
    // `carryover_rejected` is NOT on the frozen allowlist (0008:539-547) and
    // must never be sent.
    expect(names).not.toContain('carryover_rejected')

    for (const [, props] of logEvent.mock.calls) {
      expect(Object.keys(props).every((k) => k === 'code')).toBe(true)
      expect(JSON.stringify(props)).not.toContain('my considered take')
      expect(JSON.stringify(props)).not.toContain(ANON)
    }
  })

  it('emits no event with an anonymous signal — these are authenticated calls', async () => {
    seedEnvelope(workedEnvelope())
    await attempt({ importResult: { snapshot: coveringSnapshot(), xp_awarded: 425 }, takeRows: coveringRows() })
    // A third argument of { anonymous: true } would attach the guest's
    // anonymous id to an authenticated event, linking the two identities in
    // the analytics store — precisely what the anonymous id exists to prevent.
    for (const call of logEvent.mock.calls) {
      expect(call[2]).toBeUndefined()
    }
  })
})
