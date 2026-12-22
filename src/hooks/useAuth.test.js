// src/hooks/useAuth.test.js
//
// Chunk: C2. Covers spec §8 "auth": signUp sends options.data.username and
// performs no table insert (0002_auth.sql's on_auth_user_created trigger
// creates profiles/progress from raw_user_meta_data; useAuth must not race
// it with a client-side insert, spec §6.5).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signUp: vi.fn(),
      signInWithPassword: vi.fn(),
      signOut: vi.fn(),
    },
    from: vi.fn(),
  },
}))

import { supabase } from '../lib/supabase'
import { useAuth } from './useAuth.js'

beforeEach(() => {
  vi.clearAllMocks()
  supabase.auth.getSession.mockResolvedValue({ data: { session: null } })
  supabase.auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } })
})

describe('useAuth.signUp — spec §6.5', () => {
  it('sends options.data.username to supabase.auth.signUp', async () => {
    supabase.auth.signUp.mockResolvedValue({ data: { user: { id: 'new-user' } }, error: null })
    const { result } = renderHook(() => useAuth())

    await act(async () => {
      await result.current.signUp('a@b.com', 'password123', 'nora_w')
    })

    expect(supabase.auth.signUp).toHaveBeenCalledWith({
      email: 'a@b.com',
      password: 'password123',
      options: { data: { username: 'nora_w' } },
    })
  })

  it('never calls supabase.from(...) — no client-side table insert', async () => {
    supabase.auth.signUp.mockResolvedValue({ data: { user: { id: 'new-user' } }, error: null })
    const { result } = renderHook(() => useAuth())

    await act(async () => {
      await result.current.signUp('a@b.com', 'password123', 'nora_w')
    })

    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('propagates a signUp error without inserting anything', async () => {
    supabase.auth.signUp.mockResolvedValue({ data: {}, error: new Error('email taken') })
    const { result } = renderHook(() => useAuth())

    await expect(
      act(async () => {
        await result.current.signUp('a@b.com', 'password123', 'nora_w')
      }),
    ).rejects.toThrow('email taken')

    expect(supabase.from).not.toHaveBeenCalled()
  })
})
