# F2a — Privacy page (spec for adversarial review)

**Status:** revision 3 shipped 2026-08-19 (commit f214b26) after two review rounds — see
ledger `.claude/reviews/f2a-privacy-page.md`. **2026-08-20:** the shipped copy in
`src/screens/PrivacyScreen.jsx` received an owner-requested style-only rewrite (plainer
sentences, fewer em-dash asides and intensifiers); every reviewed claim and qualifier was
preserved (ledger, "Style pass"). The page copy below remains the reviewed rev-3 text;
PrivacyScreen.jsx is authoritative for the shipped wording.
**Chunk lineage:** a deliberate slice of F2 ("Privacy + terms pages", BUILD_PLAN WS-F).
Terms page explicitly out of scope. F1 (age gate) is NOT a dependency of this slice and
is NOT built — the page copy below must therefore be honest about its absence.

## Goal

Publish a privacy page inside the deployed app, readable by a signed-out guest and a
signed-in user, whose every factual claim is true of the code as deployed **today** —
not of the intended design, not of the architecture docs, not of any unbuilt chunk.

Success criteria:
1. Every data-practice claim on the page is verifiable against the current `main` (or is
   explicitly framed as future, with the future framing itself accurate).
2. The page is reachable without an account (a guest deciding whether to sign up is the
   reader who needs it most) and from the profile screen.
3. Reading level suits a 14-year-old; no legal boilerplate.
4. No server/schema/RPC changes of any kind. Client-only.

## Constraints

- **Truth-over-polish rule:** where today's app is less finished than the page would like
  (no in-app delete button, no nuance check-in screen, no age verification), the page says
  so plainly rather than omitting or forward-dating the claim.
- No new dependencies. Follow the existing screen idiom exactly: function component,
  inline `styles` object, full-screen overlay with an `onBack` arrow like
  `src/screens/AdminScreen.jsx`.
- No RLS, grant, migration, or RPC changes. No changes to any data flow.
- The frozen nuance-instrument constraints (D-014) are unaffected — this page renders
  static text only (the capture form itself is untouched; disclosing that a research
  number exists reveals no threshold, counter, or rubric detail).
- Files touched: `src/screens/PrivacyScreen.jsx` (new), `src/App.jsx` (overlay
  early-return + `onOpenPrivacy` props), `src/screens/ProfileScreen.jsx` (an
  `onOpenPrivacy` prop threaded to BOTH render paths — a link in `ProfileView` and a
  link in `AuthScreen`), `src/screens/WelcomeScreen.jsx` (one link). Nothing else.

## Wiring plan

1. `PrivacyScreen.jsx` — static content component, `({ onBack })`, scrollable, styled in
   the app's existing card/section idiom (compare `AdminScreen.jsx` / `ProfileScreen.jsx`).
2. `App.jsx` — render `PrivacyScreen` as a full-screen overlay when
   `currentScreen === 'privacy'` (same early-return pattern as `admin` at App.jsx:244),
   `onBack={() => setCurrentScreen(null)}`. Place this early-return ABOVE the
   `showWelcome` return so it serves the welcome entry point too — `currentScreen` is
   App state initialized before the welcome branch renders, so no extra state is needed.
   Pass `onOpenPrivacy` callbacks into `ProfileScreen` and `WelcomeScreen`.
3. `ProfileScreen.jsx` — a quiet text link ("Privacy") in BOTH render paths of the file:
   near the sign-out button in the signed-in `ProfileView`, AND inside `AuthScreen` (the
   signed-out profile tab, where a guest deciding whether to sign up is actually sitting).
   The welcome screen shows only once ever (`hasSeenWelcome`), so `AuthScreen` is the only
   reliably reachable signed-out surface — without this link, the reader who needs the
   page most can't reach it.
4. `WelcomeScreen.jsx` — a small low-emphasis text link ("Privacy") under the two buttons,
   styled not to compete with them.

