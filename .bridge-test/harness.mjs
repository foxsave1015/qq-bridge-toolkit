// End-to-end harness for the OneBot bridge: drives the shipped handler against a mock OneBot 11
// HTTP server. Runs on a byte-identical copy of the plugin (hash printed by setup); the two DSH
// imports are satisfied by contract stubs that this file writes itself, because plain Node cannot
// load app.asar and node_modules/ is gitignored.
//
//   node .bridge-test/harness.mjs
import http from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

// The plugin under test imports @deepseek-ai/dsh-brand and @deepseek-ai/dsh-llm. Neither is installable here:
// they live inside the app bundle (app.asar), which plain Node cannot load. So the harness provides minimal
// stubs that honour the documented contract, writes them itself, and does it before importing the plugin.
//
// Why this lives in the harness rather than in the CI workflow: on a clean clone `npm test` ran 961
// assertions and then died with ERR_MODULE_NOT_FOUND, because the stubs lived in .bridge-test/node_modules
// (gitignored) and only a bash heredoc in ci.yml created them. CI was green while the documented entry point
// was broken. A header comment claimed "the two DSH imports stubbed to their documented contract" in a file
// containing no stubs at all.
const STUBS = {
  '@deepseek-ai/dsh-brand': {
    code: 'export function brandString (value) { return value }\n',
    pkg: { name: '@local/dsh-brand', version: '0.0.0-stub', type: 'module', main: 'lib/index.js' },
  },
  '@deepseek-ai/dsh-llm': {
    code: [
      'let counter = 0',
      'export function createUserMessage (input) {',
      "  return { ...input, id: 'msg-' + (++counter), role: 'user' }",
      '}',
      'export function * expandAssistantStream (stream) {',
      '  for (const chunk of stream || []) yield { chunk }',
      '}',
      '',
    ].join('\n'),
    pkg: { name: '@local/dsh-llm', version: '0.0.0-stub', type: 'module', main: 'lib/index.js' },
  },
}

function ensureStubs () {
  const root = path.join(HERE, 'node_modules')
  const written = []
  for (const [name, stub] of Object.entries(STUBS)) {
    const dir = path.join(root, name)
    const file = path.join(dir, 'lib', 'index.js')
    if (existsSync(file)) continue
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, stub.code, 'utf8')
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(stub.pkg) + '\n', 'utf8')
    written.push(name)
  }
  if (written.length) console.log(`harness: wrote ${written.length} DSH contract stub(s): ${written.join(', ')}`)
  return written
}


const TOKEN = 'test-token'
process.env.ONEBOT_TOKEN = TOKEN

const received = []
const failures = []
const log = (...args) => console.log(...args)

function check (label, condition, detail = '') {
  if (condition) log(`  ok   ${label}`)
  else { failures.push(label); log(`  FAIL ${label} ${detail}`) }
}

/**
 * Wait for a condition instead of sleeping a fixed amount. A hard-coded delay here passed on a warm local
 * machine and failed in CI, where the first localhost connection to the mock gateway takes longer than the
 * sleep: the test was racing its own transport, not the bridge.
 */
async function until (predicate, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) return false
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  return true
}

