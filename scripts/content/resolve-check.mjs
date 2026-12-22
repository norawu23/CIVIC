#!/usr/bin/env node
// scripts/content/resolve-check.mjs
//
// D-027 — URL resolve check for the content source linter.
//
// WHY THIS EXISTS. lint-sources.mjs checks the DOMAIN of every L3 source URL
// against the ratified allowlist (D-026). A domain check cannot tell a real
// article from an invented one: any fabricated path on an allowlisted host
// passes silently. This module adds the only mechanical defence available —
// actually asking the server whether the URL is there.
//
// WHAT IT CAN AND CANNOT PROVE. Measured against the real corpus, a large
// share of reputable news hosts refuse automated requests outright (D-026
// enumerates them). So the check sorts every URL into four verdicts and only
// ONE of them is treated as a build failure:
//
//   live         2xx. The URL exists. Proven.
//   dead         Absence observed TWICE (see the confirmation rule below).
//                The only failing verdict.
//   blocked      401/403/429/451. The server answered but refused us. Says
//                NOTHING about whether the path exists: a host that blocks bots
//                usually refuses every path equally, real or invented. Reported,
//                never failed on.
//   inconclusive 5xx, timeout, connection reset, unexpected status, or any
//                absence we could not confirm. Reported, never failed on.
//
// THE CONFIRMATION RULE (round-2 review). Absence is never believed on a single
// observation, from either evidence path:
//   - DNS `ENOTFOUND` is routine transient noise on hosted CI runners, and an
//     intercepting resolver can synthesise NXDOMAIN.
//   - An HTTP 404/410 can come from a deploy window or an origin misroute.
// So a `dead` verdict requires DEAD_CONFIRMATIONS independent observations of
// the SAME KIND of absence. Anything less downgrades to `inconclusive`, which
// never fails a build. Evidence that the host is answering RESETS the counter.
//
// EVIDENCE PRECEDENCE (round-2 review). When a HEAD gets a status but the
// follow-up GET throws, the HEAD's answer is authoritative for "is this host
// answering at all" — the GET's exception must never be laundered into evidence
// of absence. A host that 403s its HEAD and then drops the GET connection is a
// bot-blocking host, not a missing page.
//
// KNOWN GAP: a "soft 404" — a host returning 200 with a not-found page — reads
// as `live`. Detecting that needs body heuristics and is out of scope.
//
// The network layer is injectable (`fetchImpl`) so the test suite runs offline
// and deterministically. `scripts/content/measure-resolve.mjs` is the manual
// harness that produced D-027's real-network figures.

export const VERDICT = {
  LIVE: 'live',
  DEAD: 'dead',
  BLOCKED: 'blocked',
  INCONCLUSIVE: 'inconclusive',
}

// Only `dead` fails a build. See the header for why the others cannot.
export const FAILING_VERDICTS = new Set([VERDICT.DEAD])

const DEAD_STATUSES = new Set([404, 410])
const BLOCKED_STATUSES = new Set([401, 403, 429, 451])

// Statuses where a HEAD answer is not trusted alone and must be confirmed with
// a GET. 403/405/501 — the host may be rejecting the METHOD. 404/410 — some
// origins and bot-management layers 404 a HEAD for a page that GETs 200 fine,
// and `dead` is the only verdict that reds a build.
const CONFIRM_WITH_GET_STATUSES = new Set([403, 404, 405, 410, 501])

// DNS-level "no such host". Deliberately excludes EAI_AGAIN, which means
// "resolver busy, try again" — the opposite of proof. See the confirmation rule.
const DEAD_DNS_CODES = new Set(['ENOTFOUND'])

// Independent observations of the same kind of absence required before `dead`
// may fail a build. Exported so tests can pin it.
export const DEAD_CONFIRMATIONS = 2
// Exported so a test can pin them: the production call site passes NEITHER, so
// a silent edit here would neuter the live gate while CI stayed green.
export const DEFAULT_TIMEOUT_MS = 15000
export const DEFAULT_RETRIES = 1

export function classifyStatus(status) {
  if (status >= 200 && status < 300) return VERDICT.LIVE
  if (DEAD_STATUSES.has(status)) return VERDICT.DEAD
  if (BLOCKED_STATUSES.has(status)) return VERDICT.BLOCKED
  return VERDICT.INCONCLUSIVE
}

