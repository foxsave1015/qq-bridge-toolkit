// Ask the installed gateway what it can actually do, from its own shipped tables and code.
//
//   node scripts/probe-gateway-actions.mjs
//
// Nobody should implement a QQ feature by recalling a protocol from memory. If it is not in the output
// below, the honest answer is "the gateway does not expose that", not an invented endpoint.
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ROOT = path.join(ROOT, 'vendor', 'llbot', 'bin', 'llbot', 'data', 'plugins')

function walkFiles (dir, depth = 5) {
  const out = []
  if (depth < 0 || !existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, depth - 1))
    else out.push(full)
  }
  return out
}

function collectNames (value, bucket) {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') bucket.add(item)
      else if (item && typeof item === 'object') {
        if (item.name) bucket.add(item.name)
        collectNames(item, bucket)
      }
    }
  } else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) { bucket.add(key); collectNames(inner, bucket) }
  }
}

if (!existsSync(PLUGIN_ROOT)) {
  console.log(`gateway not installed under ${PLUGIN_ROOT}; run scripts/install-llbot.ps1, then start it once`)
  process.exit(1)
}

const files = walkFiles(PLUGIN_ROOT)
const tables = files.filter(f => f.endsWith('.json') && /(action|internal|api)/i.test(path.basename(f)))
const sources = files.filter(f => f.endsWith('.js'))
if (!tables.length) { console.log('no action tables found; has the gateway ever started?'); process.exit(1) }

const names = new Set()
for (const table of tables) {
  try { collectNames(JSON.parse(readFileSync(table, 'utf8')), names) }
  catch (error) { console.log(`skip ${table}: ${error.message}`) }
}
const all = [...names]

const group = (label, filter) => {
  const hits = all.filter(filter).sort()
  console.log(`\n${label} (${hits.length})`)
  console.log(hits.length ? hits.join(', ') : '(none)')
}

console.log(`scanned ${tables.length} action tables, ${sources.length} js files`)
group('core messaging', n => /^(send|get|set)_(msg|private_msg|group_msg|forward_msg)$|forward|node/.test(n) && !/_async$|_rate_limited$/.test(n))
group('media and files', n => /(image|record|file|video|music|album|flash)/i.test(n) && !/_async$|_rate_limited$/.test(n))
group('emoji / faces', n => /face/i.test(n) && !/_async$|_rate_limited$/.test(n))
group('QQ Zone (space) related names', n => /(zone|shuoshuo|feed|dynamic|moment|mood|comment)/i.test(n) && !/_async$|_rate_limited$/.test(n))
group('internal (underscore) actions', n => n.startsWith('_') && !/_async$|_rate_limited$/.test(n))

// Outbound segment types: read the switch inside transformOutgoingSegments, the function that decides
// what a message array may contain on the way out.
const decl = sources.map(f => ({ f, lines: readFileSync(f, 'utf8').split('\n') }))
  .find(x => x.lines.some(l => /function transformOutgoingSegments/.test(l)))
if (decl) {
  const start = decl.lines.findIndex(l => /function transformOutgoingSegments/.test(l))
  const body = decl.lines.slice(start, start + 900).join('\n')
  const types = [...new Set([...body.matchAll(/case "(\w+)"/g)].map(m => m[1]))]
  console.log(`\noutbound segment types accepted by ${path.basename(decl.f)}:${start + 1}`)
  console.log('  ' + types.join(', '))
} else {
  console.log('\noutbound segment switch not found (plugin layout changed?)')
}

// Zone capability lives behind the plugin's own web API surface, not OneBot 11 actions. Check whether the
// strings exist at all before anyone promises "post to QQ Zone".
const zoneHits = sources.flatMap(f => {
  const text = readFileSync(f, 'utf8')
  return [...text.matchAll(/"(SQQzoneSvc\.[\w.]+|[\w.]*PublishFeed|SsoFeedPublish)"/g)].map(m => m[1])
})
console.log(`\nspace/feed service methods referenced in plugin code (${[...new Set(zoneHits)].length})`)
console.log([...new Set(zoneHits)].sort().join(', ') || '(none)')
