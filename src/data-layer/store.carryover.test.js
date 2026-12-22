// src/data-layer/store.carryover.test.js
//
// Chunk: C3. Covers spec §7's "engine integration", "serialization" and
// "smoke2" buckets: the attempt runs after the boot read settles (either
// outcome), the S1 snapshot applies through the standard ordering path, a
// generation change mid-flight discards everything, StrictMode attempts
// exactly once, the §4.6 write gate holds writes from generation start and
// releases on both settlement and disqualification, and retry timers are
// cancelled on reset.
//
// io.js is mocked (no network); guest.js, guest-rules.js and migrate.js are
// REAL, running against jsdom's localStorage — the point of these tests is the
// seam between the engine and the storage policy, which a mocked migrate would
// hide entirely.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, StrictMode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'

vi.mock('../lib/supabase.js', () => ({
  supabase: { rpc: vi.fn(), auth: { getUser: vi.fn() }, from: vi.fn() },
}))

vi.mock('./io.js', async () => {
  const actual = await vi.importActual('./io.js')
  return {
    ...actual,
    checkStreak: vi.fn(),
    fetchOwnEvolvedTakes: vi.fn(),
    importGuestSnapshot: vi.fn(),
    completeFlashcards: vi.fn(),
    completeQuiz: vi.fn(),
    completeOpinionBuilder: vi.fn(),
  }
})

vi.mock('./events.js', () => ({ logEvent: vi.fn() }))

import * as io from './io.js'
import { DataLayerError } from './io.js'
import * as migrate from './migrate.js'
import { useProgress } from '../hooks/useProgress.js'
import { TOPICS } from '../data/topics.js'

const V2_KEY = 'civic_envelope_v2'
const V1_KEY = 'civic_progress'
const ANON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER = { id: 'user-1' }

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

function seedEnvelope(env = workedEnvelope()) {
  localStorage.setItem(V2_KEY, JSON.stringify(env))
}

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

// The account state AFTER a successful import: a later updated_at than the
// boot read's, sparse server shape (no `unlocked` key).
function importedSnapshot(overrides = {}) {
  return snapshot({
    total_xp: 425,
    topics: {
      immigration: {
        currentLevel: 2,
        levels: { '1': { flashcardsComplete: true, quizComplete: true, quizScore: 5 } },
      },
    },
    opinion_builders: { 'imm-ob-01': { completed: true } },
    updated_at: '2026-08-02T00:00:00.000Z',
    ...overrides,
  })
}

function takeRows() {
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

function bootOk(overrides = {}) {
  return {
    snapshot: snapshot(overrides),
    xp_awarded: 0,
    streak_event: 'started',
    freeze_awarded: false,
  }
}

function render(initialUser = USER, { strict = false } = {}) {
  const options = { initialProps: { user: initialUser } }
  if (strict) {
    options.wrapper = ({ children }) => createElement(StrictMode, null, children)
  }
  return renderHook(({ user }) => useProgress(user), options)
}

// A signup session: the stamp useAuth.signUp writes on success.
function asSignupSession(userId = USER.id) {
  migrate.recordSignup(userId)
}

beforeEach(() => {
  localStorage.clear()
  migrate.__resetModuleState()
  vi.clearAllMocks()
  io.checkStreak.mockResolvedValue(bootOk())
  io.fetchOwnEvolvedTakes.mockResolvedValue([])
  io.importGuestSnapshot.mockResolvedValue({ snapshot: importedSnapshot(), xp_awarded: 425 })
})

afterEach(() => {
  vi.useRealTimers()
})

// ═══ trigger modes ═════════════════════════════════════════════════════════

describe('engine — auto mode (the signup session)', () => {
  it('imports automatically, applies the S1 snapshot, and retires both storage keys', async () => {
    seedEnvelope()
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')
    io.fetchOwnEvolvedTakes.mockResolvedValue(takeRows())
    io.importGuestSnapshot.mockResolvedValue({
      snapshot: importedSnapshot({ total_xp: 380 }),
      xp_awarded: 380,
    })
    asSignupSession()

    const { result } = render()

    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.carryover.status).toBe('success'))

    expect(result.current.carryover.xpAwarded).toBe(380)
    // The SERVER's total_xp, never the envelope's. The fixtures disagree on
    // purpose — the envelope claims 425, the server re-derived 380 (0008
    // recomputes XP from the catalogue and never reads state.total_xp) — so a
    // view sourced from the envelope would show 425 and fail here.
    expect(result.current.progress.user.totalXP).toBe(380)
    expect(JSON.parse(JSON.stringify(workedEnvelope())).state.total_xp).toBe(425)
    expect(result.current.progress.topics.immigration.levels['1'].quizComplete).toBe(true)
    expect(localStorage.getItem(V2_KEY)).toBeNull()
    expect(localStorage.getItem(V1_KEY)).toBeNull()
  })

  it('sends the ENTIRE envelope, not envelope.state', async () => {
    seedEnvelope()
    asSignupSession()

    render()

    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    const [sent] = io.importGuestSnapshot.mock.calls[0]
    expect(sent.v).toBe(2)
    expect(sent.anon_id).toBe(ANON)
    expect(sent.state.opinion_builders['imm-ob-01'].completed).toBe(true)
  })

  it('runs AFTER the boot read settles — never before, never blocking first paint', async () => {
    seedEnvelope()
    asSignupSession()
    let resolveBoot
    io.checkStreak.mockImplementationOnce(() => new Promise((r) => { resolveBoot = r }))

    render()

    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()

    await act(async () => {
      resolveBoot(bootOk())
      await Promise.resolve()
    })

    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
  })

  it('a FAILED boot does not gate it — the import S1 becomes the recovery path', async () => {
    seedEnvelope()
    asSignupSession()
    io.checkStreak.mockRejectedValue(new DataLayerError('internal', false))

    const { result } = render()

    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    // The store had been reset to default scaffolding by BOOT_FAILED; the
    // import's own snapshot seeds it.
    await waitFor(() => expect(result.current.progress.user.totalXP).toBe(425))
  })

  it('StrictMode: exactly one attempt per generation', async () => {
    seedEnvelope()
    asSignupSession()

    render(USER, { strict: true })

    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    // Give any second effect pass room to double-fire before asserting.
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1)
  })
})