// ---- mock OneBot 11 HTTP server ---------------------------------------------
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    if (req.url !== '/send_msg') { res.writeHead(404).end('{}'); return }
    const auth = req.headers.authorization || ''
    if (auth !== `Bearer ${TOKEN}`) { res.writeHead(401).end('{"message":"bad token"}'); return }
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
    received.push({ auth, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"status":"ok","data":{"message_id":9001}}')
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const onebotUrl = `http://127.0.0.1:${server.address().port}`

// ---- fake Cordis context ----------------------------------------------------
function makeCtx () {
  const routes = {}
  const listeners = []
  const agentsMap = new Map()
  const calls = { created: [], resumed: [], disposed: [], followups: [] }
  const logs = { warn: [], info: [], error: [] }
  const makeAgent = id => ({
    id,
    followup (message) { calls.followups.push({ to: id, message }) },
  })
  return {
    routes,
    calls,
    logs,
    agentsMap,
    listeners,
    logger: {
      warn: m => logs.warn.push(String(m)),
      info: m => logs.info.push(String(m)),
      error: m => logs.error.push(String(m)),
    },
    webServer: {
      register (route) { routes[route.path] = route; return () => delete routes[route.path] },
    },
    agents: {
      async create (options) {
        calls.created.push(options)
        const agent = makeAgent(String(options.sessionId))
        agentsMap.set(String(options.sessionId), agent)
        return { agent, dispose: async () => { calls.disposed.push(String(options.sessionId)) } }
      },
      async resume (options) {
        calls.resumed.push(options)
        const agent = makeAgent(String(options.sessionId))
        agentsMap.set(String(options.sessionId), agent)
        return { agent, dispose: async () => { calls.disposed.push(String(options.sessionId)) } }
      },
      get (id) { return agentsMap.get(String(id)) },
    },
    on (name, listener) { listeners.push({ name, listener }) },
    effect (fn) { return fn() },
  }
}

// ---- drive the route --------------------------------------------------------
async function post (ctx, { method = 'POST', auth = `Bearer ${TOKEN}`, body, raw, headers = {} }) {
  const route = ctx.routes['/onebot']
  const payload = raw !== undefined ? raw : JSON.stringify(body)
  const reqHeaders = { 'content-type': 'application/json', ...headers }
  if (auth) reqHeaders.authorization = auth
  const req = Object.assign(
    (async function * () { yield Buffer.from(payload) })(),
    { method, headers: reqHeaders },
  )
  const out = { status: 0, body: '' }
  const res = {
    writeHead (status) { out.status = status; return res },
    end (text) { out.body = text || ''; return res },
  }
  await route.handler(req, res)
  await new Promise(resolve => setImmediate(resolve))
  return out
}

const emit = (ctx, sessionId, event) => {
  for (const entry of ctx.listeners) entry.listener({ id: sessionId }, event)
}

const message = text => [{ type: 'text', text }]

const ctx = makeCtx()
const config = {
  onebotUrl,
  path: '/onebot',
  tokenEnv: 'ONEBOT_TOKEN',
  allowFrom: ['private:111', 'group:222'],
  workspacePath: path.join(HERE, 'ws'),
  agentPreset: 'standard',
  maxReplyChars: 1000,
}
ensureStubs()
{
  const brandFile = path.join(HERE, 'node_modules', '@deepseek-ai', 'dsh-brand', 'lib', 'index.js')
  const llmFile = path.join(HERE, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')
  check('the harness materialized its own DSH contract stubs', existsSync(brandFile) && existsSync(llmFile), 'stub files missing')
  const stub = await import(pathToFileURL(llmFile).href)
  const first = stub.createUserMessage({ content: 'a' })
  const second = stub.createUserMessage({ content: 'b' })
  check('the dsh-llm stub honours the documented contract (id and role)', Boolean(first.id) && first.role === 'user', JSON.stringify(first))
  check('the stub assigns a distinct id per message', first.id !== second.id, `${first.id} vs ${second.id}`)
  const brand = await import(pathToFileURL(brandFile).href)
  check('the dsh-brand stub passes its input through as documented', brand.brandString('x') === 'x', typeof brand.brandString)
}

const plugin = await import(pathToFileURL(path.join(HERE, 'index.js')).href)
plugin.apply(ctx, config)

log('\n1) transport guards')
check('route registered at /onebot', Boolean(ctx.routes['/onebot']))
check('GET rejected with 405', (await post(ctx, { method: 'GET', body: {} })).status === 405)
check('wrong bearer rejected with 401', (await post(ctx, { auth: 'Bearer nope', body: { post_type: 'message' } })).status === 401)
check('oversized body rejected with 400',
  (await post(ctx, { raw: 'x'.repeat(70 * 1024) })).status === 400)

const noToken = makeCtx()
plugin.apply(noToken, { ...config, tokenEnv: 'ONEBOT_TOKEN_ABSENT' })
check('missing token env answers 503', (await post(noToken, { body: { post_type: 'message' } })).status === 503)
check('startup warned about the missing token', noToken.logs.warn.some(line => line.includes('tokenEnv')))
check('empty allowFrom warns at startup',
  (() => { const bare = makeCtx(); plugin.apply(bare, { ...config, allowFrom: [] }); return bare.logs.warn.some(line => line.includes('allowFrom')) })())

log('\n2) allowlist is fail-closed')
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 999, message: message('陌生人') } })
check('unknown sender created no agent', ctx.calls.created.length === 0, JSON.stringify(ctx.calls.created))
check('unknown sender sent nothing', received.length === 0)
check('unknown sender logged as ignored', ctx.logs.info.some(line => line.includes('ignored')))

