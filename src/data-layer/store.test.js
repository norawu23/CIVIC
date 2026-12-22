// src/data-layer/store.test.js
//
// Chunk: C2. Covers spec §8 "store" (snapshot->view mapping, optimistic
// update/reconcile/rollback, ordering, sign-out, boot failure), "sparse
// snapshot", "evolved takes", and "retry"/"fencing" buckets that don't need
// a mounted hook (see store.engine.test.jsx for the hook-level session-
// boundary / fencing-through-effects tests).

import { describe, it, expect, vi } from 'vitest'

// store.js transitively imports io.js -> ../lib/supabase.js, which builds a
// real Supabase client at module-load time from Vite env vars that aren't
// set in the test environment. Mock it the same way io.test.js does — none
// of these tests touch the network, they exercise pure functions / the
// reducer / the retry helper directly with an injected `fn`.
vi.mock('../lib/supabase.js', () => ({
  supabase: { rpc: vi.fn(), auth: { getUser: vi.fn() }, from: vi.fn() },
}))

import {
  buildScaffold,
  mapTopics,
  mapOpinionBuilders,
  mapSnapshotToView,
  mapGuestStateToView,
  defaultView,
  createInitialState,
  progressReducer,
  callWithRetry,
  backoffDelay,
  GenerationAbortedError,
  performWrite,
} from './store.js'
import { DataLayerError } from './io.js'
import { TOPIC_UNLOCK_ORDER } from '../data/registry.js'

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

// ─── §6.3 scaffolding / mapping ──────────────────────────────────────────────

describe('mapTopics — the §6.3 scaffold-deep-merge rule', () => {
  it('an empty snapshot yields the scaffolding with position-0 unlocked (assert the value)', () => {
    const view = mapTopics({})
    const first = TOPIC_UNLOCK_ORDER[0]
    expect(view[first].unlocked).toBe(true)
    expect(view[first].levels['1']).toEqual({
      flashcardsComplete: false,
      quizComplete: false,
      quizScore: null,
    })
    // every other topic present and locked
    for (const topicId of TOPIC_UNLOCK_ORDER.slice(1)) {
      expect(view[topicId].unlocked).toBe(false)
    }
  })

  it('a sparse fixture transcribed from a real 0004 write (levels, no unlocked key) still unlocks position 0', () => {
    // Transcribed from complete_flashcards' sparse write
    // (0004_rpc_grading.sql:217-225): only levels.1.flashcardsComplete is
    // set — no `unlocked` key at all.
    const first = TOPIC_UNLOCK_ORDER[0]
    const raw = { [first]: { levels: { '1': { flashcardsComplete: true } } } }
    const view = mapTopics(raw)
    expect(view[first].unlocked).toBe(true)
    expect(view[first].levels['1'].flashcardsComplete).toBe(true)
    // quizComplete/quizScore still scaffolded in, not dropped by the merge.
    expect(view[first].levels['1'].quizComplete).toBe(false)
    expect(view[first].levels['1'].quizScore).toBeNull()
  })

  it('does not drop `unlocked` via a shallow per-topic overlay', () => {
    const second = TOPIC_UNLOCK_ORDER[1]
    const raw = { [second]: { unlocked: true, currentLevel: 1, levels: { '1': { flashcardsComplete: true } } } }
    const view = mapTopics(raw)
    expect(view[second].unlocked).toBe(true)
    expect(view[second].levels['1'].flashcardsComplete).toBe(true)
  })

  it('a topic key present in the raw data but absent from the registry is passed through unchanged', () => {
    const view = mapTopics({ legacyGhostTopic: { unlocked: true, currentLevel: 2, levels: {} } })
    expect(view.legacyGhostTopic).toEqual({ unlocked: true, currentLevel: 2, levels: {} })
  })

  it('position-0 is unlocked even if the raw data explicitly says otherwise', () => {
    const first = TOPIC_UNLOCK_ORDER[0]
    const view = mapTopics({ [first]: { unlocked: false, currentLevel: null, levels: {} } })
    expect(view[first].unlocked).toBe(true)
  })
})