describe('engine — the baseline-only guest', () => {
  it('qualifies and IMPORTS — the RPC fires, so the server links the anon_id', async () => {
    // The point of admitting baseline-only envelopes: the import is what links
    // nuance_sessions rows by anon_id (0008:472-475). A baseline-only guest
    // who never imports reads `baseline_missing` at day 30 and the paired
    // measurement is lost. The one-shot import is spent for near-zero XP, and
    // ARCHITECTURE §5.1 says the paired measurement wins.
    seedEnvelope(envelope({ baseline_done: true }))
    asSignupSession()
    io.importGuestSnapshot.mockResolvedValue({
      snapshot: importedSnapshot({ total_xp: 0, topics: {}, opinion_builders: {} }),
      xp_awarded: 0, // nothing to award: no flags, no takes
    })

    const { result } = render()

    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    const [sent] = io.importGuestSnapshot.mock.calls[0]
    expect(sent.anon_id).toBe(ANON)
    expect(sent.state.baseline_done).toBe(true)

    // …and the envelope is deliberately KEPT. A baseline-only import returns
    // xp_awarded 0 exactly like a replay does, and §4.4 check 0 cannot tell
    // the two apart from the client side, so it refuses to clear either. The
    // conservative branch is the right one: keeping an inert envelope on a
    // signed-in device costs nothing, while clearing a replayed one would
    // sever the anon_id the 30-day pairing keys on. The marker stops the
    // offer recurring, so this settles rather than looping.
    await waitFor(() => expect(result.current.carryover.status).toBe('notice'))
    expect(result.current.carryover.noticeVariant).toBe('A')
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    expect(migrate.readMarker(USER.id)).toMatchObject({ outcome: 'coverage_failed' })
  })
})

