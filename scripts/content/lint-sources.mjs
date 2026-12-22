#!/usr/bin/env node
// scripts/content/lint-sources.mjs
//
// H1 content pipeline — source-tier linter (docs/specs/H1-content-pipeline.md).
//
// Walks every `levels.level3.cards[].source.url` in the topic JSON files and
// classifies its registrable domain against scripts/content/source-tiers.json
// (an operator-owned, DRAFT allowlist — see that file's _draft_note and the
// H1 handoff for ratification).
//
// Classification (three buckets in source-tiers.json — tier1/tier2 are the
// spec's documented shape; `denied` is an H1 extension, flagged for operator
// ratification in the handoff):
//   - hostname matches (or is a subdomain of) a tier1 domain  -> OK, tier 1
//   - hostname matches (or is a subdomain of) a tier2 domain  -> OK, tier 2
//   - hostname matches (or is a subdomain of) a `denied` domain -> ERROR
//     (known-bad source; CI red). factcheck.org is seeded here per D-004.
//   - hostname matches none of the above                     -> WARN
//     (unknown-but-plausible; CI stays green, annotated for operator triage)
//
// Usage:
//   node scripts/content/lint-sources.mjs                 # lint every
//                                                          # *.json in
//                                                          # src/data
//   node scripts/content/lint-sources.mjs --dir <dir>      # lint every
//                                                          # *.json in <dir>
//   node scripts/content/lint-sources.mjs --file <path>    # lint exactly
//                                                          # one file
//   node scripts/content/lint-sources.mjs --tiers <path>   # use an alternate
//                                                          # source-tiers.json
//                                                          # (fixture tests)
//   node scripts/content/lint-sources.mjs --resolve        # ALSO ask each
//                                                          # server whether the
//                                                          # URL exists (D-027)
//
// The --resolve pass (D-027) closes the hole that a domain allowlist cannot:
// a fabricated path on an allowlisted host. It fails ONLY on a proven-absent
// URL (404/410/DNS-no-such-host); hosts that refuse automated requests are
// reported, never failed on. See resolve-check.mjs for the full rationale and
// the measured limits.
//
// Exit status: 0 no errors (warnings allowed), 1 one or more ERROR-tier
// domains found or (with --resolve) one or more dead URLs.

import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, basename } from 'node:path'
import { hostnameFromUrl, findMatchingDomain } from './domain-utils.mjs'
import { resolveAll, summarize, VERDICT, FAILING_VERDICTS } from './resolve-check.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..')
const DEFAULT_DIR = join(REPO_ROOT, 'src', 'data')
const DEFAULT_TIERS = join(__dirname, 'source-tiers.json')

// Extracts every L3 source URL from a topic object, tolerating a malformed
///missing structure (the schema validator is the source of truth for
// structural errors — this walker just skips what isn't there).
function collectL3SourceUrls(data) {
  const urls = []
  const cards = data?.levels?.level3?.cards
  if (Array.isArray(cards)) {
    for (const c of cards) {
      const url = c?.source?.url
      if (typeof url === 'string' && url.length > 0) urls.push(url)
    }
  }
  return urls
}

// The exit decision, extracted so it can be unit-tested offline. This encodes
// the D-007 separation: under --resolve-only, deny-list/domain errors are
// reported but are NOT this step's to gate on, because the advisory
// `content:lint` step and its deadline gate own that policy. A regression here
// would silently repeal that, so it is pinned by tests rather than only by CI.
export function decideExit({ hasError, hasDead, resolveOnly }) {
  if (resolveOnly) return hasDead ? 1 : 0
  return (hasError || hasDead) ? 1 : 0
}

// True when the URL points at a site root rather than a specific page.
export function isBareHost(url) {
  try {
    const u = new URL(url)
    return (u.pathname === '' || u.pathname === '/') && !u.search
  } catch {
    return false
  }
}

