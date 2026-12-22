#!/usr/bin/env node
// scripts/content/resolve-check.test.mjs
//
// D-027 — tests for the URL resolve check.
//
// Every test injects a fake `fetchImpl`, so this suite makes NO network calls:
// it is deterministic, runs offline, and cannot go red because a news site had
// a bad afternoon. The real-network behaviour was measured separately at
// D-027 authoring time (25 real URLs, 8 fabricated controls) and is recorded
// in the decision entry, not asserted here.
//
// Run: node scripts/content/resolve-check.test.mjs

import {
  VERDICT,
  FAILING_VERDICTS,
  DEAD_CONFIRMATIONS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRIES,
  classifyStatus,
  classifyNetworkError,
  resolveUrl,
  resolveAll,
  summarize,
} from './resolve-check.mjs'
import { decideExit, isBareHost } from './lint-sources.mjs'

let failed = false
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    console.log(`PASS ${label}`)
  } else {
    console.error(`FAIL ${label}\n  expected ${e}\n  actual   ${a}`)
    failed = true
  }
}

// Builds a fake fetch that answers with the given status, optionally differing
// by method, and records how it was called.
function fakeFetch(plan) {
  const calls = []
  let inFlight = 0
  const impl = async (url, init) => {
    inFlight++
    impl.maxInFlight = Math.max(impl.maxInFlight, inFlight)
    calls.push({ url, method: init.method, init })
    // Every request must carry a timeout signal and follow redirects. Without
    // these assertions the suite passed against mutants that dropped the
    // AbortSignal (hang risk) or switched redirect to 'manual' (every
    // redirecting URL silently becomes inconclusive) — review finding.
    if (!(init.signal instanceof AbortSignal)) impl.violations.push('missing AbortSignal timeout')
    if (init.redirect !== 'follow') impl.violations.push(`redirect=${init.redirect}, expected 'follow'`)
    try {
      const step = typeof plan === 'function' ? plan(url, init, calls.length) : plan
      if (step instanceof Error) throw step
      // A real Response exposes a cancellable body; assert the code discards it.
      let cancelled = false
      const res = {
        status: step,
        ok: step >= 200 && step < 300,
        body: { cancel: async () => { cancelled = true; impl.bodiesCancelled++ } },
      }
      await Promise.resolve()
      Object.defineProperty(res, '_cancelled', { get: () => cancelled })
      return res
    } finally {
      inFlight--
    }
  }
  impl.calls = calls
  impl.violations = []
  impl.maxInFlight = 0
  impl.bodiesCancelled = 0
  return impl
}

// ── status classification ──────────────────────────────────────────────────
check('classify 200 -> live', classifyStatus(200), VERDICT.LIVE)
check('classify 204 -> live', classifyStatus(204), VERDICT.LIVE)
check('classify 404 -> dead', classifyStatus(404), VERDICT.DEAD)
check('classify 410 -> dead', classifyStatus(410), VERDICT.DEAD)
check('classify 403 -> blocked', classifyStatus(403), VERDICT.BLOCKED)
check('classify 429 -> blocked', classifyStatus(429), VERDICT.BLOCKED)
check('classify 451 -> blocked', classifyStatus(451), VERDICT.BLOCKED)
check('classify 500 -> inconclusive', classifyStatus(500), VERDICT.INCONCLUSIVE)
check('classify 503 -> inconclusive', classifyStatus(503), VERDICT.INCONCLUSIVE)

// The whole safety property of this gate in one assertion: only `dead` fails.
check('only `dead` is a failing verdict', [...FAILING_VERDICTS], [VERDICT.DEAD])
check('blocked does not fail the build', FAILING_VERDICTS.has(VERDICT.BLOCKED), false)
check('inconclusive does not fail the build', FAILING_VERDICTS.has(VERDICT.INCONCLUSIVE), false)

// ── network error classification ───────────────────────────────────────────
const dnsErr = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
check('DNS no-such-host -> dead', classifyNetworkError(dnsErr).verdict, VERDICT.DEAD)

const resetErr = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
check('connection reset -> inconclusive', classifyNetworkError(resetErr).verdict, VERDICT.INCONCLUSIVE)

const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
check('timeout -> inconclusive', classifyNetworkError(timeoutErr).verdict, VERDICT.INCONCLUSIVE)

// ── resolveUrl ─────────────────────────────────────────────────────────────
check(
  'resolveUrl: 200 on HEAD -> live, one request only',
  await (async () => {
    const f = fakeFetch(200)
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return { verdict: r.verdict, calls: f.calls.map((c) => c.method) }
  })(),
  { verdict: VERDICT.LIVE, calls: ['HEAD'] },
)

