// src/data-layer/store.engine.test.js
//
// Chunk: C2. Hook-level tests for useProgressEngine (via useProgress) that
// need real effect timing: boot/session-boundary, fencing across a
// sign-out/user-switch, sign-out clearing the store, evolved-takes freshness,
// guest/signed-in parity, and guest storage failure. Covers spec §8's
// "session boundary", "fencing", "tz offset", "regression pin",
// "evolved-takes freshness", "guest" (parity) and "guest storage failure"
// buckets.

import { describe, it, expect, vi, beforeEach } from 'vitest'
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
    completeFlashcards: vi.fn(),
    completeQuiz: vi.fn(),
    completeOpinionBuilder: vi.fn(),
  }
})

vi.mock('./guest.js', () => ({
  loadEnvelope: vi.fn(),
  saveEnvelope: vi.fn(),
  getAnonId: vi.fn(),
}))

import * as io from './io.js'
import { loadEnvelope, saveEnvelope } from './guest.js'
import { useProgress } from '../hooks/useProgress.js'
import { TOPICS } from '../data/topics.js'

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

function freshEnvelope() {
  return {
    v: 2,
    anon_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    created_at: '2026-01-01T00:00:00.000Z',
    state: { total_xp: 0, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: false },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  loadEnvelope.mockReturnValue(freshEnvelope())
  io.fetchOwnEvolvedTakes.mockResolvedValue([])
})

describe('useProgressEngine — boot read (tz offset + regression pin)', () => {
  it('calls check_streak once for a signed-in user, with -getTimezoneOffset(), never null', async () => {
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot({ total_xp: 10 }),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })
    const user = { id: 'user-1' }

    renderHook(({ user }) => useProgress(user), { initialProps: { user } })

    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))
    const [arg] = io.checkStreak.mock.calls[0]
    expect(arg).toBe(-new Date().getTimezoneOffset())
    expect(arg).not.toBeNull()
  })

  it('never calls check_streak for a guest (no user)', async () => {
    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: null } })
    await waitFor(() => expect(result.current.progress).toBeDefined())
    expect(io.checkStreak).not.toHaveBeenCalled()
  })

  it('boot failure seeds default scaffolding with status error, progress always defined', async () => {
    io.checkStreak.mockRejectedValue(new Error('network down'))
    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'u1' } } })

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.progress).toBeDefined()
    expect(result.current.lastError).toBeDefined()
  })

  it('a failing evolved-takes fetch does NOT wipe the snapshot check_streak just applied', async () => {
    // The two legs used to share one .catch, so a rejecting follow-up fetch
    // dispatched BOOT_FAILED — which resets the store to default scaffolding
    // and destroys a snapshot that was applied successfully. The evolved-takes
    // leg is best-effort: it must leave the applied snapshot intact.
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot({ total_xp: 250, streak: 7 }),
      xp_awarded: 0,
      streak_event: 'extended',
      freeze_awarded: false,
    })
    io.fetchOwnEvolvedTakes.mockRejectedValue(new Error('evolved_takes unreachable'))

    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'u1' } } })

    await waitFor(() => expect(result.current.progress.user.totalXP).toBe(250))
    await waitFor(() => expect(io.fetchOwnEvolvedTakes).toHaveBeenCalledTimes(1))
    // Let any stray rejection settle before asserting the snapshot survived.
    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    expect(result.current.progress.user.totalXP).toBe(250) // NOT reset to 0
    expect(result.current.progress.user.streak).toBe(7)
    expect(result.current.status).not.toBe('error') // BOOT_FAILED never fired
  })

  it('BOOT_FAILED stays reachable when the boot read itself fails', async () => {
    // The guard above must not have made a genuine boot failure silent.
    const { DataLayerError } = await vi.importActual('./io.js')
    io.checkStreak.mockRejectedValue(new DataLayerError('internal', false))

    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'u1' } } })

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.progress.user.totalXP).toBe(0)
  })

  it('the boot read retries a retryable failure before giving up (spec §6.7 groups retry under boot/lifecycle)', async () => {
    const { DataLayerError } = await vi.importActual('./io.js')
    let calls = 0
    io.checkStreak.mockImplementation(() => {
      calls += 1
      if (calls < 2) return Promise.reject(new DataLayerError('internal', true))
      return Promise.resolve({
        snapshot: snapshot({ total_xp: 42 }),
        xp_awarded: 0,
        streak_event: 'started',
        freeze_awarded: false,
      })
    })

    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'u1' } } })

    await waitFor(() => expect(result.current.progress.user.totalXP).toBe(42))
    expect(calls).toBe(2)
  })
})

