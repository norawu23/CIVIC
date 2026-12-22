# C2 — Client data layer (`io.js`, `store.js`, `events.js`) + the screen callbacks that feed it

**Version 4.1** — v4 + the §3.1 transport-discriminator correction (D-034; found by the
implementation review). v1 REJECTED (8 BLOCKER), v2 REJECTED (2 BLOCKER), v3 REJECTED (1 BLOCKER). Ledger:
`.claude/reviews/C2-data-layer.md`. The central defect: v1 froze `src/screens/` while specifying
RPC calls whose inputs only the screens can produce. ARCHITECTURE §4.1 always said the screens
must change ("screens remain presentation-owned but are **not** untouched"); v1 contradicted it.
v2 brought the enumerated callback changes into scope. v3 fixes what round 2 found: the view
must scaffold on EVERY mapping (the server never writes `unlocked` for the current topic, so a
returning user would have found the app locked), responses must be fenced by a generation counter
(a sign-out mid-flight could otherwise put user A’s data into user B’s store), guest XP values are
pinned to `xp_awards`, and the `xpEarned === 200` conditionals are in scope.

**Workstream:** WS-C · **Review tier:** 1 — ESCALATED from 2 (D-032)
**Depends on:** A1–A3, B1–B5 (merged), C1 `guest.js` (merged, frozen D-016), D-029 tooling
**Blocks:** C3 (signup carry-over), D1–D3 (screens), E2 (baseline capture)

---

## 1. Objective

Make the client stop deciding things the server owns. After this chunk, **no code on the
authenticated path computes XP, grades an answer, decides a topic unlock, or computes a streak
date**, and no client code writes to `progress`, `evolved_takes` or `nuance_sessions`.

Two honest exclusions, stated up front so a reviewer does not read §1 as overclaiming:
- **Guests still compute XP and unlocks locally** — they must; the award RPCs are
  `authenticated`-only. §6.4 explains why this is safe.
- **`AdminScreen` is untouched** and remains broken independently of this chunk (§9).
- **Guest streak regresses to a pinned `1`** — the frozen envelope cannot persist one (§6.4).

---

## 2. In-scope files

**Create**
- `src/data-layer/io.js` — every Supabase call, every zod schema, typed errors
- `src/data-layer/store.js` — progress store (context + reducer), snapshot→view mapping, lifecycle
- `src/data-layer/guest-rules.js` — the **only** place client-side XP/unlock arithmetic may live (§6.4)
- `src/data-layer/events.js` — `log_event` transport
- Vitest suites alongside each

**Rewrite**
- `src/hooks/useProgress.js` — thin binding over `store.js`
- `src/hooks/useAuth.js` — auth + profile; no table seeding (§6.5)

**Modify, narrowly and only as listed in §5**
- `src/App.jsx` — call-site signatures only
- `src/screens/QuizScreen.jsx` · `src/screens/Level3Screen.jsx` — emit the answer vector
- `src/screens/OpinionBuilderScreen.jsx` — emit `isCustom`; display the server's XP
- `src/screens/ProfileScreen.jsx` — profile reads/writes move to `io.js` (ARCHITECTURE §4.1)

**Do not touch:** `src/data-layer/guest.js` (frozen D-016), `src/screens/AdminScreen.jsx`,
`src/data/`, `supabase/`, `.github/`, `docs/`, any other screen. Route reducer is D3. Guest→account
import is C3. Nuance submission is E2.

---

## 3. Interfaces consumed — frozen

Read `docs/specs/WS-B-signatures.md` in full. Do not work from the table below; it is an index.

| RPC | Params (exact order) | Returns |
|---|---|---|
| `complete_flashcards` | `topic_id text, level int` | `{ snapshot, xp_awarded }` |
| `complete_quiz` | `topic_id text, level int, answers int[]` | `{ snapshot, xp_awarded, n_correct }` |
| `complete_level2` | `topic_id text` | `{ snapshot, xp_awarded }` |
| `complete_level3_cards` | `topic_id text` | `{ snapshot, xp_awarded }` |
| `check_streak` | `tz_offset_minutes int` | `{ snapshot, xp_awarded: 0, streak_event, freeze_awarded }` |
| `complete_opinion_builder` | `topic_id text, ob_id text, cold_take text, evolved_take text, is_custom boolean` | `{ snapshot, xp_awarded }` |
| `get_ob_comparison` | `ob_id text` | gated / ungated (S3) |
| `log_event` | `name text, props jsonb` | `{ accepted: true }` |

