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

// provider_test.mjs is not counted here: it takes a bundle directory as an argument and prints per-candidate
// diagnostics rather than ok lines, so it has no check total to fold into the repository count. Its honest
// home is a dedicated CI step (it imports the bundle's index.js, which pulls only node: builtins, so no peer
// install is needed - an earlier note here claimed CI could not run it and that was wrong). Because this
// script cannot count it, the only thing it can still guarantee is that the CI step exists: ciRunsNotRun below
// fails if the wiring is ever removed, so the suite never silently drifts back to "exists, unwired".
// bundle_check.py joins the list for the same reason in a different language: suites() above only scans
// _test.mjs, so a .py checker was invisible to every guard here — CONTRIBUTING and both READMEs have told
// contributors to run it since it was written, and no pipeline step did until 2026-12-27. It prints a
// RESULT line, not ok lines, so there is no total to fold in; the enforceable promise is the CI step.
const NOT_RUN = ['tests/provider_test.mjs', 'tests/bundle_check.py']

// Every test file on disk must be run by CI. A suite that exists, passes locally and is never executed in the
// pipeline is coverage the README promises and the build does not measure - the sibling repository lost 30 tests
// that way for several releases, and this repository acquired an unwired suite the same week it was added.
function ciRunsSuite (relPath) {
  try {
    const workflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
    // normalise: suites() builds platform paths with backslashes on Windows, the workflow spells them with
    // forward slashes, and a checker whose verdict depends on the OS it ran on is not a checker
    return workflow.includes(relPath.split(path.sep).join('/'))
  } catch {
    return true // no workflow to check: the totals step is not the place to report a missing file
  }
}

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

// a suite that is counted here but never executed in CI is a promise the pipeline does not keep: the sibling
// repository lost 30 tests that way for releases, and this one gained an unwired suite the week it was added
for (const row of rows) {
  if (!ciRunsSuite(row.suite)) problems.push(`${row.suite} is measured by this script but no CI step runs it`)
}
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
if (NOT_RUN.length) {
  // Not counted above, but the CI wiring is still enforced here: the whole reason provider_test.mjs was a
  // gap is that it existed and passed locally while no pipeline step ran it. Exempting it from the count is
  // fine; letting it drift back to unwired is not.
  for (const suite of NOT_RUN) {
    if (!ciRunsSuite(suite)) problems.push(`${suite} is left out of the counted total on purpose, but no CI step runs it either — the suite is unwired again`)
  }
  console.log(`\ncounted separately (own CI step, not folded into the total): ${NOT_RUN.join(', ')}`)
}

// A mutation table is a test asset and drifts from the code it attacks: the script reports stale patterns
// separately. The kill-rate sentence in docs/quality.md is checked the same way as the totals: it must match
// a live run of scripts/mutation-test.mjs, because it was quoted at 90% long after the real number was 96%.
const quality = path.join(ROOT, 'docs', 'quality.md')
// hoisted: the description check below needs these numbers, and a const inside the block was invisible to it
let mutationApplied = null
let mutationKilled = null
let mutationRate = null
if (existsSync(quality)) {
  const mutation = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'mutation-test.mjs')], { encoding: 'utf8', timeout: 600_000 })
  const line = (mutation.stdout.match(/mutants: (\d+) applied, (\d+) killed, (\d+) survived, (\d+) stale patterns/) ?? [])[0]
  if (!line) {
    // without this, a crashed mutation run printed "NaN applied, NaN killed (0%)" and every downstream number
    // comparison silently compared against NaN - a checker that reports a meaningless figure is worse than one
    // that fails loudly
    problems.push('scripts/mutation-test.mjs produced no summary line (it probably crashed): no kill rate to check')
  }
  const applied = Number((line?.match(/mutants: (\d+)/) ?? [])[1])
  const killed = Number((line?.match(/(\d+) killed/) ?? [])[1])
  const survivors = Number((line?.match(/(\d+) survived/) ?? [])[1])
  const rate = applied ? Math.round((killed / applied) * 100) : 0
  mutationApplied = applied
  mutationKilled = killed
  mutationRate = rate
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

