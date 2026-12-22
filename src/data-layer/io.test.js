// src/data-layer/io.test.js
//
// Chunk: C2. Mocks the supabase client — no network. Covers spec §8 "io":
// each wrapper sends the exact frozen parameter names; each of the 14 codes
// maps to itself, an unknown token maps to `internal`; a response missing a
// field raises `internal`; a transport failure is `retryable`, a server
// code is not.

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    rpc: vi.fn(),
    auth: { getUser: vi.fn() },
    from: vi.fn(),
  },
}))

import { supabase } from '../lib/supabase.js'
import * as io from './io.js'
import { DataLayerError, ERROR_CODES } from './io.js'

function validSnapshot(overrides = {}) {
  return {
    total_xp: 100,
    streak: 3,
    streak_freezes: 0,
    last_login_date: '2026-08-01',
    tz_offset_minutes: -300,
    topics: {},
    opinion_builders: {},
    schema_version: 2,
    updated_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('io.js RPC wrappers — exact frozen params', () => {
  it('completeFlashcards sends topic_id and level', async () => {
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot(), xp_awarded: 50 }, error: null })
    await io.completeFlashcards('immigration', 1)
    expect(supabase.rpc).toHaveBeenCalledWith('complete_flashcards', { topic_id: 'immigration', level: 1 })
  })

  it('completeQuiz sends topic_id, level, answers (int[])', async () => {
    supabase.rpc.mockResolvedValue({
      data: { snapshot: validSnapshot(), xp_awarded: 75, n_correct: 3 },
      error: null,
    })
    await io.completeQuiz('taxes', 1, [0, 1, 2])
    expect(supabase.rpc).toHaveBeenCalledWith('complete_quiz', {
      topic_id: 'taxes',
      level: 1,
      answers: [0, 1, 2],
    })
  })

  it('completeLevel2 sends topic_id', async () => {
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot(), xp_awarded: 0 }, error: null })
    await io.completeLevel2('gunRights')
    expect(supabase.rpc).toHaveBeenCalledWith('complete_level2', { topic_id: 'gunRights' })
  })

  it('completeLevel3Cards sends topic_id', async () => {
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot(), xp_awarded: 0 }, error: null })
    await io.completeLevel3Cards('gunRights')
    expect(supabase.rpc).toHaveBeenCalledWith('complete_level3_cards', { topic_id: 'gunRights' })
  })

  it('checkStreak sends tz_offset_minutes — the frozen amendment, not zero params', async () => {
    supabase.rpc.mockResolvedValue({
      data: {
        snapshot: validSnapshot(),
        xp_awarded: 0,
        streak_event: 'extended',
        freeze_awarded: false,
      },
      error: null,
    })
    await io.checkStreak(-300)
    expect(supabase.rpc).toHaveBeenCalledWith('check_streak', { tz_offset_minutes: -300 })
  })

  it('completeOpinionBuilder leads with topic_id (the frozen amendment) and sends all five params', async () => {
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot(), xp_awarded: 100 }, error: null })
    await io.completeOpinionBuilder('immigration', 'imm-ob-01', 'yes', 'my evolved take', false)
    expect(supabase.rpc).toHaveBeenCalledWith('complete_opinion_builder', {
      topic_id: 'immigration',
      ob_id: 'imm-ob-01',
      cold_take: 'yes',
      evolved_take: 'my evolved take',
      is_custom: false,
    })
  })

  it('getObComparison sends ob_id', async () => {
    supabase.rpc.mockResolvedValue({ data: { n: 2, gated: true }, error: null })
    await io.getObComparison('imm-ob-01')
    expect(supabase.rpc).toHaveBeenCalledWith('get_ob_comparison', { ob_id: 'imm-ob-01' })
  })

  it('logEvent sends name and props verbatim', async () => {
    supabase.rpc.mockResolvedValue({ data: { accepted: true }, error: null })
    await io.logEvent('app_open', { foo: 'bar' })
    expect(supabase.rpc).toHaveBeenCalledWith('log_event', { name: 'app_open', props: { foo: 'bar' } })
  })

  // ── C3's ninth wrapper (C3 spec §7 "io" bucket) ──────────────────────────

  it('importGuestSnapshot sends the ENTIRE envelope under the frozen param name `snapshot`', async () => {
    // The single most expensive way to get this wrong is to send
    // `envelope.state`: the function reads snapshot->'v' and
    // snapshot->'anon_id' (0008:152-175), both of which live on the ENVELOPE,
    // so a state-only param fails structural validation as `invalid_snapshot`
    // — which C3 §4.2 treats as a terminal refusal and marks permanently.
    const envelope = {
      v: 2,
      anon_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      created_at: '2026-01-01T00:00:00.000Z',
      state: { total_xp: 0, topics: {}, opinion_builders: {}, evolved_takes: [], baseline_done: true },
    }
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot(), xp_awarded: 120 }, error: null })

    await io.importGuestSnapshot(envelope)

    expect(supabase.rpc).toHaveBeenCalledWith('import_guest_snapshot', { snapshot: envelope })
    // Belt and braces: the payload carries the envelope-level fields.
    const [, params] = supabase.rpc.mock.calls[0]
    expect(params.snapshot.v).toBe(2)
    expect(params.snapshot.anon_id).toBe(envelope.anon_id)
  })

  it('importGuestSnapshot parses its answer with the shared S1 schema', async () => {
    supabase.rpc.mockResolvedValue({
      data: { snapshot: validSnapshot({ total_xp: 425 }), xp_awarded: 425 },
      error: null,
    })
    const result = await io.importGuestSnapshot({ v: 2 })
    expect(result).toEqual({ snapshot: validSnapshot({ total_xp: 425 }), xp_awarded: 425 })
  })

  it('importGuestSnapshot raises internal when the S1 answer is malformed', async () => {
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot() /* no xp_awarded */ }, error: null })
    await expect(io.importGuestSnapshot({ v: 2 })).rejects.toMatchObject({
      code: 'internal',
      retryable: false,
    })
  })
})

