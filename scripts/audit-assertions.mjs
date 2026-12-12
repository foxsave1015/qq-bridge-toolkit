// Assertion-strength audit: how much of this repository's test suite actually asserts something?
//
//   node scripts/audit-assertions.mjs
//
// Motivation: a suite can be green and still prove nothing. The failure mode is real and it happened in
// this repository — a check written as `check('x', true)` passed unconditionally, and several others only
// assert that a value exists. Those give a false "1000+ checks" claim, which is worse than having fewer
// checks. This script makes the weakness visible instead of asserted away.
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function testFiles (dir) {
  if (!readdirSync) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'vendor') out.push(...testFiles(path.join(dir, entry.name))) }
    else if (/_test\.mjs$/.test(entry.name) || /harness\.mjs$/.test(entry.name)) out.push(path.join(dir, entry.name))
  }
  return out
}

const files = [...testFiles(path.join(ROOT, 'tests')), path.join(ROOT, '.bridge-test', 'harness.mjs')].filter(f => {
  try { return readFileSync(f, 'utf8') } catch { return false }
})

// A check call spans to its closing paren; capture the condition argument (first arg after the label).
function checkCalls (source) {
  const calls = []
  const re = /(?:check|assert)\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*,\s*/g
  let match
  while ((match = re.exec(source))) {
    let depth = 0
    let i = match.index + match[0].length - 1
    for (; i < source.length; i += 1) {
      const ch = source[i]
      if ('([{'.includes(ch)) depth += 1
      else if (')]}'.includes(ch)) { depth -= 1; if (depth === 0) break }
    }
    calls.push({ label: match[2], condition: source.slice(match.index + match[0].length, i).trim() })
  }
  return calls
}

const WEAK = [
  { name: 'constant-true', test: c => /^(true|1|!!?[\w.$]+)$/.test(c) },
  { name: 'exists-only', test: c => /(!==\s*undefined|!== null|!== '')$/.test(c) && !/[<>]=?|\bequal|\bincludes\(|===/.test(c) },
  { name: 'truthy-object', test: c => /^Boolean\([^)]*\)$/.test(c) && !/[<>=!]=/.test(c) },
  { name: 'length-nonzero', test: c => /\.length\s*>?=?\s*0$/.test(c) },
]

const rows = []
let total = 0
let weak = 0
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const calls = checkCalls(source)
  const flagged = calls.filter(call => WEAK.some(rule => rule.test(call.condition)))
  total += calls.length
  weak += flagged.length
  rows.push({ file: path.relative(ROOT, file), checks: calls.length, weak: flagged.length, samples: flagged.slice(0, 3) })
}

rows.sort((a, b) => b.weak - a.weak)
console.log(`files audited: ${rows.length}`)
for (const row of rows) {
  const pct = row.checks ? Math.round((row.weak / row.checks) * 100) : 0
  console.log(`  ${String(row.checks).padStart(4)} checks  ${String(row.weak).padStart(3)} weak (${String(pct).padStart(3)}%)  ${row.file}`)
  for (const sample of row.samples) console.log(`      weak: ${sample.label.slice(0, 64)}  ->  ${sample.condition.slice(0, 90)}`)
}
const pct = total ? Math.round((weak / total) * 100) : 0
console.log(`\nTOTAL ${total} checks parsed, ${weak} flagged weak (${pct}%)`)
console.log('note: "weak" is a heuristic, not a verdict. It flags assertions that cannot fail for the')
console.log('reason they claim to. The real test of strength is mutation testing: break the source and')
console.log('require the suite to go red.')