// The assertion-strength audit is a number like any other: quality.md quoted "905 parsed checks" long after
// the suites had grown past it (a reviewer's audit parsed 1048), and the CLAIM pattern above cannot see it —
// "parsed" sits between the number and the noun. Run the audit, hold the doc to it.
if (existsSync(quality)) {
  const audit = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'audit-assertions.mjs')], { encoding: 'utf8', timeout: 120_000 })
  const totalLine = audit.stdout.match(/TOTAL (\d+) checks parsed, (\d+) flagged weak/)
  if (!totalLine) {
    problems.push('scripts/audit-assertions.mjs produced no TOTAL line (it probably crashed): no parsed count to check')
  } else {
    const parsed = Number(totalLine[1])
    const flagged = Number(totalLine[2])
    console.log(`assertion audit: ${parsed} parsed, ${flagged} flagged weak`)
    const doc = readFileSync(quality, 'utf8')
    const claim = doc.match(/Current result on (\d+) parsed checks:\s*\*\*(\d+)\s+flagged\*\*/)
    if (!claim) problems.push('docs/quality.md does not state the audit result in the checked form ("Current result on N parsed checks: **M flagged**")')
    else if (Number(claim[1]) !== parsed || Number(claim[2]) !== flagged) {
      problems.push(`docs/quality.md states ${claim[1]} parsed / ${claim[2]} flagged; the audit measures ${parsed} / ${flagged}`)
    }
  }
}

// The About text on GitHub is a claim like any other. It lives on the server, so nothing in this repository
// has ever compared it to a measurement - which is how "1021 offline checks" sat in the description for
// several releases after the suites had moved past it. Opt in with --remote (network) and CI runs it.
if (process.argv.includes('--remote')) {
  const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 }
  const asNumber = token => (/^\d+$/.test(token) ? Number(token) : WORDS[String(token).toLowerCase()])
  let repo = null
  let lastStatus = 0
  let lastBody = ''
  let fetchError = ''
  // try/catch wraps only the network read: a bug in the comparison below must not be reported as "could not
  // read the description", which is how a ReferenceError in this very block once masqueraded as a transport
  // failure and sent me looking at GitHub instead of at my own code
  try {
    // CI hands this step its own token (github.token: read-only, expires with the run). Six matrix jobs from
    // shared runner IPs hit GitHub's unauthenticated rate limit, and the 403 error body carries no
    // description field - which previously surfaced as the misleading "got none". Three attempts with backoff
    // on retryable statuses; no-cache because a control run once read a stale description right after it was
    // changed and the check passed a lie.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
      const response = await fetch(`https://api.github.com/repos/foxsave1015/qq-bridge-toolkit?cb=${Date.now()}`, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'qq-bridge-toolkit',
          'cache-control': 'no-cache',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(15_000),
      })
      lastStatus = response.status
      lastBody = await response.text()
      try { repo = JSON.parse(lastBody) } catch { repo = null }
      if (response.ok && String(repo?.description ?? '')) break
      if ([403, 429, 500, 502, 503].includes(response.status)) await new Promise(resolve => setTimeout(resolve, 3000 * (attempt + 1)))
    }
  } catch (error) {
    fetchError = error.message
  }
  const description = String(repo?.description ?? '')
  if (!description) {
    problems.push(fetchError
      ? `--remote could not read the repository description: ${fetchError}`
      : `--remote could not read the repository description (http ${lastStatus}): ${(lastBody || '').slice(0, 160)}`)
  } else {
    for (const match of description.matchAll(/(\d+|[a-z]+)\s+offline\s+(?:Node\s+)?checks/gi)) {
      const value = asNumber(match[1])
      if (value !== total) problems.push(`the repository description claims ${match[1]} offline checks; this repository measures ${total}`)
    }
    if (mutationApplied !== null) {
      for (const match of description.matchAll(/(\d+)\s+mutants/gi)) {
        const value = Number(match[1])
        if (value !== mutationApplied) problems.push(`the repository description claims ${match[1]} mutants; the table applies ${mutationApplied}`)
      }
    }
    console.log(`remote: description claims checked against ${total} checks and ${mutationApplied ?? 'unmeasured'} mutants`)
  }
}

if (problems.length) {
  console.log('\nCOUNT CHECK FAILED')
  for (const problem of problems) console.log(' - ' + problem)
  console.log('\nfix the document, do not edit this script to forgive it.')
  process.exit(1)
}
console.log(`\nevery quoted check count in ${DOC_FILES.join(', ')} matches the measured ${total}`)
