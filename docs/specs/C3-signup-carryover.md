# C3 — Signup carry-over (`migrate.js` + the import call, banner UX, envelope clearing)

**Version 3** — v1 REJECTED (2 BLOCKER, 5 MAJOR, 5 MINOR), v2 REJECTED (1 BLOCKER, 3 MAJOR,
7 MINOR; **round cap reached** — v3's fixes are operator-spot-checked `unreviewed-fix`
entries per protocol, and building on v3 is an owner decision recorded in the ledger).
Ledger: `.claude/reviews/C3-signup-carryover.md`. v2's central defect: the clearing gate
checked flags and take text but not baseline linkage — on a replay (`xp_awarded: 0`, which
writes nothing and never reaches the baseline-linking step, `0008:141-146` vs `472-475`) a
baseline-carrying envelope passed the gate vacuously and was destroyed, severing the anon_id
the 30-day nuance pairing depends on. v3 adds the baseline third condition (§4.4), makes the
auto-trigger implementable (§2 adds `useAuth.js`), moves the write-serialization gate to
generation start (§4.6), and scopes the attempt latch to effect-initiated attempts so
[Save]/[Retry] work (§4.1).

**Workstream:** WS-C · **Review tier:** 2 (BUILD_PLAN §review-tiers); spec reviewed
adversarially before build (senior-orchestration trigger 1: auth + XP-integrity boundary).
**Depends on:** C2 (merged `bffe56f`), C1 `guest.js` (frozen D-016; v1-blob retirement
ratified as D-035), B5 `import_guest_snapshot` (merged, `0008`).
**Blocks:** the pre-departure QA pass.

---

## 1. Objective

When a guest's progress should move into an account, it moves through the server's one-shot
import function; the local guest envelope is cleared **only after confirmed success that
provably covers everything in it**; the legacy v1 blob is retired with it (D-035); and every
failure path is surfaced — never silent loss (BUILD_PLAN C3).

Non-goals: no server changes (0008 frozen); no envelope-shape changes (D-016); no offline
queue; no UI beyond §5.

## 2. In-scope files

**Create**
- `src/data-layer/migrate.js` — carry-over policy: trigger/gating, outcome handling,
  clearing rules, v1-blob retirement (D-035), terminal-refusal marker
- `src/data-layer/migrate.test.js`
- `src/components/CarryoverBanner.jsx` (+ test)

**Modify, narrowly**
- `src/data-layer/io.js` — ninth wrapper `importGuestSnapshot(envelope)` → S1 (C2 §4.1
  deferred it here; update that header comment; reuse the S1 zod schema)
- `src/hooks/useAuth.js` — ONE addition (v2 round-2 finding 2: no in-scope file could
  observe signup): `signUp`, on success and before returning, calls
  `migrate.recordSignup(userId)` — a plain module function in `migrate.js` that stamps the
  id for §4.1's auto mode. Nothing else in useAuth changes; `onAuthStateChange` cannot
  substitute (Supabase emits the same `SIGNED_IN` for both signup and sign-in)
- `src/data-layer/store.js` — wire per §4; expose `carryover` state; the §4.6 write-serialization
- `src/hooks/useProgress.js` — pass-through
- `src/App.jsx` — extract the repeated `<div style={styles.app}>` wrapper into one local
  `Shell` component used by every early return, and render `CarryoverBanner` inside it.
  This is the §5 mounting fix: App.jsx has no router — it is an early-return screen switch —
  so a banner mounted only in the final return would vanish on every lesson/quiz screen,
  exactly where a persistent failure banner must survive. This wrapper extraction is the
  ONLY App.jsx change; screen call signatures do not move.

**Do not touch:** `src/data-layer/guest.js` (frozen; consumed only — D-035's v1 retirement
is implemented in `migrate.js` precisely so guest.js stays untouched), `supabase/`,
`docs/` outside this spec, any screen.

## 3. Interfaces consumed — frozen

