// src/screens/AdminScreen.test.jsx
//
// Chunk: D2a. Covers the spec's DoD: the two pure mapping helpers
// (`topicsCompleted`, `extractEvolvedTakes`) against the real post-rebuild
// schema shapes, and the load path against a mocked supabase client — three
// admin-RLS-backed reads issued, rows merged correctly, and a query error
// surfacing in the existing `error` state. No writes anywhere in this file.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'

vi.mock('../lib/supabase.js', () => ({
  supabase: { rpc: vi.fn(), auth: { getUser: vi.fn() }, from: vi.fn() },
}))

import { supabase } from '../lib/supabase.js'
import AdminScreen, { topicsCompleted, extractEvolvedTakes } from './AdminScreen.jsx'

beforeEach(() => {
  vi.clearAllMocks()
})

// ─── topicsCompleted ─────────────────────────────────────────────────────────
// Fixture is a real sparse server snapshot at this path: topic levels present,
// no `unlocked` key (that key never existed server-side — progress.topics is
// keyed straight to { currentLevel, levels }).

describe('topicsCompleted', () => {
  it('counts topics whose level-3 quiz is complete, from a sparse server snapshot', () => {
    const topics = {
      immigration: {
        currentLevel: 3,
        levels: {
          '1': { flashcardsComplete: true, quizComplete: true },
          '2': { flashcardsComplete: true, quizComplete: true },
          '3': { flashcardsComplete: true, quizComplete: true, quizScore: 5 },
        },
      },
      taxes: {
        currentLevel: 1,
        levels: { '1': { flashcardsComplete: true, quizComplete: false } },
      },
      gunRights: { currentLevel: null, levels: {} },
    }
    expect(topicsCompleted(topics)).toBe(1)
  })

  it('treats a missing/empty topics value as zero, not a crash (no progress row case)', () => {
    expect(topicsCompleted(undefined)).toBe(0)
    expect(topicsCompleted(null)).toBe(0)
    expect(topicsCompleted({})).toBe(0)
  })
})

// ─── extractEvolvedTakes ──────────────────────────────────────────────────────

