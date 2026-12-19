// Offline tests for the wake policy, the burst debouncer and the rate limiter (qq-bot/policy.mjs).
//
//   node tests/policy_test.mjs
//
// Timers are injected: nothing sleeps, and the debounce window is asserted by the delay that was requested.
import { createHmac } from 'node:crypto'
import { createWakeGate, createDebouncer, createRateLimiter } from '../qq-bot/policy.mjs'
import { verifyWebhook } from '../qq-bot/adapters/onebot11.mjs'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const quiet = { log: { warn () {}, info () {}, error () {} } }

const inbound = (overrides = {}) => ({
  platform: 'onebot11',
  id: '10',
  chat: { kind: 'private', id: '111' },
  chatKey: 'private:111',
  sender: { id: '111' },
  atMe: false,
  poke: false,
  ...overrides,
})
const group = (id, extra = {}) => inbound({ chat: { kind: 'group', id }, chatKey: `group:${id}`, ...extra })

console.log('1) normalized wake decisions')
const gate = createWakeGate({ selfUin: '800000', nicknames: ['小鱼'], requireMention: true, wakeProbability: 0 }, quiet)
check('private wakes', gate.decide(inbound({ id: '1' }), { text: 'hi', senderKey: 'private:111' }).wake === true)
check('unaddressed group chatter does not wake', gate.decide(group('222', { id: '2' }), { text: '闲聊', senderKey: 'group:222' }).wake === false)
check('an @ in a group wakes', gate.decide(group('222', { id: '3', atMe: true }), { text: '嘿', senderKey: 'group:222' }).reason === 'mention')
check('a poke wakes', gate.decide(group('222', { id: '4', poke: true }), { text: '', senderKey: 'group:222' }).reason === 'poke')
check('a nickname wakes', gate.decide(group('222', { id: '5' }), { text: '小鱼 在吗', senderKey: 'group:222' }).reason === 'nickname')
check('the bot never answers itself', gate.decide(inbound({ id: '6', sender: { id: '800000' } }), { text: 'echo', senderKey: 'private:800000' }).reason === 'self')
gate.decide(inbound({ id: '7' }), { text: 'a', senderKey: 'private:111' })
check('a replayed id is a duplicate', gate.decide(inbound({ id: '7' }), { text: 'a', senderKey: 'private:111' }).reason === 'duplicate')
check('the same id in another chat is not treated as a replay', gate.decide(group('555', { id: '7' }), { text: 'a', senderKey: 'group:555' }).reason !== 'duplicate')

console.log('\n2) recorded chatter reaches the next wake, once')
const g2 = createWakeGate({ requireMention: true }, quiet)
g2.decide(group('222', { id: '20' }), { text: '第一条闲聊', senderKey: 'group:222' })
g2.decide(group('222', { id: '21' }), { text: '第二条闲聊', senderKey: 'group:222' })
check('both unaddressed messages were recorded', g2.buffered('group:222').length === 2, JSON.stringify(g2.buffered('group:222')))
const woke = g2.decide(group('222', { id: '22', atMe: true }), { text: '现在答我', senderKey: 'group:222' })
check('the wake carries the missed context', woke.context.length === 2 && woke.context[0].text === '第一条闲聊', JSON.stringify(woke.context))
check('the buffer is drained after delivery', g2.buffered('group:222').length === 0)
check('the same context is not replayed twice', g2.decide(group('222', { id: '23', atMe: true }), { text: '再答', senderKey: 'group:222' }).context.length === 0)

console.log('\n3) listen windows')
const g3 = createWakeGate({ requireMention: true, listenDefaultMinutes: 5 }, quiet)
check('not woken before the window', g3.decide(group('9', { id: '30' }), { text: 'x', senderKey: 'group:9' }).wake === false)
check('/listen opens a window', g3.listen('group:9', 4) === 4)
check('chatter wakes inside the window', g3.decide(group('9', { id: '31' }), { text: 'y', senderKey: 'group:9' }).reason === 'listening')
check('the window is clamped to 30 minutes', g3.listen('group:9', 999) === 30)
check('/listen off closes it', g3.listen('group:9', 0) === 0 && g3.decide(group('9', { id: '32' }), { text: 'z', senderKey: 'group:9' }).wake === false)
check('an unparseable minutes value falls back to the default instead of closing silently', g3.listen('group:8', 'abc') === 5)