describe('io.js — the nine RPCs, no more no fewer', () => {
  it('exports exactly the nine wrapped RPC functions', () => {
    // Eight from C2; `importGuestSnapshot` added by C3, the chunk that owns
    // the carry-over flow C2 §4.1 deferred to it.
    const expected = [
      'completeFlashcards',
      'completeQuiz',
      'completeLevel2',
      'completeLevel3Cards',
      'checkStreak',
      'completeOpinionBuilder',
      'getObComparison',
      'logEvent',
      'importGuestSnapshot',
    ]
    for (const name of expected) {
      expect(typeof io[name]).toBe('function')
    }
    // Still NOT wrapped here — they belong to chunks that have not landed
    // (spec §4.1).
    expect(io.submitNuanceSession).toBeUndefined()
    expect(io.deleteAccount).toBeUndefined()
  })
})

// The shape the pinned @supabase/postgrest-js@2.108.2 actually RESOLVES to
// when the connection drops — it never throws (PostgrestBuilder.ts:390-456,
// spec §3.1/D-034). `code` is deliberately '' (the client does not populate
// code/hint for client-side network errors) and `status` is 0 because no HTTP
// response ever reached us. Transport-failure tests must mock THIS, not a
// thrown TypeError: an earlier revision of this suite mocked the throw, so
// the retryable classifier it was guarding never actually fired in production.
function transportFailureResult(message = 'TypeError: Failed to fetch') {
  return {
    data: null,
    error: { message, details: `TypeError: ${message}\n    at fetch`, hint: '', code: '' },
    count: null,
    status: 0,
    statusText: '',
  }
}

// A PostgREST answer: a real HTTP response came back, so `status` is non-zero
// however unrecognisable the body is.
function serverErrorResult(message, status = 400) {
  return { data: null, error: { message, details: '', hint: '', code: 'P0001' }, status, statusText: 'Bad Request' }
}