Note: `currentScreen` is App-level state initialized before the welcome branch renders
(`App.jsx:186`), so a `'privacy'` early-return placed above the `showWelcome` return
(`App.jsx:252`) serves both the welcome and in-app entry points with no extra state.

## Page copy (the artifact under review — verify every claim against the repo)

---

### Your privacy on CIVIC

CIVIC is built for teenagers who want to think through political topics honestly. This
page explains, in plain language, what information the app collects, why, and who can
see it.

One thing to know up front: CIVIC is built and run by one person — a high school student.
So when this page says "we," it means me. I'm responsible for every sentence on this
page, and every sentence is meant to be literally true. If you catch one that isn't,
email me and I'll fix it.

### Who CIVIC is for

CIVIC is meant for teenagers 14 and older. Right now the app does not ask your age or
verify it — an age-check screen is one of the next things on my list, and this page will
be updated when it exists.

### If you use CIVIC as a guest

Nothing leaves your device. Your progress, XP, and quiz results are saved in your own
browser, not on our servers. We can't see them — we couldn't even if we wanted to.

What happens to that progress if you get an account depends on how you do it:

- **If you create your account on this device**, your guest progress is normally copied
  to the new account automatically, right after signup, so it isn't lost. (If the copy
  can't happen right away — say you finish signing up in a later session — the app asks
  you before copying instead.)
- **If you sign in to an already-existing account** on a device that has guest progress
  on it, the app always asks first — so someone signing in to *their own* account can't
  silently absorb your guest work.
- **Worth knowing on a shared device:** creating a *brand-new* account does bring over
  whatever guest progress is sitting on that device, without asking — that's what makes
  signup seamless for the person who did the work. So if you've built up progress as a
  guest on a shared device, make it your account before someone else makes it theirs.

### If you create an account — what we collect, and why

| What | Why |
|---|---|
| **Your email, a username you choose, and a password** (we store a scrambled version of the password, never the password itself) | To create and secure your account, and to log you back in. |
| **Small profile details you set yourself** — your avatar pick and the date you joined | So your profile looks like yours. |
| **Your learning progress** — XP, streaks, which lessons and quizzes you've completed | So your progress is saved and shows up when you come back. |
| **Your "evolved takes"** — the opinions you write after working through a topic | This is the core of CIVIC: a record of what you actually think, in your own words. |
| **A few basic usage records** — your rough timezone and last-login date, plus a handful of named events (right now, just "guest progress was imported" and whether it worked) | Timezone and login date make daily streaks count correctly wherever you live. The events tell me the account-creation flow is working. Tied to your account while it exists; made anonymous if you delete it. |

That's the whole list. We never ask for your real name, phone number, school, or home
address, and we don't want them in your written answers either (please leave them out).

### Coming soon, and what it will collect: the nuance check-in

I'm building a short check-in — a couple of questions about where you stand on an issue
and what you think the other side's strongest argument is — answered once when you start
using CIVIC and again about a month later. The point is to measure whether CIVIC actually
helps people understand both sides better. The server side of this is already built and
tested; the screen isn't in the app yet. When it launches:

- The app privately turns your answers into a research number, so your two check-ins
  can be compared. You'll never see that number, it never affects your XP, and it's
  erased along with your answers if you delete your account.
- You'll be able to answer without an account. That will be the one exception to the
  "nothing leaves your device as a guest" rule above, because the answer itself has to
  be stored to be compared a month later — and it's stored without your name on it.
  One more thing to be straight about: if you answer as a guest and *later* create an
  account and bring your guest progress over, your earlier check-in answers get attached
  to that account — that's on purpose, so your one-month comparison survives signup.
  They're erased with the account if you delete it.
- To stop one person from flooding the study with fake answers, when a check-in is
  submitted **without a signed-in account**, the server will record the internet address
  the request came from, the hour, and a running count, and will refuse more than 60 an
  hour from the same address. Being straight about what that means: the record is just an
  address, an hour, and a number — it is not connected to your account, your name, or
  your answers, nobody using the app can read it, and it's kept for about two days, then
  cleaned out as new check-ins come in. An internet address can hint at roughly what city
  someone is in; we never look it up that way and have no tool that does, but I'd rather
  tell you it's possible than pretend it isn't.

