#!/usr/bin/env node
// scripts/content/measure-resolve.mjs
//
// D-027 — MANUAL measurement harness for the resolve check. Not run by CI, not
// part of any test suite, makes real network calls.
//
// It exists because D-027 justifies a build-failing gate with two numbers —
// the false-failure rate on real content, and the catch rate on fabricated
// URLs — and a claim that cannot be re-run is not evidence (round-2 review
// finding: the original control URLs lived only in a scratch file). Run this to
// reproduce or refresh those figures:
//
//   node scripts/content/measure-resolve.mjs
//
// It reports, per host actually cited in src/data/:
//   REAL  — the live corpus. Any `dead` here is a FALSE FAILURE and means the
//           gate would red the build on correct content.
//   FAKE  — a deterministic, certainly-nonexistent path on the same host. A
//           `dead` verdict is a CATCH; anything else means fabricated citations
//           on that host are invisible to the gate (403-blockers and soft-404
//           hosts both land here, and are listed in source-tiers.json under
//           `_resolve_check_blind`).
//
// The fabricated paths are derived deterministically from the host, so this run
// is reproducible rather than a fresh guess each time.

import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { resolveAll, summarize } from './resolve-check.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = join(__dirname, '..', '..', 'src', 'data')

const real = []
for (const f of readdirSync(DATA_DIR).filter((x) => x.endsWith('.json')).sort()) {
  const d = JSON.parse(readFileSync(join(DATA_DIR, f), 'utf8'))
  for (const c of d?.levels?.level3?.cards ?? []) {
    if (c?.source?.url) real.push({ url: c.source.url, file: f, kind: 'REAL' })
  }
}

const origins = [...new Set(real.map((r) => new URL(r.url).origin))].sort()
const fake = origins.map((o) => ({
  url: `${o}/civic-app-resolve-check-control/this-path-does-not-exist`,
  file: '(control)',
  kind: 'FAKE',
}))

console.log(`Measuring ${real.length} real URLs across ${origins.length} host(s), plus ${fake.length} fabricated controls.\n`)

const results = await resolveAll([...real, ...fake], { concurrency: 5 })
const realR = results.filter((r) => r.kind === 'REAL')
const fakeR = results.filter((r) => r.kind === 'FAKE')

const row = (r) => `${r.verdict.padEnd(13)} ${(r.detail ?? '').padEnd(34)} ${new URL(r.url).hostname}  (${r.file})`
console.log('--- REAL (any `dead` is a FALSE FAILURE) ---')
for (const r of realR) console.log(row(r))
console.log('\n--- FABRICATED controls (`dead` = caught; anything else = blind spot) ---')
for (const r of fakeR) console.log(row(r))

const falsePositives = realR.filter((r) => r.verdict === 'dead')
const caught = fakeR.filter((r) => r.verdict === 'dead')
const blind = fakeR.filter((r) => r.verdict !== 'dead')

console.log('\n=== SUMMARY ===')
console.log('real :', JSON.stringify(summarize(realR)))
console.log('fake :', JSON.stringify(summarize(fakeR)))
console.log(`FALSE FAILURES : ${falsePositives.length}/${realR.length}  (must be 0 for the gate to be safe to block on)`)
console.log(`FABRICATION CAUGHT : ${caught.length}/${fakeR.length}`)
if (blind.length) {
  console.log('BLIND HOSTS (fabricated citations here are invisible — keep source-tiers.json `_resolve_check_blind` in step):')
  for (const b of blind) console.log(`  ${new URL(b.url).hostname} — ${b.verdict} (${b.detail})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Non-zero only if the gate would misfire on real content; blind spots are
  // reported, not treated as failure — they are a property of the web.
  process.exitCode = falsePositives.length > 0 ? 1 : 0
}
