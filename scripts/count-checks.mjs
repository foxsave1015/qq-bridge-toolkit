// Measure the suite totals, then hold the documentation to them.
//
//   node scripts/count-checks.mjs
//
// Why: "1000+ checks" is a claim, and claims rot when a suite gains or loses a test. Every such number in
// this repository's README, DISCLAIMER and quality notes is now asserted against a live run. A doc that
// overstates coverage fails the build, which is the only reliable fix for the habit of writing a number
// once and never revisiting it.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function suites () {
  const found = []
  for (const entry of readdirSync(path.join(ROOT, 'tests'), { withFileTypes: true })) {
    if (entry.isFile() && /_test\.mjs$/.test(entry.name)) found.push(path.join('tests', entry.name))
  }
  found.push(path.join('.bridge-test', 'harness.mjs'))
  return found.sort()
}

// provider_test.mjs is deliberately excluded here and is not run by CI either: it imports a bundle's
// index.js, which resolves @deepseek-ai/cordis from node_modules, and no CI job installs those peers.
// Listing it as measured would be a fabricated number; the honest state is "exists, not executed".
const NOT_RUN = ['tests/provider_test.mjs']

const rows = []
for (const suite of suites()) {
  if (NOT_RUN.includes(suite.replace(/\\/g, '/'))) continue
  const result = spawnSync(process.execPath, [path.join(ROOT, suite)], { encoding: 'utf8', timeout: 180_000 })
  const checks = (result.stdout.match(/^ {2}ok {2}/gm) ?? []).length
  rows.push({ suite, checks, ok: result.status === 0 })
}
const total = rows.reduce((sum, row) => sum + row.checks, 0)
const failing = rows.filter(row => !row.ok)

console.log('measured, not remembered:')
for (const row of rows) console.log(`  ${String(row.checks).padStart(4)} checks  ${row.suite}${row.ok ? '' : '   <- NONZERO EXIT'}`)
console.log(`  ${String(total).padStart(4)} total across ${rows.length} suites`)

// Documents that quote a suite total. The pattern is deliberately narrow: a number immediately followed by a
// coverage noun, so ordinary prose ("26 mutants", "5 negative controls") is not swept up. Whitespace may span
// a line break: a sentence wrapped after the number was previously invisible to this check.
const DOC_FILES = ['README.md', 'README.zh-CN.md', 'DISCLAIMER.md', 'docs/quality.md']
const CLAIM = /(\d[\d,]{2,})\s+(?:reproducible\s+)?(?:offline\s+)?(?:Node\s+|Python\s+)?checks/gi

const problems = [...failing.map(row => `suite exited non-zero: ${row.suite}`)]
// Only repository-total-sized claims are verified. Small numbers are per-suite or unrelated counts and are
// listed rather than guessed at: an earlier version of this check tried to attribute them by keyword and
// silently excused a wrong total because the sentence happened to contain the word "relay".
//
// There is deliberately NO keyword exemption for "sibling"/"Bilibili" either. That exemption is what let
// 945 and 1021 pass while this script printed "every quoted check count matches". A document that means
// "this repository plus the other one" must say so as two numbers, each verifiable on its own terms.
const TOTAL_THRESHOLD = 200
const skipped = []
for (const file of DOC_FILES) {
  let text
  try { text = readFileSync(path.join(ROOT, file), 'utf8') } catch { continue }
  for (const match of text.matchAll(CLAIM)) {
    const claimed = Number(match[1].replace(/,/g, ''))
    const line = text.slice(0, match.index).split('\n').length
    const context = text.split('\n').slice(Math.max(0, line - 2), line + 1).join(' ').trim()
    if (claimed < TOTAL_THRESHOLD) { skipped.push(`${file}:${line} ${claimed} (below the total threshold; not attributed)`); continue }
    if (claimed === total) continue
    problems.push(`${file}:${line} claims ${claimed} checks; this repository measures ${total} — ${context.slice(0, 110)}`)
  }
}
// Per-suite counts are checkable too, when the document writes them in a form that names the suite:
//   "(personas 64, routes 41)"   "node tests/relay_test.mjs   # 24 项"   "telegram_test.mjs, 181 checks"
// Naming is what makes the attribution safe; a bare number in prose is left alone and listed as unchecked.
const SUITE_ALIASES = rows.map(row => {
  const base = row.suite.replace(/\\/g, '/').replace(/^\.bridge-test\//, '').replace(/^tests\//, '').replace(/_test\.mjs$/, '')
  return { name: base, checks: row.checks, suite: row.suite }
})
for (const file of DOC_FILES) {
  let text
  try { text = readFileSync(path.join(ROOT, file), 'utf8') } catch { continue }
  for (const alias of SUITE_ALIASES) {
    const patterns = [
      new RegExp(`\\b${alias.name}[^\\n]{0,40}?(\\d{1,4})\\s*(?:项|checks|tests)`, 'gi'),
      new RegExp(`\\b${alias.name}\\s+(\\d{1,4})\\b`, 'gi'),
      new RegExp(`${alias.name}_test\\.mjs[^\\n]{0,6}#?\\s*(\\d{1,4})\\s*项`, 'gi'),
    ]
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const claimed = Number(match[1])
        const line = text.slice(0, match.index).split('\n').length
        // A sentence carrying the repository total is not a statement about one suite, even when the
        // suite's name appears in it: "13 suites, 964 checks" mentions relay.mjs but is not about it.
        if (claimed === total) continue
        if (claimed !== alias.checks) problems.push(`${file}:${line} says ${alias.name} has ${claimed}; it measures ${alias.checks} — ${text.split('\n')[line - 1].trim().slice(0, 100)}`)
      }
    }
  }
}

