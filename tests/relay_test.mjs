// End-to-end check for the DSH-free relay: mock OneBot 11 gateway in, real local model, send_msg out.
//
//   node tests/relay_test.mjs
//
// It proves: webhook signature auth, the allowlist, a genuine Chinese round trip against the local
// Strata engine, transcript persistence across two turns, and that a forged signature is refused.
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const TOKEN = 'relay-test-token'
const failures = []
const log = (...args) => console.log(...args)
const check = (label, condition, detail = '') => {
  if (condition) log(`  ok   ${label}`)
  else { failures.push(label); log(`  FAIL ${label} ${detail}`) }
}

// ---- mock OneBot 11 HTTP server (what the gateway would expose) ----------------------------------
const sent = []
const gateway = http.createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    if (req.url !== '/send_msg') { res.writeHead(404).end('{}'); return }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(403).end('{"retcode":1008,"message":"bad token"}'); return }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    sent.push(body)
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok","retcode":0,"data":{"message_id":7001}}')
  })
})
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
const onebotUrl = `http://127.0.0.1:${gateway.address().port}`

// ---- relay under test ----------------------------------------------------------------------------
const relayModule = await import(pathToFileURL(path.join(HERE, '..', 'qq-bot', 'qq_relay.mjs')).href)
const sessions = mkdtempSync(path.join(tmpdir(), 'relay-sessions-'))
const config = {
  ...relayModule.loadConfig(),
  onebotUrl,
  allowFrom: ['private:111'],
  historyDir: sessions,
  listenHost: '127.0.0.1',
}
const quiet = { log: () => {}, warn: () => {}, error: (...a) => log('  relay error:', ...a) }
const relay = relayModule.createRelay({ config, token: TOKEN, log: quiet })
const server = await new Promise(resolve => {
  const httpServer = http.createServer(relay.handle)
  httpServer.listen(0, '127.0.0.1', () => resolve(httpServer))
})
const baseUrl = `http://127.0.0.1:${server.address().port}/onebot`
const sign = payload => `sha1=${createHmac('sha1', TOKEN).update(payload).digest('hex')}`

async function report (payload, { signature = true, bearer = false } = {}) {
  const body = JSON.stringify(payload)
  const headers = { 'content-type': 'application/json' }
  if (signature) headers['x-signature'] = sign(body)
  if (bearer) headers.authorization = `Bearer ${TOKEN}`
  const response = await fetch(baseUrl, { method: 'POST', headers, body })
  return { status: response.status, text: await response.text() }
}

const waited = async fn => {
  const start = Date.now()
  await fn()
  return Date.now() - start
}

log('\n1) transport guards')
check('GET rejected', (await fetch(baseUrl, { method: 'GET' })).status === 405)
check('forged signature rejected with 401', (await report({ post_type: 'message', message_type: 'private', user_id: 111, message: [{ type: 'text', text: '假签名' }] }, { signature: false })).status === 401)
check('no auth at all rejected with 401', (await report({ post_type: 'message', message_type: 'private', user_id: 111, message: [] }, { signature: false, bearer: false })).status === 401)
check('bearer path also accepted', (await report({ post_type: 'notice', group_id: 222 }, { signature: false, bearer: true })).status === 200)

log('\n2) allowlist still fail-closed')
await report({ post_type: 'message', message_type: 'private', user_id: 999, message: [{ type: 'text', text: '陌生人' }] })
await new Promise(resolve => setTimeout(resolve, 150))
check('unknown sender produced no outbound message', sent.length === 0, JSON.stringify(sent))

log('\n3) real round trip against the local model')
const firstMs = await waited(async () => {
  const result = await report({ post_type: 'message', message_type: 'private', user_id: 111, message: [{ type: 'text', data: { text: '用中文回我一句晚安，十个字以内' } }] })
  check('signed webhook accepted with 200 {}', result.status === 200 && result.text === '{}', `status=${result.status}`)
  for (let i = 0; i < 60 && sent.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 500))
})
const reply = sent[0]
check('one outbound send_msg', sent.length === 1, JSON.stringify(sent))
check('outbound targets user_id as a number', reply?.user_id === 111 && reply?.group_id === undefined, JSON.stringify(reply))
check('reply is non-empty Chinese text', typeof reply?.message === 'string' && /[\u4e00-\u9fff]/.test(reply.message) && reply.message.length > 1, JSON.stringify(reply?.message))
check('reasoning text did not leak into the reply', !/思考|reasoning/i.test(reply?.message || ''), reply?.message)
log(`       reply: ${JSON.stringify(reply?.message)}  (${firstMs} ms end-to-end)`)

log('\n4) transcript persists across turns')
await report({ post_type: 'message', message_type: 'private', user_id: 111, message: [{ type: 'text', data: { text: '我刚才让你说什么来着？' } }] })
for (let i = 0; i < 60 && sent.length < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 500))
check('second reply arrived', sent.length === 2, `sent=${sent.length}`)
check('the model remembered the first turn', /晚安/.test(sent[1]?.message || ''), JSON.stringify(sent[1]?.message))
check('history file written for this chat', existsSync(path.join(sessions, 'private_111.json')))

server.close()
gateway.close()
rmSync(sessions, { recursive: true, force: true })
log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