Two signatures differ from older drafts and are the likeliest defect in this chunk:
`check_streak` **takes** `tz_offset_minutes`; `complete_opinion_builder` **leads with `topic_id`**.

`complete_level2` and `complete_level3_cards` are **wrapped but deliberately unwired** in this
chunk — no screen calls them yet and both award 0 XP (`0005:44-45`). That is intentional, not a
contract/spec disagreement: do **not** escalate it under §11, and do **not** improvise wiring.

### 3.1 Errors — vocabulary is the contract's, not ours

A failure arrives as a Postgres exception whose **`message` is exactly one snake_case code**,
surfaced by supabase-js as `error.message`. The 14 codes are at `WS-B-signatures.md:206-219`.

Per the contract (`WS-B-signatures.md:16, 198`): **any unrecognised token, any shape mismatch,
and any non-RPC failure maps to `internal`.** Do not invent additional code names — D1/E2 screens
are written against this vocabulary.

Retryability is a **separate field**, not encoded in the code, because a transport failure and a
malformed response are both `internal` but only one is worth retrying:

```js
class DataLayerError extends Error {
  code      // one of the 14 registry codes, or 'internal'
  retryable // true ONLY for a transport/network failure
  cause     // original error — for logging only, never rendered
}
```
Every registry code is a deterministic server refusal: retrying produces the same answer and
would mask a bug. `retryable` is true only when the request never reached PostgREST.