check(
  'resolveUrl: a persistent 404 confirms dead after exactly DEAD_CONFIRMATIONS observations, then stops',
  await (async () => {
    const f = fakeFetch(404)
    // retries: 2 allows three attempts; it must settle at the second and not
    // keep hammering the host once absence is proven.
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 2 })
    return { verdict: r.verdict, methods: f.calls.map((c) => c.method) }
  })(),
  { verdict: VERDICT.DEAD, methods: ['HEAD', 'GET', 'HEAD', 'GET'] },
)

check(
  'resolveUrl: a 404 with NO retry budget is inconclusive — one observation never proves absence',
  await (async () => {
    const f = fakeFetch(404)
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return r.verdict
  })(),
  VERDICT.INCONCLUSIVE,
)

// Review finding (MAJOR): a HEAD-only 404 was enough to red the build. Some
// origins and bot-management layers 404 a HEAD for a page that GETs fine, and
// `dead` is the only verdict that fails CI — it must never rest on a HEAD alone.
check(
  'resolveUrl: host 404s HEAD but GETs 200 -> live, NOT dead',
  await (async () => {
    const f = fakeFetch((_u, init) => (init.method === 'HEAD' ? 404 : 200))
    const r = await resolveUrl('https://example.test/real-article', { fetchImpl: f, retries: 0 })
    return { verdict: r.verdict, methods: f.calls.map((c) => c.method) }
  })(),
  { verdict: VERDICT.LIVE, methods: ['HEAD', 'GET'] },
)

check(
  'resolveUrl: 410 also requires GET confirmation before dead',
  await (async () => {
    const f = fakeFetch((_u, init) => (init.method === 'HEAD' ? 410 : 200))
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return r.verdict
  })(),
  VERDICT.LIVE,
)

// Review finding (BLOCKER): a single transient getaddrinfo ENOTFOUND — routine
// on CI runners — was returned as `dead` immediately, reddening main and the
// four jobs that depend on it. DNS-dead is now provisional.
check(
  'resolveUrl: ONE transient DNS failure then success -> live (not dead)',
  await (async () => {
    let n = 0
    const f = fakeFetch(() => {
      if (++n === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
      return 200
    })
    const r = await resolveUrl('https://real-host.test/a', { fetchImpl: f, retries: 1 })
    return r.verdict
  })(),
  VERDICT.LIVE,
)

check(
  'resolveUrl: DNS failure on EVERY lookup -> dead (confirmed, so it may fail the build)',
  await (async () => {
    const f = fakeFetch(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))
    const r = await resolveUrl('https://no-such-host.test/a', { fetchImpl: f, retries: 1 })
    return { verdict: r.verdict, lookups: f.calls.length }
  })(),
  { verdict: VERDICT.DEAD, lookups: 2 },
)

check(
  'resolveUrl: a single DNS failure with NO retry budget -> inconclusive, never dead',
  await (async () => {
    const f = fakeFetch(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))
    const r = await resolveUrl('https://maybe.test/a', { fetchImpl: f, retries: 0 })
    return r.verdict
  })(),
  VERDICT.INCONCLUSIVE,
)

check(
  'resolveUrl: host rejects HEAD (405) but serves GET -> live',
  await (async () => {
    const f = fakeFetch((_u, init) => (init.method === 'HEAD' ? 405 : 200))
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return { verdict: r.verdict, calls: f.calls.map((c) => c.method) }
  })(),
  { verdict: VERDICT.LIVE, calls: ['HEAD', 'GET'] },
)

check(
  'resolveUrl: host answers HEAD with 501 Not Implemented but GETs 200 -> live',
  await (async () => {
    const f = fakeFetch((_u, init) => (init.method === 'HEAD' ? 501 : 200))
    const r = await resolveUrl('https://no-head-support.test/a', { fetchImpl: f })
    return { verdict: r.verdict, methods: f.calls.map((c) => c.method) }
  })(),
  { verdict: VERDICT.LIVE, methods: ['HEAD', 'GET'] },
)

check(
  'resolveUrl: 403 on both HEAD and GET -> blocked (never dead)',
  await (async () => {
    const f = fakeFetch(403)
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return { verdict: r.verdict, calls: f.calls.map((c) => c.method) }
  })(),
  { verdict: VERDICT.BLOCKED, calls: ['HEAD', 'GET'] },
)

check(
  'resolveUrl: bot-blocking host 403s HEAD but the real page GETs 200 -> live',
  await (async () => {
    const f = fakeFetch((_u, init) => (init.method === 'HEAD' ? 403 : 200))
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return r.verdict
  })(),
  VERDICT.LIVE,
)