log('\n3) allowed private message creates one session and feeds it')
const first = await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('你好，帮我看下这个视频') } })
check('acknowledged with 200 {}', first.status === 200 && first.body === '{}')
check('exactly one agent created', ctx.calls.created.length === 1, `created=${ctx.calls.created.length}`)
const created = ctx.calls.created[0]
check('created with a caller-minted sessionId', typeof created.sessionId === 'string' && created.sessionId.length > 8)
check('meta.cwd is the configured workspace', created.meta?.cwd === config.workspacePath)
check('meta.agentPreset passed through', created.meta?.agentPreset === 'standard')
check('one followup delivered', ctx.calls.followups.length === 1)
const fed = ctx.calls.followups[0].message
check('fed a user-role message', fed.role === 'user' && fed.source.kind === 'user')
check('fed text carries the chat tag', fed.content[0].text.startsWith('[onebot private:111]'), fed.content[0].text)
check('segment array joined into text', fed.content[0].text.includes('你好，帮我看下这个视频'))

log('\n4) assistant settlement goes back out through send_msg')
const sessionId = String(created.sessionId)
emit(ctx, sessionId, { type: 'assistant/message', data: { stream: [{ type: 'text-delta', text: '这是回答' }, { type: 'text-delta', text: '第二段' }] } })
await until(() => received.length >= 1)
check('one outbound message', received.length === 1, JSON.stringify(received))
check('outbound carried the bearer token', received[0]?.auth === `Bearer ${TOKEN}`)
check('outbound text joined both deltas', received[0]?.body?.message === '这是回答第二段', received[0]?.body?.message)
check('private reply targets user_id as a number, no group_id',
  received[0]?.body?.user_id === 111 && received[0]?.body?.group_id === undefined, JSON.stringify(received[0]?.body))

log('\n5) busy path and turn/end')
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('第二条，会话应该复用') } })
check('same chat reuses the session (still one create)', ctx.calls.created.length === 1)
check('no resume on the warm path', ctx.calls.resumed.length === 0)
check('queue notice sent', received.some(entry => entry.body.message.includes('上一条还在处理')))
check('second message fed to the same session', ctx.calls.followups.length === 2 && ctx.calls.followups[1].to === sessionId)
emit(ctx, sessionId, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('第三条，已结束') } })
check('after turn/end still no new session', ctx.calls.created.length === 1)

log('\n6) group chats and truncation')
await post(ctx, { body: { post_type: 'message', message_type: 'group', group_id: 222, user_id: 111, message: message('群里问一句') } })
check('group sender created its own session', ctx.calls.created.length === 2)
const groupSession = String(ctx.calls.created[1].sessionId)
check('two chats mapped independently', groupSession !== sessionId)
const long = '长'.repeat(1200)
const beforeGroup = received.length
emit(ctx, groupSession, { type: 'assistant/message', data: { stream: [{ type: 'text-delta', text: long }] } })
await until(() => received.length > beforeGroup)
const groupReply = received[received.length - 1]
check('group reply carries group_id as a number and not user_id',
  groupReply?.body?.group_id === 222 && groupReply?.body?.user_id === undefined, JSON.stringify(groupReply?.body))
check('long reply truncated to maxReplyChars',
  groupReply?.body?.message?.length === 1000 && groupReply?.body?.message?.endsWith('…'),
  `len=${groupReply?.body?.message?.length}`)

log('\n7) non-message events and disposal')
await post(ctx, { body: { post_type: 'notice', group_id: 222 } })
check('notice event acknowledged without creating a session', ctx.calls.created.length === 2)
check('notice event added no followup', ctx.calls.followups.length === 4, `followups=${ctx.calls.followups.length}`)
const disposer = ctx.routes['/onebot'] && typeof ctx.routes['/onebot'] === 'object'
check('route object shape is a registered route', disposer === true)

log('\n8) webhook signature auth, the form LuckyLilliaBot / LLOneBot actually report in')
const sign = payload => `sha1=${createHmac('sha1', TOKEN).update(payload).digest('hex')}`
const webhookBody = JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 111, message: message('签名上报') })
const signed = await post(ctx, {
  auth: '', raw: webhookBody,
  headers: { 'x-signature': sign(webhookBody), 'x-self-id': '800001' },
})
check('signed webhook with no Authorization header accepted', signed.status === 200 && signed.body === '{}', `status=${signed.status}`)
check('signed webhook reached the session',
  ctx.calls.followups.some(entry => entry.message.content[0].text.includes('签名上报')))
check('forged signature rejected with 401',
  (await post(ctx, { auth: '', raw: webhookBody, headers: { 'x-signature': 'sha1=deadbeef' } })).status === 401)
const tampered = await post(ctx, { auth: '', raw: webhookBody, headers: { 'x-signature': sign('some other body') } })
check('signature over different bytes rejected with 401', tampered.status === 401, `status=${tampered.status}`)
check('request with neither header rejected with 401',
  (await post(ctx, { auth: '', raw: webhookBody, headers: {} })).status === 401)