describe('useProgressEngine — session boundary (spec §8)', () => {
  it('calls check_streak again, exactly once, after a sign-out and a second sign-in', async () => {
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot(),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })

    const { rerender } = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'user-A' } } })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))

    // Sign out.
    rerender({ user: null })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1)) // no new call for a guest

    // A second, different user signs in on the same device.
    rerender({ user: { id: 'user-B' } })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(2))
  })

  it('does not double-call check_streak within the same session on an unrelated re-render', async () => {
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot(),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })
    const user = { id: 'user-A' }
    const { rerender } = renderHook(({ user }) => useProgress(user), { initialProps: { user } })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))

    // Re-render with the SAME identity (e.g. a parent re-render passing a
    // new object with the same id) must not re-trigger the boot call.
    rerender({ user: { id: 'user-A' } })
    await new Promise((r) => setTimeout(r, 0))
    expect(io.checkStreak).toHaveBeenCalledTimes(1)
  })
})

describe('useProgressEngine — response fencing across a sign-out/user-switch (spec §6.7)', () => {
  it('discards a check_streak response that resolves after sign-out, even with a newer updated_at', async () => {
    let resolveCheckStreak
    io.checkStreak.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCheckStreak = resolve }),
    )

    const { result, rerender } = renderHook(({ user }) => useProgress(user), {
      initialProps: { user: { id: 'user-A' } },
    })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))

    // Sign out while the request is still in flight.
    act(() => {
      rerender({ user: null })
    })
    expect(result.current.progress.user.totalXP).toBe(0)

    // User A's slow response now arrives, with a deliberately-newer
    // updated_at than anything B has (there is no B snapshot yet, but the
    // point stands: it must never be applied at all).
    await act(async () => {
      resolveCheckStreak({
        snapshot: snapshot({ total_xp: 99999, updated_at: '2099-01-01T00:00:00.000Z' }),
        xp_awarded: 0,
        streak_event: 'started',
        freeze_awarded: false,
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.progress.user.totalXP).toBe(0) // still default — discarded
  })

  it('a completeFlashcards response that resolves after a user-switch is discarded — store AND resolved value', async () => {
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot(),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })
    let resolveWrite
    io.completeFlashcards.mockImplementationOnce(
      () => new Promise((resolve) => { resolveWrite = resolve }),
    )

    const { result, rerender } = renderHook(({ user }) => useProgress(user), {
      initialProps: { user: { id: 'user-A' } },
    })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalledTimes(1))

    let writePromise
    act(() => {
      writePromise = result.current.completeFlashcards('immigration', 1)
    })

    // Switch users mid-flight.
    act(() => {
      rerender({ user: { id: 'user-B' } })
    })

    let resolvedValue = 'not-yet'
    await act(async () => {
      resolveWrite({ snapshot: snapshot({ total_xp: 5000 }), xp_awarded: 50 })
      resolvedValue = await writePromise
      await Promise.resolve()
    })

    expect(result.current.progress.user.totalXP).toBe(0) // A's write never landed on B

    // Fencing the reducer is not enough: the RESOLVED VALUE must not reach
    // the caller either. A's `{ xp_awarded: 50 }` arriving at a screen now
    // rendered for B would show B someone else's award.
    expect(resolvedValue).toBeUndefined()
  })
})