check(
  'resolveUrl: transient 500 then 200 on retry -> live',
  await (async () => {
    const f = fakeFetch((_u, _i, n) => (n === 1 ? 500 : 200))
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 1 })
    return r.verdict
  })(),
  VERDICT.LIVE,
)

check(
  'resolveUrl: 500 on every attempt -> inconclusive, not dead',
  await (async () => {
    const f = fakeFetch(500)
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 1 })
    return r.verdict
  })(),
  VERDICT.INCONCLUSIVE,
)

check(
  'resolveUrl: a thrown network error never escapes as an exception',
  await (async () => {
    const f = fakeFetch(new TypeError('fetch failed'))
    const r = await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return r.verdict
  })(),
  VERDICT.INCONCLUSIVE,
)

// ── resolveAll ─────────────────────────────────────────────────────────────
check(
  'resolveAll: preserves input order and annotates every item',
  await (async () => {
    const f = fakeFetch((url) => (url.endsWith('/gone') ? 404 : 200))
    const items = [
      { url: 'https://example.test/a', file: 'a.json' },
      { url: 'https://example.test/gone', file: 'b.json' },
      { url: 'https://example.test/c', file: 'c.json' },
    ]
    const out = await resolveAll(items, { fetchImpl: f, concurrency: 2 })
    return out.map((o) => `${o.file}:${o.verdict}`)
  })(),
  ['a.json:live', 'b.json:dead', 'c.json:live'],
)

check(
  'resolveAll: empty input does not hang or throw',
  await (async () => {
    const out = await resolveAll([], { fetchImpl: fakeFetch(200) })
    return out.length
  })(),
  0,
)

// Review finding (MINOR): the suite passed against a mutant with the
// concurrency bound removed, and against ones that dropped the timeout signal
// or switched redirect mode. These pin all three.
check(
  'resolveAll: never exceeds the concurrency bound',
  await (async () => {
    const f = fakeFetch(200)
    const items = Array.from({ length: 20 }, (_, i) => ({ url: `https://example.test/${i}` }))
    await resolveAll(items, { fetchImpl: f, retries: 0, concurrency: 3 })
    return { maxInFlight: f.maxInFlight, withinBound: f.maxInFlight <= 3 }
  })(),
  { maxInFlight: 3, withinBound: true },
)

check(
  'every request carries a timeout signal and follows redirects',
  await (async () => {
    const f = fakeFetch(200)
    await resolveAll([{ url: 'https://example.test/a' }, { url: 'https://example.test/b' }], { fetchImpl: f, retries: 0 })
    return f.violations
  })(),
  [],
)

check(
  'response bodies are discarded so sockets do not hold the process open',
  await (async () => {
    const f = fakeFetch(200)
    await resolveUrl('https://example.test/a', { fetchImpl: f, retries: 0 })
    return f.bodiesCancelled
  })(),
  1,
)

// ── production defaults ────────────────────────────────────────────────────
// Round-2 review: the live call site passes NEITHER retries nor timeout, and
// every test overrode both — so edits to the defaults could neuter the gate
// while the suite stayed green. Two mutants survived that way: retries 1->0
// (no absence can ever reach the confirmation bar, so nothing is ever dead)
// and timeout 15000->1 (every request aborts, so everything is inconclusive).

check(
  'DEFAULT_RETRIES gives enough attempts to reach the confirmation bar',
  DEFAULT_RETRIES + 1 >= DEAD_CONFIRMATIONS,
  true,
)

check(
  'DEFAULT_TIMEOUT_MS is a realistic network timeout, not a value that aborts everything',
  DEFAULT_TIMEOUT_MS >= 5000 && DEFAULT_TIMEOUT_MS <= 60000,
  true,
)

check(
  'with NO options but fetchImpl, a genuinely absent host still reaches `dead`',
  await (async () => {
    const f = fakeFetch(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))
    const r = await resolveUrl('https://no-such-host.test/a', { fetchImpl: f })
    return r.verdict
  })(),
  VERDICT.DEAD,
)

check(
  'with NO options but fetchImpl, a 404 page still reaches `dead`',
  await (async () => {
    const f = fakeFetch(404)
    const r = await resolveUrl('https://example.test/gone', { fetchImpl: f })
    return r.verdict
  })(),
  VERDICT.DEAD,
)

// ── evidence precedence: a GET failure must never imply absence ─────────────
// Round-2 finding: when HEAD got a status but the follow-up GET threw, the
// HEAD's proof that the host answers was discarded and the GET's exception was
// counted as a DNS absence observation.

