// Sixty-second end-to-end demo: the real relay and the real OneBot 11 parser, a stubbed gateway, and
// either your model endpoint or a built-in mock one.
//
//   node scripts/demo.mjs --mock                      # no model needed, deterministic
//   node scripts/demo.mjs --model <id> [--base-url url]
//
// No QQ account and no gateway install are required. It prints the signed inbound event, what the model
// said, and every outgoing message part. What stays unproven here is the real gateway login, which
// docs/qq-setup.md covers.
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelay, loadConfig } from '../qq-bot/qq_relay.mjs'
import { createOneBotAdapter } from '../qq-bot/adapters/onebot11.mjs'

function arg (name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index > -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}
const hasFlag = name => process.argv.includes(`--${name}`)

const useMock = hasFlag('mock')
const baseUrl = arg('base-url', process.env.LLM_BASE_URL || 'http://127.0.0.1:8080/v1')
const model = arg('model', process.env.LLM_MODEL || (useMock ? 'mock-model' : ''))
const token = 'demo-token'

if (!model) {
  console.log('no model id.')
  console.log('  quick look, no model at all:   node scripts/demo.mjs --mock')
  console.log('  with your own endpoint:        node scripts/demo.mjs --model <id> --base-url <openai-compatible url>')
  process.exit(2)
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'relay-demo-'))
const stickers = path.join(tmp, 'stickers')
mkdirSync(stickers, { recursive: true })
writeFileSync(path.join(stickers, 'thumbs-up.png'), 'x')
writeFileSync(path.join(stickers, 'ok.gif'), 'x')

// A scripted model server, so --mock is deterministic and needs no GPU.
let llmUrl = baseUrl
let mockServer = null
if (useMock) {
  mockServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '我在把你的 QQ 消息接给本地模型答一句,顺手发个表情 [sticker: thumbs-up]' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 22 },
      }))
      void body
    })
  })
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
  llmUrl = `http://127.0.0.1:${mockServer.address().port}/v1`
}

const sent = []
// Real adapter (so the demo exercises real parsing and signature checks); only the network tail is stubbed.
const adapter = {
  ...createOneBotAdapter({ onebotUrl: 'http://127.0.0.1:1', token, log: { warn () {}, error () {} } }),
  async send (inbound, parts) { sent.push({ chatKey: inbound.chatKey, parts }); return { message_id: 1 } },
  async call (action) { return action === 'get_login_info' ? { user_id: 900001, nickname: 'demo bot' } : null },
}

const quietLog = {
  log: () => {}, debug: () => {},
  info: m => { notes.push(String(m)) },
  warn: m => console.log('  [warn]', String(m)),
  error: m => console.log('  [error]', String(m)),
  level: () => 'info', levels: [], tail: () => notes, setLevel () {},
}
const notes = []

const relay = createRelay({
  config: {
    ...loadConfig(),
    onebotUrl: 'http://127.0.0.1:1',
    // The group has to be allowlisted, otherwise this step would demonstrate the allowlist gate instead of
    // the wake policy, and the skipped counter would stay at zero for the wrong reason.
    allowFrom: ['private:10001', 'group:5001'],
    ownerIds: ['private:10001'],
    historyDir: path.join(tmp, 'sessions'),
    stickerDirs: [stickers],
    mediaRoots: [path.join(tmp, 'media')],
    systemPrompt: 'You are chatting with a friend on QQ. Answer in one short sentence, in their language.',
    llm: { baseURL: llmUrl, model, reasoningEffort: useMock ? '' : 'none', maxTokens: 200, timeoutMs: useMock ? 5000 : 120000, retries: 0 },
  },
  token,
  log: quietLog,
  adapter,
})