### Who can see your information

- **You** can always see your own account, progress, and past answers.
- **I** can see accounts and what's written in them, because I run the app — fixing
  problems and making sure it's used the way it's meant to be. I do not sell your
  information or share it with advertisers, and I never will.
- **Other users never see your writing tied to your name.** There's no screen in the app
  today that shows anyone else's answers at all. When CIVIC starts showing how other
  people answered a question (a feature I'm building), the rule is already locked in on
  the server: it will only ever be a group summary, and only once at least 10 people have
  answered, so no single person's answer can be picked out.
- On the app's own admin tools, only your **username** appears — never your email.

### Where the data lives

CIVIC runs on two hosting services: Supabase (the database) and Vercel (the website).
They store data on my behalf so the app works; they don't get to use it for their own
purposes. Beyond that, **no outside company receives your data** — no ad networks, no
trackers, no analytics companies, nothing sold to anyone. If that ever changes, this
page changes first, before the change happens.

### Deleting your account

The deletion machinery is built and tested against the real system: it permanently
erases your profile, saved progress, written takes, and check-in answers. What's missing
is the button — I haven't built the in-app screen for it yet. Until it exists, email me
at **norajanewu@gmail.com** from the address on your account and I'll run the deletion
for you, normally within two weeks (I'm a student, sometimes away from a computer).

One small thing survives deletion: anonymous usage counts — essentially "someone used
the app on this day," with everything that could identify you removed. Those are never
linked back to you once your account is gone.

### A note for a younger audience — and for parents

CIVIC is built for teenagers, and this page is written so it's actually readable — not
buried in legal language. If anything here is confusing, that's on me to fix, not you.
If a parent or guardian has questions about what CIVIC collects, they can email me at
the same address below.

### Questions or concerns

**norajanewu@gmail.com** — I check it, including while I'm away at school.

*Last updated: August 19, 2026.*

---

## Claims the reviewer should treat as load-bearing

Each of these is a factual assertion about the current codebase. The review should
independently confirm or refute them against `main`, not against this spec's say-so:

1. A signed-out guest's use of the app sends nothing to the server (no events, no
   nuance submissions, no progress writes) until account creation. The carry-over import
   is AUTOMATIC on the same-session signup path (signup stamp → auto mode) and
   consent-gated on the later-sign-in path — the page describes both, and must match
   the code's actual split.
2. Signup collects exactly email + username (+ password); no birth year; no age
   verification anywhere.
2b. The only account-linked usage data today: `import_completed`/`import_failed` events
   (user-keyed until deletion anonymizes them), timezone offset, and last-login date.
   The collection table's "usage records" row must neither under- nor over-claim this.
2c. Guest-submitted nuance rows (when the check-in exists) are linked to the account by
   the import (`user_id` set where null), and deletion cascades them — the check-in
   section's linkage sentence must match.
3. There is no in-app account-deletion UI; the server-side `delete_account` exists,
   is privileged correctly, and anonymizes rather than deletes usage events.
4. There is no nuance check-in UI; the anon submission RPCs and their rate limiting
   (rightmost-hop keying, 60/hour, ~48h retention, no client-readable table) exist
   server-side as the page describes them.
5. The opinion-comparison aggregate is gated at n ≥ 10.
6. The admin screen exposes usernames but never emails.
7. No third-party SDK, tracker, or analytics code ships in the client bundle;
   Supabase and Vercel are the only external services.
8. All three entry points (welcome, signed-in profile, signed-out `AuthScreen`) are
   reachable as described in the wiring plan; the welcome screen alone is insufficient
   (it renders once ever, gated on `hasSeenWelcome`); the overlay pattern matches how
   `AdminScreen` is actually mounted.

## Out of scope (do not report as gaps)

Terms of service page; the age gate itself; the in-app delete button; the nuance
check-in screen; any change to server code. The page's honesty *about* their absence is
in scope; their absence is not.