**How to tell (corrected in v4.1, D-034 — the v4 text described behaviour the installed client
does not have):** the pinned `@supabase/postgrest-js@2.108.2` **never throws** on a dropped
connection; it catches the fetch rejection internally and **resolves** to
`{ data: null, error: { message, code: '' }, status: 0 }` (`PostgrestBuilder.ts:390-456`). The
discriminator is therefore the **absence of a PostgREST answer**: `status === 0` (no HTTP
response reached the client) and no registry token in `error.message`. Anything with a non-zero
status is a server answer, however unrecognisable, and is **not** retryable. Do not classify by
JavaScript error type (`instanceof TypeError` never matches this client's resolved shape) and do
not match on message text (locale/runtime-dependent). Transport-failure tests must mock the
resolved `{ error, status: 0 }` shape, not a thrown error. Misclassifying either way is a defect:
retrying a deterministic refusal masks a bug, and not retrying a dropped connection loses the
user's work.

**Not errors, and must never surface as such:** replaying an award RPC (`xp_awarded: 0`), an
out-of-range `tz_offset_minutes` (server clamps ±840), `get_ob_comparison` below the n≥10 gate or
on an unknown `ob_id`, resubmitting an existing nuance session.

### 3.2 Guest envelope — frozen

Consume `loadEnvelope`, `saveEnvelope`, `getAnonId`, `clearEnvelope`, `validateEnvelope`.
`saveEnvelope` **throws** on schema violation; `loadEnvelope` never throws. Do not modify
`guest.js` and do not duplicate its shape.

---

## 4. Interfaces exposed

### 4.1 `io.js`
One exported async wrapper for **exactly the eight RPCs in §3** — no more, no fewer. The other
five frozen RPCs belong to other chunks (`submit_nuance_*` → E2, `import_guest_snapshot` → C3,
`delete_account` → F1) and must NOT be wrapped here. Each wrapper: call → on error throw `DataLayerError` →
on success zod-parse → return parsed object. A parse failure is `internal`, never a corrupt store.

Also exports:
- `fetchOwnProfile()` / `updateOwnProfile({ username, avatar_id })` — own-row `profiles` ops,
  permitted by ARCHITECTURE §2.3, centralised here out of ProfileScreen
- `fetchOwnEvolvedTakes()` — own-row `SELECT` on `evolved_takes` including the server-written
  `xp_earned` column (§6.2). **Called at boot AND after every successful
  `completeOpinionBuilder`**, both generation-fenced. A boot-only fetch leaves a just-completed
  opinion builder showing no take text and no bonus pill until the next app load, because the
  snapshot carries flags only (`0006:247-248`)
- `fetchOwnProfile()` must select `created_at` as well — ProfileScreen renders "Member since"
  from it (`ProfileScreen.jsx:264, 288`), and a minimal implementation silently blanks that line

`io.js` and `useAuth.js` are the **only** modules in `src/` that may import the supabase client
(`AdminScreen.jsx` excepted — §9). `io.js` must not re-export it.

### 4.2 `store.js`
Exports `ProgressProvider` + reducer. Holds the last server `progress_snapshot` verbatim, the
derived view (§6.1), per-action status, and `lastError`.

### 4.3 Hook surface

```js
useAuth()          // → { user, isAdmin, loading, signUp, signIn, signOut }
useProgress(user)  // → { progress, status, lastError,
                   //     completeFlashcards, completeQuiz, completeOpinionBuilder }
```
`status` / `lastError` are **new and required** (§6.6). Each `complete*` returns a promise
resolving to `{ xp_awarded, ...rpcExtras }` so a screen can display the server's number.

Changed signatures (both forced by the frozen RPCs):
```js
completeQuiz(topicId, level, answers)                              // answers: int[]
completeOpinionBuilder(topicId, obId, coldTake, evolvedTake, isCustom)
```

### 4.4 `events.js`
`logEvent(name, props)` — fire-and-forget; never throws, never rejects into a caller, never
blocks a UI path. **For anonymous callers it must inject `props.anon_id` from `getAnonId()`** —
the server requires it and raises `invalid_params` without it (`0008:585-594`, D-012 §6). Batching permitted; loss on
unload acceptable; `event_not_allowed` is swallowed.

---

## 5. The screen changes — exhaustive; nothing beyond this list

| File | Change | Why |
|---|---|---|
| `QuizScreen.jsx:81` | emit `onQuizComplete(answers)` — the array of selected option indices, in question order — instead of `(score, questions.length)` | `complete_quiz` grades from `answers int[]`; the server rejects a vector of the wrong length |
| `Level3Screen.jsx:133` | same change to `onComplete` | same |
| `OpinionBuilderScreen.jsx:258` | emit `onOpinionComplete(coldTake, evolvedText, isCustom)`; delete the local XP computation; display XP from the promise the callback returns | `is_custom` is a required RPC parameter and exists nowhere else; ARCHITECTURE §4.1 |
| `ProfileScreen.jsx:262-273` | replace direct `supabase.from('profiles')` calls with `io.js` functions | ARCHITECTURE §4.1 |
| `App.jsx:264, 291, 306, 358` | thread the new arguments; drop the client-computed `xp` | ARCHITECTURE §4.1 |
| `ProfileScreen.jsx:217` | change the bonus-pill condition `xpEarned === 200` to `xpEarned >= 300` | the server pays 100 / 300 (`0001:118-126`), so `=== 200` can never fire against real data |
| `OpinionBuilderScreen.jsx:243-260` | add pending / replay / rejection handling per §5.2 | the screen advances to a success step synchronously with `xpEarned` initialised to 0 |
| `OpinionBuilderScreen.jsx:196` | change the bonus-message condition `xpEarned === 200` likewise | same |

### 5.0 What the completion screen shows while the server answers

`handleComplete` advances to the completion step synchronously with `xpEarned` at 0
(`OpinionBuilderScreen.jsx:243, 252-260`). Once XP comes from the server, three states exist and
the builder must not have to guess between them:

- **Pending** — advance as today, but render a neutral pending state for the XP figure (not
  "+0 XP") until the promise resolves.
- **Replay resolving `xp_awarded: 0`** — a legitimate outcome for a lost acknowledgement
  (contract §1.4), not an error and not a zero-value completion. Show the take as already
  complete, with no XP animation and no "no bonus" message. Distinguishing "just earned" from
  "already recorded" is explicitly the client's job under the contract, and this is where it
  happens.
- **Rejected** — including the `invalid_params` preset-integrity hard-fail described in §5.1.
  The user is already on a success step, so it must be reversible: return them to the editing
  step with `lastError` surfaced, never leave a success screen over a write that did not happen.

### 5.1 Deriving `isCustom`

`isCustom` is whatever the screen already knows distinguishes a written take from a selected
preset — derive it from the screen's own state, **never** by comparing text to the preset list.

**What actually goes wrong if it is wrong** (corrected — an earlier draft of this spec described
a data leak that the merged server structurally prevents):

- **custom → `false`**: the server enforces preset integrity — `is_custom = false` requires the
  text to match a registered `standard_option` exactly, else `invalid_params`
  (`0006_rpc_opinion_builder.sql:196-200`). So a mislabelled custom take **cannot be stored, and
  cannot leak**. It hard-fails the completion instead: an availability defect, not a privacy one.
- **preset → `true`**: this is the damaging direction. Every shipped preset is well over 50
  characters, so labelling one custom **mints the +200 bonus** (`0006:235-236`) and inflates
  `custom_count` in the anonymous comparison — an XP-integrity and data-quality defect in the
  very chunk that exists to stop the client inflating XP.

Test both directions.

---

## 6. Behaviour and resolved seams

### 6.1 Snapshot shape ≠ view shape
The snapshot is snake_case (`total_xp`, `opinion_builders`); screens read
`progress.user.totalXP`, `.topics[id].levels[n]`, `.opinionBuilders[obId]`. **C2 keeps the
existing view shape** and maps snapshot→view in one exported, unit-tested function, so D1/D2 can
delete it in a single move. Doing the engine swap and a view-shape change together would produce
an unreviewable diff.

### 6.2 Evolved-take text and per-OB XP
The snapshot carries flags only. `evolved_takes` carries `cold_take`, `evolved_take` and the
server-written **`xp_earned`** (`0001_schema.sql:80`), and own-row `SELECT` is granted
(`0003_policies.sql:88-91`). The store merges those into the view's `opinionBuilders` entries,
including `xpEarned`.

*(v1 wrongly claimed `xpEarned` was unavailable and pinned it to `null`, which would have broken
ProfileScreen's bonus pill for users who legitimately earned it. Reading a server-written column
is not the client inventing XP; D-008 §4 restricts XP to RPC returns to stop the client
**computing** it, and this value is computed server-side.)*

### 6.3 The view is ALWAYS scaffolding deep-merged with the snapshot

This is not only an empty-state rule. **The server never writes an `unlocked` key for the topic
you are currently working on.** Its writes are deliberately sparse — `complete_flashcards` builds
the topic entry from `levels` alone and sets no `unlocked`
(`0004_rpc_grading.sql:217-225`, comment: "first completion: set the flag (sparse write)") —
because the server's own predicate treats catalogue position 0 as unlocked implicitly
(`0004_rpc_grading.sql:87-92`). An explicit `unlocked: true` is written **only for the next
topic**, on L3 completion (`0004_rpc_grading.sql:407-413`).

`App.jsx:192` hard-gates on `topicData?.unlocked`. So a mapping that scaffolds only when
`topics === {}` locks the app for **every returning user**, not just new ones: their immigration
entry arrives as `{levels:{…}}` with no `unlocked` key, and nothing is selectable.

**Rule.** On every mapping, for both guest and signed-in paths:
1. Generate scaffolding from `TOPIC_UNLOCK_ORDER` (`src/data/registry.js`) — every topic present,
   level 1 present.
2. **Deep-merge** the snapshot/envelope over it at leaf level. A shallow per-topic overlay is
   wrong: overlaying `{levels:{…}}` onto `{unlocked:true, levels:{…}}` drops `unlocked` exactly
   as the naive empty-state reading does.
3. **Position-0 is unlocked unconditionally, whatever the snapshot contains** — mirroring
   `topic_unlocked()`. Never infer it from the presence of a key.
4. A topic key present in the snapshot but absent from the registry (possible via a migrated v1
   blob, `guest.js:179-199`) is **passed through** unchanged, never dropped — dropping it would
   silently discard progress.

The scaffold's exact contents are **the legacy `DEFAULT_PROGRESS` object**
(`useProgress.js:29-60`) — level flags, `currentLevel`, and the `opinionBuilders` map included.
It is normative precisely because this chunk deletes it: transcribe it into the mapping rather
than inventing a new shape, so the test has an exact expected object.

Test with a fixture **transcribed from an actual sparse server write** (a topic entry carrying
`levels` and no `unlocked` key), not one the builder invents — an invented fixture will contain
`unlocked: true` and the test will pass against broken code.

### 6.4 Guest writes — the one permitted place for client XP
Guests cannot call the award RPCs (`grant execute … to authenticated`, verified across
`0004`–`0006`). So guest completions are persisted locally: compute XP and unlocks in
**`guest-rules.js`**, update the envelope via `saveEnvelope`, and map through the same view
function as the server path.

**The XP values are not the builder's to choose.** Copy them from `xp_awards`
(`0001_schema.sql:118-126`), which is what the server pays and what C3's import will re-derive:

| action | XP |
|---|---|
| `flashcards` | 50 |
| `quiz` | 50 |
| `quiz_perfect_bonus` | 25 |
| `opinion_builder` | 100 |
| `opinion_builder_bonus` | +200 — only when `is_custom` **and** the take is ≥ 50 characters (`0006:235-236`) |

So a bonused opinion builder is worth **300**, not 200. **Do not copy the constant from
`OpinionBuilderScreen.jsx:253`** (`bonusText.length >= 50 ? 200 : 100`) — it is the legacy
client's number, it disagrees with the server, and copying it makes guests and signed-in users
earn different amounts for identical actions. Unlock and `quizScore` semantics likewise follow
`0004`/D-012 §1, not the legacy hook. **Tests must assert the literal numbers**, because §8's
guest-parity test runs against a mocked server whose fixtures the builder writes — a shared wrong
constant passes it.

**Guest replay must be idempotent, exactly as the server's is.** The server pays `xp_awarded: 0`
on a repeat and never overwrites `quizScore` (`0004:210-215, 254, 362-368`; `0006:222-231`), and
the legacy hook guarded this locally (`useProgress.js:181, 209, 266`). The path is reachable and
ordinary, not adversarial: LessonScreen fires `onFlashcardsComplete` unconditionally whenever the
card queue empties, including on a review pass (`LessonScreen.jsx:91-93`), which QuizScreen's
"Review flashcards" button leads straight back into. A literal guest-rules implementation therefore
adds +50 every time a guest reviews their flashcards. **Rule:** if the action is already complete,
award 0, write nothing to the envelope, and never overwrite `quizScore`. Test a repeat completion —
§8's single-completion parity test cannot catch this.

**Guest quiz grading.** On the guest path `completeQuiz(topicId, level, answers)` must grade
locally against `correctIndex` in the `src/data/` content files. That is guest-rules-permitted
arithmetic under §7 and must live in `guest-rules.js` like the rest.

**Guest per-OB `xpEarned` is derived, never stored.** After §5's change ProfileScreen reads
`opinionBuilders[obId].xpEarned` for the bonus pill. The signed-in path merges
`evolved_takes.xp_earned` (§6.2); the guest path has no such source, because the frozen envelope
stores flags only (`guest.js:34-45`). **Derive it in `guest-rules.js` from the same rule the
server uses — `is_custom && evolved_take.length >= 50` → 300, else 100 — at mapping time.**

**Do NOT persist `xpEarned` into `state.opinion_builders` to shortcut this.** It is a D-016
freeze violation and **nothing will catch it**: `validateEnvelope`'s banned-XP-key scan covers
`state.topics` only (`guest.js:264-266`), `state.opinion_builders` gets a plain-object check and
nothing more (`guest.js:268`), and `import_guest_snapshot` tolerates extra entry keys. This is the
one field in this chunk where the builder has a real motive to smuggle a value past a frozen
schema, and no automated gate stands behind it.

**Guest streak.** The frozen envelope (D-016) has **no field for a streak or last-login date**
(`guest.js:19-47`), and adding one is a frozen-interface change requiring a decisions entry —
out of scope here. The view therefore pins `streak: 1` for guests. This is a **deliberate,
recorded P0 regression** against today's client-side guest streak
(`useProgress.js:90-102`); restoring it is a C1 envelope amendment, not a C2 judgement call.
Do not smuggle a streak field into the envelope: `validateEnvelope` does not ban extra keys, so
nothing would catch the freeze violation. Test that guests see `streak: 1`.

**Safety argument, stated accurately.** Guest XP is provisional and never trusted: at signup C3
calls `import_guest_snapshot`, which accepts **flags only** and re-derives XP server-side from
`xp_awards` (ARCHITECTURE §4.6). A guest who hand-edits localStorage cannot inject an XP *number*
— but they can set completion flags, so the honest bound is that they cannot mint XP **beyond the
catalogue-capped total for full completion** (~4,000, D-016). That residual is a ratified B5/C3
design decision (ARCHITECTURE §4.6), not something C2 introduces or can close.

`guest-rules.js` is the sole exemption to the §7 ban on client XP arithmetic and must carry a
header comment saying so and why.

**`saveEnvelope` can throw.** On a browser without `crypto.randomUUID`, `anon_id` is `null`
(`guest.js:114-115`) and `validateEnvelope` throws (`guest.js:254`). Catch it: keep the completion
in in-memory state, set `lastError`, and do not crash the completion flow. Test it.

### 6.5 Auth and signup metadata
The `on_auth_user_created` trigger creates both the `profiles` and `progress` rows (A2), so
`signUp` must **stop inserting them**. But the trigger reads the username and birth year from
`raw_user_meta_data` (`0002_auth.sql:75, 108`), and today's `signUp` sends none
(`useAuth.js:47`). Removing the inserts without adding metadata would silently discard every
user's chosen username and fall them all to the `user_<hex>` placeholder path.

**Rule:** `supabase.auth.signUp({ email, password, options: { data: { username } } })`.
`birth_year` is F1's to add when the age gate exists — leave a marked seam, do not invent a value.
Test that the metadata is sent.

### 6.6 Failure must reach a screen
`useProgress` exposes `status` and `lastError`; write functions reject with a `DataLayerError`
that callers may catch. C2 only *exposes* these — rendering the "couldn't save, retrying" state is
D1's job. Without this the hook return has no error channel at all and every failure is a silent
loss, which §5.3-of-v1 forbade while making impossible.

### 6.7 Boot read, lifecycle, ordering, retry

**Boot read.** `check_streak(tz_offset_minutes)` **is** the login read: called once per
**authenticated session (per sign-in)** — NOT once per app load. On a shared device a second
user signing in after a sign-out must get their own boot read; a per-load latch would strand them
on default scaffolding with zero progress until their first write. For a signed-in user, its `snapshot` seeds the store. This reconciles ARCHITECTURE §4.2 ("reads at
login") with D-008 §4 (XP only via RPC returns, never a direct `SELECT`) — it must run at boot
anyway for the D-001 timezone refresh. **Do not add a direct `SELECT` on `progress`.**
`tz_offset_minutes = -new Date().getTimezoneOffset()`; never `null` (`check_streak(null)` →
`invalid_params`, D-021).

**Boot failure.** If that call fails, the store seeds from §6.3 default scaffolding with
`status: 'error'`. `progress` must never be `undefined` — `App.jsx:183` dereferences it and would
throw. A retry of a failed boot call does not violate the rule above; it bans a second *successful* call
per session, not a retry.

**Lifecycle and response fencing.** Sign-out and user-switch **reset the store synchronously**
before any new fetch. That alone is not sufficient, and the gap is a privacy defect on a shared
school device:

> User A completes a quiz on slow Wi-Fi and signs out while the request is still in flight.
> supabase-js does not cancel it, and it carries A's still-valid token. User B signs in and the
> store seeds from B's `check_streak`. A's response then arrives. Because it committed *after*
> B's read, its `updated_at` is **newer** — so the ordering rule below would not merely fail to
> stop it, it would actively **select** A's snapshot and overwrite B's state with it.

**Rule:** the store carries a **generation counter**. Every dispatched request captures the
current generation; the reducer discards any response — snapshot, evolved-takes, or a promise
resolving into a screen — whose generation ≠ current. Timestamp comparison is never sufficient on
its own, because a timestamp carries no identity.

The generation increments on **any observed change of authenticated identity**, taken from
supabase-js's auth-state subscription rather than from the local `signOut()` call — including
`null → user` (guest signing in) and `user → null`. Keying it to the `signOut()` function
misses a sign-out performed in another tab, which supabase-js propagates through shared storage.

Session expiry mid-write surfaces as `internal`, non-retryable, and sets `lastError`.

**Ordering.** Writes are optimistic, then reconciled: an arriving snapshot **replaces** state
wholesale, never merged field-by-field. Among responses of the *current* generation, compare
`snapshot.updated_at` and discard one **strictly older** than the applied one; on an equal
timestamp (two writes inside one clock tick) keep the later arrival. Optimistic XP is **not**
predicted — show the previous total with a pending status until the server's number arrives; do
not reintroduce XP constants to fake it.

**Retry — fenced by generation, not merely the response.** Retry-on-error only, no offline queue
(P1, ARCHITECTURE §4.4). Retry only `retryable`. **3 attempts total, 300 ms base, exponential,
2 s cap, full jitter.**

A retry is **a fresh request signed with whatever session is current when it is sent**, not a
replay of the original. Fencing responses is therefore not enough:

> User A submits an opinion builder on failing Wi-Fi. The request hangs — a dead-network fetch can
> take tens of seconds to surface, far longer than the backoff schedule. A signs out, B signs in.
> The scheduled retry fires **with B's token**. The server writes to `auth.uid()`'s row
> (`0006:239-254`), so **A's written political take is inserted into B's `evolved_takes`** and
> shows up in B's profile. Discarding the response afterwards changes nothing: the write already
> happened, under the wrong identity.

**Rule:** every request captures the generation at dispatch and **re-checks it immediately before
every send and every re-send**. On a mismatch the attempt is abandoned and no request goes out.
Pending retry timers are cancelled on reset. Test that a scheduled retry is **not sent** after a
sign-out or user-switch.

---

## 7. Definition of done

- [ ] No client-side XP arithmetic, quiz grading, unlock decision or streak-date computation
      anywhere in `src/` **except `guest-rules.js`** — grep for the deleted `XP` constants and for
      `TOPIC_UNLOCK_ORDER` used outside `registry.js`, `guest-rules.js` and the §6.3 mapping
- [ ] No `supabase.from('progress'|'evolved_takes'|'nuance_sessions')` **write** in `src/`
- [ ] No direct `SELECT` on `progress` in `src/`, **excluding `AdminScreen.jsx`** (§9)
- [ ] `supabase` imported only by `io.js`, `useAuth.js` and `AdminScreen.jsx` (§9)
- [ ] Every RPC response zod-parsed; a malformed response raises `internal` and leaves the store
      unchanged
- [ ] Error codes are exactly the 14 registry codes plus `internal` — no invented names
- [ ] `check_streak` succeeds at most once per authenticated session (per sign-in), never twice
      for the same session, and is never called with `null`
- [ ] `completeOpinionBuilder` uses the frozen 5-parameter order; `completeQuiz` sends `int[]`
- [ ] A brand-new user (guest and signed-in) sees the position-0 topic unlocked
- [ ] A **returning** user, whose snapshot carries a sparse topic entry with no `unlocked` key,
      also sees the position-0 topic unlocked and selectable
- [ ] A response that resolves after a sign-out or user-switch is discarded, not applied
- [ ] A scheduled **retry is not sent** after a sign-out or user-switch — no request leaves the
      client under a different identity than the one that queued it
- [ ] A guest repeating a completed action earns 0 and rewrites nothing
- [ ] No XP value is persisted into `state.opinion_builders` in the guest envelope
- [ ] Guest XP values equal the `xp_awards` rows (bonused OB = 300, not 200)
- [ ] The bonus pill/message conditions fire for a genuinely bonused take
- [ ] Sign-out clears the store before any subsequent fetch
- [ ] `signUp` sends `options.data.username`, and inserts no rows
- [ ] Anonymous `logEvent` sends `props.anon_id`
- [ ] `npm test` green · `npm run test:node` still 34/34 · `npm run lint` clean for owned files ·
      `npm run build` succeeds

## 8. Required tests (Vitest; mock the Supabase client — no network)

**io** — each wrapper sends the exact frozen parameter names and order · each of the 14 codes maps
to itself, an unknown token maps to `internal` · a response missing a field raises `internal` · a
transport failure is `retryable`, a server code is not.
**store** — snapshot→view mapping with a populated snapshot · **empty snapshot yields the §6.3
scaffolding with position-0 unlocked (assert the value, not merely that a test ran)** · optimistic
update then reconcile · rollback leaves prior state exactly · a newer snapshot replaces state ·
**an older `updated_at` snapshot is discarded** · **sign-out clears the store** · **boot failure
seeds defaults with `status: 'error'` and `progress` defined**.
**evolved takes** — text and `xpEarned` merge into the view's `opinionBuilders` entries.
**guest** — a guest completion persists through `saveEnvelope` and **produces the same view
values, not merely the same shape, as the equivalent signed-in completion**.
**auth** — `signUp` sends `options.data.username` and performs no table insert.
**events** — a rejecting transport never surfaces to the caller · `event_not_allowed` swallowed ·
**anonymous calls include `props.anon_id`**.
**screens** — `isCustom` is emitted true for a written take and false for a preset (privacy
regression pin, §5) · quiz emits an answer vector whose length equals the question count.
**retry** — retries `retryable`, does not retry `locked_topic`, stops after 3 attempts.
**fencing** — a response captured before a sign-out/user-switch is discarded when it resolves
after the reset, even when its `updated_at` is newer than the current state; **and a scheduled
retry queued before the reset is never sent afterwards** (assert the transport was not called).
**session boundary** — after sign-out and a second sign-in, `check_streak` is called again, exactly
once for that session (a module-scope or `useRef` latch that survives the user change must fail
this).
**guest replay** — repeating a completed flashcard set or quiz awards 0, writes nothing, and does
not overwrite `quizScore`.
**guest OB XP** — a custom take ≥ 50 chars maps to `xpEarned` 300 and a preset to 100, derived at
mapping time; and the saved envelope contains no XP key under `state.opinion_builders`.
**OB completion states** — pending renders no "+0 XP"; a replay resolving `xp_awarded: 0` renders
as already-complete rather than a zero award; a rejection returns to the editing step with
`lastError` set.
**evolved-takes freshness** — a successful `completeOpinionBuilder` triggers a refetch, so the take
text and bonus pill appear without a reload.
**sparse snapshot** — a fixture transcribed from a real `0004` write (topic entry with `levels`
and NO `unlocked` key) still yields position-0 unlocked; an unknown topic key passes through.
**guest values** — literal assertions: flashcards 50, quiz 50, perfect +25, OB 100, bonused OB
300; guest `streak` is 1.
**guest storage failure** — `saveEnvelope` throwing (null `anon_id`) does not crash the
completion; state stays in memory and `lastError` is set.
**tz offset** — the value sent equals `-new Date().getTimezoneOffset()` (sign pinned; a dropped
minus is silently clamped server-side and corrupts day boundaries).
**regression pin** — `check_streak` is never called with `null`.

## 9. Known-broken, deliberately not fixed here

`AdminScreen.jsx:79-80` queries `progress.user_id` and `progress.progress_data` — columns that no
longer exist after the A1 migration (`0001_schema.sql:51-64`). It is therefore already broken
independently of this chunk, and it is excluded from the DoD greps above. It is D2/G1's to fix via
the admin SQL views. **Do not repair it opportunistically** — an unscoped screen rewrite inside
C2's diff is exactly what makes a chunk unreviewable.

## 10. Handoff

Diff + full test output + self-review notes naming what you are least sure about. Do not merge.

## 11. Notes for the builder

- Read `docs/specs/WS-B-signatures.md` in full before writing any call.
- If the frozen contract and this spec disagree, **the contract wins and you stop and report it**.
  A signature change is a decisions.md event, never a builder judgement.
- This repo has shipped five separate checks that never ran. Before claiming a test passes,
  confirm you have seen it fail for the right reason.
- Report blockers instead of guessing.