check(
  'HEAD 403 then GET throws ENOTFOUND -> blocked, NEVER dead (host provably answers)',
  await (async () => {
    const f = fakeFetch((_u, init) => {
      if (init.method === 'HEAD') return 403
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    })
    const r = await resolveUrl('https://bot-blocker.test/a', { fetchImpl: f })
    return r.verdict
  })(),
  VERDICT.BLOCKED,
)

check(
  'HEAD 404 then GET throws -> inconclusive, NOT dead (absence never rests on HEAD alone)',
  await (async () => {
    const f = fakeFetch((_u, init) => {
      if (init.method === 'HEAD') return 404
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    })
    const r = await resolveUrl('https://flaky.test/a', { fetchImpl: f })
    return r.verdict
  })(),
  VERDICT.INCONCLUSIVE,
)

check(
  'an answering server between two DNS failures resets confirmation (no cross-attempt laundering)',
  await (async () => {
    // ENOTFOUND -> 500 -> ENOTFOUND. The 500 proves the host answered, so the
    // two DNS failures are not consecutive and must not confirm each other.
    let n = 0
    const f = fakeFetch(() => {
      n++
      if (n === 2) return 500
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    })
    const r = await resolveUrl('https://intermittent.test/a', { fetchImpl: f, retries: 2 })
    return r.verdict
  })(),
  VERDICT.INCONCLUSIVE,
)

check(
  'EAI_AGAIN (resolver busy) is inconclusive, never an absence observation',
  classifyNetworkError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN' } })).verdict,
  VERDICT.INCONCLUSIVE,
)

check(
  'a single 404 observation is not enough — it must reproduce',
  await (async () => {
    // 404 on attempt 1, 200 on attempt 2: the origin was mid-deploy.
    let attemptNo = 0
    const f = fakeFetch((_u, init) => {
      if (init.method === 'HEAD') attemptNo++
      return attemptNo === 1 ? 404 : 200
    })
    const r = await resolveUrl('https://deploying.test/a', { fetchImpl: f, retries: 1 })
    return r.verdict
  })(),
  VERDICT.LIVE,
)

// ── the exit decision (D-007 separation) ───────────────────────────────────
// Round-2 finding: no offline test exercised --resolve-only at all, so a
// regression restoring `hasError || hasDead` there would have shipped green.

check(
  'decideExit: --resolve-only gates ONLY on dead URLs, never on domain errors',
  [
    decideExit({ hasError: false, hasDead: false, resolveOnly: true }),
    decideExit({ hasError: true, hasDead: false, resolveOnly: true }),
    decideExit({ hasError: false, hasDead: true, resolveOnly: true }),
    decideExit({ hasError: true, hasDead: true, resolveOnly: true }),
  ],
  [0, 0, 1, 1],
)

check(
  'decideExit: without --resolve-only, either problem fails',
  [
    decideExit({ hasError: false, hasDead: false, resolveOnly: false }),
    decideExit({ hasError: true, hasDead: false, resolveOnly: false }),
    decideExit({ hasError: false, hasDead: true, resolveOnly: false }),
    decideExit({ hasError: true, hasDead: true, resolveOnly: false }),
  ],
  [0, 1, 1, 1],
)

check(
  'isBareHost: flags site roots, not article paths, and never throws',
  [
    isBareHost('https://apnews.com'),
    isBareHost('https://apnews.com/'),
    isBareHost('https://www.npr.org/2026/08/13/nx-s1-1/a-real-article'),
    isBareHost('not a url'),
    isBareHost(null),
  ],
  [true, true, false, false, false],
)

check(
  'summarize: counts every verdict bucket',
  summarize([
    { verdict: VERDICT.LIVE }, { verdict: VERDICT.LIVE },
    { verdict: VERDICT.DEAD }, { verdict: VERDICT.BLOCKED },
    { verdict: VERDICT.INCONCLUSIVE },
  ]),
  { live: 2, dead: 1, blocked: 1, inconclusive: 1 },
)

// ── the property that matters most ─────────────────────────────────────────
// A fabricated path on an allowlisted host is exactly what this gate exists to
// catch, and a host that refuses us must never be mistaken for one that
// answered "absent".
check(
  'fabricated path on an honest host is caught; same path on a blocking host is not failed',
  await (async () => {
    const honest = fakeFetch(404)
    const blocking = fakeFetch(403)
    const a = await resolveUrl('https://honest.test/made-up', { fetchImpl: honest })
    const b = await resolveUrl('https://blocking.test/made-up', { fetchImpl: blocking })
    return { honest: FAILING_VERDICTS.has(a.verdict), blocking: FAILING_VERDICTS.has(b.verdict) }
  })(),
  { honest: true, blocking: false },
)

process.exit(failed ? 1 : 0)