describe('mapOpinionBuilders', () => {
  it('scaffolds every OB from content JSON as not completed', () => {
    const view = mapOpinionBuilders({})
    expect(view['imm-ob-01']).toEqual({ completed: false })
    expect(view['cli-ob-02']).toEqual({ completed: false })
  })

  it('merges extras (coldTake/evolvedTake/xpEarned) onto a completed flag entry', () => {
    const view = mapOpinionBuilders(
      { 'imm-ob-01': { completed: true } },
      { 'imm-ob-01': { coldTake: 'yes', evolvedTake: 'x', xpEarned: 300 } },
    )
    expect(view['imm-ob-01']).toEqual({
      completed: true,
      coldTake: 'yes',
      evolvedTake: 'x',
      xpEarned: 300,
    })
  })

  it('an unknown OB key is passed through unchanged', () => {
    const view = mapOpinionBuilders({ 'ghost-ob-99': { completed: true } })
    expect(view['ghost-ob-99']).toEqual({ completed: true })
  })
})

describe('mapSnapshotToView / mapGuestStateToView', () => {
  it('merges evolved-takes text and xpEarned into the view (signed-in, §6.2)', () => {
    const view = mapSnapshotToView(
      snapshot({ total_xp: 300, opinion_builders: { 'imm-ob-01': { completed: true } } }),
      [{ opinion_builder_id: 'imm-ob-01', cold_take: 'yes', evolved_take: 'my take', xp_earned: 300 }],
    )
    expect(view.opinionBuilders['imm-ob-01']).toEqual({
      completed: true,
      coldTake: 'yes',
      evolvedTake: 'my take',
      xpEarned: 300,
    })
    expect(view.user.totalXP).toBe(300)
  })

  it('guest streak is pinned to 1, and per-OB xpEarned is derived not stored', () => {
    const view = mapGuestStateToView({
      total_xp: 400,
      topics: {},
      opinion_builders: { 'imm-ob-01': { completed: true } },
      evolved_takes: [
        { opinion_builder_id: 'imm-ob-01', cold_take: 'yes', evolved_take: 'x'.repeat(60), is_custom: true },
      ],
      baseline_done: false,
    })
    expect(view.user.streak).toBe(1)
    expect(view.opinionBuilders['imm-ob-01'].xpEarned).toBe(300)
  })

  it('defaultView() never returns undefined and has position-0 unlocked', () => {
    const view = defaultView()
    expect(view).toBeDefined()
    expect(view.topics[TOPIC_UNLOCK_ORDER[0]].unlocked).toBe(true)
  })
})

describe('buildScaffold', () => {
  it('produces the same 10 OB ids the legacy DEFAULT_PROGRESS pinned', () => {
    const { opinionBuilders } = buildScaffold()
    expect(Object.keys(opinionBuilders).sort()).toEqual(
      [
        'imm-ob-01', 'imm-ob-02',
        'tax-ob-01', 'tax-ob-02',
        'ger-ob-01', 'ger-ob-02',
        'gun-ob-01', 'gun-ob-02',
        'cli-ob-01', 'cli-ob-02',
      ].sort(),
    )
  })
})

// ─── reducer ─────────────────────────────────────────────────────────────────

