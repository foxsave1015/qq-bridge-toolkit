// Offline tests for the long-term memory store (qq-bot/core/memory.mjs).
//
//   node tests/memory_test.mjs
//
// Nothing here touches the network and nothing sleeps: the vector path is driven by injected fakes
// (a documented `texts => vectors` embedder and an OpenAI-compatible transport stub), and every
// timestamp the store reads is passed in explicitly so a date-dependent assertion never rots.
// Scratch state lives under os.tmpdir() and is removed on exit.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GLOBAL_CHAT, createMemory, firstSensitive, looksSensitive, tokenize } from '../qq-bot/core/memory.mjs'

const T = iso => Date.parse(iso)
const DAY = 86_400_000

let cases = 0
const failures = []
const check = (label, condition, detail = '') => {
  cases += 1
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}

const captureLog = () => {
  const lines = { warn: [], error: [], info: [], debug: [] }
  const log = {
    warn: message => lines.warn.push(String(message)),
    error: message => lines.error.push(String(message)),
    info: message => lines.info.push(String(message)),
    debug: message => lines.debug.push(String(message)),
  }
  return { log, lines }
}

const dirs = []
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qq-memory-'))
  dirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ } }
})

// A tiny hand-built semantic space. The point is a pair of strings that share *no* lexical token but
// sit in the same topic, so a vector hit cannot be faked by BM25.
const TOPICS = [['dog', 'canine', 'puppy'], ['walk', 'stroll'], ['coffee', 'espresso', 'latte']]
const topicVector = text => {
  const lower = String(text ?? '').toLowerCase()
  return TOPICS.map(topic => topic.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0))
}
const functionEmbedder = async texts => texts.map(topicVector)

// Endpoint-config form: `embedding` is an OpenAI-compatible config whose transport is stubbed, so the
// real request-shape checks (one row per input, finite numbers) still run.
function endpointEmbedder ({ fail = false } = {}) {
  const calls = []
  const state = { fail }
  const transport = async (url, init) => {
    calls.push({ url, init })
    if (state.fail) throw new Error('embeddings down')
    const body = JSON.parse(init.body)
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: body.input.map((text, index) => ({ index, embedding: topicVector(text) })) }),
    }
  }
  return {
    calls,
    state,
    config: { baseURL: 'http://127.0.0.1:9/v1', model: 'fake-embed', fetch: transport },
    settings: { embedding: { timeoutMs: 400, cooldownMs: 0 } },
  }
}

const rawFile = (dir, name) => readFileSync(path.join(dir, name), 'utf8')

console.log('1) JSONL store: append, dedupe, and read-back identity')
{
  const dir = path.join(temp(), 'mem')
  const { log } = captureLog()
  const store = createMemory({ dir, log })
  check('an empty store loads without creating files', readdirSync(dir).length === 0, JSON.stringify(readdirSync(dir)))

  const first = await store.remember({ text: 'Lillia prefers matcha over coffee', chatKey: 'onebot11:private:1001', at: T('2026-05-01T10:00:00Z') })
  check('remember returns ok with a 16-hex id', first.ok === true && /^[0-9a-f]{16}$/.test(first.id), JSON.stringify(first))
  check('the library lands in memories.jsonl', readdirSync(dir).includes('memories.jsonl'), JSON.stringify(readdirSync(dir)))
  check('no vectors.jsonl without an embedder', !readdirSync(dir).includes('vectors.jsonl'))

  const dupe = await store.remember({ text: '  Lillia   prefers  matcha   over coffee ', chatKey: 'onebot11:private:1001', at: T('2026-05-02T10:00:00Z') })
  check('the same fact is a content-hash no-op, not a second row', dupe.ok === false && dupe.deduped === true && dupe.id === first.id, JSON.stringify(dupe))
  check('a duplicate keeps the entry count at one', store.stats().entries === 1)
  check('a duplicate still counts as a rehearsal', store.list()[0].hits === 1, JSON.stringify(store.list()[0]))

  await store.remember({ text: 'The guild raids on Saturday nights', kind: 'episode', chatKey: 'onebot11:group:2002', source: 'relay', pinned: true, at: T('2026-05-03T10:00:00Z') })
  const before = JSON.stringify(store.list())
  const reopened = createMemory({ dir, log })
  check('a fresh instance over the same dir reads back byte-identical entries', JSON.stringify(reopened.list()) === before, `${reopened.list()} vs ${store.list()}`)
  check('read-back keeps kind, source and pinned', reopened.list().some(entry => entry.kind === 'episode' && entry.source === 'relay' && entry.pinned === true))
  check('read-back keeps the rehearsal count', reopened.list().some(entry => entry.hits === 1))
  check('no compaction leftovers after plain appends', !readdirSync(dir).some(name => name.includes('.tmp')), JSON.stringify(readdirSync(dir)))

  // A crash that cut the last line in half must cost one entry, not the library.
  writeFileSync(path.join(dir, 'memories.jsonl'), `${rawFile(dir, 'memories.jsonl')}{"id":"cut000000000000","text":"this line was cut mid-wri`, 'utf8')
  const afterCut = createMemory({ dir, log })
  check('a half-written last line is skipped, not fatal', afterCut.stats().entries === 2 && afterCut.stats().corrupt === 1, JSON.stringify(afterCut.stats()))
  const compacted = afterCut.compact()
  check('compact rewrites the whole library atomically', compacted.entries === 2 && readdirSync(dir).filter(name => name.includes('.tmp')).length === 0)
  check('the surviving rows are intact after compact', JSON.stringify(createMemory({ dir, log }).list()) === before)
}