describe('engine — consent mode (plain sign-in or restored session)', () => {
  it('offers instead of importing, and imports only on [Save]', async () => {
    seedEnvelope()
    io.fetchOwnEvolvedTakes.mockResolvedValue(takeRows())

    const { result } = render() // no signup stamp

    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))
    // On a shared device, kid B's guest progress must never silently absorb
    // into kid A's account.
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()

    await act(async () => { await result.current.carryover.save() })

    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.carryover.status).toBe('success'))
    expect(localStorage.getItem(V2_KEY)).toBeNull()
  })

  it('a restored session on app load qualifies as consent mode, not as nothing', async () => {
    // Session restore is not a sign-in event; useAuth surfaces it as a user
    // appearing after the initial null. It must still offer.
    seedEnvelope()

    const { result, rerender } = render(null)
    await waitFor(() => expect(result.current.progress).toBeDefined())

    rerender({ user: USER })

    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))
  })

  it('[Not now] leaves everything untouched — no call, no marker, no clearing', async () => {
    seedEnvelope()
    const before = localStorage.getItem(V2_KEY)

    const { result } = render()
    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))

    act(() => { result.current.carryover.dismiss() })

    expect(result.current.carryover.status).toBe('idle')
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    expect(localStorage.getItem(V2_KEY)).toBe(before)
    expect(migrate.readMarker(USER.id)).toBeNull()
  })

  it('[Not now] dismisses for THIS session only — the next session re-offers', async () => {
    seedEnvelope()

    const { result, rerender } = render()
    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))
    act(() => { result.current.carryover.dismiss() })
    expect(result.current.carryover.status).toBe('idle')

    // Sign out and back in: a new generation, and no marker was recorded.
    act(() => { rerender({ user: null }) })
    act(() => { rerender({ user: USER }) })

    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))
  })
})

// ═══ no-call gating (DoD: assert each) ═════════════════════════════════════

describe('engine — the gate makes NO server call', () => {
  it('no envelope key at all', async () => {
    asSignupSession()
    const { result } = render()
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalled())
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    expect(result.current.carryover.status).toBe('idle')
  })

  it('an empty (trivial) envelope', async () => {
    seedEnvelope(envelope())
    asSignupSession()
    const { result } = render()
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalled())
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    expect(result.current.carryover.status).toBe('idle')
  })

  it('a terminal-refusal marker for this user', async () => {
    seedEnvelope()
    migrate.writeMarker(USER.id, 'progress_not_empty')
    asSignupSession()
    const { result } = render()
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalled())
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    expect(result.current.carryover.status).toBe('idle')
  })

  it('a null anon_id — no call, envelope intact, and notice C rather than silence', async () => {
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
    asSignupSession()

    const { result } = render()

    await waitFor(() => expect(result.current.carryover.status).toBe('notice'))
    expect(result.current.carryover.noticeVariant).toBe('C')
    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('a legacy-v1-only user attempts NOTHING after a completed import (BLOCKER-2, end to end)', async () => {
    seedEnvelope()
    localStorage.setItem(V1_KEY, '{"user":{"totalXP":425}}')
    asSignupSession()

    const first = render()
    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(first.result.current.carryover.status).toBe('success'))
    first.unmount()

    // "Next boot": a fresh engine, fresh session, same device.
    migrate.__resetModuleState()
    const second = render()
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1) // still just the one
    expect(second.result.current.carryover.status).toBe('idle')
  })
})

// ═══ fencing ═══════════════════════════════════════════════════════════════

describe('engine — fencing', () => {
  it('an import that resolves after a user switch is discarded and destroys nothing', async () => {
    seedEnvelope()
    asSignupSession()
    let resolveImport
    io.importGuestSnapshot.mockImplementationOnce(() => new Promise((r) => { resolveImport = r }))

    const { result, rerender } = render()
    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))

    act(() => { rerender({ user: { id: 'user-2' } }) })

    await act(async () => {
      resolveImport({ snapshot: importedSnapshot({ total_xp: 99999 }), xp_awarded: 425 })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.progress.user.totalXP).not.toBe(99999)
    // User 1's guest work is still on the device, unharmed.
    expect(localStorage.getItem(V2_KEY)).not.toBeNull()
    // And the banner never claims user 1's import for user 2. What user 2
    // gets is user 2's OWN consent offer for the envelope still on this
    // device — the shared-device case working exactly as §4.1 intends.
    expect(result.current.carryover.status).not.toBe('success')
    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))
  })

  it('a sign-out clears the success banner along with everything else', async () => {
    seedEnvelope()
    asSignupSession()

    const { result, rerender } = render()
    await waitFor(() => expect(result.current.carryover.status).toBe('success'))

    act(() => { rerender({ user: null }) })

    expect(result.current.carryover.status).toBe('idle')
  })

  it('retry timers queued by a failing import are cancelled on reset', async () => {
    seedEnvelope()
    asSignupSession()
    io.importGuestSnapshot.mockRejectedValue(new DataLayerError('internal', true))
    vi.useFakeTimers()

    const { rerender } = render()
    await vi.advanceTimersByTimeAsync(0)
    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1)

    // Sign out while a backoff timer is pending.
    act(() => { rerender({ user: null }) })
    await vi.advanceTimersByTimeAsync(10000)

    // The cancelled timer never resolves, so the retry loop never wakes.
    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1)
  })

  it('control: without the reset, the same failure DOES retry three times', async () => {
    // Proves the assertion above is about cancellation, not about the retry
    // subsystem being inert.
    seedEnvelope()
    asSignupSession()
    io.importGuestSnapshot.mockRejectedValue(new DataLayerError('internal', true))
    vi.useFakeTimers()

    render()
    await vi.advanceTimersByTimeAsync(10000)

    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(3)
  })
})

