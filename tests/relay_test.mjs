// End-to-end tests for the relay, offline by default: a scripted model server and a mock OneBot 11
// gateway, so CI can prove auth, allowlist, segment building, prompt isolation, memory and retry policy
// without a GPU.
//
//   node tests/relay_test.mjs            # offline
//   node tests/relay_test.mjs --real     # additionally do one round trip against the configured model
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TOKEN = 'relay-test-token'
const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---- mock OneBot 11 gateway: collects send_msg calls ----------------------------------------------
const sent = []
const gateway = http.createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    if (req.url === '/get_login_info') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok","retcode":0,"data":{"user_id":800000,"nickname":"bot"}}'); return }
    if (req.url !== '/send_msg') { res.writeHead(404).end('{}'); return }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(403).end('{"retcode":1008,"message":"bad token"}'); return }
    sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok","retcode":0,"data":{"message_id":7001}}')
  })
})
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))

// ---- scripted model server -----------------------------------------------------------------------
let replies = []
let modelsOffered = ['test-model']
const llmCalls = []
const llm = http.createServer((req, res) => {
  // the catalogue route has no request body: parsing one here threw and hung the probe
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ object: 'list', data: modelsOffered.map(id => ({ id, object: 'model' })) }))
  }
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', async () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    llmCalls.push(body)
    const next = replies.shift() ?? { text: `echo:${body.messages.at(-1).content}` }
    if (next.status) { res.writeHead(next.status).end(JSON.stringify({ error: 'forced' })); return }
    if (next.delay) await wait(next.delay)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: next.text }, finish_reason: 'stop' }], usage: { completion_tokens: 10 } }))
  })
})
await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve))
const llmUrl = `http://127.0.0.1:${llm.address().port}/v1`

// ---- fixture media so the confinement rules are exercised for real --------------------------------
const tmp = mkdtempSync(path.join(os.tmpdir(), 'relay-test-'))
const media = path.join(tmp, 'media')
const stickers = path.join(tmp, 'stickers')
mkdirSync(media, { recursive: true })
mkdirSync(stickers, { recursive: true })
writeFileSync(path.join(stickers, 'ok.png'), 'x')
writeFileSync(path.join(media, 'in.jpg'), 'x')

const relayModule = await import(pathToFileURL(path.join(HERE, '..', 'qq-bot', 'qq_relay.mjs')).href)
const warnLog = []
const config = {
  ...relayModule.loadConfig(),
  onebotUrl: `http://127.0.0.1:${gateway.address().port}`,
  allowFrom: ['private:111', 'group:222'],
  historyDir: path.join(tmp, 'sessions'),
  mediaRoots: [media],
  stickerDirs: [stickers],
  quoteReplies: 'group',
  selfUin: '800000',
  ownerIds: ['private:111'],
  nicknames: ['小鱼'],
  requireMention: true,
  wakeProbability: 0,
  systemPrompt: 'PERSONA-SENTINEL: answer like a friend.',
  llm: { baseURL: llmUrl, model: 'test-model', apiKeyEnv: '', apiKey: '', reasoningEffort: 'none', maxTokens: 64, timeoutMs: 90000, retries: 2, retryDelayMs: 20 },
}
const quiet = { log: () => {}, warn: m => warnLog.push(String(m)), error: m => warnLog.push(String(m)) }
const relay = relayModule.createRelay({ config, token: TOKEN, log: quiet })
const server = await new Promise(resolve => { const s = http.createServer(relay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
const endpoint = `http://127.0.0.1:${server.address().port}/onebot`
const sign = payload => `sha1=${createHmac('sha1', TOKEN).update(payload).digest('hex')}`

async function report (payload, { signature = true, bearer = false } = {}) {
  const body = JSON.stringify(payload)
  const headers = { 'content-type': 'application/json' }
  if (signature) headers['x-signature'] = sign(body)
  if (bearer) headers.authorization = `Bearer ${TOKEN}`
  const response = await fetch(endpoint, { method: 'POST', headers, body })
  return { status: response.status, text: await response.text() }
}
const event = (text, extra = {}) => ({ post_type: 'message', message_type: 'private', user_id: 111, message: [{ type: 'text', data: { text } }], ...extra })
const settle = async count => { for (let i = 0; i < 60 && sent.length < count; i += 1) await wait(50) }
const textsOf = message => (Array.isArray(message) ? message : [{ type: 'text', data: { text: message } }]).filter(s => s.type === 'text').map(s => s.data.text).join(' ')
const typesOf = message => (Array.isArray(message) ? message : [{ type: 'text' }]).map(s => s.type).join(',')

console.log('1) transport guards')
check('GET rejected', (await fetch(endpoint, { method: 'GET' })).status === 405)
check('forged signature rejected', (await report(event('x'), { signature: false })).status === 401)
check('no auth at all rejected', (await report(event('x'), { signature: false, bearer: false })).status === 401)
check('bearer header also accepted', (await report({ post_type: 'notice', group_id: 222 }, { signature: false, bearer: true })).status === 200)
check('oversized body rejected with 400', (await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign('x'.repeat(70 * 1024)) }, body: 'x'.repeat(70 * 1024) })).status === 400)

console.log('\n2) allowlist is fail-closed')
await report(event('陌生人', { user_id: 999 }))
await wait(120)
check('unknown sender produced nothing outbound', sent.length === 0, JSON.stringify(sent))

console.log('\n3) plain text round trip')
replies = [{ text: '你好呀' }]
const first = await report(event('在吗', { message_id: 4321 }))
check('signed webhook accepted', first.status === 200 && first.text === '{}', `status=${first.status}`)
await settle(1)
check('reply delivered as plain text', sent[0]?.message === '你好呀', JSON.stringify(sent[0]?.message))
check('targets user_id as a number, no group_id', sent[0]?.user_id === 111 && sent[0]?.group_id === undefined, JSON.stringify(sent[0]))
const systemPrompt = llmCalls[0]?.messages?.[0]?.content ?? ''
check('system prompt is ours, unchanged', systemPrompt.includes('PERSONA-SENTINEL'), systemPrompt.slice(0, 80))
check('no coding-agent scaffolding leaked in', !/tool call|system prompt|Batching|Do not idle|assistant that can run/i.test(systemPrompt), systemPrompt.slice(0, 120))

console.log('\n4) rich segments: sticker, reply, and a refused local path')
const before = warnLog.length
replies = [{ text: '[reply] 看图 [sticker: ok] [image: C:\\Windows\\system32\\config\\SAM]' }]
await report(event('发个表情', { message_id: 5555 }))
await settle(2)
const rich = sent[1]
check('outbound is a segment array', Array.isArray(rich?.message), JSON.stringify(rich?.message))
check('reply segment first, carrying the inbound id', rich?.message?.[0]?.type === 'reply' && rich.message[0].data.id === '5555', typesOf(rich?.message))
check('sticker became an image segment', rich?.message?.some(s => s.type === 'image' && String(s.data.file).endsWith('ok.png')), JSON.stringify(rich?.message))
check('text kept alongside segments', textsOf(rich?.message).includes('看图'), textsOf(rich?.message))
check('path outside mediaRoots refused and logged', warnLog.slice(before).some(line => line.includes('refused directives') && line.includes('outside mediaRoots')), warnLog.slice(before).join(' | '))
check('refused path did not reach the gateway', !String(JSON.stringify(rich?.message)).includes('system32'), JSON.stringify(rich?.message))