describe('useProgressEngine — evolved-takes freshness (spec §8)', () => {
  it('a successful completeOpinionBuilder refetches, so take text and xpEarned appear without a reload', async () => {
    // The snapshot carries FLAGS ONLY (0006:247-248) — no take text, no
    // per-OB xp. A boot-only fetch would leave a just-completed opinion
    // builder showing no text and no bonus pill until the next app load.
    const obId = 'imm-ob-01'
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot(),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })
    // Boot fetch: nothing recorded yet.
    io.fetchOwnEvolvedTakes.mockResolvedValueOnce([])

    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'u1' } } })
    await waitFor(() => expect(io.fetchOwnEvolvedTakes).toHaveBeenCalledTimes(1))
    expect(result.current.progress.opinionBuilders[obId]?.evolvedTake).toBeUndefined()

    const evolvedTake = 'x'.repeat(60)
    io.completeOpinionBuilder.mockResolvedValue({
      snapshot: snapshot({
        total_xp: 300,
        opinion_builders: { [obId]: { completed: true } },
        updated_at: '2026-08-02T00:00:00.000Z',
      }),
      xp_awarded: 300,
    })
    // The post-completion refetch now sees the server-written row.
    io.fetchOwnEvolvedTakes.mockResolvedValueOnce([
      { opinion_builder_id: obId, topic_id: 'immigration', cold_take: 'yes', evolved_take: evolvedTake, is_custom: true, xp_earned: 300 },
    ])

    await act(async () => {
      await result.current.completeOpinionBuilder('immigration', obId, 'yes', evolvedTake, true)
    })

    // The refetch fired a SECOND time — triggered by the completion, not boot.
    await waitFor(() => expect(io.fetchOwnEvolvedTakes).toHaveBeenCalledTimes(2))
    await waitFor(() => {
      expect(result.current.progress.opinionBuilders[obId].evolvedTake).toBe(evolvedTake)
    })
    expect(result.current.progress.opinionBuilders[obId].coldTake).toBe('yes')
    expect(result.current.progress.opinionBuilders[obId].xpEarned).toBe(300)
    expect(result.current.progress.opinionBuilders[obId].completed).toBe(true)
  })
})

describe('useProgressEngine — sign-out clears the store', () => {
  it('resets to default scaffolding immediately on sign-out', async () => {
    io.checkStreak.mockResolvedValue({
      snapshot: snapshot({ total_xp: 250 }),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })
    const { result, rerender } = renderHook(({ user }) => useProgress(user), {
      initialProps: { user: { id: 'user-A' } },
    })
    await waitFor(() => expect(result.current.progress.user.totalXP).toBe(250))

    act(() => {
      rerender({ user: null })
    })

    expect(result.current.progress.user.totalXP).toBe(0)
  })
})