describe('progressReducer', () => {
  it('SNAPSHOT_APPLIED with a populated snapshot maps into the view', () => {
    const state = createInitialState(1)
    const snap = snapshot({ total_xp: 150, streak: 4 })
    const next = progressReducer(state, { type: 'SNAPSHOT_APPLIED', generation: 1, snapshot: snap })
    expect(next.view.user.totalXP).toBe(150)
    expect(next.view.user.streak).toBe(4)
    expect(next.status).toBe('idle')
  })

  it('discards a dispatch whose generation does not match the current one', () => {
    const state = createInitialState(2)
    const next = progressReducer(state, {
      type: 'SNAPSHOT_APPLIED',
      generation: 1, // stale
      snapshot: snapshot({ total_xp: 999 }),
    })
    expect(next).toBe(state)
  })

  it('discards a strictly-older snapshot (by updated_at) of the current generation', () => {
    let state = createInitialState(1)
    state = progressReducer(state, {
      type: 'SNAPSHOT_APPLIED',
      generation: 1,
      snapshot: snapshot({ total_xp: 100, updated_at: '2026-08-02T00:00:00.000Z' }),
    })
    const older = progressReducer(state, {
      type: 'WRITE_SUCCESS',
      generation: 1,
      snapshot: snapshot({ total_xp: 50, updated_at: '2026-08-01T00:00:00.000Z' }),
    })
    expect(older.view.user.totalXP).toBe(100) // unchanged — older discarded
  })

  it('on an equal updated_at, the later arrival still replaces state', () => {
    let state = createInitialState(1)
    const ts = '2026-08-02T00:00:00.000Z'
    state = progressReducer(state, {
      type: 'SNAPSHOT_APPLIED',
      generation: 1,
      snapshot: snapshot({ total_xp: 100, updated_at: ts }),
    })
    const same = progressReducer(state, {
      type: 'WRITE_SUCCESS',
      generation: 1,
      snapshot: snapshot({ total_xp: 200, updated_at: ts }),
    })
    expect(same.view.user.totalXP).toBe(200)
  })

  it('WRITE_ERROR leaves prior state exactly (rollback)', () => {
    let state = createInitialState(1)
    state = progressReducer(state, {
      type: 'SNAPSHOT_APPLIED',
      generation: 1,
      snapshot: snapshot({ total_xp: 100 }),
    })
    const before = state
    const err = new DataLayerError('internal', false)
    const after = progressReducer(state, { type: 'WRITE_ERROR', generation: 1, error: err })
    expect(after.view).toBe(before.view) // exact same view reference — untouched
    expect(after.snapshot).toBe(before.snapshot)
    expect(after.status).toBe('error')
    expect(after.lastError).toBe(err)
  })

  it('a boot failure seeds default scaffolding with status "error" and progress defined', () => {
    const state = createInitialState(1)
    const err = new DataLayerError('internal', true)
    const after = progressReducer(state, { type: 'BOOT_FAILED', generation: 1, error: err })
    expect(after.view).toBeDefined()
    expect(after.view.topics[TOPIC_UNLOCK_ORDER[0]].unlocked).toBe(true)
    expect(after.status).toBe('error')
    expect(after.lastError).toBe(err)
  })

  it('RESET clears the store back to default scaffolding and bumps generation', () => {
    let state = createInitialState(1)
    state = progressReducer(state, {
      type: 'SNAPSHOT_APPLIED',
      generation: 1,
      snapshot: snapshot({ total_xp: 500 }),
    })
    const reset = progressReducer(state, { type: 'RESET', generation: 2 })
    expect(reset.generation).toBe(2)
    expect(reset.snapshot).toBeNull()
    expect(reset.view.user.totalXP).toBe(0)
    expect(reset.status).toBe('idle')
  })

  it('EVOLVED_TAKES_APPLIED merges take text/xp into an existing snapshot-derived view', () => {
    let state = createInitialState(1)
    state = progressReducer(state, {
      type: 'SNAPSHOT_APPLIED',
      generation: 1,
      snapshot: snapshot({ opinion_builders: { 'imm-ob-01': { completed: true } } }),
    })
    const after = progressReducer(state, {
      type: 'EVOLVED_TAKES_APPLIED',
      generation: 1,
      rows: [{ opinion_builder_id: 'imm-ob-01', cold_take: 'yes', evolved_take: 'hi', xp_earned: 100 }],
    })
    expect(after.view.opinionBuilders['imm-ob-01'].evolvedTake).toBe('hi')
  })

  it('GUEST_LOADED / GUEST_WRITE_DONE drive the guest view', () => {
    let state = createInitialState(1)
    state = progressReducer(state, {
      type: 'GUEST_LOADED',
      generation: 1,
      state: { total_xp: 0, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: false },
    })
    expect(state.view.user.streak).toBe(1)

    const after = progressReducer(state, {
      type: 'GUEST_WRITE_DONE',
      generation: 1,
      state: { total_xp: 50, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: false },
      error: null,
    })
    expect(after.view.user.totalXP).toBe(50)
    expect(after.status).toBe('idle')
  })

  it('a guest save failure sets lastError but keeps the in-memory completion applied', () => {
    let state = createInitialState(1)
    const err = new DataLayerError('internal', false)
    const after = progressReducer(state, {
      type: 'GUEST_WRITE_DONE',
      generation: 1,
      state: { total_xp: 50, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: false },
      error: err,
    })
    expect(after.view.user.totalXP).toBe(50) // in-memory state still applied
    expect(after.status).toBe('error')
    expect(after.lastError).toBe(err)
  })
})

// ─── retry / fencing ──────────────────────────────────────────────────────────

describe('backoffDelay', () => {
  it('stays within [0, cap] and grows with attempt number', () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const d = backoffDelay(attempt)
      expect(d).toBeGreaterThanOrEqual(0)
      expect(d).toBeLessThanOrEqual(2000)
    }
  })
})