describe('extractEvolvedTakes', () => {
  const usersById = new Map([
    ['u1', 'nora'],
    ['u2', 'miguel'],
  ])

  it('joins usernames by user_id and resolves the topic title from the opinion builder id', () => {
    const rows = [
      {
        user_id: 'u1',
        opinion_builder_id: 'imm-ob-01',
        cold_take: 'yes',
        evolved_take: 'take A',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    expect(extractEvolvedTakes(rows, usersById)).toEqual([
      {
        key: 'u1-imm-ob-01',
        username: 'nora',
        topic: 'Immigration',
        coldTake: 'yes',
        evolvedTake: 'take A',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ])
  })

  it('orders by the row\'s own created_at, newest first', () => {
    const rows = [
      { user_id: 'u1', opinion_builder_id: 'imm-ob-01', cold_take: 'yes', evolved_take: 'oldest', created_at: '2026-01-01T00:00:00.000Z' },
      { user_id: 'u2', opinion_builder_id: 'imm-ob-01', cold_take: 'no', evolved_take: 'newest', created_at: '2026-01-03T00:00:00.000Z' },
      { user_id: 'u1', opinion_builder_id: 'imm-ob-02', cold_take: 'yes', evolved_take: 'middle', created_at: '2026-01-02T00:00:00.000Z' },
    ]
    expect(extractEvolvedTakes(rows, usersById).map(t => t.evolvedTake)).toEqual([
      'newest', 'middle', 'oldest',
    ])
  })

  it('a take whose user has no profile row still renders, with a fallback username', () => {
    const rows = [
      {
        user_id: 'ghost',
        opinion_builder_id: 'imm-ob-01',
        cold_take: 'no',
        evolved_take: 'orphaned take',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    const takes = extractEvolvedTakes(rows, usersById)
    expect(takes[0].username).toBe('(unknown user)')
    expect(takes[0].evolvedTake).toBe('orphaned take')
  })

  it('handles an empty/undefined row list without crashing', () => {
    expect(extractEvolvedTakes([], usersById)).toEqual([])
    expect(extractEvolvedTakes(undefined, usersById)).toEqual([])
  })
})

// ─── Load path (mocked client) ────────────────────────────────────────────────

function mockTables({ profiles, progress, evolvedTakes }) {
  const responses = { profiles, progress, evolved_takes: evolvedTakes }
  supabase.from.mockImplementation((table) => {
    if (!(table in responses)) throw new Error(`unexpected table in test: ${table}`)
    return { select: vi.fn().mockResolvedValue(responses[table]) }
  })
}

describe('AdminScreen — load path', () => {
  it('issues three admin-RLS-backed reads (profiles, progress, evolved_takes) and renders the merged rows', async () => {
    mockTables({
      profiles: {
        data: [{ id: 'u1', username: 'nora', created_at: '2026-01-01T00:00:00.000Z' }],
        error: null,
      },
      progress: {
        data: [{
          id: 'u1',
          total_xp: 500,
          streak: 4,
          topics: { immigration: { currentLevel: 3, levels: { '3': { quizComplete: true } } } },
          updated_at: '2026-01-02T00:00:00.000Z',
        }],
        error: null,
      },
      evolvedTakes: {
        data: [{
          user_id: 'u1',
          opinion_builder_id: 'imm-ob-01',
          cold_take: 'yes',
          evolved_take: 'Great point about immigration',
          created_at: '2026-01-03T00:00:00.000Z',
        }],
        error: null,
      },
    })

    render(<AdminScreen isAdmin={true} onBack={vi.fn()} />)

    // "nora" appears twice once loaded (the users table row AND the evolved
    // take card), so wait on the unique section heading instead.
    await screen.findByText('All users (1)')

    // The three reads, keyed to the real post-rebuild columns — not
    // progress.user_id / progress.progress_data.
    expect(supabase.from).toHaveBeenCalledWith('profiles')
    expect(supabase.from).toHaveBeenCalledWith('progress')
    expect(supabase.from).toHaveBeenCalledWith('evolved_takes')

    const dataRow = screen.getAllByRole('row')[1]
    const cells = within(dataRow).getAllByRole('cell')
    expect(cells[0]).toHaveTextContent('nora')
    expect(cells[2]).toHaveTextContent('500')
    expect(cells[3]).toHaveTextContent('4')
    expect(cells[4]).toHaveTextContent('1/5')

    expect(screen.getByText('Great point about immigration')).toBeInTheDocument()
    expect(screen.getByText('Immigration')).toBeInTheDocument()
  })

  it('a user with a profiles row but no progress row renders zeros, not a crash', async () => {
    mockTables({
      profiles: {
        data: [{ id: 'u1', username: 'newbie', created_at: '2026-01-05T00:00:00.000Z' }],
        error: null,
      },
      progress: { data: [], error: null },
      evolvedTakes: { data: [], error: null },
    })

    render(<AdminScreen isAdmin={true} onBack={vi.fn()} />)

    await screen.findByText('newbie')

    const dataRow = screen.getAllByRole('row')[1]
    const cells = within(dataRow).getAllByRole('cell')
    expect(cells[2]).toHaveTextContent('0')
    expect(cells[3]).toHaveTextContent('0')
    expect(cells[4]).toHaveTextContent('0/5')
  })

  it('a query error surfaces in the existing error state', async () => {
    mockTables({
      profiles: { data: [], error: null },
      progress: {
        data: null,
        error: { message: 'permission denied for table progress', details: '', hint: '', code: '42501' },
      },
      evolvedTakes: { data: [], error: null },
    })

    render(<AdminScreen isAdmin={true} onBack={vi.fn()} />)

    await screen.findByText(/Failed to load: permission denied for table progress/)
  })
})