// Node surfaces the DNS code on the cause of a fetch TypeError.
export function classifyNetworkError(err) {
  const code = err?.cause?.code ?? err?.code
  if (DEAD_DNS_CODES.has(code)) {
    // `provisional` marks a verdict that may not be returned until confirmed;
    // `kind` keeps DNS and HTTP absence from confirming each other.
    return { verdict: VERDICT.DEAD, provisional: true, kind: 'dns', detail: `DNS: no such host (${code})` }
  }
  const name = err?.name === 'TimeoutError' || code === 'UND_ERR_HEADERS_TIMEOUT' ? 'timeout' : (code ?? err?.name ?? 'network error')
  return { verdict: VERDICT.INCONCLUSIVE, detail: String(name) }
}

const DEFAULT_UA = 'civic-app-link-check/1.0 (+https://github.com/norawu23/CIVIC)'

// One URL, one verdict. Never throws — every failure becomes a verdict.
export async function resolveUrl(url, opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
    userAgent = DEFAULT_UA,
  } = opts

  const attempt = async (method) => {
    const res = await fetchImpl(url, {
      method,
      redirect: 'follow',
      headers: { 'user-agent': userAgent, accept: '*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    // A GET leaves an unread body holding the socket open. Discard it; we only
    // ever wanted the status.
    try { await res.body?.cancel?.() } catch { /* already consumed or absent */ }
    return res
  }

  let last = { verdict: VERDICT.INCONCLUSIVE, detail: 'not attempted' }
  let deadHits = 0
  let deadKind = null

  for (let i = 0; i <= retries; i++) {
    // Non-null once a server has answered this attempt — the authoritative
    // signal that the host exists, whatever the follow-up GET does.
    let headStatus = null
    try {
      const headRes = await attempt('HEAD')
      headStatus = headRes.status
      let res = headRes
      if (CONFIRM_WITH_GET_STATUSES.has(headRes.status)) {
        res = await attempt('GET')
      }
      const verdict = classifyStatus(res.status)
      last = verdict === VERDICT.DEAD
        ? { verdict, status: res.status, provisional: true, kind: 'http', detail: `HTTP ${res.status}` }
        : { verdict, status: res.status, detail: `HTTP ${res.status}` }
    } catch (err) {
      const netErr = classifyNetworkError(err)
      if (headStatus !== null) {
        // The HEAD already proved this host answers. The GET's exception cannot
        // become evidence of absence.
        last = DEAD_STATUSES.has(headStatus)
          ? { verdict: VERDICT.INCONCLUSIVE, detail: `HTTP ${headStatus} on HEAD, unconfirmed (GET: ${netErr.detail})` }
          : { verdict: classifyStatus(headStatus), status: headStatus, detail: `HTTP ${headStatus} (GET: ${netErr.detail})` }
      } else {
        last = netErr
      }
    }

    // Any outcome that is NOT an observation of absence contradicts a pending
    // absence claim, so the confirmation counter starts over. Without this, a
    // sequence like ENOTFOUND -> HTTP 500 -> ENOTFOUND would "confirm" absence
    // across an attempt in which the server demonstrably answered.
    if (!(last.verdict === VERDICT.DEAD && last.provisional)) {
      deadKind = null
      deadHits = 0
    }

    if (last.verdict === VERDICT.DEAD && last.provisional) {
      if (last.kind !== deadKind) { deadKind = last.kind; deadHits = 0 }
      deadHits++
      if (deadHits >= DEAD_CONFIRMATIONS) {
        return { verdict: VERDICT.DEAD, status: last.status, detail: `${last.detail}, confirmed by ${deadHits} observations` }
      }
      continue // not yet proven — spend another attempt if we have one
    }
    if (last.verdict !== VERDICT.INCONCLUSIVE) return last
  }

  // Out of attempts. An absence that never reached the confirmation bar is
  // unproven, so it must NOT fail the build.
  if (last.verdict === VERDICT.DEAD && last.provisional) {
    return {
      verdict: VERDICT.INCONCLUSIVE,
      status: last.status,
      detail: `${last.detail} — unconfirmed after ${deadHits} observation(s), needs ${DEAD_CONFIRMATIONS}`,
    }
  }
  return last
}

// Bounded-concurrency sweep. Returns the input items each annotated with
// {verdict, status?, detail}. Order is preserved.
export async function resolveAll(items, opts = {}) {
  const { concurrency = 5, onResult } = opts
  const out = new Array(items.length)
  let cursor = 0

  const worker = async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      const item = items[i]
      const r = await resolveUrl(item.url, opts)
      out[i] = { ...item, ...r }
      if (onResult) onResult(out[i])
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length || 1) }, worker),
  )
  return out
}

export function summarize(resolved) {
  const counts = { live: 0, dead: 0, blocked: 0, inconclusive: 0 }
  for (const r of resolved) counts[r.verdict]++
  return counts
}