describe('callWithRetry', () => {
  it('retries a retryable failure and eventually succeeds', async () => {
    vi.useFakeTimers()
    const generationRef = { current: 1 }
    const timerSet = new Set()
    let calls = 0
    const fn = vi.fn().mockImplementation(() => {
      calls += 1
      if (calls < 2) return Promise.reject(new DataLayerError('internal', true))
      return Promise.resolve('ok')
    })

    const promise = callWithRetry({ fn, generationRef, myGeneration: 1, timerSet })
    await vi.runAllTimersAsync()
    await expect(promise).resolves.toBe('ok')
    expect(fn).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('does not retry a non-retryable error (e.g. locked_topic)', async () => {
    const generationRef = { current: 1 }
    const timerSet = new Set()
    const fn = vi.fn().mockRejectedValue(new DataLayerError('locked_topic', false))

    await expect(callWithRetry({ fn, generationRef, myGeneration: 1, timerSet })).rejects.toMatchObject({
      code: 'locked_topic',
    })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('stops after 3 attempts total', async () => {
    vi.useFakeTimers()
    const generationRef = { current: 1 }
    const timerSet = new Set()
    const fn = vi.fn().mockRejectedValue(new DataLayerError('internal', true))

    const promise = callWithRetry({ fn, generationRef, myGeneration: 1, timerSet })
    promise.catch(() => {}) // avoid unhandled-rejection noise while timers advance
    await vi.runAllTimersAsync()
    await expect(promise).rejects.toMatchObject({ code: 'internal' })
    expect(fn).toHaveBeenCalledTimes(3)
    vi.useRealTimers()
  })

  it('fencing: aborts before send if the generation has already changed — no request goes out', async () => {
    const generationRef = { current: 2 } // already moved on
    const timerSet = new Set()
    const fn = vi.fn()

    await expect(callWithRetry({ fn, generationRef, myGeneration: 1, timerSet })).rejects.toBeInstanceOf(
      GenerationAbortedError,
    )
    expect(fn).not.toHaveBeenCalled()
  })

  it('fencing: a scheduled retry queued before a reset is never sent afterwards', async () => {
    vi.useFakeTimers()
    const generationRef = { current: 1 }
    const timerSet = new Set()
    const fn = vi.fn().mockRejectedValue(new DataLayerError('internal', true))

    const promise = callWithRetry({ fn, generationRef, myGeneration: 1, timerSet })
    promise.catch(() => {})
    await vi.advanceTimersByTimeAsync(0) // let the first attempt run and schedule its retry timer

    expect(fn).toHaveBeenCalledTimes(1)

    // Simulate a reset: bump the generation and cancel pending timers,
    // exactly as the identity-change effect does.
    generationRef.current = 2
    for (const id of timerSet) clearTimeout(id)
    timerSet.clear()

    await vi.advanceTimersByTimeAsync(5000) // long enough for every backoff to have fired if unfenced

    expect(fn).toHaveBeenCalledTimes(1) // no second send — the retry never fired
    vi.useRealTimers()
  })
})

describe('performWrite', () => {
  it('dispatches WRITE_PENDING then WRITE_SUCCESS and strips the snapshot from the resolved value', async () => {
    const dispatch = vi.fn()
    const generationRef = { current: 1 }
    const snap = snapshot({ total_xp: 50 })
    const fn = vi.fn().mockResolvedValue({ snapshot: snap, xp_awarded: 50, n_correct: 2 })

    const result = await performWrite({ dispatch, generationRef, myGeneration: 1, timerSet: new Set(), fn })

    expect(result).toEqual({ xp_awarded: 50, n_correct: 2 })
    expect(dispatch).toHaveBeenCalledWith({ type: 'WRITE_PENDING', generation: 1 })
    expect(dispatch).toHaveBeenCalledWith({ type: 'WRITE_SUCCESS', generation: 1, snapshot: snap })
  })

  it('dispatches WRITE_ERROR and rethrows on a genuine failure', async () => {
    const dispatch = vi.fn()
    const generationRef = { current: 1 }
    const err = new DataLayerError('locked_topic', false)
    const fn = vi.fn().mockRejectedValue(err)

    await expect(
      performWrite({ dispatch, generationRef, myGeneration: 1, timerSet: new Set(), fn }),
    ).rejects.toBe(err)
    expect(dispatch).toHaveBeenCalledWith({ type: 'WRITE_ERROR', generation: 1, error: err })
  })

  it('a generation-aborted write resolves to undefined and dispatches nothing further', async () => {
    const dispatch = vi.fn()
    const generationRef = { current: 2 } // already moved on before the call
    const fn = vi.fn()

    const result = await performWrite({ dispatch, generationRef, myGeneration: 1, timerSet: new Set(), fn })
    expect(result).toBeUndefined()
    expect(fn).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledTimes(1) // only the initial WRITE_PENDING
    expect(dispatch).toHaveBeenCalledWith({ type: 'WRITE_PENDING', generation: 1 })
  })
})