console.log('\n4) sampling only when the operator asked for it')
const sampledIn = createWakeGate({ requireMention: false, wakeProbability: 0.5 }, { ...quiet, random: () => 0.1 })
check('a low draw wakes', sampledIn.decide(group('5', { id: '40' }), { text: 'in', senderKey: 'group:5' }).reason === 'probability')
const sampledOut = createWakeGate({ requireMention: false, wakeProbability: 0.5 }, { ...quiet, random: () => 0.9 })
check('a high draw skips', sampledOut.decide(group('5', { id: '41' }), { text: 'out', senderKey: 'group:5' }).wake === false)
const clamped = createWakeGate({ requireMention: false, wakeProbability: 2 }, { ...quiet, random: () => 0.5 })
check('an out-of-range probability is clamped, never worse than asked', clamped.decide(group('5', { id: '42' }), { text: 'x', senderKey: 'group:5' }).wake === true)
const mentionOnly = createWakeGate({ requireMention: true }, quiet)
check('sampling never applies when a mention is required', mentionOnly.decide(group('6', { id: '43' }), { text: 'x', senderKey: 'group:6' }).wake === false)

console.log('\n5) burst debouncer: merged, and never silently lost')
let timers = []
const setTimer = (fn, ms) => { const entry = { fn, ms }; timers.push(entry); return entry }
const clearTimer = entry => { timers = timers.filter(item => item !== entry) }

const debouncer = createDebouncer({ windowMs: 1200, maxWaitMs: 5000, setTimer, clearTimer })
let flushed = null
const collect = batch => { flushed = batch }
debouncer.add('group:9', { text: '一' }, collect)
debouncer.add('group:9', { text: '二' }, collect)
debouncer.add('group:9', { text: '三' }, collect)
check('three messages held as one batch', debouncer.size('group:9') === 3, String(debouncer.size('group:9')))
check('the newest timer waits the full window', timers.at(-1).ms === 1200, JSON.stringify(timers.map(t => t.ms)))
timers.at(-1).fn()
check('the batch reaches the callback, not the void', Array.isArray(flushed) && flushed.length === 3, JSON.stringify(flushed))
check('pending is cleared after flush', debouncer.size('group:9') === 0)

// the clock is injected too: with only setTimer faked, the arithmetic still ran on wall time and this
// assertion measured 399 on Windows CI and 400 everywhere else. A number that depends on the machine the test
// ran on is not a test of the code.
let virtual = 1_000_000
const d3 = createDebouncer({ windowMs: 3000, maxWaitMs: 400, setTimer, clearTimer, now: () => virtual })
d3.add('private:2', { text: 'a' }, () => {})
const first = timers.at(-1).ms
virtual += 150
d3.add('private:2', { text: 'b' }, () => {})
const second = timers.at(-1).ms
check('the first delay is capped by maxWaitMs', first === 400, String(first))
check('later messages shrink toward the deadline, exactly', second === 250, `${first} then ${second}`)
virtual += 400
d3.add('private:2', { text: 'c' }, () => {})
check('past the deadline the delay floors at zero rather than going negative', timers.at(-1).ms === 0, String(timers.at(-1).ms))

let fired = false
const d4 = createDebouncer({ windowMs: 10, maxWaitMs: 10, setTimer, clearTimer })
d4.add('x', {}, () => { fired = true })
d4.cancel('x')
check('cancel drops the batch without firing it', fired === false && d4.size('x') === 0)
check('chats() lists what is pending', (() => { const d = createDebouncer({ windowMs: 50, maxWaitMs: 50, setTimer, clearTimer }); d.add('a', {}, () => {}); d.add('b', {}, () => {}); const seen = d.chats().sort().join(','); timers = []; return seen === 'a,b' })())

