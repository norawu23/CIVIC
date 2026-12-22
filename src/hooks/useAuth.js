// src/hooks/useAuth.js
//
// Chunk: C2 — see docs/specs/C2-data-layer.md §6.5.
//
// Auth + profile — no table seeding. The on_auth_user_created trigger (A2,
// 0002_auth.sql) creates both the `profiles` and `progress` rows for every
// new auth.users row, reading the username (and, later, birth_year) from
// raw_user_meta_data — so signUp must NOT insert them itself; doing so would
// race the trigger and violate the "RPC/trigger-only writes" posture the
// rest of this chunk enforces everywhere else.
//
// io.js and useAuth.js are the only modules in src/ that may import the
// supabase client (AdminScreen.jsx excepted, C2 spec §9).

import { useState, useEffect, useCallback } from 'react'
import { supabase } from '../lib/supabase'
import * as migrate from '../data-layer/migrate.js'

export function useAuth() {
  const [user, setUser] = useState(null)
  // The id of the user the profile lookup has CONFIRMED is an admin, not a
  // bare boolean. Storing the id is what lets isAdmin be derived during
  // render (below) instead of corrected by a setState in an effect body:
  // a stale `true` from a previous user can never match the current id.
  const [confirmedAdminUserId, setConfirmedAdminUserId] = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    // Restore existing session on mount
    supabase.auth.getSession().then(({ data: { session } }) => {
      setUser(session?.user ?? null)
      setLoading(false)
    })

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null)
    })

    return () => subscription.unsubscribe()
  }, [])

  // Hoisted out of the effect so the dependency is a plain value the effect
  // actually closes over — this satisfies exhaustive-deps honestly, with no
  // eslint-disable and no over-broad `user` dependency that would re-run the
  // lookup on every new user object carrying the same id.
  const userId = user?.id ?? null

  // Look up the admin flag whenever the signed-in user changes. The ONLY
  // setState here is inside the async .then — nothing is set synchronously in
  // the effect body, which would cascade a render on every sign-out.
  useEffect(() => {
    if (!userId) return

    let cancelled = false
    supabase
      .from('profiles')
      .select('is_admin')
      .eq('id', userId)
      .single()
      .then(({ data, error }) => {
        if (cancelled) return
        setConfirmedAdminUserId(!error && data?.is_admin === true ? userId : null)
      })

    return () => { cancelled = true }
  }, [userId])

  // Derived during render, so sign-out clears it in the SAME render rather
  // than one cascading render later: with no user there is no id to match,
  // and after a user-switch the stale confirmation belongs to the previous
  // id and cannot match the current one either.
  const isAdmin = userId !== null && confirmedAdminUserId === userId

  // The on_auth_user_created trigger (0002_auth.sql:75, 108) reads
  // raw_user_meta_data->>'username' (and ->>'birth_year') — so the username
  // must ride signUp's options.data, or every account falls to the
  // trigger's user_<hex> placeholder path and the chosen username is
  // silently discarded (spec §6.5).
  //
  // birth_year is F1's (the age-gate chunk) to add here once it exists —
  // this is a marked seam, not an omission: inventing a value now would be
  // worse than leaving it absent, since an absent birth_year degrades
  // safely to NULL server-side while a wrong one would not.
  const signUp = useCallback(async (email, password, username) => {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { username } },
    })
    if (error) throw error
    // C3 §2/§4.1 — the ONE addition this chunk makes to useAuth. The
    // carry-over engine needs to know that THIS session is the one in which an
    // account was created (auto-import) rather than a plain sign-in
    // (consent-gated), and nothing else in scope can observe it:
    // onAuthStateChange emits the same SIGNED_IN event for both. Stamped on
    // success and before returning, so the stamp is already in place by the
    // time the auth-state subscription drives the identity change downstream.
    // A no-op if the id is absent (email confirmation ON — that path lands in
    // consent mode on the next load, which is the safe fallback, C3 §3).
    migrate.recordSignup(data?.user?.id ?? null)
    return data
  }, [])

  const signIn = useCallback(async (email, password) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) throw error
    return data
  }, [])

  const signOut = useCallback(async () => {
    const { error } = await supabase.auth.signOut()
    if (error) throw error
  }, [])

  return { user, isAdmin, loading, signUp, signIn, signOut }
}