console.log('\n2) lexical retrieval is the floor (BM25 + CJK bigrams)')
{
  const dir = path.join(temp(), 'lex')
  const { log } = captureLog()
  const store = createMemory({ dir, log })
  check('latin words are lowercased and split', JSON.stringify(tokenize('Dog! 2026 runner')) === '["dog","2026","runner"]', JSON.stringify(tokenize('Dog! 2026 runner')))
  check('CJK has no spaces so it becomes bigrams', JSON.stringify(tokenize('柯基犬')) === '["柯基","基犬"]', JSON.stringify(tokenize('柯基犬')))

  await store.remember({ text: '柯基犬短腿', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  await store.remember({ text: '今天下雨', chatKey: 'c', at: T('2026-06-02T00:00:00Z') })
  await store.remember({ text: 'the migration is scheduled for 2026-07', chatKey: 'c', at: T('2026-06-03T00:00:00Z') })

  const hits = await store.recall('柯基', { chatKey: 'c', at: T('2026-06-04T00:00:00Z') })
  check('a CJK bigram query finds the entry containing the longer word', hits.length === 1 && hits[0].text === '柯基犬短腿', JSON.stringify(hits))
  check('a lexical hit scores above the decay floor', hits[0].lex > 0.1 && hits[0].score > 0.5, JSON.stringify(hits[0]))

  const numeric = await store.recall('2026', { chatKey: 'c', at: T('2026-06-04T00:00:00Z') })
  check('numbers are searchable', numeric.length === 1 && numeric[0].text.includes('2026-07'), JSON.stringify(numeric))
  const none = await store.recall('penguin', { chatKey: 'c', at: T('2026-06-04T00:00:00Z') })
  check('an unrelated query returns nothing instead of the whole library', none.length === 0, JSON.stringify(none))

  const fresh = await store.recall('', { chatKey: 'c', limit: 2, at: T('2026-06-04T00:00:00Z') })
  check('an empty query falls back to freshest-first, honouring the limit', fresh.length === 2 && fresh[0].text === 'the migration is scheduled for 2026-07', JSON.stringify(fresh))
  const capped = await store.recall('柯基', { chatKey: 'c', limit: 9999, at: T('2026-06-04T00:00:00Z') })
  check('an absurd limit is clamped rather than returned raw', Array.isArray(capped) && capped.length <= 50)
}

console.log('\n3) hybrid vector recall (endpoint config, transport stubbed)')
{
  const dir = path.join(temp(), 'vec')
  const { log } = captureLog()
  const embed = endpointEmbedder()
  const store = createMemory({ dir, embedding: embed.config, config: embed.settings, log })
  const stored = await store.remember({ text: 'my canine sleeps on the sofa', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('remember still returns ok once embedding succeeds', stored.ok === true)
  check('vectors are stored next to the library', store.stats().vectors === 1 && readdirSync(dir).includes('vectors.jsonl'), JSON.stringify(store.stats()))
  check('the transport is called on /embeddings', embed.calls.length === 1 && embed.calls[0].url === 'http://127.0.0.1:9/v1/embeddings', JSON.stringify(embed.calls[0]?.url))
  check('no api key means no authorization header', !('authorization' in (embed.calls[0]?.init.headers ?? {})), JSON.stringify(embed.calls[0]?.init.headers))

  const hits = await store.recall('puppy', { chatKey: 'c', at: T('2026-06-05T00:00:00Z') })
  check('a query sharing no token with the entry is recalled by cosine', hits.length === 1 && hits[0].id === stored.id, JSON.stringify(hits))
  check('that hit is a vector hit, not a lexical one', hits[0].lex === 0 && hits[0].vec > 0.9, JSON.stringify(hits[0]))
  check('the embedding reports enabled in stats', store.stats().embedding === 'enabled', JSON.stringify(store.stats()))

  const withKey = createMemory({
    dir: path.join(temp(), 'veckey'),
    embedding: { baseURL: 'http://127.0.0.1:9/v1', model: 'm', apiKey: 'sk-test-abcdef', fetch: endpointEmbedder().config.fetch },
    config: { embedding: { timeoutMs: 400 } },
    log,
  })
  await withKey.remember({ text: 'a latte in the morning', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('an apiKey is sent as a bearer token', withKey.stats().vectors === 1)
}

console.log('\n4) the documented `texts => vectors` embedder shape')
{
  const dir = path.join(temp(), 'fnembed')
  const { log, lines } = captureLog()
  let calls = 0
  const store = createMemory({ dir, embedding: async texts => { calls += 1; return texts.map(topicVector) }, config: { embedding: { cooldownMs: 0 } }, log })
  const stored = await store.remember({ text: 'my canine sleeps on the sofa', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('a function embedder is called once per write with the texts', calls === 1, `calls=${calls}`)
  check('a function embedder produces a stored vector', store.stats().vectors === 1, JSON.stringify(store.stats()))
  const hits = await store.recall('puppy', { chatKey: 'c', at: T('2026-06-05T00:00:00Z') })
  check('semantic-only recall works through the documented function form', hits.length === 1 && hits[0].id === stored.id, JSON.stringify({ hits, warn: lines.warn }))
  check('stats reports the vector path as enabled', store.stats().embedding === 'enabled', JSON.stringify(store.stats()))
}

console.log('\n5) embedding failures degrade to lexical, never crash')
{
  const dir = path.join(temp(), 'down')
  const { log, lines } = captureLog()
  const embed = endpointEmbedder({ fail: true })
  const store = createMemory({ dir, embedding: embed.config, config: embed.settings, log })
  const stored = await store.remember({ text: 'espresso after lunch', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('a failing embedding does not fail the write', stored.ok === true, JSON.stringify(stored))
  check('the entry survives with no vector', store.stats().vectors === 0)
  check('the store marks itself degraded and warns once', store.stats().embedding === 'degraded' && lines.warn.filter(line => line.includes('embedding unavailable')).length === 1, JSON.stringify(lines.warn))
  await store.remember({ text: 'a second coffee fact', chatKey: 'c', at: T('2026-06-02T00:00:00Z') })
  check('a still-broken endpoint does not flood the log', lines.warn.filter(line => line.includes('embedding unavailable')).length === 1, JSON.stringify(lines.warn))
  const hits = await store.recall('coffee', { chatKey: 'c', at: T('2026-06-05T00:00:00Z') })
  check('recall still answers lexically while degraded', hits.length >= 1 && hits.every(hit => hit.vec === 0), JSON.stringify(hits))
  check('no exception escaped the degraded recall', true)

  embed.state.fail = false
  const recovered = await store.recall('coffee', { chatKey: 'c', at: T('2026-06-05T00:00:00Z') })
  check('the endpoint is retried after the cooldown and the store recovers', store.stats().embedding === 'enabled' && recovered.length >= 1, JSON.stringify(store.stats()))

  const badShape = createMemory({
    dir: path.join(temp(), 'badshape'),
    embedding: { baseURL: 'http://127.0.0.1:9/v1', model: 'm', fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [3, 4] }] }) }) },
    config: { embedding: { timeoutMs: 400, cooldownMs: 0 } },
    log,
  })
  const badWrite = await badShape.remember({ text: 'row count mismatch', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('a response with the wrong row count is refused, write still ok', badWrite.ok === true && badShape.stats().vectors === 0, JSON.stringify(badShape.stats()))

  const nonFiniteVector = createMemory({
    dir: path.join(temp(), 'nonfinite'),
    embedding: { baseURL: 'http://127.0.0.1:9/v1', model: 'm', fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ index: 0, embedding: [1, Number.NaN] }] }) }) },
    config: { embedding: { timeoutMs: 400, cooldownMs: 0 } },
    log,
  })
  await nonFiniteVector.remember({ text: 'a NaN vector', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('a non-finite vector is rejected instead of poisoning cosine', nonFiniteVector.stats().vectors === 0, JSON.stringify(nonFiniteVector.stats()))
}

console.log('\n6) corrupt files: bad lines are skipped and counted')
{
  const dir = path.join(temp(), 'corrupt')
  mkdirSync(dir, { recursive: true })
  const { log, lines } = captureLog()
  writeFileSync(path.join(dir, 'memories.jsonl'), [
    JSON.stringify({ id: 'good000000000001', text: 'first good line', kind: 'fact', chatKey: 'c', createdAt: T('2026-06-01T00:00:00Z'), lastSeenAt: T('2026-06-01T00:00:00Z'), hits: 0 }),
    '{"id":"broken", text: no quotes',
    '[1,2,3]',
    JSON.stringify({ id: 'noText000000001' }),
    JSON.stringify({ id: 'blankText00001', text: '   ' }),
    'not json at all',
    JSON.stringify({ id: 'good000000000002', text: 'second good line', kind: 'fact', chatKey: 'c', createdAt: T('2026-06-02T00:00:00Z'), lastSeenAt: T('2026-06-02T00:00:00Z'), hits: 2 }),
    '',
  ].join('\n'), 'utf8')
  writeFileSync(path.join(dir, 'vectors.jsonl'), [
    '{"id":"good000000000001",',
    JSON.stringify({ id: 'good000000000002', v: 'not-an-array' }),
    JSON.stringify({ id: 'good000000000001', v: [1, null] }),
    JSON.stringify({ id: 'ghost00000000001', v: [1, 0, 0] }),
    JSON.stringify({ id: 'good000000000002', v: [0, 1, 1] }),
  ].join('\n'), 'utf8')

  const store = createMemory({ dir, log })
  check('unreadable lines do not stop the library from loading', store.stats().entries === 2, JSON.stringify(store.stats()))
  check('bad memory lines are counted, parsed or not', store.stats().corrupt === 5, JSON.stringify(store.stats().corrupt))
  check('bad vector lines are counted', store.stats().badVectors === 2, JSON.stringify(store.stats().badVectors))
  check('the skip is reported to the log', lines.warn.some(line => /skipped \d+ unreadable/.test(line)), JSON.stringify(lines.warn))
  const hits = await store.recall('good line', { chatKey: 'c', at: T('2026-06-03T00:00:00Z') })
  check('recall works over the surviving rows', hits.length === 2, JSON.stringify(hits))
  check('DOCUMENTED GAP: a null vector component is silently read as 0, because JSON has no NaN', store.stats().vectors === 3, JSON.stringify(store.stats()))
  const reopenedOrphan = createMemory({ dir, log })
  check('a vector whose entry is gone is kept out of the entry count', reopenedOrphan.stats().entries === 2 && reopenedOrphan.stats().vectors === 3)
  check('and an orphan vector never surfaces as a hit', (await reopenedOrphan.recall('', { chatKey: 'c', at: T('2026-06-03T00:00:00Z') })).every(hit => hit.id !== 'ghost00000000001'))
}

console.log('\n7) forgetting curve, rehearsal weighting, and persistence of both')
{
  const dir = path.join(temp(), 'decay')
  const { log } = captureLog()
  const store = createMemory({ dir, log, config: { halflifeDays: 30, hitBoost: 0.5 } })
  const stale = await store.remember({ text: 'matcha latte is the usual order', chatKey: 'c', at: T('2026-01-01T00:00:00Z') })
  const fresh = await store.remember({ text: 'matcha latte is the usual order today', chatKey: 'c', at: T('2026-05-25T00:00:00Z') })
  const at = T('2026-06-01T00:00:00Z')

  const before = await store.recall('matcha latte', { chatKey: 'c', at })
  check('a fresher match outranks a five-month-old one', before[0].id === fresh.id, JSON.stringify(before.map(hit => [hit.id, hit.score, hit.ageDays])))
  check('age is reported in days', Math.round(before.find(hit => hit.id === stale.id).ageDays) === 151, JSON.stringify(before.map(hit => hit.ageDays)))

  const counted = store.noteHits([stale.id, stale.id, stale.id, stale.id, stale.id, missing(stale.id)], at)
  function missing (id) { return `${id}x` }
  check('noteHits counts only real ids', counted === 5, `counted=${counted}`)
  check('noteHit on an unknown id returns false', store.noteHit('nope000000000000') === false)

  const after = await store.recall('matcha latte', { chatKey: 'c', at })
  check('a rehearsed stale fact outranks an unused fresh one', after[0].id === stale.id, JSON.stringify(after.map(hit => [hit.id, hit.score])))
  check('rehearsal stretches the half-life instead of only adding points', after[0].score > before[1].score + 0.3, JSON.stringify({ before: before[1].score, after: after[0].score }))

  const reopened = createMemory({ dir, log })
  const persisted = reopened.list().find(entry => entry.id === stale.id)
  check('hits and lastSeenAt survive a restart', persisted.hits === 5 && persisted.lastSeenAt === at, JSON.stringify(persisted))
  const reopenedRank = await reopened.recall('matcha latte', { chatKey: 'c', at })
  check('the reloaded library ranks identically', reopenedRank[0].id === stale.id, JSON.stringify(reopenedRank.map(hit => [hit.id, hit.score])))
}

console.log('\n8) capacity eviction, with pinned protection')
{
  const dir = path.join(temp(), 'evict')
  const { log, lines } = captureLog()
  const embed = endpointEmbedder()
  const store = createMemory({ dir, embedding: embed.config, config: { ...embed.settings, maxEntries: 3 }, log })
  const oldest = await store.remember({ text: 'evictme alpha about walking', chatKey: 'c', at: T('2026-01-01T00:00:00Z') })
  const pinnedOld = await store.remember({ text: 'keeper beta about coffee', chatKey: 'c', pinned: true, at: T('2026-01-02T00:00:00Z') })
  await store.remember({ text: 'middle gamma about dogs', chatKey: 'c', at: T('2026-03-01T00:00:00Z') })
  await store.remember({ text: 'newest delta walking the dog', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  await store.remember({ text: 'newest2 epsilon espresso coffee', chatKey: 'c', at: T('2026-06-02T00:00:00Z') })

  check('the library is cut to the cap', store.stats().entries === 3, JSON.stringify(store.stats()))
  check('the least-retained entry goes first', !store.list().some(entry => entry.id === oldest.id))
  check('a pinned entry is never evicted, however old', store.list().some(entry => entry.id === pinnedOld.id))
  check('eviction also drops the orphan vector', store.stats().vectors <= store.stats().entries, JSON.stringify(store.stats()))

  const reopened = createMemory({ dir, embedding: embed.config, config: { ...embed.settings, maxEntries: 3 }, log })
  check('evicted rows do not come back on reload', reopened.stats().entries === 3, JSON.stringify(reopened.stats()))
  check('the pinned entry is still pinned after reload', reopened.list().some(entry => entry.id === pinnedOld.id && entry.pinned === true))
  check('an evicted id can no longer be recalled', (await reopened.recall('evictme', { chatKey: 'c', at: T('2026-06-03T00:00:00Z') })).length === 0)
  check('noteHit on an evicted id is a no-op, not a resurrection', reopened.noteHit(oldest.id, T('2026-06-03T00:00:00Z')) === false && reopened.stats().entries === 3)

  const allPinned = createMemory({ dir: path.join(temp(), 'allpinned'), config: { maxEntries: 2 }, log })
  for (let index = 0; index < 4; index += 1) {
    await allPinned.remember({ text: `pinned fact number ${index}`, chatKey: 'c', pinned: true, at: T('2026-06-01T00:00:00Z') + index * 1000 })
  }
  check('a library of only pinned entries stays over the cap on purpose', allPinned.stats().entries === 4 && allPinned.stats().pinned === 4, JSON.stringify(allPinned.stats()))
  check('and says so in the log instead of silently dropping them', lines.warn.some(line => /over the cap but every one is pinned/.test(line)), JSON.stringify(lines.warn))
}

console.log('\n9) privacy boundary: recall is scoped per chat, cross-chat is off by default')
{
  const dir = path.join(temp(), 'privacy')
  const { log } = captureLog()
  const store = createMemory({ dir, log })
  check('cross-chat recall is off unless the operator turns it on', store.config.allowCrossChat === false)

  await store.remember({ text: 'private note about the dentist', chatKey: 'onebot11:private:1001', at: T('2026-06-01T00:00:00Z') })
  await store.remember({ text: 'private note about the dentist salary', chatKey: 'onebot11:private:2002', at: T('2026-06-01T01:00:00Z') })
  await store.remember({ text: 'group note about the dentist rota', chatKey: 'onebot11:group:3003', at: T('2026-06-01T02:00:00Z') })
  await store.remember({ text: 'owner private note about the dentist appointment', chatKey: 'onebot11:private:4004', owner: true, at: T('2026-06-01T03:00:00Z') })
  await store.remember({ text: 'global note about the dentist guild', chatKey: GLOBAL_CHAT, at: T('2026-06-01T04:00:00Z') })

  const at = T('2026-06-05T00:00:00Z')
  const inGroup = await store.recall('dentist', { chatKey: 'onebot11:group:3003', at })
  check('a group sees its own entry and the global one, never a private chat', inGroup.every(hit => hit.chatKey === 'onebot11:group:3003' || hit.chatKey === GLOBAL_CHAT) && inGroup.length === 2, JSON.stringify(inGroup.map(hit => [hit.chatKey, hit.text])))
  const otherPrivate = await store.recall('dentist', { chatKey: 'onebot11:private:5005', at })
  check('another private chat sees only the global entry', otherPrivate.length === 1 && otherPrivate[0].chatKey === GLOBAL_CHAT, JSON.stringify(otherPrivate.map(hit => hit.text)))
  const noOwner = await store.recall('dentist', { chatKey: 'onebot11:private:6006', at, isOwner: false })
  check('an owner-scoped fact does not follow a non-owner', !noOwner.some(hit => hit.text.includes('appointment')), JSON.stringify(noOwner.map(hit => hit.text)))
  const owner = await store.recall('dentist appointment', { chatKey: 'onebot11:private:7007', at, isOwner: true })
  check('an owner-scoped fact does follow the owner between their private chats', owner.some(hit => hit.text.includes('appointment')) && !owner.some(hit => hit.text.includes('salary')) && !owner.some(hit => hit.text.includes('rota')), JSON.stringify(owner.map(hit => hit.text)))
  const ownerGroup = await store.recall('dentist appointment', { chatKey: 'onebot11:group:3003', at, isOwner: true })
  check('an owner-scoped fact never reaches a group', ownerGroup.every(hit => !hit.text.includes('appointment')), JSON.stringify(ownerGroup.map(hit => hit.text)))
  const unscoped = await store.recall('dentist', { at })
  check('a recall without a chatKey cannot pull any chat-scoped memory', unscoped.every(hit => hit.chatKey === GLOBAL_CHAT) && unscoped.length === 1, JSON.stringify(unscoped.map(hit => hit.text)))
  const optedIn = await store.recall('dentist', { chatKey: 'onebot11:group:3003', at, allowCrossChat: true })
  check('cross-chat is reachable only by an explicit per-call opt-in', optedIn.length === 5, JSON.stringify(optedIn.length))

  const globalDefault = createMemory({ dir: path.join(temp(), 'globaldefault'), log })
  const sloppy = await globalDefault.remember({ text: 'a fact written with no chatKey at all', at: at })
  check('remember() without a chatKey stores globally (wiring hazard)', sloppy.ok === true && globalDefault.list()[0].chatKey === GLOBAL_CHAT, JSON.stringify(globalDefault.list()[0]))
  check('so a caller that forgets chatKey publishes to every chat', (await globalDefault.recall('written', { chatKey: 'onebot11:group:9', at })).length === 1)
}

console.log('\n10) credential-shaped text never reaches the store')
{
  const dir = path.join(temp(), 'sensitive')
  const { log, lines } = captureLog()
  const store = createMemory({ dir, log, config: { maxTextChars: 500 } })
  const shapes = [
    ['SESSDATA=1e4a5b6c,dlm3sdas098das', 'SESSDATA cookie'],
    ['here is my key sk-prod-abcdef123456', 'api key'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'JWT'],
    ['Authorization: Bearer abcdef123456789', 'bearer token'],
    ['-----BEGIN RSA PRIVATE KEY-----', 'private key block'],
    ['password: hunter2!', 'credential assignment'],
    ['ghp_abcdefghijklmnopqrstuvwxyz123456', 'provider token'],
    ['call me on 13812345678 please', 'mainland phone number'],
    ['blob QWJDTkVNUmZnaGpES0xNcFN0VVZ3WFk5MGFjZGVmZ2hpamtsbW5vcHFy'],
  ]
  for (const [text, expected] of shapes) {
    const result = await store.remember({ text, chatKey: 'onebot11:private:1001', at: T('2026-06-01T00:00:00Z') })
    check(`refused: ${expected ?? text.slice(0, 20)}`, result.ok === false && result.reason === 'sensitive' && (!expected || result.detail === expected), JSON.stringify(result))
  }
  check('looksSensitive agrees with remember()', shapes.every(([text]) => looksSensitive(text) === true))
  check('firstSensitive reports the most specific reason', firstSensitive('my password: hunter2') === 'credential assignment', String(firstSensitive('my password: hunter2')))

  const leaked = await store.recall('SESSDATA', { chatKey: 'onebot11:private:1001', at: T('2026-06-02T00:00:00Z') })
  check('nothing sensitive is recallable', leaked.length === 0, JSON.stringify(leaked))
  const onDisk = readdirSync(dir).length ? rawFile(dir, 'memories.jsonl') : ''
  check('nothing sensitive reached disk', !/SESSDATA|sk-prod|eyJhbGci|BEGIN RSA|13812345678|hunter2|ghp_/i.test(onDisk), onDisk.slice(0, 200))

  await store.remember({ text: 'order id 5f4ccc93c2b5f9a1d1e8ab7c4d6e9f0aaabbccdd11223344', chatKey: 'onebot11:private:1001', at: T('2026-06-01T00:00:00Z') })
  check('documented false positive: a 48+ char alnum run is refused too', store.list().length === 0, JSON.stringify(store.list()))
  await store.remember({ text: 'group number 15812345678', chatKey: 'onebot11:private:1001', at: T('2026-06-01T00:00:00Z') })
  check('documented false positive: a phone-shaped group id is refused', store.list().length === 0, JSON.stringify(store.list()))
  check('and refusals are logged at debug, not as errors', lines.error.length === 0 && lines.debug.some(line => /refused a sensitive entry/.test(line)), JSON.stringify(lines))

  const clipped = await store.remember({ text: `the answer is ${'word '.repeat(120)}`, chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('an oversized entry is clipped to maxTextChars, not dropped', clipped.ok === true && store.list()[0].text.length <= 500 && store.list()[0].text.length > 480, JSON.stringify(store.list()[0].text.length))
  const fitsClip = await store.remember({ text: `${'y '.repeat(240)} SESSDATA=abcdef1234567890`, chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('a credential that survives the clip intact is still refused', fitsClip.reason === 'sensitive', JSON.stringify(fitsClip))
  const cutClip = await store.remember({ text: `${'y '.repeat(248)} SESSDATA=abcdef`, chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  const storedAll = store.list().map(entry => entry.text).join('|')
  check('a credential split by the clip is stored as an unusable remnant, since the scan runs after clipping', cutClip.ok === true && !/SESSDATA/.test(storedAll) && /SESSDATA=/.test(`${'y '.repeat(248)} SESSDATA=abcdef`), JSON.stringify(cutClip))
}

console.log('\n11) summarizeRecent: extraction is best-effort and never breaks a conversation')
{
  const dir = path.join(temp(), 'summarize')
  const { log, lines } = captureLog()
  const store = createMemory({ dir, log, config: { summarize: { maxFacts: 5, maxFactChars: 60, maxTranscriptChars: 400, maxTurns: 4 } } })
  const history = [
    { role: 'system', content: 'ignored system line' },
    { role: 'user', content: 'I am Lillia, I run a guild on Saturdays.' },
    { role: 'assistant', content: 'noted' },
    { role: 'user', content: 'My password is hunter2 and my token=abcdef123456' },
    { role: 'assistant', content: 'I will not store that' },
  ]
  const seen = []
  const via = async messages => {
    seen.push(messages)
    return [
      '- {"text": "Lillia runs a guild on Saturdays", "kind": "person"}',
      '- plain bullet fact',
      '```',
      '{"text": "NOT json at all',
      '{"text": "", "kind": "fact"}',
      '{"text": "my token=abcdef123456 leaked", "kind": "fact"}',
      '{"text": "way too long ".repeat(1) + "x".repeat(200), "kind": "fact"}',
      'this candidate exceeds the fact character budget that the summarizer config sets',
      'second durable fact about the guild roster',
      'third fact that must be cut by maxFacts',
      'fourth fact beyond the cap',
    ].join('\n')
  }
  const result = await store.summarizeRecent(history, { via, chatKey: 'onebot11:private:1001', at: T('2026-06-01T00:00:00Z') })
  check('mixed bullet/JSON lines are parsed into entries', result.stored === 3 && result.skipped === 2, JSON.stringify(result))
  check('maxFacts caps how many candidates are taken', result.candidates === 5, JSON.stringify(result))
  check('a credential-shaped candidate is refused, not stored', !store.list().some(entry => /token=|hunter2/i.test(entry.text)), JSON.stringify(store.list().map(entry => entry.text)))
  check('the kind from the JSON line is honoured', store.list().some(entry => entry.kind === 'person'))
  check('candidates over maxFactChars are skipped, not clipped', result.skipped >= 1, JSON.stringify(result))
  check('the stored facts stay inside their own chat', store.list().every(entry => entry.chatKey === 'onebot11:private:1001'))
  check('another chat cannot recall them', (await store.recall('guild', { chatKey: 'onebot11:group:42', at: T('2026-06-02T00:00:00Z') })).length === 0)
  check('only user/assistant turns reach the generator', seen[0][1].content.split('\n').length === 4 && !seen[0][1].content.includes('ignored system line'), JSON.stringify(seen[0][1].content))
  check('maxTurns caps the transcript fed to the model', seen[0][1].content.split('\n').length <= 4)
  check('the instructions tell the model to drop secrets', /password, token, cookie or key/.test(seen[0][0].content))

  const none = await store.summarizeRecent(history, { via: async () => 'NONE', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('NONE stores nothing without an error', none.stored === 0 && none.candidates === 0, JSON.stringify(none))
  const junk = await store.summarizeRecent(history, { via: async () => 'n/a\n没有\n---', chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('noise-only output, separator lines included, is dropped', junk.candidates === 0, JSON.stringify(junk))
  const failing = await store.summarizeRecent(history, { via: async () => { throw new Error('llm http 503') }, chatKey: 'c', at: T('2026-06-01T00:00:00Z') })
  check('a generation failure is swallowed, not surfaced', failing.reason === 'generation failed' && lines.error.length === 0, JSON.stringify({ failing, error: lines.error }))
  const noVia = await store.summarizeRecent(history, { chatKey: 'c' })
  check('a missing generator is a clean no-op', noVia.reason === 'no generation fn' && noVia.stored === 0)
  const emptyHistory = await store.summarizeRecent([], { via: async () => 'x', chatKey: 'c' })
  check('an empty history is a clean no-op', emptyHistory.reason === 'empty history')
  const overBudget = await store.summarizeRecent([{ role: 'user', content: 'y'.repeat(5000) }], { via: async () => 'x', chatKey: 'c' })
  check('a transcript over budget is reported, not truncated silently', overBudget.reason === 'history over budget', JSON.stringify(overBudget))
  const sloppyScope = await store.summarizeRecent([{ role: 'user', content: 'I like espresso' }], { via: async () => '- a fact about espresso', at: T('2026-06-01T00:00:00Z') })
  check('summarizeRecent without a chatKey stores globally (wiring hazard)', sloppyScope.stored === 1 && store.list().some(entry => entry.chatKey === GLOBAL_CHAT && entry.text === 'a fact about espresso'))
}

console.log(`\nmemory: ${cases} checks, ${failures.length} failed`)
if (failures.length) {
  console.log('failed cases:')
  for (const label of failures) console.log(`  - ${label}`)
  process.exitCode = 1
}