function classify(url, tiers) {
  const hostname = hostnameFromUrl(url)
  if (!hostname) return { level: 'error', tier: null, reason: 'unparseable URL' }

  const deniedMatch = findMatchingDomain(hostname, tiers.denied ?? [])
  if (deniedMatch) return { level: 'error', tier: 'denied', matchedDomain: deniedMatch, hostname }

  const t1Match = findMatchingDomain(hostname, tiers.tier1 ?? [])
  if (t1Match) return { level: 'ok', tier: 1, matchedDomain: t1Match, hostname }

  const t2Match = findMatchingDomain(hostname, tiers.tier2 ?? [])
  if (t2Match) return { level: 'ok', tier: 2, matchedDomain: t2Match, hostname }

  return { level: 'warn', tier: null, hostname }
}

function parseArgs(argv) {
  const opts = { dir: DEFAULT_DIR, file: null, tiers: DEFAULT_TIERS, resolve: false, resolveOnly: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dir') opts.dir = argv[++i]
    else if (a === '--file') opts.file = argv[++i]
    else if (a === '--tiers') opts.tiers = argv[++i]
    else if (a === '--resolve') opts.resolve = true
    // --resolve-only: run BOTH passes but let ONLY dead URLs affect the exit
    // code. Domain/deny-list errors stay the property of the advisory
    // `content:lint` step and its deadline gate (D-007), which this flag exists
    // so as not to silently repeal.
    else if (a === '--resolve-only') { opts.resolve = true; opts.resolveOnly = true }
    else {
      console.error(`unknown argument: ${a}`)
      process.exit(2)
    }
  }
  return opts
}