`import_guest_snapshot(snapshot jsonb)` → S1 `{ snapshot, xp_awarded }`, grant
`authenticated` (WS-B §5; `0008:78-485`). Param = the **entire envelope v2**
(`0008:122-127`). Server check order this spec leans on (`0008:54-72`): replay-first
idempotent success (no writes, before validation) → `invalid_snapshot` structural validation
→ `progress_not_empty` (streak columns excluded from the default-state definition, so a
prior `check_streak` does not spoil it) → XP re-derived server-side (ceiling 4,000);
`anon_id` linking of nuance baseline rows happens inside the import (`0008:472-475`) — this
is why baseline-only guests are in scope (§4.1).

Errors through C2's `DataLayerError`; `retryable` = transport only (`status === 0`, D-034).

Event names: the frozen allowlist (`0008:539-547`) includes `import_completed` and
`import_failed`; C3 owns emitting them (§4.5). `carryover_rejected` is NOT allowlisted and
must not be sent.

**Stated assumption (unverifiable from the repo):** `signUp` yields an immediate session
(email confirmation off — no auth config exists in-repo to check). If confirmation is ON in
the live project, the post-confirmation first sign-in happens in a fresh page load where
migrate.js's signup stamp is gone, so that sign-in lands in **consent mode** — the safe
fallback (an explicit [Save], never silent absorption), not the auto trigger. Auto fires
only when confirmation completes within the same running session. The builder treats this
as environment-dependent and must not hard-fail either way. Verified for real in the
live-service session (task 8).

## 4. Client policy — the actual content of this chunk

### 4.1 Trigger and gating

**Envelope existence is tested on the RAW localStorage key** (`civic_envelope_v2` present),
never via `loadEnvelope()` — calling it while signed in both resurrects the legacy v1 blob
into a fresh envelope (`guest.js:315-330`) and persists it, manufacturing the very artifact
the gate inspects (v1 findings 2 and 10). `loadEnvelope()` is called only AFTER the raw-key
gate passes, to obtain the parsed envelope.

An attempt requires ALL of:
- raw `civic_envelope_v2` key present, and the parsed envelope **non-trivial**: at least one
  completion flag, completed opinion builder, evolved-take entry, **or `baseline_done ===
  true`** — the last because the import is also what links a guest's anonymous nuance
  baseline to the account (`0008:472-475`); a baseline-only guest who skips import loses the
  30-day pairing (`baseline_missing` at day 30). Trade-off accepted and stated: importing a
  baseline-only envelope consumes the account's one-shot import for near-zero XP; the paired
  measurement is the project's core metric and wins (ARCHITECTURE §5.1)
- `envelope.anon_id` non-null (else: no RPC call, envelope intact, **notice C shown** — v2
  silently skipped here, contradicting §1's no-silent-loss rule; the population is tiny but
  the rule admits no exceptions)
- no terminal-refusal marker for this user id (§4.3)
- **effect-initiated attempts only:** this generation has not already auto-attempted (a
  per-generation latch, same pattern as C2's `bootedGenerationsRef` — StrictMode
  double-effects must not double-attempt; assert the transport called exactly once).
  **User-initiated attempts ([Save], [Retry]) are exempt from the latch** — they re-run
  every OTHER gate condition but never refuse on "already attempted"; without this
  exemption the §5 Retry button is dead by construction (v2 round-2 finding 4)

**When it fires — two distinct modes (v1 finding 3):**
- **Auto-import** only in the session in which `signUp` succeeded for this user (the
  signup→carry-over case BUILD_PLAN names). `useAuth.signUp` resolution is the observable
  signal; migrate.js records the new user id in module state handed through the engine.
- **Consent-gated on any other signed-in session start** — a plain sign-in OR a restored
  session on app load (v2 round-2 finding 9: session restore is not a sign-in event; it
  qualifies all the same). A qualifying envelope shows the §5 consent banner — "Save this
  device's guest progress to your account?" [Save] [Not now] — and the import runs only on
  [Save]. Rationale: on a shared device, kid B's guest progress must never silently absorb
  into kid A's account and vanish from the device. [Not now] dismisses for this session
  only; no marker (the offer may recur next session).