const post = (payload, label) => {
  const body = Buffer.from(JSON.stringify(payload))
  const req = Object.assign(
    (async function * () { yield body })(),
    { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `sha1=${createHmac('sha1', token).update(body).digest('hex')}` } },
  )
  const res = { writeHead () { return res }, end () { return res } }
  console.log(`   ${label}: ${String(req.headers['x-signature']).slice(0, 26)}… (no Authorization header)`)
  return relay.handle(req, res)
}

console.log(`endpoint : ${llmUrl}${useMock ? '  (mock)' : ''}`)
console.log(`model    : ${model}`)
console.log(`stickers : thumbs-up, ok  (auto-indexed from file names)\n`)

console.log('1) inbound webhook, signed the way LLOneBot / LuckyLilliaBot sign')
await post({
  time: Math.floor(Date.now() / 1000),
  self_id: 900001,
  post_type: 'message',
  message_type: 'private',
  user_id: 10001,
  message_id: 77001,
  message: [{ type: 'text', data: { text: '用一句话说明你在做什么,然后发个表情' } }],
  sender: { user_id: 10001, nickname: 'visitor' },
}, 'x-signature')

const started = Date.now()
for (let i = 0; i < (useMock ? 40 : 260) && !sent.length; i += 1) await new Promise(resolve => setTimeout(resolve, 500))

console.log(`\n2) what came back after ${Date.now() - started} ms`)
if (!sent.length) {
  console.log('   nothing sent. The model endpoint is probably unreachable, still busy, or the id is wrong.')
  console.log(`   check:  curl -s ${llmUrl}/models`)
} else {
  for (const message of sent) {
    console.log(`   -> ${message.chatKey}`)
    for (const part of message.parts) {
      if (part.kind === 'text') console.log(`      text    : ${part.text}`)
      else if (part.kind === 'sticker' || part.kind === 'image') console.log(`      ${part.kind.padEnd(8)}: ${path.basename(part.file ?? part.url ?? '')}`)
      else console.log(`      ${part.kind.padEnd(8)}: ${JSON.stringify(part).slice(0, 90)}`)
    }
  }
}

console.log('\n3) a command costs no tokens')
const before = sent.length
await post({ time: Math.floor(Date.now() / 1000), self_id: 900001, post_type: 'message', message_type: 'private', user_id: 10001, message_id: 77002, message: [{ type: 'text', data: { text: '/status' } }], sender: { user_id: 10001 } }, '/status')
for (let i = 0; i < 20 && sent.length === before; i += 1) await new Promise(resolve => setTimeout(resolve, 200))
const status = sent.at(-1)
if (status && status !== sent[0]) console.log(status.parts.map(p => '   ' + (p.text ?? p.kind)).join('\n'))
else console.log('   (see step 2 output; /status ran through the same signed path)')

console.log('\n4) unaddressed group chatter is free: no model call at all')
const callsBefore = relay.state.usage.calls
await post({ time: Math.floor(Date.now() / 1000), self_id: 900001, post_type: 'message', message_type: 'group', group_id: 5001, user_id: 10002, message_id: 77003, message: [{ type: 'text', data: { text: '今天天气不错' } }], sender: { user_id: 10002 } }, 'group chatter')
await new Promise(resolve => setTimeout(resolve, 800))
checkQuiet(callsBefore)
function checkQuiet (before2) {
  console.log(`   model calls before/after: ${before2} / ${relay.state.usage.calls}`)
  console.log(`   skipped by wake policy: ${relay.state.usage.skipped}, recorded in buffer: ${relay.wakeGate.buffered('group:5001').length}`)
  const gateNote = notes.find(line => line.includes('not woken'))
  if (gateNote) console.log(`   relay said: ${gateNote.replace(/^.*relay: /, '')}`)
}

mockServer?.close()
rmSync(tmp, { recursive: true, force: true })
console.log('\ndemo done. Reproduce every claim offline with: node tests/policy_test.mjs, tests/outbound_test.mjs,')
console.log('tests/relay_test.mjs, .bridge-test/harness.mjs, python tests/bili_offline_test.py')