export function lintFiles(fileEntries, tiers) {
  // fileEntries: [{label, data}]
  const results = [] // { file, url, hostname, level, tier, matchedDomain }
  for (const { label, data } of fileEntries) {
    for (const url of collectL3SourceUrls(data)) {
      const c = classify(url, tiers)
      results.push({ file: label, url, ...c })
    }
  }
  return results
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))

  let tiers
  try {
    tiers = JSON.parse(readFileSync(opts.tiers, 'utf8'))
  } catch (err) {
    console.error(`FAIL content:lint: could not read/parse tiers file ${opts.tiers}: ${err.message}`)
    process.exit(2)
  }

  let fileEntries = []
  if (opts.file) {
    try {
      fileEntries = [{ label: basename(opts.file), data: JSON.parse(readFileSync(opts.file, 'utf8')) }]
    } catch (err) {
      console.error(`FAIL content:lint: could not read/parse ${opts.file}: ${err.message}`)
      process.exit(2)
    }
  } else {
    const files = readdirSync(opts.dir).filter((f) => f.endsWith('.json')).sort()
    for (const file of files) {
      try {
        fileEntries.push({ label: file, data: JSON.parse(readFileSync(join(opts.dir, file), 'utf8')) })
      } catch (err) {
        console.error(`FAIL content:lint: could not read/parse ${file}: ${err.message}`)
        process.exit(2)
      }
    }
  }

  const results = lintFiles(fileEntries, tiers)

  let hasError = false
  console.log(`content:lint — ${results.length} source URL(s) checked across ${fileEntries.length} file(s):`)
  for (const r of results) {
    if (r.level === 'ok') {
      console.log(`  OK    tier${r.tier}  ${r.hostname}  (${r.file}) — ${r.url}`)
      // A bare host with no path is a link to a newspaper's front page, not a
      // citation of anything. It also passes the resolve check forever, so the
      // gate cannot catch it — surfaced here instead (review finding).
      if (isBareHost(r.url)) {
        console.log(`  WARN  bare homepage, not an article-level citation: ${r.hostname}  (${r.file}) — ${r.url}`)
      }
    } else if (r.level === 'warn') {
      console.log(`  WARN  unknown domain, needs operator triage: ${r.hostname}  (${r.file}) — ${r.url}`)
    } else {
      hasError = true
      const why = r.tier === 'denied'
        ? `denied domain (matched deny-list entry '${r.matchedDomain}')`
        : (r.reason ?? 'not on tier1 or tier2')
      console.log(`  ERROR ${why}: ${r.hostname ?? r.url}  (${r.file}) — ${r.url}`)
    }
  }

  // --resolve (D-027): the domain pass above cannot distinguish a real article
  // from an invented path on an allowlisted host. Ask the servers.
  let hasDead = false
  if (opts.resolve) {
    const checkable = results.filter((r) => r.hostname)
    console.log(`\ncontent:lint --resolve — asking ${checkable.length} server(s) whether each URL exists:`)
    const resolved = await resolveAll(checkable, { concurrency: 5 })
    for (const r of resolved) {
      if (r.verdict === VERDICT.LIVE) {
        console.log(`  LIVE         ${r.detail}  ${r.hostname}  (${r.file})`)
      } else if (FAILING_VERDICTS.has(r.verdict)) {
        hasDead = true
        console.log(`  DEAD         ${r.detail}  ${r.hostname}  (${r.file}) — ${r.url}`)
      } else {
        // blocked / inconclusive: the host refused us or the network wobbled.
        // Neither says the URL is absent, so neither may fail the build.
        console.log(`  ${r.verdict.toUpperCase().padEnd(12)} ${r.detail}  ${r.hostname}  (${r.file}) — needs human verification`)
      }
    }
    const c = summarize(resolved)
    console.log(`  summary: ${c.live} live · ${c.dead} dead · ${c.blocked} blocked · ${c.inconclusive} inconclusive`)
    if (c.blocked || c.inconclusive) {
      console.log(`  NOTE: ${c.blocked + c.inconclusive} URL(s) could not be confirmed either way — a host that refuses`)
      console.log('        automated requests refuses real and invented paths alike (D-026/D-027).')
    }
  }

  // Exit handling (round-2 review). A hard process.exit() while undici's
  // sockets are still closing crashes libuv on Windows — observed as
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` with exit code
  // 0xC0000409 instead of 1. So: flush stdout, set an exit CODE, and let the
  // loop drain naturally. The unref'd timer is a backstop in case a keep-alive
  // socket outlives its timeout — being unref'd, it never itself delays exit.
  const finish = async (code) => {
    await new Promise((resolve) => process.stdout.write('', resolve))
    process.exitCode = code
    setTimeout(() => process.exit(code), 10000).unref()
  }

  if (decideExit({ hasError, hasDead, resolveOnly: opts.resolveOnly }) !== 0) {
    if (hasError && !opts.resolveOnly) console.error('FAIL content:lint: one or more source URLs are on the deny-list or otherwise invalid')
    if (hasDead) console.error('FAIL content:lint --resolve: one or more source URLs could not be found (404/410 confirmed by GET, or no such host — each observed twice) — a dead or fabricated citation')
    return finish(1)
  }
  if (hasError && opts.resolveOnly) {
    // Must NOT claim a clean bill of health here: domain errors exist, they are
    // simply not this step's business (D-007 owns them).
    console.log('NOTE content:lint --resolve-only: deny-list/domain ERRORs above are real and are reported, but do NOT affect this exit code — the advisory content:lint step and its D-007 deadline gate own that policy.')
    console.log('PASS content:lint --resolve-only: no dead or unresolvable source URLs (domain errors above notwithstanding)')
    return finish(0)
  }
  console.log('PASS content:lint: no denied/invalid source domains found (see WARN lines above for unknown domains needing operator triage)')
  return finish(0)
}

// pathToFileURL, not string concatenation: on Windows argv[1] is a backslash
// path (or relative), so `file://${argv[1]}` never matches and main() silently
// never runs — the script exits 0 having checked nothing.
// argv[1] is undefined under `node -e` / stdin, where pathToFileURL throws.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`FAIL content:lint: unexpected error — ${err?.stack ?? err}`)
    process.exit(2)
  })
}