describe('io.js — error code mapping', () => {
  it.each(ERROR_CODES)('maps the %s registry code to itself, non-retryable', async (code) => {
    supabase.rpc.mockResolvedValue(serverErrorResult(code))
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
      code,
      retryable: false,
    })
  })

  it('maps an unrecognised message to internal, non-retryable', async () => {
    supabase.rpc.mockResolvedValue(serverErrorResult('some_new_server_thing'))
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
      code: 'internal',
      retryable: false,
    })
  })

  it('a response missing a required field raises internal (zod parse failure), not a corrupt store', async () => {
    supabase.rpc.mockResolvedValue({ data: { snapshot: validSnapshot() /* no xp_awarded */ }, error: null })
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
      code: 'internal',
      retryable: false,
    })
  })

  it('a snapshot missing a required field raises internal', async () => {
    const bad = validSnapshot()
    delete bad.updated_at
    supabase.rpc.mockResolvedValue({ data: { snapshot: bad, xp_awarded: 0 }, error: null })
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({ code: 'internal' })
  })

  it('a dropped connection — the RESOLVED { error, status: 0 } shape — is retryable', async () => {
    supabase.rpc.mockResolvedValue(transportFailureResult())
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
      code: 'internal',
      retryable: true,
    })
  })

  it('classifies a dropped connection by status alone, not by message text (locale-independent)', async () => {
    // Same status: 0, an entirely different runtime's wording. Still retryable.
    supabase.rpc.mockResolvedValue(transportFailureResult('FetchError: request to https://x failed, reason: ENOTFOUND'))
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({ retryable: true })
  })

  it('a server answer is never retryable, whatever its status', async () => {
    for (const status of [400, 401, 403, 404, 500, 503]) {
      supabase.rpc.mockResolvedValue(serverErrorResult('totally_unknown', status))
      await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
        code: 'internal',
        retryable: false,
      })
    }
  })

  it('a registry token still wins over status 0 — a deterministic refusal is never retried', async () => {
    // Defensive: if a server refusal ever arrives alongside status 0, the
    // token proves PostgREST answered, so retrying would mask a bug (§3.1).
    supabase.rpc.mockResolvedValue({ data: null, error: { message: 'locked_topic', code: '' }, status: 0 })
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
      code: 'locked_topic',
      retryable: false,
    })
  })

  it('a THROWN error is internal and NOT retryable — the pinned client never throws on a dropped connection', async () => {
    // Classifying a throw as transport would reintroduce exactly the
    // JS-error-type guess §3.1 bans. With postgrest-js@2.108.2 a throw means
    // a client-side fault, which retrying cannot fix.
    supabase.rpc.mockRejectedValue(new TypeError('x.y is not a function'))
    await expect(io.completeFlashcards('immigration', 1)).rejects.toMatchObject({
      code: 'internal',
      retryable: false,
    })
  })

  it('importGuestSnapshot: a dropped connection is retryable, a server refusal is not (D-034)', async () => {
    // The carry-over flow branches hard on this: retryable means "the guest's
    // work is still safe, retry", non-retryable means "record a terminal
    // refusal and stop offering". Mocked as the RESOLVED status-0 shape the
    // pinned client actually produces, never as a thrown TypeError.
    supabase.rpc.mockResolvedValue(transportFailureResult())
    await expect(io.importGuestSnapshot({ v: 2 })).rejects.toMatchObject({
      code: 'internal',
      retryable: true,
    })

    for (const code of ['progress_not_empty', 'invalid_snapshot', 'invalid_params', 'not_authenticated']) {
      supabase.rpc.mockResolvedValue(serverErrorResult(code))
      await expect(io.importGuestSnapshot({ v: 2 })).rejects.toMatchObject({ code, retryable: false })
    }
  })

  it('DataLayerError instances carry the failing cause for logging', async () => {
    supabase.rpc.mockResolvedValue(serverErrorResult('locked_topic'))
    try {
      await io.completeFlashcards('immigration', 1)
      throw new Error('expected a rejection')
    } catch (err) {
      expect(err).toBeInstanceOf(DataLayerError)
      expect(err.cause).toBeDefined()
    }
  })
})

describe('io.js — own-row profile/evolved-takes ops', () => {
  function mockFrom(returns) {
    const single = vi.fn().mockResolvedValue(returns)
    const eq = vi.fn(() => ({ single, select: () => ({ single }) }))
    const select = vi.fn(() => ({ eq }))
    const update = vi.fn(() => ({ eq }))
    supabase.from.mockReturnValue({ select, update, eq })
    return { select, eq, update, single }
  }

  it('fetchOwnProfile selects username, avatar_id, AND created_at (Member since needs it)', async () => {
    supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    const { select } = mockFrom({ data: { username: 'nora', avatar_id: 2, created_at: '2026-01-01' }, error: null })
    const profile = await io.fetchOwnProfile()
    expect(select).toHaveBeenCalledWith('username, avatar_id, created_at')
    expect(profile).toEqual({ username: 'nora', avatar_id: 2, created_at: '2026-01-01' })
  })

  it('fetchOwnEvolvedTakes reads the server-written xp_earned column', async () => {
    supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    const eq = vi.fn().mockResolvedValue({
      data: [{ opinion_builder_id: 'imm-ob-01', evolved_take: 'x', xp_earned: 300, cold_take: 'yes' }],
      error: null,
    })
    supabase.from.mockReturnValue({ select: () => ({ eq }) })
    const rows = await io.fetchOwnEvolvedTakes()
    expect(rows[0].xp_earned).toBe(300)
  })

  it('a table-op failure wraps into a DataLayerError too', async () => {
    supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    const eq = vi.fn().mockResolvedValue({ data: null, error: { message: 'permission denied' }, status: 403 })
    supabase.from.mockReturnValue({ select: () => ({ eq }) })
    await expect(io.fetchOwnEvolvedTakes()).rejects.toMatchObject({
      code: 'internal',
      retryable: false,
    })
  })

  it('a table op gets the SAME status-0 transport classification as an RPC', async () => {
    // The table paths go through the identical postgrest-js builder, so a
    // dropped connection resolves to the same { error, status: 0 } shape and
    // must be retryable there too (§3.1 applies to every PostgREST call).
    supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    const eq = vi.fn().mockResolvedValue(transportFailureResult())
    supabase.from.mockReturnValue({ select: () => ({ eq }) })
    await expect(io.fetchOwnEvolvedTakes()).rejects.toMatchObject({
      code: 'internal',
      retryable: true,
    })
  })

  it('fetchOwnProfile applies the same transport classification', async () => {
    supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    const single = vi.fn().mockResolvedValue(transportFailureResult())
    supabase.from.mockReturnValue({ select: () => ({ eq: () => ({ single }) }) })
    await expect(io.fetchOwnProfile()).rejects.toMatchObject({ retryable: true })
    await expect(io.fetchOwnProfile()).rejects.toBeInstanceOf(DataLayerError)
  })
})