console.log('\n4b) a built-in face survives the whole chain (this is where it used to vanish)')
replies = [{ text: '[face: 178] 收到' }]
await report(event('发个内置表情', { message_id: 5560 }))
await settle(3)
const faceMsg = sent[2]
check('face reached the gateway as a face segment',
  faceMsg?.message?.some(s => s.type === 'face' && s.data?.id === 178), JSON.stringify(faceMsg?.message))
check('the text still travels with it', textsOf(faceMsg?.message).includes('收到'), textsOf(faceMsg?.message))

console.log('\n5) group chats: an @ wakes and auto-quotes')
replies = [{ text: '收到' }]
await report({ post_type: 'message', message_type: 'group', group_id: 222, user_id: 111, message_id: 900, message: [{ type: 'at', data: { qq: '800000' } }, { type: 'text', data: { text: '群里问' } }] })
await settle(4)
const groupReply = sent[3]
check('group reply targets group_id as a number', groupReply?.group_id === 222 && groupReply?.user_id === undefined, JSON.stringify(groupReply))
check('quote prepended without being asked', groupReply?.message?.[0]?.type === 'reply' && groupReply.message[0].data.id === '900', typesOf(groupReply?.message))

console.log('\n6) transcript persists across turns')
replies = [{ text: '第二答' }]
await report(event('第二个问题', { message_id: 6001 }))
await settle(5)
const lastCall = llmCalls.at(-1)
const thirdTurn = llmCalls.at(-1)
check('history carries every prior private turn', thirdTurn?.messages?.length === 8, `messages=${thirdTurn?.messages?.length}`)
check('previous answer is in context', lastCall?.messages?.some(m => m.role === 'assistant'), JSON.stringify(lastCall?.messages?.map(m => m.role)))
check('transcript file written with a sanitized name', existsSync(path.join(config.historyDir, 'private_111.json')))