console.log('\n6) rate limiter and growing cooldown')
const limiter = createRateLimiter({ perChat: 3, perGlobal: 6, windowMs: 60_000 })
const now = 1_000_000
const results = [1, 2, 3, 4].map(i => limiter.check('private:7', now + i).allowed)
check('first three allowed, fourth refused', results.join(',') === 'true,true,true,false', JSON.stringify(results))
check('refusal reports when to retry', limiter.check('private:7', now).retryAfterMs > 0)
check('another chat is unaffected', limiter.check('private:8', now).allowed === true)
limiter.check('private:9', now); limiter.check('private:9', now)
check('the global window caps total throughput', limiter.check('private:10', now).allowed === false, JSON.stringify(limiter.stats(now)))
check('the window slides and admits again', limiter.check('private:7', now + 61_000).allowed === true)

const cooldown = createRateLimiter({ perChat: 100, perGlobal: 100 })
const backoff1 = cooldown.noteFailure('private:11', now)
check('a failure starts a cooldown', cooldown.check('private:11', now + 1).reason === 'cooldown')
const backoff2 = cooldown.noteFailure('private:11', now + 10_000)
check('repeated failures back off harder', backoff2 >= backoff1, `${backoff1} then ${backoff2}`)
cooldown.noteSuccess('private:11')
check('a success clears the cooldown', cooldown.check('private:11', now + 20_000).allowed === true)
const cappedLimiter = createRateLimiter({ perChat: 5, perGlobal: 5, maxCooldownMs: 2000 })
let worst = 0
for (let i = 0; i < 12; i += 1) worst = Math.max(worst, cappedLimiter.noteFailure('private:12', now + i * 1000))
check('the cooldown stays bounded', worst <= 2000, String(worst))

console.log('\n7) webhook auth forms (the gateway signs, it does not send a bearer)')
const secret = 'test-secret'
const body = Buffer.from('{"post_type":"message"}')
const sign = payload => `sha1=${createHmac('sha1', secret).update(payload).digest('hex')}`
check('bearer accepted', verifyWebhook(body, { authorization: `Bearer ${secret}` }, secret) === true)
check('signature accepted with no Authorization header', verifyWebhook(body, { 'x-signature': sign(body) }, secret) === true)
check('forged signature refused', verifyWebhook(body, { 'x-signature': 'sha1=deadbeef' }, secret) === false)
check('signature over different bytes refused', verifyWebhook(Buffer.from('{}'), { 'x-signature': sign(body) }, secret) === false)
check('an empty secret refuses everything', verifyWebhook(body, { authorization: 'Bearer ' }, '') === false)
check('the digest must match byte for byte', verifyWebhook(body, { 'x-signature': sign(body).replace('sha1=', 'SHA1=') }, secret) === false)
check('a bearer token alone with no signature still passes', verifyWebhook(body, { authorization: `Bearer ${secret}` }, secret) === true)

console.log('\n8) the unanswerable buffer is bounded, and backoff really grows')
const bounded = createWakeGate({ requireMention: true }, quiet)
for (let i = 0; i < 260; i += 1) bounded.decide(group('777', { id: `b${i}` }), { text: `闲聊${i}`, senderKey: 'group:777' })
check('buffer never exceeds its cap', bounded.buffered('group:777').length === 200, `len=${bounded.buffered('group:777').length}`)
check('the oldest entries are the ones dropped', bounded.buffered('group:777')[0].text === '闲聊60', bounded.buffered('group:777')[0].text)
check('the newest entry is retained', bounded.buffered('group:777').at(-1).text === '闲聊259', bounded.buffered('group:777').at(-1).text)

const growing = createRateLimiter({ perChat: 1, perGlobal: 100 })
const b1 = growing.noteFailure('private:31', now)
const b2 = growing.noteFailure('private:31', now + 1)
const b3 = growing.noteFailure('private:31', now + 2)
check('cooldown grows strictly, not flat', b2 > b1 && b3 > b2, `${b1} -> ${b2} -> ${b3}`)
const capped2 = createRateLimiter({ perChat: 1, perGlobal: 100, maxCooldownMs: 3000 })
let lastBackoff = 0
for (let i = 0; i < 10; i += 1) lastBackoff = capped2.noteFailure('private:32', now + i)
check('growth is capped', lastBackoff <= 3000 && lastBackoff > 1000, String(lastBackoff))
check('a cooling chat is refused before any slot is consumed', capped2.check('private:32', now + 11) .reason === 'cooldown', JSON.stringify(capped2.check('private:32', now + 11)))

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