if (skipped.length) {
  console.log('\nquoted numbers left unchecked (too small to be a repository total):')
  for (const entry of skipped) console.log('  - ' + entry)
}
if (NOT_RUN.length) console.log(`\nnot executed by this script or CI: ${NOT_RUN.join(', ')}`)

// A mutation table is a test asset and drifts from the code it attacks: the script reports stale patterns
// separately. The kill-rate sentence in docs/quality.md is checked the same way as the totals: it must match
// a live run of scripts/mutation-test.mjs, because it was quoted at 90% long after the real number was 96%.
const quality = path.join(ROOT, 'docs', 'quality.md')
if (existsSync(quality)) {
  const mutation = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'mutation-test.mjs')], { encoding: 'utf8', timeout: 600_000 })
  const line = (mutation.stdout.match(/mutants: (\d+) applied, (\d+) killed, (\d+) survived, (\d+) stale patterns/) ?? [])[0]
  const applied = Number((line?.match(/mutants: (\d+)/) ?? [])[1])
  const killed = Number((line?.match(/(\d+) killed/) ?? [])[1])
  const survivors = Number((line?.match(/(\d+) survived/) ?? [])[1])
  const rate = applied ? Math.round((killed / applied) * 100) : 0
  console.log(`mutation: ${applied} applied, ${killed} killed, ${survivors} survived (${rate}%)`)
  const doc = readFileSync(quality, 'utf8')
  const docLine = doc.match(/(\d+) mutants applied, (\d+) killed, (\d+) survived \((\d+)% kill rate\)/)
  if (!docLine) problems.push('docs/quality.md does not state the mutation totals in the checked form')
  else if (Number(docLine[1]) !== applied || Number(docLine[2]) !== killed || Number(docLine[4]) !== rate) {
    problems.push(`docs/quality.md states ${docLine[1]} applied / ${docLine[2]} killed / ${docLine[4]}%; a live run gives ${applied} / ${killed} / ${rate}%`)
  }
  const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  const readmeRate = Number((readme.match(/kill rate is \*\*(\d+)%/) ?? [])[1])
  if (readmeRate && readmeRate !== rate) problems.push(`README.md quotes a ${readmeRate}% kill rate; the measured rate is ${rate}%`)
}

if (problems.length) {
  console.log('\nCOUNT CHECK FAILED')
  for (const problem of problems) console.log(' - ' + problem)
  console.log('\nfix the document, do not edit this script to forgive it.')
  process.exit(1)
}
console.log(`\nevery quoted check count in ${DOC_FILES.join(', ')} matches the measured ${total}`)