**Ordering:** attempt runs after the boot read settles (either outcome); a failed boot does
not gate it (the import's S1 snapshot seeding the store is then a recovery path). Never
blocks first paint.

**Fencing:** through `callWithRetry` with C2's full generation discipline; the resolved
value is discarded on generation mismatch; timers cancelled on reset; S1 snapshot applies
through the standard `SNAPSHOT_APPLIED` ordering path.

### 4.2 Outcome table — exhaustive; every row has a test

| Outcome | Envelope + v1 blob | Store | Banner (§5) |
|---|---|---|---|
| Success, `xp_awarded > 0` | retire both (§4.4 gate satisfied by definition — first import writes everything it validated) | apply snapshot | success |
| Success, `xp_awarded = 0`, **§4.4 coverage check passes** | retire both | apply snapshot | success (no XP figure) |
| Success, `xp_awarded = 0`, **coverage check fails** | KEEP both + marker | apply snapshot | notice A: earlier progress is in the account; newer guest progress cannot be added (one-time import) and stays on this device in guest mode |
| `progress_not_empty` | KEEP + marker | none | notice B: this account already has its own progress; guest progress stays on this device |
| `invalid_snapshot` / `invalid_params` | KEEP + marker | none | notice C: this device's guest data couldn't be transferred; it remains available in guest mode. (v1 finding 6: silence here contradicted never-silent-loss) |
| `not_authenticated` (session expired mid-attempt) | KEEP, no marker | none | none — the auth layer's problem; next qualifying session re-offers |
| Transport failure (retryable) | KEEP, no marker | none | failure: "Couldn't save your guest progress — will retry" + manual retry; auto-retries via `callWithRetry` (3, fenced), then button-only |
| `internal` non-retryable | KEEP, no marker | none | same failure banner, button-only |
| Generation change mid-flight | KEEP, no marker | none (fenced) | none |

**Clearing/retirement happens in exactly two rows, keyed to a confirmed, parsed ack.**

### 4.3 Terminal-refusal marker

localStorage key `civic_carryover_v1:<user_id>` (outside the frozen envelope), value
`{ outcome, at }`. Stops deterministic re-refusals; absent after transport/`internal`/
`not_authenticated` failures so those re-attempt. Per-user: user A's marker never gates
user B (test this). **Best-effort write** (v2 round-2 finding 10): if the write fails
(private mode, quota), suppress re-attempts for the rest of the session in module state so
the user sees the notice once, not every screen; next session re-attempts and re-notices —
accepted as the least-bad behavior on a storage-less device. Permanence note (v1 finding
12): an `invalid_snapshot` marker is deliberately permanent-until-F1 — a catalogue change
could theoretically make an old envelope importable later, but re-offering after a recorded
refusal costs a confusing repeat banner for every user to serve a case we have no evidence
exists; F1's account-deletion cleanup removes markers (cross-recorded in BUILD_PLAN's F1
entry so F1's builder inherits the obligation — v2 round-2 finding 11).

### 4.4 Clearing gate for `xp_awarded: 0` — coverage check, both layers

`xp_awarded: 0` means either (a) lost-ack replay of an import that wrote — safe to clear —
or (b) the account consumed its one-shot import earlier and the envelope has since gained
NEW guest work. Flags alone cannot distinguish them: the snapshot carries flags only, and
the dangerous case is precisely a guest replaying old ground while writing a **new take
text** the server never stored (v1 BLOCKER 1). The gate is therefore three checks, ALL
mandatory before clearing:

0. **Baseline third condition (v2 round-2 BLOCKER):** if `envelope.state.baseline_done ===
   true` AND `xp_awarded === 0` → **never clear**: KEEP + marker + notice A. Rationale: the
   replay path returns before the baseline-linking step (`0008:141-146` precedes
   `0008:472-475`), writes nothing, and links nothing — so a replayed import can never have
   linked THIS envelope's `anon_id`, and flag/take coverage passes vacuously for a
   baseline-only envelope. Clearing would sever the anon_id the 30-day pairing keys on.
   (The own-row `nuance_sessions` read alternative was considered and rejected: it cannot
   distinguish which device's baseline got linked, so it proves the wrong thing.)

1. **Flag coverage:** every envelope completion flag (`flashcardsComplete`/`quizComplete`
   true, OB `completed` true) is present-true in the returned snapshot.
2. **Take-text coverage:** fetch the account's real rows via the existing
   `fetchOwnEvolvedTakes()` (`io.js` — returns `evolved_take` text) and require every
   envelope `evolved_takes[]` entry to have a row with the same `opinion_builder_id` AND
   identical `evolved_take` text. Any miss → case (b): KEEP + marker + notice A.

Fetch failure during check 2 = the check did not pass → keep everything, no marker, failure
banner (retry path re-runs the whole attempt; replay is idempotent).

### 4.5 Funnel events

Emit via `events.logEvent` (C2 surface, explicit-anonymous rule — these are authed calls, no
anon signal). Enumerated emissions — exactly these rows, no others (v2 round-2 finding 7):

- `import_completed` — the two clearing rows only
- `import_failed { code }` — coverage-check failure (client token `coverage_failed`),
  `progress_not_empty`, `invalid_snapshot`, `invalid_params`, `internal`, and transport
  exhaustion (token `transport`). Codes only, never envelope content.
- NOT emitted: `not_authenticated` row, generation-change row (an authed event after an
  identity change would fire under the wrong or no session), null-anon_id skip, [Not now].

Both names are on the frozen allowlist (`0008:544`); nothing else is emitted.

### 4.5b Post-success take refresh (v2 round-2 finding 8)

After the `xp_awarded > 0` clearing row, run a generation-fenced `fetchOwnEvolvedTakes()`
(the C2 post-completion-refetch pattern, best-effort) — without it, imported take text and
bonus pills are invisible until the next boot. Rows 2/3 already fetch rows for check 2 and
reuse them.

### 4.6 Write serialization — new machinery, specified here (v1 finding 4)

The fresh-account race: import fails on transport → user completes a lesson signed-in → row
non-default → every later retry hits `progress_not_empty` → the carry-over the account was
created for is forfeited. C2's store has NO serialization between concurrent
snapshot-mutating calls (v1 asserted it; the reviewer proved it absent), so C3 adds the
minimal version:

- The engine holds a `carryoverGateRef` promise, created **at generation start** whenever
  the auto-mode preconditions hold on sight (raw `civic_envelope_v2` key present AND the
  signup stamp matches the current user id) — NOT when the attempt becomes pending (v2
  round-2 finding 3: gate-at-attempt left the whole boot-read window ungated, and a
  boot read on hanging Wi-Fi can pend for minutes over a default-scaffold UI that invites
  redoing lessons). For consent mode the gate is created on [Save]. The gate resolves when
  the attempt settles (any §4.2 row, including exhaustion of the 3 auto-retries) or when
  full §4.1 gating disqualifies the attempt (trivial envelope, marker, null anon_id).
- `performWrite` awaits that promise before its first send when it exists for the current
  generation. Generation reset resolves/abandons the gate (fencing unchanged).
- Bounded: the gate lives at most one `callWithRetry` cycle (~3 attempts, ≤ ~5 s of backoff)
  — never the manual-retry wait. After a settled failure, writes proceed; a LATER manual
  retry that then hits `progress_not_empty` lands on notice B honestly (the account now
  genuinely has its own progress). The race window is closed; the residual sequence is
  user-visible at every step, which is the requirement — not perfection.
- Consent-mode: no gate exists until [Save] is clicked; writes made before consent simply
  make later `progress_not_empty` honest, surfaced by notice B.

### 4.7 Legacy v1 blob retirement (D-035)

On either clearing row, `migrate.js` also removes the `civic_progress` localStorage key
(and, defensively, only that key). Without this, `loadEnvelope()`'s v1 upgrader resurrects a
qualifying envelope every session → infinite import/clear/banner loop for every pre-rebuild
user (v1 BLOCKER 2). Implemented in `migrate.js` with the key name cited to D-035 rather
than amending frozen `guest.js`; D-035 records why the duplication is the lesser evil. The
v1 backup keys (`civic_progress_v1_backup`, corrupt-quarantine) are never touched.

## 5. Banner — minimal, C3-owned

`carryover` hook state: `{ status: 'idle' | 'offer' | 'pending' | 'success' | 'failed' |
'notice', noticeVariant: 'A' | 'B' | 'C' | null, xpAwarded, save, dismiss, retry }`
(v1 finding 8: one status + variant field, texts in §4.2). Rendered by the `Shell` wrapper
(§2) so it survives every screen. `offer` shows [Save]/[Not now]; `success`/`notice`
auto-dismiss (~6 s) and are dismissible; `failed` persists with [Retry] (a fresh §4.1
attempt, re-gated, re-fenced). Never obscures the nav; no modal; D1 may restyle.

## 6. Definition of done

- [ ] Signup path: guest work → sign up → auto-import → success banner → profile shows
      progress; server's `total_xp` displayed, never the envelope's; both storage keys gone
- [ ] Plain sign-in path: consent banner appears; [Save] imports; [Not now] leaves
      everything untouched and re-offers next session
- [ ] Clearing happens in NO path other than §4.2's two rows; §4.4 requires BOTH coverage
      checks; a new-take-after-import envelope is never cleared (the v1 BLOCKER-1 sequence,
      end to end)
- [ ] Legacy-v1 user: import → both keys retired → next boot attempts NOTHING (raw-key gate;
      assert transport not called) — the v1 BLOCKER-2 loop, dead
- [ ] Baseline-only guest qualifies and imports
- [ ] Empty envelope, null `anon_id`, marker present, [Not now]: no RPC call (assert each)
- [ ] StrictMode: exactly one attempt per generation
- [ ] Write serialization: a `completeFlashcards` fired during a pending auto-import waits
      for settlement (assert order); after settled failure it proceeds
- [ ] Every §4.2 row tested, including `not_authenticated`
- [ ] Funnel: `import_completed`/`import_failed` emitted per §4.5, nothing else
- [ ] End-to-end smoke #2 (BUILD_PLAN C3): scripted vitest flow — guest completes topic-1
      work → signs up (mocked auth transition) → import → view reflects account state → both
      keys gone. Named `smoke2` in the test file
- [ ] `npm test` green · `test:node` 34/34 · lint exit 0 · build succeeds
- [ ] `guest.js` untouched; no new envelope keys; no schema changes

## 7. Required tests

**io** — wrapper param shape; S1 reuse; D-034 transport shape retryable.
**migrate policy** — every §4.2 row; gating (raw key, non-trivial incl. baseline-only, null
anon_id → notice C + no call, marker, per-user marker isolation, [Not now]); §4.4 ALL THREE
checks both directions — **including the baseline third condition: a `baseline_done: true`
envelope with `xp_awarded: 0` is never cleared even when flag and take coverage pass**
(sparse server-shaped fixtures per C2's discipline; take-text mismatch on identical flags);
fetch-failure during check 2; v1 retirement (v1 key removed on clearing rows only; backup
keys untouched); marker-write failure → session-scoped suppression; §4.5 emission
enumeration (assert NO event on the not_authenticated, generation-change, and [Not now]
rows); §4.5b post-success refresh fires, fenced.
**engine integration** — runs after boot settles (both outcomes); ordering-rule application;
generation change mid-flight; StrictMode latch; write serialization (§4.6, both phases);
retry timers cancelled on reset.
**banner** — all states incl. offer/variant texts; **[Retry] and [Save] genuinely re-attempt
despite a consumed effect latch** (the latch exemption, §4.1); Shell renders it on
lesson/quiz screens (the v1 finding-9 regression).
**serialization** — the §4.6 gate exists from generation start in auto mode (a write fired
DURING the boot read waits; v2 round-2 finding 3's window), resolves on settlement AND on
disqualification (no deadlock when the envelope turns out trivial).
**smoke2** — as in §6.

## 8. Handoff

Diff + full test output + self-review naming what you are least sure about. Do not merge.

## 9. Notes for the builder

- Read `0008:52-160` and WS-B §5 before the wrapper; contract wins over spec — stop and
  report disagreements, never absorb them.
- C2's fencing/retry/ordering is the substrate; §4.6's gate is the ONLY new store machinery.
- Before claiming a test passes, see it fail for the right reason.
- Report blockers instead of guessing.