describe('useProgressEngine — guest vs signed-in parity (spec §8)', () => {
  // The SAME VIEW VALUES, not merely the same shape, for an equivalent
  // completion. The signed-in side runs against fixtures written here, so the
  // literal XP numbers are asserted on BOTH sides as well: a single shared
  // wrong constant would otherwise satisfy a pure equality check (spec §6.4).
  //
  // The signed-in fixtures are transcribed to the SPARSE shape the server
  // actually writes — a topic entry carrying `levels`/`currentLevel` and NO
  // `unlocked` key (0004_rpc_grading.sql:217-225) — not an invented shape that
  // would helpfully include `unlocked: true` and pass against broken mapping.
  it('an equivalent completion produces identical view values on both paths', async () => {
    const obId = TOPICS.immigration.opinionBuilders[0].id
    const questions = TOPICS.immigration.levels.level1.quiz
    const perfectAnswers = questions.map((q) => q.correctIndex)
    const evolvedTake = 'x'.repeat(60) // custom AND >= 50 chars -> bonus
    const coldTake = 'yes'

    // ─── guest path ──────────────────────────────────────────────────────
    const guest = renderHook(({ user }) => useProgress(user), { initialProps: { user: null } })
    await waitFor(() => expect(guest.result.current.progress).toBeDefined())

    await act(async () => { await guest.result.current.completeFlashcards('immigration', 1) })
    await act(async () => { await guest.result.current.completeQuiz('immigration', 1, perfectAnswers) })
    await act(async () => {
      await guest.result.current.completeOpinionBuilder('immigration', obId, coldTake, evolvedTake, true)
    })

    const guestView = guest.result.current.progress

    // Literal xp_awards values (0001_schema.sql:118-126), asserted directly so
    // parity cannot be satisfied by both sides sharing a wrong constant:
    // flashcards 50 + quiz 50 + perfect bonus 25 + OB 100 + OB bonus 200.
    expect(guestView.user.totalXP).toBe(425)
    expect(guestView.opinionBuilders[obId].xpEarned).toBe(300) // bonused OB is 300, not 200
    expect(guestView.user.streak).toBe(1)
    expect(guestView.topics.immigration.levels['1'].quizScore).toBe(questions.length)

    // ─── signed-in path, same actions against mocked server fixtures ──────
    const serverSnapshot = snapshot({
      total_xp: 425,
      streak: 1,
      last_login_date: null,
      topics: {
        immigration: {
          currentLevel: 2,
          levels: {
            '1': { flashcardsComplete: true, quizComplete: true, quizScore: questions.length },
          },
        },
      },
      opinion_builders: { [obId]: { completed: true } },
      updated_at: '2026-08-02T00:00:00.000Z',
    })

    io.checkStreak.mockResolvedValue({
      snapshot: snapshot(),
      xp_awarded: 0,
      streak_event: 'started',
      freeze_awarded: false,
    })
    io.completeFlashcards.mockResolvedValue({ snapshot: serverSnapshot, xp_awarded: 50 })
    io.completeQuiz.mockResolvedValue({ snapshot: serverSnapshot, xp_awarded: 75, n_correct: questions.length })
    io.completeOpinionBuilder.mockResolvedValue({ snapshot: serverSnapshot, xp_awarded: 300 })
    io.fetchOwnEvolvedTakes.mockResolvedValue([
      {
        opinion_builder_id: obId,
        topic_id: 'immigration',
        cold_take: coldTake,
        evolved_take: evolvedTake,
        is_custom: true,
        xp_earned: 300, // the server-written column (§6.2)
      },
    ])

    const signedIn = renderHook(({ user }) => useProgress(user), { initialProps: { user: { id: 'u1' } } })
    await waitFor(() => expect(io.checkStreak).toHaveBeenCalled())

    let flashcardsResult, quizResult, obResult
    await act(async () => { flashcardsResult = await signedIn.result.current.completeFlashcards('immigration', 1) })
    await act(async () => { quizResult = await signedIn.result.current.completeQuiz('immigration', 1, perfectAnswers) })
    await act(async () => {
      obResult = await signedIn.result.current.completeOpinionBuilder('immigration', obId, coldTake, evolvedTake, true)
    })
    await waitFor(() => {
      expect(signedIn.result.current.progress.opinionBuilders[obId].evolvedTake).toBe(evolvedTake)
    })

    const signedInView = signedIn.result.current.progress

    // The same literals hold on this side too.
    expect(signedInView.user.totalXP).toBe(425)
    expect(signedInView.opinionBuilders[obId].xpEarned).toBe(300)

    // The server's awards, per action, match what the guest rules paid.
    expect(flashcardsResult.xp_awarded).toBe(50)
    expect(quizResult.xp_awarded).toBe(75)
    expect(obResult.xp_awarded).toBe(300)

    // ─── the actual parity assertion: identical VALUES, whole view ────────
    expect(signedInView).toEqual(guestView)
  })
})

describe('useProgressEngine — guest storage failure (spec §6.4)', () => {
  it('saveEnvelope throwing does not crash the completion; state stays in memory and lastError is set', async () => {
    saveEnvelope.mockImplementation(() => {
      throw new Error('[data-layer/guest] invalid envelope: missing anon_id')
    })

    const { result } = renderHook(({ user }) => useProgress(user), { initialProps: { user: null } })
    await waitFor(() => expect(result.current.progress).toBeDefined())

    let writeResult
    await act(async () => {
      writeResult = await result.current.completeFlashcards('immigration', 1)
    })

    expect(writeResult.xp_awarded).toBe(50) // completion still "succeeded" in-memory
    expect(result.current.progress.topics.immigration.levels['1'].flashcardsComplete).toBe(true)
    expect(result.current.lastError).toBeDefined()
    expect(result.current.status).toBe('error')
  })
})