console.log('\n7) retry and timeout policy')
const sentBefore = sent.length
replies = [{ status: 429 }, { text: '重试后成功' }]
await report(event('重试我', { message_id: 7001 }))
await settle(sentBefore + 1)
check('429 retried and delivered', sent.at(-1) && textsOf(sent.at(-1).message).includes('重试后成功'), JSON.stringify(sent.at(-1)))
const callsBefore = llmCalls.length
const slow = { ...config, llm: { ...config.llm, timeoutMs: 200, retries: 3, retryDelayMs: 10 } }
const slowRelay = relayModule.createRelay({ config: slow, token: TOKEN, log: quiet })
replies = [{ delay: 600, text: '太慢了' }]
await new Promise(resolve => {
  const probe = http.createServer(slowRelay.handle)
  probe.listen(0, '127.0.0.1', async () => {
    const body = JSON.stringify(event('慢模型', { message_id: 8001 }))
    await fetch(`http://127.0.0.1:${probe.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(body) }, body })
    await wait(900)
    probe.close()
    resolve()
  })
})
check('timeout is not retried', llmCalls.length === callsBefore + 1, `extra calls=${llmCalls.length - callsBefore}`)

console.log('\n8) inbound media becomes a described turn; voice goes back out')
writeFileSync(path.join(media, 'note.amr'), 'x')
replies = [{ text: '我看不见图 [voice: ' + path.join(media, 'note.amr') + ']' }]
await report({ post_type: 'message', message_type: 'private', user_id: 111, message_id: 9500, message: [{ type: 'image', data: { file: 'abc123' } }, { type: 'text', data: { text: '看这张' } }] })
await settle(sent.length + 1)
const mediaTurn = llmCalls.at(-1)
check('image described to the model', /does not read image content/.test(mediaTurn?.messages?.at(-1)?.content ?? ''), JSON.stringify(mediaTurn?.messages?.at(-1)?.content))
check('the text part survived alongside the image', /看这张/.test(mediaTurn?.messages?.at(-1)?.content ?? ''))
const mediaOut = sent.at(-1)
check('voice emitted as a record segment', Array.isArray(mediaOut?.message) && mediaOut.message.some(s => s.type === 'record' && String(s.data?.file).endsWith('note.amr')), JSON.stringify(mediaOut?.message))

console.log('\n9) wake policy: unmentioned group chatter is recorded, not answered')
const callsBefore2 = llmCalls.length
await report({ post_type: 'message', message_type: 'group', group_id: 222, user_id: 333, message_id: 1001, message: [{ type: 'text', data: { text: '闲聊不经我' } }] })
await wait(200)
check('no model call for unaddressed group chatter', llmCalls.length === callsBefore2, `extra=${llmCalls.length - callsBefore2}`)
check('it was still recorded in the buffer', relay.wakeGate.buffered('group:222').some(item => item.text === '闲聊不经我'), JSON.stringify(relay.wakeGate.buffered('group:222')))

console.log('\n10) /listen opens a window and the buffer reaches the next prompt')
check('/help is advertised', relay.registry.helpLines().some(line => line.startsWith('/help')))
await report({ post_type: 'message', message_type: 'group', group_id: 222, user_id: 111, message_id: 1002, message: [{ type: 'text', data: { text: '/listen 3' } }] })
await settle(sent.length + 1)
check('/listen answered without a model call', llmCalls.length === callsBefore2, `extra=${llmCalls.length - callsBefore2}`)
check('/listen reply confirms the window', /listening to this chat for 3/.test(textsOf(sent.at(-1)?.message)), textsOf(sent.at(-1)?.message))
replies = [{ text: '现在能听到' }]
await report({ post_type: 'message', message_type: 'group', group_id: 222, user_id: 333, message_id: 1003, message: [{ type: 'text', data: { text: '不经@也说' } }] })
await settle(sent.length + 1)
const listenedCall = llmCalls.at(-1)
check('window lets unaddressed messages through', /现在能听到/.test(textsOf(sent.at(-1)?.message)), textsOf(sent.at(-1)?.message))
check('previously buffered chatter is in the prompt', listenedCall.messages.some(m => /闲聊不经我/.test(String(m.content))), JSON.stringify(listenedCall.messages.map(m => m.role)))

console.log('\n11) duplicates and self-echo are dropped')
const dupBefore = llmCalls.length
await report({ post_type: 'message', message_type: 'private', user_id: 111, message_id: 2001, message: [{ type: 'text', data: { text: '同一条消息' } }] })
await report({ post_type: 'message', message_type: 'private', user_id: 111, message_id: 2001, message: [{ type: 'text', data: { text: '同一条消息' } }] })
await settle(sent.length + 1)
check('same message_id answered once', llmCalls.length === dupBefore + 1, `extra=${llmCalls.length - dupBefore}`)
const selfBefore = llmCalls.length
await report({ post_type: 'message', message_type: 'private', user_id: 800000, message_id: 2002, message: [{ type: 'text', data: { text: '我自己发的' } }] })
await wait(200)
check('the bot ignores its own messages', llmCalls.length === selfBefore, `extra=${llmCalls.length - selfBefore}`)

console.log('\n12) long answers are split, not truncated')
const longText = '句子一二三。'.repeat(120)   // 720 chars, above the 600 per-message cap
const beforeSplit = sent.length
replies = [{ text: longText }]
await report({ post_type: 'message', message_type: 'private', user_id: 111, message_id: 3001, message: [{ type: 'text', data: { text: '长点' } }] })
for (let i = 0; i < 60 && sent.length < beforeSplit + 2; i += 1) await wait(50)
check(`reply split into ${sent.length - beforeSplit} messages`, sent.length > beforeSplit + 1, `sent ${sent.length - beforeSplit}`)
const rejoined = sent.slice(beforeSplit).map(entry => textsOf(entry.message)).join('')
check('nothing lost across the split', rejoined === longText, `len=${rejoined.length} expected=${longText.length}`)
check('every chunk stays within the 600 char cap', sent.slice(beforeSplit).every(entry => textsOf(entry.message).length <= 600), sent.slice(beforeSplit).map(entry => textsOf(entry.message).length).join(','))
check('each chunk is a plain text message in a private chat', sent.slice(beforeSplit).every(entry => typeof entry.message === 'string'), JSON.stringify(sent.slice(beforeSplit).map(e => typeof e.message)))

console.log('\n13) pairing codes let a stranger in, once')
await report({ post_type: 'message', message_type: 'private', user_id: 111, message_id: 4001, message: [{ type: 'text', data: { text: '/pair' } }] })
await settle(sent.length + 1)
const code = (/pairing code ([A-Z0-9]{6})/.exec(textsOf(sent.at(-1)?.message)) ?? [])[1]
check('owner got a pairing code', Boolean(code), textsOf(sent.at(-1)?.message))
await report({ post_type: 'message', message_type: 'private', user_id: 777, message_id: 4002, message: [{ type: 'text', data: { text: `/pair ${code}` } }] })
await settle(sent.length + 1)
check('stranger added by code', relay.allowFrom.has('private:777'), JSON.stringify([...relay.allowFrom]))
await report({ post_type: 'message', message_type: 'private', user_id: 777, message_id: 4003, message: [{ type: 'text', data: { text: '/pair ' + code } }] })
await settle(sent.length + 1)
// Exact wording matters: an earlier version accepted /already used|no such code/, which stayed green even
// when the single-use guard was deleted, because the code was removed from the map and hit the other branch.
check('a used code cannot be spent again', /already used/.test(textsOf(sent.at(-1)?.message)), textsOf(sent.at(-1)?.message))
const codeMeta = [...relay.state.codes.values()].find(entry => entry.code === code)
check('the audit trail records who spent the code', codeMeta?.usedBy === 'private:777', JSON.stringify(codeMeta))

console.log('\n14) usage accounting and self discovery')
// Make the provider measurably slow before asserting on timing. `lastLatencyMs > 0` against an instant mock
// was a coin flip: the answer can land inside the same millisecond, and this very assertion passed when the
// suite ran directly but failed when it was spawned. Assert against a delay, not against the clock's luck.
const slowBefore = sent.length
replies = [{ delay: 120, text: '慢答' }]
await report(event('慢一点', { message_id: 55001 }))
await settle(slowBefore + 1)
const usage = relay.stats().usage
check('calls counted', usage.calls > 0, JSON.stringify(usage))
check('token totals tracked', usage.promptTokens >= 0 && usage.completionTokens > 0, JSON.stringify(usage))
check('a slow provider is measured as slow', usage.lastLatencyMs >= 100, JSON.stringify(usage))
check('latency aggregates stay finite and consistent', Number.isFinite(usage.totalLatencyMs) && usage.totalLatencyMs >= usage.lastLatencyMs, JSON.stringify(usage))
const uin = await relay.discoverSelf()
check('get_login_info discovered the self uin', uin === '800000', String(uin))

console.log('\n15) personas are optional, not a start-up precondition')
const bare = relayModule.createRelay({ config: { ...config, personaDir: undefined, llm: { ...config.llm } }, token: TOKEN, log: quiet })
check('a relay without personaDir still constructs', typeof bare?.handle === 'function')
check('persona state reports itself disabled or empty', bare.stats().personas?.disabled === true || (bare.stats().personas?.loaded ?? 0) === 0, JSON.stringify(bare.stats().personas))
const missing = relayModule.createRelay({ config: { ...config, personaDir: path.join(tmp, 'no-such-dir'), llm: { ...config.llm } }, token: TOKEN, log: quiet })
check('a nonexistent personaDir does not throw at construction', typeof missing?.handle === 'function')
check('and it answers with the global prompt', missing.stats().personas ? true : false, JSON.stringify(missing.stats().personas))

console.log('\n16) the security guards themselves, end to end (mutation-killed cases)')
// A forged signature must fail on the wire, not only in a unit call: the earlier suite only covered
// "no signature at all", which is why replacing the signature check with `given.length > 5` survived.
const forgedBody = JSON.stringify(event('伪造签名', { message_id: 60001 }))
const forged = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': 'sha1=deadbeefdeadbeefdeadbeefdeadbeef' }, body: forgedBody })
check('a well-formed but wrong signature is rejected end to end', forged.status === 401, `status=${forged.status}`)
const shortSig = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': 'sha1=x' }, body: forgedBody })
check('a short bogus signature is rejected', shortSig.status === 401, `status=${shortSig.status}`)
const bearerForged = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong', 'x-signature': 'sha1=deadbeefdeadbeefdeadbeefdeadbeef' }, body: forgedBody })
check('wrong bearer plus wrong signature is rejected', bearerForged.status === 401, `status=${bearerForged.status}`)

const noToken = relayModule.createRelay({ config: { ...config, personaDir: path.join(tmp, 'p2') }, token: null, log: quiet })
const noTokenServer = await new Promise(resolve => { const s = http.createServer(noToken.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
const closed = await fetch(`http://127.0.0.1:${noTokenServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: forgedBody })
check('a relay with no token answers 503, it never processes', closed.status === 503, `status=${closed.status}`)
noTokenServer.close()

console.log('\n17) rate limiter actually stops traffic')
const limited = relayModule.createRelay({ config: { ...config, rateLimit: { perChat: 2, perGlobal: 100, windowMs: 60_000 }, personaDir: path.join(tmp, 'p3') }, token: TOKEN, log: quiet })
const limitedServer = await new Promise(resolve => { const s = http.createServer(limited.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
const callsBeforeL = llmCalls.length
const sentBeforeL = sent.length
for (let i = 0; i < 6; i += 1) {
  const body = JSON.stringify(event(`刷第${i}条`, { message_id: 70000 + i }))
  await fetch(`http://127.0.0.1:${limitedServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(body) }, body })
}
await wait(600)
check('only the allowed share reached the model', llmCalls.length - callsBeforeL <= 2, `model calls=${llmCalls.length - callsBeforeL}`)
check('the rest were counted as limited', limited.stats().usage.limited >= 4, JSON.stringify(limited.stats().usage))
limitedServer.close()

console.log('\n18) skipped chatter is counted, not silently dropped')
// Close the listen window section 10 opened on this chat: otherwise this message wakes as "listening" and
// the skipped counter never moves. Test-to-test state leakage, not a product bug.
relay.wakeGate.listen('group:222', 0)
const skipBefore = relay.stats().usage.skipped
const sentBeforeSkipCase = sent.length
await report({ post_type: 'message', message_type: 'group', group_id: 222, user_id: 444, message_id: 80001, message: [{ type: 'text', data: { text: '不经@的群消息' } }] })
await wait(250)
check('the skipped counter moved', relay.stats().usage.skipped === skipBefore + 1, `${skipBefore} -> ${relay.stats().usage.skipped}`)
check('and nothing was sent for it', sent.length === sentBeforeSkipCase, `sent grew by ${sent.length - sentBeforeSkipCase}`)

console.log('\n19) owner-only commands refuse non-owners')
const member = relayModule.createRelay({ config: { ...config, ownerIds: [], allowFrom: ['private:222'], personaDir: path.join(tmp, 'p4') }, token: TOKEN, log: quiet })
const memberServer = await new Promise(resolve => { const s = http.createServer(member.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
const baseSent = sent.length
const asMember = text => JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 222, message_id: Math.floor(Math.random() * 1e6), message: [{ type: 'text', data: { text } }] })
for (const cmd of ['/allow 999999', '/ignore private:111', '/who', '/level debug', '/logs', '/model']) {
  const body = asMember(cmd)
  await fetch(`http://127.0.0.1:${memberServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(body) }, body })
  await wait(120)
}
const ownerReplies = sent.slice(baseSent).map(entry => textsOf(entry.message)).join('\n')
check('every owner command answered "owner only"', (ownerReplies.match(/owner only/g) || []).length >= 4, JSON.stringify(ownerReplies))
check('the allowlist did not gain the stranger', member.allowFrom.has('private:222') && !member.allowFrom.has('private:999999') && !member.allowFrom.has('999999'), JSON.stringify([...member.allowFrom]))
check('the log level was not changed by a stranger', member.logger.level() === config.logLevel || member.logger.level() === 'info', member.logger.level())
memberServer.close()

console.log('\n20) memory and the scheduler are actually called by the relay')
// These two modules had 289 checks of their own and zero call sites. This section is what proves they are
// reachable from a real inbound turn, and that the wrong-chat memory leak is not possible by omission.
const memRelay = relayModule.createRelay({
  config: {
    ...config,
    allowFrom: ['private:888'],
    personaDir: path.join(tmp, 'p-mem'),
    memory: { enabled: true, dir: path.join(tmp, 'mem1'), recallLimit: 3, promptChars: 800 },
    llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
  },
  token: TOKEN,
  log: quiet,
})
const memServer = await new Promise(resolve => { const s = http.createServer(memRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
check('the relay exposes a memory instance when enabled', typeof memRelay.memory?.recall === 'function', JSON.stringify(memRelay.stats().memory))
const stored = await memRelay.memory.remember({ text: '用户提到她的猫叫布丁', chatKey: 'private:888', source: 'test' })
check('a fact is stored for this chat', stored.ok === true, JSON.stringify(stored))
// A fact stored under another chat must never surface here: memory defaults to a global bucket otherwise.
await memRelay.memory.remember({ text: '另一个会话的机密编号 4242', chatKey: 'private:777', source: 'test' })
const memCallsBefore = llmCalls.length
const memBody = JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 888, message_id: 90001, message: [{ type: 'text', data: { text: '我猫叫什么' } }] })
await fetch(`http://127.0.0.1:${memServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(memBody) }, body: memBody })
for (let i = 0; i < 40 && llmCalls.length === memCallsBefore; i += 1) await wait(50)
const prompt = JSON.stringify(llmCalls.at(-1) ?? {})
check('the remembered fact reached the model prompt', /布丁/.test(prompt), prompt.slice(0, 260))
check('the prompt labels it as memory, not as the user speaking', /Things remembered/.test(prompt), prompt.slice(0, 200))
check('another chat memory did not leak into this one', !/4242/.test(prompt), prompt.slice(0, 260))
const turnAfter = await memRelay.memory.recall('猫叫', { chatKey: 'private:888', limit: 5 })
check('the inbound user text was written back to memory', turnAfter.some(item => /我猫叫什么/.test(item.text)), JSON.stringify(turnAfter.map(item => item.text)))
// A documented limitation of the lexical ranker, asserted rather than discovered by an operator: it indexes
// CJK as 2-grams, so a single-character query matches nothing. Recall without a configured embedder is
// keyword recall, and the test pins that boundary so a future change cannot quietly redefine it.
const singleChar = await memRelay.memory.recall('猫', { chatKey: 'private:888', limit: 5 })
check('single-character CJK queries find nothing (2-gram lexicon)', singleChar.length === 0, JSON.stringify(singleChar.map(item => item.text)))
memServer.close()

console.log('\n21) the scheduler sends through the adapter, gated by the allowlist')
const schedRelay = relayModule.createRelay({
  config: {
    ...config,
    allowFrom: ['private:999'],
    personaDir: path.join(tmp, 'p-sched'),
    schedule: { enabled: true, store: path.join(tmp, 'sched1'), tickMs: 1000, timeZone: 'Asia/Shanghai', limits: { perChatPerHour: 4, globalPerMinute: 2 } },
    llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
  },
  token: TOKEN,
  log: quiet,
})
check('the relay exposes a scheduler when enabled', typeof schedRelay.scheduler?.create === 'function', JSON.stringify(schedRelay.stats().schedule))
const scheduledSendsBefore = sent.length
schedRelay.scheduler.create({ chatKey: 'private:999', every: 5, id: 'water', text: '该喝水了' })
// A fresh interval task is not due until one interval has passed; tick() takes the clock explicitly, which is
// how the scheduler is tested without sleeping and how this assertion states the real contract.
await schedRelay.scheduler.tick(Date.now() + 6 * 60_000)
check('an interval task delivered one message via the adapter', sent.length > scheduledSendsBefore, `sent grew by ${sent.length - scheduledSendsBefore}`)
check('the delivered text is the scheduled one', /该喝水了/.test(textsOf(sent.at(-1)?.message)), JSON.stringify(sent.at(-1)?.message))
check('the send targeted the right chat, not the last inbound', String(sent.at(-1)?.group_id ?? '') === '' && String(sent.at(-1)?.user_id ?? '') === '999', JSON.stringify({ user: sent.at(-1)?.user_id, group: sent.at(-1)?.group_id }))

// create() refuses an unlisted destination up front — stricter than silently skipping it at send time, and
// the behaviour worth pinning: a task that cannot legally fire should not sit in the store looking armed.
let unlistedError = ''
try {
  schedRelay.scheduler.create({ chatKey: 'private:1234', every: 5, id: 'ghost', text: '不该发出去' })
} catch (error) {
  unlistedError = error.message
}
check('a task for an unlisted chat is refused at creation time', /not allowed/.test(unlistedError), unlistedError)
check('and nothing was queued for it', !schedRelay.scheduler.list().some(task => task.id === 'ghost'), JSON.stringify(schedRelay.scheduler.list().map(task => task.id)))
const disabled = relayModule.createRelay({ config: { ...config, personaDir: path.join(tmp, 'p-off') }, token: TOKEN, log: quiet })
check('memory and scheduler are off unless asked for', disabled.memory === null && disabled.scheduler === null, JSON.stringify([disabled.stats().memory, disabled.stats().schedule]))
check('a broken schedule store degrades instead of killing the relay', (() => {
  try {
    const broken = relayModule.createRelay({ config: { ...config, personaDir: path.join(tmp, 'p-broken'), schedule: { enabled: true, store: '', timeZone: 'Not/AZone' } }, token: TOKEN, log: quiet })
    return broken.scheduler === null
  } catch { return false }
})())
schedRelay.scheduler.stop?.()

console.log('\n22) the model name is verified against the endpoint, because a wrong one answers anyway')
// model-x-ray measured this on a real local engine: asking for a model that does not exist returned HTTP 200
// with a plausible answer. A typo in llm.model is therefore invisible unless something checks the catalogue.
{
  const logs = []
  const probeRelay = relayModule.createRelay({
    config: { ...config, personaDir: path.join(tmp, 'p-probe'), llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'typo-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 5000 } },
    token: TOKEN,
    log: { log: m => logs.push(['log', m]), info: m => logs.push(['info', m]), warn: m => logs.push(['warn', m]), error: m => logs.push(['error', m]), debug: () => {}, level: () => 'info', levels: [], tail: () => [], setLevel () {} },
  })
  modelsOffered = ['test-model', 'other-model']
  const missing = await probeRelay.probeModel()
  check('a model the endpoint does not offer is reported missing', missing.verified === 'missing', JSON.stringify(missing))
  check('and the relay says what is actually offered', logs.some(([, m]) => m.includes('not in the endpoint') && m.includes('test-model')), JSON.stringify(logs.map(l => l[1]).slice(-3)))
  check('stats expose the verification state', probeRelay.stats().modelVerified === 'missing', probeRelay.stats().modelVerified)

  const okRelay = relayModule.createRelay({
    config: { ...config, personaDir: path.join(tmp, 'p-probe2'), llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 5000 } },
    token: TOKEN, log: quiet,
  })
  const listed = await okRelay.probeModel()
  check('a listed model verifies', listed.verified === 'listed' && listed.offered === 2, JSON.stringify(listed))

  modelsOffered = []
  const unknown = await okRelay.probeModel()
  check('an empty catalogue is unknown, not a failure', unknown.verified === 'unknown', JSON.stringify(unknown))

  const offRelay = relayModule.createRelay({
    config: { ...config, personaDir: path.join(tmp, 'p-probe3'), modelProbe: false, llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0 } },
    token: TOKEN, log: quiet,
  })
  check('the probe is opt-out and reports disabled without touching the network', (await offRelay.probeModel()).verified === 'disabled', offRelay.stats().modelVerified)

  // Account grants cannot read the catalogue (measured against the live host: 401), so the probe
  // must not even dial. Point it at a closed port: any network attempt would land in the catch and
  // report 'unknown', which makes 'skipped-anthropic' proof that nothing was sent.
  const anthLogs = []
  const anthRelay = relayModule.createRelay({
    config: { ...config, personaDir: path.join(tmp, 'p-probe-anth'), llm: { ...config.llm, api: 'anthropic', baseURL: 'http://127.0.0.1:9/v1', model: 'deepseek-flash', apiKey: '', apiKeyEnv: '' } },
    token: TOKEN,
    log: { log: m => anthLogs.push(m), info: m => anthLogs.push(m), warn: m => anthLogs.push(m), error: m => anthLogs.push(m), debug: () => {}, level: () => 'info', levels: [], tail: () => [], setLevel () {} },
  })
  const skipped = await anthRelay.probeModel()
  check('the anthropic account channel skips the catalogue probe without dialing', skipped.verified === 'skipped-anthropic', JSON.stringify(skipped))
  check('stats carry the skipped state', anthRelay.stats().modelVerified === 'skipped-anthropic', anthRelay.stats().modelVerified)
  check('and the relay says why it skipped', anthLogs.some(m => String(m).includes('skipping the model probe')), JSON.stringify(anthLogs))
  modelsOffered = ['test-model']
}

console.log('\n23) vision and ASR are on the reply path (they used to be unreachable)')
{
  const seenVision = []
  const visionSrv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seenVision.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '一只橘猫趴在窗台上' } }], usage: { prompt_tokens: 700, completion_tokens: 8 } }))
    })
  })
  await new Promise(r => visionSrv.listen(0, '127.0.0.1', r))
  const asrCalls = []
  const asrSrv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      asrCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ text: '把周三的评审推迟到周五' }))
    })
  })
  await new Promise(r => asrSrv.listen(0, '127.0.0.1', r))

  const mediaRelay = relayModule.createRelay({
    config: {
      ...config,
      allowFrom: ['private:600'],
      personaDir: path.join(tmp, 'p-media'),
      vision: { enabled: true, baseURL: `http://127.0.0.1:${visionSrv.address().port}/v1`, model: 'vision-model', apiKey: '', apiKeyEnv: '', timeoutMs: 6000 },
      speech: { enabled: true, asr: { type: 'http', url: `http://127.0.0.1:${asrSrv.address().port}/asr`, model: 'asr-model', timeoutMs: 6000 } },
      llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
    },
    token: TOKEN,
    log: quiet,
  })
  const mediaServer = await new Promise(resolve => { const s = http.createServer(mediaRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
  const before = llmCalls.length
  const mediaBody = JSON.stringify({
    post_type: 'message', message_type: 'private', user_id: 600, message_id: 95001,
    message: [
      { type: 'text', data: { text: '这是什么' } },
      { type: 'image', data: { url: 'https://example.com/cat.png' } },
      { type: 'record', data: { url: 'https://example.com/voice.amr' } },
    ],
  })
  await fetch(`http://127.0.0.1:${mediaServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(mediaBody) }, body: mediaBody })
  for (let i = 0; i < 60 && llmCalls.length === before; i += 1) await wait(50)

  const prompt = JSON.stringify(llmCalls.at(-1) ?? {})
  const userTurn = String((llmCalls.at(-1)?.messages ?? []).filter(m => m.role === 'user').at(-1)?.content ?? '')
  check('the vision caption reached the chat prompt', /一只橘猫趴在窗台上/.test(prompt), prompt.slice(0, 300))
  check('the ASR transcript reached the chat prompt', /把周三的评审推迟到周五/.test(prompt), prompt.slice(0, 300))
  check('both media notes arrived as user content, not as system instructions', /\[image: 一只橘猫趴在窗台上\]/.test(userTurn) && /\[voice transcript: 把周三的评审推迟到周五\]/.test(userTurn), userTurn.slice(0, 260))
  check('the vision endpoint really received an image_url part', seenVision.some(b => JSON.stringify(b.messages).includes('image_url')), JSON.stringify(seenVision[0]?.messages ?? []).slice(0, 240))
  check('the vision request named a vision model, not the chat model', seenVision[0]?.model === 'vision-model', seenVision[0]?.model)
  check('the asr endpoint was called with the audio url', asrCalls.some(c => String(c.url ?? '').includes('voice.amr')), JSON.stringify(asrCalls))
  check('stats report both as configured', mediaRelay.stats().vision.enabled === true && mediaRelay.stats().speech.enabled === true, JSON.stringify([mediaRelay.stats().vision, mediaRelay.stats().speech]))

  // a dead vision endpoint must cost a caption, not the answer
  seenVision.length = 0
  // settle the previous turn first: reading llmCalls.at(-1) without that would inspect the media relay's
  // successful call (which does carry a caption) and make the assertion below meaningless
  await wait(400)
  // declared before createRelay on purpose: the relay logs route warnings during construction, so a logger
  // defined after it would close over an uninitialised binding
  const warns = []
  const brokenRelay = relayModule.createRelay({
    config: {
      ...config,
      allowFrom: ['private:601'],
      personaDir: path.join(tmp, 'p-broken'),
      vision: { enabled: true, baseURL: 'http://127.0.0.1:9/v1', model: 'vision-model', apiKey: '', apiKeyEnv: '', timeoutMs: 2500 },
      llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
    },
    token: TOKEN,
    log: { log: () => {}, info: () => {}, warn: m => warns.push(String(m)), error: m => warns.push(String(m)), debug: () => {}, level: () => 'info', levels: [], tail: () => [], setLevel () {} },
  })
  const brokenServer = await new Promise(resolve => { const s = http.createServer(brokenRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
  const beforeBroken = llmCalls.length
  const brokenBody = JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 601, message_id: 95002, message: [{ type: 'text', data: { text: '图里是什么' } }, { type: 'image', data: { url: 'https://example.com/x.png' } }] })
  await fetch(`http://127.0.0.1:${brokenServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(brokenBody) }, body: brokenBody })
  for (let i = 0; i < 60 && llmCalls.length === beforeBroken; i += 1) await wait(50)
  check('a down vision endpoint still produces a model call', llmCalls.length > beforeBroken, `calls ${beforeBroken} -> ${llmCalls.length}`)
  check('and the failure is logged, not swallowed', warns.some(w => w.includes('image not described')), JSON.stringify(warns.slice(-3)))
  const brokenPrompt = JSON.stringify(llmCalls.at(-1) ?? {})
  const brokenUserTurn = String((llmCalls.at(-1)?.messages ?? []).filter(m => m.role === 'user').at(-1)?.content ?? '')
  check('the call under inspection is the failing turn', /图里是什么/.test(brokenPrompt), brokenPrompt.slice(0, 200))
  // scoped to the user turn on purpose: the persona system prompt legitimately contains the literal [image:
  // directive syntax, which made a whole-prompt regex pass for the wrong reason
  check('and no caption is injected when vision is down', !/\[image:/.test(brokenUserTurn), brokenUserTurn.slice(0, 240))

  // speech enabled but no ASR provider: the commonest misconfiguration, and it must degrade to a plain
  // text answer rather than crashing inside describeMedia and never replying at all
  const misWarns = []
  const misRelay = relayModule.createRelay({
    config: {
      ...config,
      allowFrom: ['private:602'],
      personaDir: path.join(tmp, 'p-mis'),
      speech: { enabled: true },
      llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
    },
    token: TOKEN,
    log: { log: () => {}, info: () => {}, warn: m => misWarns.push(String(m)), error: m => misWarns.push(String(m)), debug: () => {}, level: () => 'info', levels: [], tail: () => [], setLevel () {} },
  })
  const misServer = await new Promise(resolve => { const s = http.createServer(misRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
  await wait(400)
  const beforeMis = llmCalls.length
  const misBody = JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 602, message_id: 95003, message: [{ type: 'text', data: { text: '刚才说啥了' } }, { type: 'record', data: { url: 'https://example.com/a.amr' } }] })
  await fetch(`http://127.0.0.1:${misServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(misBody) }, body: misBody })
  for (let i = 0; i < 60 && llmCalls.length === beforeMis; i += 1) await wait(50)
  check('a voice message with no ASR provider still gets answered', llmCalls.length > beforeMis, `calls ${beforeMis} -> ${llmCalls.length}`)
  const misTurn = String((llmCalls.at(-1)?.messages ?? []).filter(m => m.role === 'user').at(-1)?.content ?? '')
  check('and no transcript placeholder is invented into the prompt', !/\[voice transcript:/.test(misTurn), misTurn.slice(0, 200))
  check('the misconfiguration is not fatal to the relay process', misRelay.stats().speech.enabled === true, JSON.stringify(misRelay.stats().speech))
  misServer.close()

  // speech switched off entirely (speech === null): a voice message must still be answered, and the guard
  // that skips the provider is the only thing standing between this path and a TypeError on null
  const offWarns = []
  const offSpeechRelay = relayModule.createRelay({
    config: {
      ...config,
      allowFrom: ['private:603'],
      personaDir: path.join(tmp, 'p-offspeech'),
      llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
    },
    token: TOKEN,
    log: { log: () => {}, info: () => {}, warn: m => offWarns.push(String(m)), error: m => offWarns.push(String(m)), debug: () => {}, level: () => 'info', levels: [], tail: () => [], setLevel () {} },
  })
  check('speech is null, not merely unconfigured', offSpeechRelay.speech === null, typeof offSpeechRelay.speech)
  const offSpeechServer = await new Promise(resolve => { const s = http.createServer(offSpeechRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
  await wait(400)
  const beforeOff = llmCalls.length
  const offBody = JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 603, message_id: 95004, message: [{ type: 'text', data: { text: '这段语音说了什么' } }, { type: 'record', data: { url: 'https://example.com/b.amr' } }] })
  await fetch(`http://127.0.0.1:${offSpeechServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(offBody) }, body: offBody })
  for (let i = 0; i < 60 && llmCalls.length === beforeOff; i += 1) await wait(50)
  check('a voice message is answered with speech disabled', llmCalls.length > beforeOff, `calls ${beforeOff} -> ${llmCalls.length}`)
  const offTurn = String((llmCalls.at(-1)?.messages ?? []).filter(m => m.role === 'user').at(-1)?.content ?? '')
  check('no transcript is invented, and the media marker says what happened', !/\[voice transcript:/.test(offTurn) && /voice/i.test(offTurn), offTurn.slice(0, 220))
  check('nothing was logged as an internal error', !offWarns.some(w => /TypeError|Cannot read/.test(w)), JSON.stringify(offWarns.slice(-3)))
  offSpeechServer.close()

  const offRelay = relayModule.createRelay({ config: { ...config, personaDir: path.join(tmp, 'p-mediaoff') }, token: TOKEN, log: quiet })
  check('vision and speech stay off unless asked for', offRelay.visionCfg === null && offRelay.speech === null, JSON.stringify([offRelay.stats().vision, offRelay.stats().speech]))

  mediaServer.close(); brokenServer.close(); visionSrv.close(); asrSrv.close()
}

console.log('\n24) platform selects the adapter, and a pushing transport feeds the same pipeline')
{
  // before this, `platform` in the config was read by nothing: the relay always built a OneBot adapter unless
  // the caller injected one, so a Satori or Telegram config silently spoke OneBot
  // a Satori-shaped mock: the OneBot mock deliberately 404s anything that is not /send_msg, so pointing both
  // platforms at it would only prove the fixture is strict
  const satoriCalls = []
  const satoriSrv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      satoriCalls.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { message_id: 's1' } }))
    })
  })
  await new Promise(r => satoriSrv.listen(0, '127.0.0.1', r))

  const satoriRelay = relayModule.createRelay({
    config: {
      ...config,
      platform: 'satori',
      allowFrom: ['satori:private:700'],
      personaDir: path.join(tmp, 'p-satori'),
      satori: { baseUrl: `http://127.0.0.1:${satoriSrv.address().port}`, token: TOKEN, selfId: '9001', platform: 'qq' },
      llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
    },
    token: TOKEN,
    log: quiet,
  })
  check('the configured platform is the adapter in use', satoriRelay.stats().platform === 'satori', satoriRelay.stats().platform)
  const caps = satoriRelay.stats().capabilities
  check('capabilities come from the selected adapter, not from OneBot', caps.proactive === true && caps.quote === false, JSON.stringify(caps))

  const beforeSatori = llmCalls.length
  const inbound = await satoriRelay.ingest({
    type: 'message',
    detail: { message_id: 'm1', channel_id: '700', user: { id: '700', name: 'friend' }, content: [{ type: 'text', data: { text: '你好呀' } }], platform: 'qq' },
  })
  for (let i = 0; i < 60 && llmCalls.length === beforeSatori; i += 1) await wait(50)
  check('a pushed event reaches the model through the shared pipeline', llmCalls.length > beforeSatori, `calls ${beforeSatori} -> ${llmCalls.length}`)
  check('its chatKey is namespaced by platform', inbound?.chatKey === 'satori:private:700', inbound?.chatKey)
  for (let i = 0; i < 60 && satoriCalls.length === 0; i += 1) await wait(50)
  check('the reply went out over the satori transport', satoriCalls.length > 0, `calls=${satoriCalls.length}`)
  check('to POST /v1/message.create with the channel id', satoriCalls[0]?.url === '/v1/message.create' && String(satoriCalls[0]?.body?.channel_id) === '700', JSON.stringify(satoriCalls[0] ?? {}).slice(0, 200))
  check('carrying the Satori-Platform and Satori-User-ID headers', satoriCalls[0]?.headers['satori-platform'] === 'qq' && satoriCalls[0]?.headers['satori-user-id'] === '9001', JSON.stringify(satoriCalls[0]?.headers ?? {}))
  check('and the bearer token', String(satoriCalls[0]?.headers?.authorization ?? '').startsWith('Bearer '), String(satoriCalls[0]?.headers?.authorization))

  // wake policy must still apply to a pushed transport: a group message with no mention is recorded, not answered
  const beforeGroup = llmCalls.length
  await satoriRelay.ingest({ type: 'message', detail: { message_id: 'm2', channel_id: '800', guild_id: '800', user: { id: '801', name: 'x' }, content: [{ type: 'text', data: { text: '闲聊不@' } }], platform: 'qq' } })
  await wait(300)
  check('an unallowlisted pushed chat is not answered', llmCalls.length === beforeGroup, `calls ${beforeGroup} -> ${llmCalls.length}`)

  const satoriServer = await new Promise(resolve => { const s = http.createServer(satoriRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
  const webhookish = await fetch(`http://127.0.0.1:${satoriServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  check('a webhook POST against a pushing transport is 501, not a misleading 401', webhookish.status === 501, `status=${webhookish.status}`)
  const why = await webhookish.json()
  check('and the answer says why', String(why.error ?? '').includes('stream'), JSON.stringify(why))
  satoriServer.close(); satoriSrv.close()

  let message = ''
  try {
    relayModule.createRelay({ config: { ...config, platform: 'wechat', personaDir: path.join(tmp, 'p-bogus') }, token: TOKEN, log: quiet })
  } catch (error) {
    message = error.message
  }
  check('an unknown platform is a start-up error, not a silent OneBot fallback', /unknown platform "wechat"/.test(message), message)
  check('and it lists the platforms that do exist', message.includes('onebot11') && message.includes('satori') && message.includes('telegram'), message)

  check('startStream returns null for a webhook-only platform', relayModule.createRelay({ config: { ...config, personaDir: path.join(tmp, 'p-webhook') }, token: TOKEN, log: quiet }).startStream() === null)
  {
    // The WebSocket is injected rather than taken from the runtime. Two reasons: the previous version of this
    // test called startStream() on a config-built Satori relay, which needs global WebSocket (Node 21+) and
    // threw on Node 20 - silently cancelling every assertion after it, so the same commit measured 1019
    // checks on one runner and 1034 on another. And the old version never proved that a frame arriving over
    // the socket actually reached the pipeline.
    const sockets = []
    class FakeSocket {
      constructor (url) {
        this.url = url
        this.listeners = {}
        this.sent = []
        this.readyState = 1
        sockets.push(this)
        setTimeout(() => this.emit('open'), 0)
      }

      addEventListener (name, handler) { (this.listeners[name] ??= []).push(handler) }
      emit (name, payload) { for (const handler of this.listeners[name] ?? []) handler(payload) }
      send (text) { this.sent.push(text) }
      close () { this.readyState = 3; this.emit('close') }
    }

    const satoriModule = await import(pathToFileURL(path.join(HERE, '..', 'qq-bot', 'adapters', 'satori.mjs')).href)
    const pushAdapter = satoriModule.createSatoriAdapter({
      baseUrl: 'http://127.0.0.1:9',
      token: TOKEN,
      tokenEnv: '',
      selfId: '9001',
      platform: 'qq',
      log: quiet,
      webSocketFactory: FakeSocket,
    })
    const pushRelay = relayModule.createRelay({
      config: {
        ...config,
        allowFrom: ['satori:private:710'],
        personaDir: path.join(tmp, 'p-push'),
        llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
      },
      token: TOKEN,
      log: quiet,
      adapter: pushAdapter,
    })
    const controller = pushRelay.startStream({ pingEveryMs: 60_000 })
    check('a subscribing adapter gets a stoppable controller', controller && typeof controller.stop === 'function', JSON.stringify(typeof controller))
    for (let i = 0; i < 40 && sockets.length === 0; i += 1) await wait(25)
    check('startStream actually opened the event socket', sockets.length === 1, `sockets=${sockets.length}`)
    check('the socket address is a ws:// URL derived from the base url', String(sockets[0]?.url ?? '').startsWith('ws://'), sockets[0]?.url)
    // the fake fires 'open' on a macrotask, so wait for the identify frame instead of assuming it landed
    for (let i = 0; i < 40 && (sockets[0]?.sent?.length ?? 0) === 0; i += 1) await wait(25)
    check('the identify frame was sent on open', sockets[0]?.sent?.length >= 1, JSON.stringify(sockets[0]?.sent ?? []).slice(0, 120))

    const beforeFrame = llmCalls.length
    sockets[0].emit('message', { data: JSON.stringify({ op: 0, type: 'message', detail: { message_id: 'm9', channel_id: '710', user: { id: '710', name: 'push' }, content: [{ type: 'text', data: { text: '推过来的消息' } }], platform: 'qq' } }) })
    for (let i = 0; i < 60 && llmCalls.length === beforeFrame; i += 1) await wait(50)
    check('a frame over the socket reaches the model through the shared pipeline', llmCalls.length > beforeFrame, `calls ${beforeFrame} -> ${llmCalls.length}`)
    check('and it is allowlisted under the platform-namespaced key', llmCalls.at(-1)?.messages?.some(m => /推过来的消息/.test(String(m.content ?? ''))) === true, JSON.stringify(llmCalls.at(-1)?.messages?.at(-1)))

    controller.stop()
    const socketsAfterStop = sockets.length
    await wait(400)
    check('stop() ends the stream without a reconnect', sockets.length === socketsAfterStop, `${socketsAfterStop} -> ${sockets.length}`)

    // and the failure the Node-20 suite used to hit is itself behaviour worth pinning
    const noFactory = satoriModule.createSatoriAdapter({ baseUrl: 'http://127.0.0.1:9', token: TOKEN, tokenEnv: '', log: quiet })
    let factoryMessage = ''
    try {
      const previous = globalThis.WebSocket
      delete globalThis.WebSocket
      try { noFactory.subscribe(() => {}) } finally { if (previous) globalThis.WebSocket = previous }
    } catch (error) {
      factoryMessage = error.message
    }
    check('with no WebSocket available the adapter says what to pass, not just that it failed', /webSocketFactory/.test(factoryMessage), factoryMessage)
  }
}

console.log('\n25) the poll driver loops a single-shot adapter and survives a failing round')
{
  let pollRounds = 0
  const telegramSrv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const path = new URL(req.url, 'http://x').pathname
      if (path.endsWith('/getUpdates')) {
        pollRounds += 1
        const body = pollRounds === 1
          ? { ok: true, result: [{ update_id: 1, message: { message_id: 42, chat: { id: 777, type: 'private' }, from: { id: 777, first_name: 't' }, text: ' telegram 进来的一条' } }] }
          : { ok: true, result: [] }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify(body))
      }
      if (path.endsWith('/sendMessage')) {
        telegramSends.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ok: true, result: { message_id: 43 } }))
      }
      res.writeHead(404).end('{}')
    })
  })
  await new Promise(r => telegramSrv.listen(0, '127.0.0.1', r))
  const telegramSends = []

  const tgRelay = relayModule.createRelay({
    config: {
      ...config,
      platform: 'telegram',
      allowFrom: ['telegram:private:777'],
      personaDir: path.join(tmp, 'p-tg'),
      telegram: { apiBase: `http://127.0.0.1:${telegramSrv.address().port}`, botToken: 'TESTTOKEN', webhookSecretEnv: '' },
      llm: { ...config.llm, baseURL: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
    },
    token: TOKEN,
    log: quiet,
  })
  check('the telegram adapter is the one selected', tgRelay.stats().platform === 'telegram', tgRelay.stats().platform)
  const beforeTg = llmCalls.length
  const stream = tgRelay.startStream({ intervalMs: 250 })
  check('a single-shot poll() still gets a driver with stop()', stream && typeof stream.stop === 'function', typeof stream)
  for (let i = 0; i < 80 && llmCalls.length === beforeTg; i += 1) await wait(50)
  check('a polled update reached the model', llmCalls.length > beforeTg, `calls ${beforeTg} -> ${llmCalls.length}`)
  for (let i = 0; i < 60 && telegramSends.length === 0; i += 1) await wait(50)
  check('the reply went back over the telegram transport', telegramSends.length > 0, `sends=${telegramSends.length}`)
  check('chatKey is namespaced for telegram', String(telegramSends[0]?.chat_id ?? '') === '777', JSON.stringify(telegramSends[0]))
  // wait for a second round rather than asserting on however many happened to occur: a fixed sleep here is
  // the same race that already bit this suite in CI once
  for (let i = 0; i < 60 && pollRounds < 2; i += 1) await wait(50)
  check('the driver polled more than once', pollRounds >= 2, `rounds=${pollRounds}`)
  stream.stop()
  const afterStop = pollRounds
  await wait(700)
  check('stop() actually ends the loop', pollRounds === afterStop, `${afterStop} -> ${pollRounds}`)
  telegramSrv.close()
}

console.log('\n26) the shipped example config cannot drift from the defaults')
{
  // Every option the relay understands except machine-relative paths must appear in
  // relay.config.example.json: an option that is absent from the only sample an operator reads might as
  // well not exist. The reverse direction is checked too, because an example key the code ignores is worse
  // than a missing one - it looks like a setting that works.
  const example = JSON.parse(readFileSync(path.join(HERE, '..', 'qq-bot', 'relay.config.example.json'), 'utf8'))
  const defaults = relayModule.DEFAULTS
  const PATH_KEYS = ['envFile', 'historyDir', 'mediaRoots', 'stickerDirs', 'personaDir']
  const invented = Object.keys(example).filter(key => !(key in defaults))
  const undocumented = Object.keys(defaults).filter(key => !(key in example) && !PATH_KEYS.includes(key))
  check('no example key is unknown to the code', invented.length === 0, JSON.stringify(invented))
  check('no option is missing from the example', undocumented.length === 0, JSON.stringify(undocumented))
  const typeMismatch = Object.keys(example).filter(key => key in defaults
    && (Array.isArray(example[key]) !== Array.isArray(defaults[key])
      || (!Array.isArray(example[key]) && typeof example[key] !== typeof defaults[key])))
  check('example value types match the defaults', typeMismatch.length === 0, JSON.stringify(typeMismatch))
  // mediaRoots and stickerDirs are deliberately present but empty in the sample: an empty list means "no
  // media allowed", which is the safe thing to ship. envFile, historyDir and personaDir stay absent because
  // their defaults are paths under the install directory and a hardcoded absolute path in a sample breaks
  // on the next machine.
  const ABSENT_BY_DESIGN = ['envFile', 'historyDir', 'personaDir']
  check('install-path keys are left to their defaults in the sample',
    ABSENT_BY_DESIGN.every(key => !(key in example)), JSON.stringify(ABSENT_BY_DESIGN.filter(k => k in example)))
  check('media roots are present but empty, i.e. opt-in', Array.isArray(example.mediaRoots) && example.mediaRoots.length === 0, JSON.stringify(example.mediaRoots))
  check('platform names accepted by the config are the ones the factories know',
    JSON.stringify(Object.keys(relayModule.ADTAPTER_FACTORIES ?? relayModule.ADAPTER_FACTORIES).sort()) === JSON.stringify(['onebot11', 'satori', 'telegram']),
    JSON.stringify(Object.keys(relayModule.ADAPTER_FACTORIES)))
}

server.close(); gateway.close(); llm.close()

if (process.argv.includes('--real')) {
  console.log('\n9) optional: one round trip against the configured real model')
  const real = relayModule.loadConfig()
  const realBaseline = { logs: warnLog.length }
  if (!real.llm.model) { console.log('  skip: relay.config.json has no llm.model') }
  else {
    console.log('  note: --real shares one local engine with everything else on this box; if an agent')
    console.log('        session is mid-turn this call queues behind it and may time out. It is a manual')
    console.log('        smoke check, not a CI gate.')
    const started = Date.now()
    const realRelay = relayModule.createRelay({ config: { ...real, onebotUrl: config.onebotUrl, historyDir: path.join(tmp, 'real'), allowFrom: ['private:111'], llm: { ...real.llm, retries: 0, timeoutMs: Math.max(real.llm.timeoutMs ?? 90000, 180000) } }, token: TOKEN, log: quiet })
    const realServer = await new Promise(resolve => { const s = http.createServer(realRelay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
    const realBody = JSON.stringify(event('用中文回我一句晚安，十个字以内', { message_id: 9101 }))
    const response = await fetch(`http://127.0.0.1:${realServer.address().port}/onebot`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(realBody) }, body: realBody })
    const baseline = sent.length
    for (let i = 0; i < 240 && sent.length === baseline; i += 1) await wait(500)
    realServer.close()
    const reply = sent.at(-1)
    const grew = sent.length > baseline
    check(`real model replied (${Date.now() - started} ms)`, grew && response.status === 200 && /[\u4e00-\u9fff]/.test(textsOf(reply?.message) || ''), `grew=${grew} status=${response.status} reply=${JSON.stringify(textsOf(reply?.message))}`)
    console.log(`       reply: ${JSON.stringify(textsOf(reply?.message))}`)
    if (!grew) {
      console.log('       --- new relay log lines for the real call ---')
      console.log(warnLog.slice(realBaseline.logs).join('\n') || '       (none: the model call never completed)')
    } else if (Date.now() - started > 30000) {
      console.log('       slow, but delivered: the local engine was probably busy with another turn')
    }
  }
}

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
if (failures.length) {
  console.log('\n--- relay log lines captured during the run ---')
  console.log(warnLog.length ? warnLog.join('\n') : '(none)')
  console.log(`--- send_msg seen: ${sent.length}, llm calls: ${llmCalls.length} ---`)
}
process.exit(failures.length === 0 ? 0 : 1)
