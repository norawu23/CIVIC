# D2a — Admin screen read fix (narrow slice of D2)

**Version 1** — self-reviewed by the operator (senior-orchestration small/low-risk path: one
file plus its test, read-only display, admin-gated server-side by A3's RLS policies; no
adversarial round). Ledger: `.claude/reviews/D2a-admin-screen.md`.
**Tier:** 3 (BUILD_PLAN — DoD check and spot-check). **Depends on:** A1 schema, A3 policies
(admin SELECT-all on `profiles`, `progress`, `evolved_takes` — verified present,
`0003_policies.sql:65-96`). **Not this chunk:** the full D2 rewrite, G1/G2 dashboards, the
evolved-take disclosure line (D2 proper).

## 1. Objective

`AdminScreen.jsx` still queries the pre-rebuild schema — `progress.user_id` and
`progress.progress_data`, columns that no longer exist — so every user row renders zeros and
the evolved-takes section is empty. Fix the READS ONLY so the screen shows each user's real
XP, streak, topics completed, and evolved takes (the plan doc's Instruction 1).

## 2. In-scope

- `src/screens/AdminScreen.jsx` — the data loading + the two pure helpers
- `src/screens/AdminScreen.test.jsx` — NEW: unit tests for the pure mapping helpers
  (exported for testing), mocked-client test for the load path

Nothing else. The render JSX, styles, and admin gating stay as they are. AdminScreen keeps
its direct supabase import (C2 §9 exemption, unchanged).

## 3. The fix

Replace the load's two queries with three, all admin-RLS-backed reads:

1. `profiles`: `id, username, created_at` (unchanged)
2. `progress`: `id, total_xp, streak, topics, updated_at` — keyed by `id` (= auth user id),
   NOT `user_id`
3. `evolved_takes`: `user_id, opinion_builder_id, cold_take, evolved_take, created_at` —
   all rows (admin policy `evolved_takes_select_admin` grants it; RLS enforces server-side)

Mapping changes:
- `totalXP` ← `progress.total_xp` · `streak` ← `progress.streak`
- `topicsCompleted(topics)` — same predicate as today (`levels['3'].quizComplete`), applied
  to the real `progress.topics` jsonb (same shape at that path)
- `extractEvolvedTakes` — rebuild from the real `evolved_takes` rows joined to usernames by
  `user_id`; per-take recency now uses the row's own `created_at` (better than the old
  progress-row approximation — the comment saying "no per-take timestamp in schema" is
  obsolete and goes away)
- A user with a `profiles` row but no `progress` row renders zeros, not a crash

## 4. Definition of done

- [ ] No reference to `progress_data` or `progress.user_id` remains in `src/`
- [ ] Helpers exported and unit-tested: `topicsCompleted` against a real sparse snapshot
      fixture (levels present, no `unlocked` key); `extractEvolvedTakes` ordering by
      `created_at` and username join, including a take whose user has no profile row
- [ ] Load-path test with a mocked client: three queries issued, merged rows correct, a
      query error surfaces in the existing `error` state
- [ ] No writes of any kind; no new supabase imports elsewhere
- [ ] `npm test` green · `test:node` 34/34 · lint exit 0 · build succeeds

## 5. Builder notes

Mock transport failures as the resolved `{ data: null, error, status: 0 }` shape (D-034).
See a new test fail for the right reason before claiming it passes. Report blockers instead
of guessing. Do not merge.