// ═══ §4.6 write serialization ══════════════════════════════════════════════

describe('engine — §4.6 write serialization', () => {
  it('phase 1: a write fired DURING the boot read waits for the carry-over to settle', async () => {
    // The v2 round-2 finding: a gate opened only when the attempt becomes
    // pending leaves the whole boot-read window unguarded, and a boot read on
    // hanging Wi-Fi can pend for minutes over a default-scaffold UI that
    // invites redoing lessons. Every such write makes the progress row
    // non-default and forfeits the carry-over with `progress_not_empty`.
    seedEnvelope()
    asSignupSession()

    let resolveBoot
    io.checkStreak.mockImplementationOnce(() => new Promise((r) => { resolveBoot = r }))
    let resolveImport
    io.importGuestSnapshot.mockImplementationOnce(() => new Promise((r) => { resolveImport = r }))
    io.completeFlashcards.mockResolvedValue({ snapshot: importedSnapshot(), xp_awarded: 50 })

    const { result } = render()
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))

    // The user completes a lesson while the boot read is still hanging.
    let writePromise
    act(() => { writePromise = result.current.completeFlashcards('immigration', 1).catch(() => {}) })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(io.completeFlashcards).not.toHaveBeenCalled() // held by the gate

    await act(async () => { resolveBoot(bootOk()); await Promise.resolve() })
    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    expect(io.completeFlashcards).not.toHaveBeenCalled() // still held

    await act(async () => {
      resolveImport({ snapshot: importedSnapshot(), xp_awarded: 425 })
      await writePromise
    })

    expect(io.completeFlashcards).toHaveBeenCalledTimes(1) // released, in order
  })

  it('phase 2: after a settled failure, writes proceed immediately', async () => {
    seedEnvelope()
    asSignupSession()
    io.importGuestSnapshot.mockRejectedValue(new DataLayerError('internal', false))
    io.completeFlashcards.mockResolvedValue({ snapshot: importedSnapshot(), xp_awarded: 50 })

    const { result } = render()
    await waitFor(() => expect(result.current.carryover.status).toBe('failed'))

    await act(async () => { await result.current.completeFlashcards('immigration', 1) })

    expect(io.completeFlashcards).toHaveBeenCalledTimes(1)
  })

  it('the gate releases on DISQUALIFICATION too — a trivial envelope is not a deadlock', async () => {
    // The gate opens on sight of the raw key plus the signup stamp, BEFORE the
    // envelope is parsed. If qualification then fails, nothing would ever
    // resolve it and every write in the session would hang forever.
    seedEnvelope(envelope()) // key present, contents trivial
    asSignupSession()
    io.completeFlashcards.mockResolvedValue({ snapshot: importedSnapshot(), xp_awarded: 50 })

    const { result } = render()
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))

    let writeResult
    await act(async () => { writeResult = await result.current.completeFlashcards('immigration', 1) })

    expect(io.importGuestSnapshot).not.toHaveBeenCalled()
    expect(writeResult.xp_awarded).toBe(50)
  })

  it('consent mode holds no gate until [Save] — writes are never blocked by an unanswered offer', async () => {
    seedEnvelope()
    io.completeFlashcards.mockResolvedValue({ snapshot: importedSnapshot(), xp_awarded: 50 })

    const { result } = render()
    await waitFor(() => expect(result.current.carryover.status).toBe('offer'))

    let writeResult
    await act(async () => { writeResult = await result.current.completeFlashcards('immigration', 1) })

    expect(writeResult.xp_awarded).toBe(50)
  })
})

// ═══ the latch exemption ═══════════════════════════════════════════════════