check('bearer path still works after the change',
  (await post(ctx, { body: { post_type: 'notice', group_id: 222 } })).status === 200)

log('\n9) the standard OneBot 11 segment shape (data.text, not text)')
const stdBody = JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 111, message: [{ type: 'text', data: { text: '标准消息段' } }] })
const std = await post(ctx, { auth: '', raw: stdBody, headers: { 'x-signature': sign(stdBody), 'x-self-id': '800001' } })
check('standard segment accepted', std.status === 200, `status=${std.status}`)
check('standard data.text reached the session',
  ctx.calls.followups.some(entry => entry.message.content[0].text.includes('标准消息段')),
  ctx.calls.followups.map(entry => entry.message.content[0].text).join(' || '))
check('flat text-only segment still tolerated',
  ctx.calls.followups.some(entry => entry.message.content[0].text.includes('签名上报')))

// The P0 from docs/UPSTREAM.md §1: a turn that dies before emitting text used to be invisible
// from the chat side. The sibling project shipped an identical bridge with the same hole, and
// its 75-check verifier never caught it either because no test ever emitted an error turn.
// These checks exist so the fix cannot silently rot.
log('\n10) a turn that dies silently answers with one short sentence')
const errSession = String(created.sessionId)
// Earlier groups left this chat busy (the signed/webhook messages queued instead of dispatching).
// Close that turn first so the counts below only see what this group does.
emit(ctx, errSession, { type: 'turn/end', data: { turn: 8, reason: 'completed' } })
await until(() => false, 200)
const beforeError = received.length
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('这条会让回合失败') } })
emit(ctx, errSession, { type: 'turn/end', data: { turn: 9, reason: 'error' } })
await until(() => received.length > beforeError)
check('error turn produced exactly one outbound message', received.length === beforeError + 1, `delta=${received.length - beforeError}`)
const errorMsg = received[received.length - 1]?.body?.message || ''
check('silent error turn says it failed instead of nothing', errorMsg.includes('没跑成') && errorMsg.includes('error'), errorMsg)
check('error reply still targets the same private sender',
  received[received.length - 1]?.body?.user_id === 111, JSON.stringify(received[received.length - 1]?.body))

// A completed turn that legitimately produced no text must NOT trigger the sentence, or every
// quiet answer becomes a false alarm. until(() => false, ms) is the "wait and see nothing" idiom.
const beforeQuiet = received.length
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('这条正常结束但没文本') } })
emit(ctx, errSession, { type: 'turn/end', data: { turn: 10, reason: 'completed' } })
await until(() => false, 250)
check('completed turn without text stays silent', received.length === beforeQuiet, `delta=${received.length - beforeQuiet}`)

// answered must reset per turn: the second error turn should speak again, not be swallowed by
// a flag left true from the first one.
const beforeSecond = received.length
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('第二个错误回合') } })
emit(ctx, errSession, { type: 'turn/end', data: { turn: 11, reason: 'error' } })
await until(() => received.length > beforeSecond)
check('answered flag resets, second error turn still replies',
  received.length === beforeSecond + 1 && (received.at(-1)?.body?.message || '').includes('没跑成'),
  `delta=${received.length - beforeSecond}`)

// And when the agent does answer, turn/end must not tack the error sentence on afterwards.
const beforeGood = received.length
await post(ctx, { body: { post_type: 'message', message_type: 'private', user_id: 111, message: message('这条会正常回答') } })
emit(ctx, errSession, { type: 'assistant/message', data: { stream: [{ type: 'text-delta', text: '正常回答' }] } })
await until(() => received.length > beforeGood)
const afterAnswer = received.length
emit(ctx, errSession, { type: 'turn/end', data: { turn: 12, reason: 'completed' } })
await until(() => false, 250)
check('answered turn gets no extra error sentence', received.length === afterAnswer, `delta=${received.length - afterAnswer}`)

log('\n11) unset agentPreset warns at startup (UPSTREAM §4: empty slot falls through to standard)')
const barePreset = makeCtx()
plugin.apply(barePreset, { ...config, agentPreset: '' })
check('missing agentPreset warns at startup',
  barePreset.logs.warn.some(line => line.includes('agentPreset')), JSON.stringify(barePreset.logs.warn))
check('the warning names the danger, not just the field',
  barePreset.logs.warn.some(line => line.includes('standard')), JSON.stringify(barePreset.logs.warn))

server.close()
log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : failures.length + ' CHECK(S) FAILED'}`)
for (const failure of failures) log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