describe('engine — §4.1 latch exemption for user-initiated attempts', () => {
  it('[Retry] genuinely re-attempts after the effect latch is consumed', async () => {
    // Without the exemption the §5 Retry button is dead by construction: the
    // generation has already auto-attempted, so a latch-respecting retry
    // refuses silently and the failure banner never clears.
    seedEnvelope()
    asSignupSession()
    io.importGuestSnapshot.mockRejectedValueOnce(new DataLayerError('internal', false))

    const { result } = render()
    await waitFor(() => expect(result.current.carryover.status).toBe('failed'))
    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1)

    io.importGuestSnapshot.mockResolvedValue({ snapshot: importedSnapshot(), xp_awarded: 425 })
    await act(async () => { await result.current.carryover.retry() })

    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result.current.carryover.status).toBe('success'))
    expect(localStorage.getItem(V2_KEY)).toBeNull()
  })

  it('a user-initiated attempt still re-runs every OTHER gate condition', async () => {
    // Exempt from the latch is not exempt from the gate: a marker recorded by
    // the failed attempt must still stop [Retry].
    seedEnvelope()
    asSignupSession()
    io.importGuestSnapshot.mockRejectedValue(new DataLayerError('progress_not_empty', false))

    const { result } = render()
    await waitFor(() => expect(result.current.carryover.noticeVariant).toBe('B'))
    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1)

    await act(async () => { await result.current.carryover.retry() })

    expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1) // refused by the marker
  })
})

// ═══ smoke2 ════════════════════════════════════════════════════════════════

describe('smoke2 — guest work to account, end to end', () => {
  it('smoke2', async () => {
    // BUILD_PLAN C3's second end-to-end smoke: a guest does real topic-1 work
    // through the real guest rules and the real envelope, signs up, and the
    // carry-over moves it into the account. Nothing about the guest phase is
    // faked — the envelope the import sends is the one the completions wrote.
    const obId = TOPICS.immigration.opinionBuilders[0].id
    const questions = TOPICS.immigration.levels.level1.quiz
    const perfectAnswers = questions.map((q) => q.correctIndex)
    const evolvedTake = 'x'.repeat(60)

    // ── guest phase ────────────────────────────────────────────────────────
    const { result, rerender } = render(null)
    await waitFor(() => expect(result.current.progress).toBeDefined())

    await act(async () => { await result.current.completeFlashcards('immigration', 1) })
    await act(async () => { await result.current.completeQuiz('immigration', 1, perfectAnswers) })
    await act(async () => {
      await result.current.completeOpinionBuilder('immigration', obId, 'yes', evolvedTake, true)
    })

    expect(result.current.progress.user.totalXP).toBe(425)
    const stored = JSON.parse(localStorage.getItem(V2_KEY))
    expect(stored.state.opinion_builders[obId].completed).toBe(true)
    // A null anon_id here would mean this environment has no crypto.randomUUID
    // and the run silently took the notice-C path instead of importing.
    expect(typeof stored.anon_id).toBe('string')

    // ── signup ─────────────────────────────────────────────────────────────
    const serverSnapshot = importedSnapshot({
      total_xp: 425,
      opinion_builders: { [obId]: { completed: true } },
    })
    io.importGuestSnapshot.mockResolvedValue({ snapshot: serverSnapshot, xp_awarded: 425 })
    io.fetchOwnEvolvedTakes.mockResolvedValue([
      {
        opinion_builder_id: obId,
        topic_id: 'immigration',
        cold_take: 'yes',
        evolved_take: evolvedTake,
        is_custom: true,
        xp_earned: 300,
      },
    ])

    asSignupSession() // what useAuth.signUp stamps on success
    act(() => { rerender({ user: USER }) })

    // ── import ─────────────────────────────────────────────────────────────
    await waitFor(() => expect(io.importGuestSnapshot).toHaveBeenCalledTimes(1))
    const [sent] = io.importGuestSnapshot.mock.calls[0]
    expect(sent.anon_id).toBe(stored.anon_id)
    expect(sent.state.evolved_takes[0].evolved_take).toBe(evolvedTake)

    await waitFor(() => expect(result.current.carryover.status).toBe('success'))

    // ── the view reflects ACCOUNT state, and both keys are gone ─────────────
    expect(result.current.progress.user.totalXP).toBe(425)
    expect(result.current.progress.opinionBuilders[obId].completed).toBe(true)
    await waitFor(() => {
      expect(result.current.progress.opinionBuilders[obId].evolvedTake).toBe(evolvedTake)
    })
    expect(localStorage.getItem(V2_KEY)).toBeNull()
    expect(localStorage.getItem(V1_KEY)).toBeNull()
  })
})
