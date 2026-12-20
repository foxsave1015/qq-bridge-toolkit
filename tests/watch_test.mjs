// Offline tests for the console watcher (qq-bot/core/watch.mjs) and its wiring into the relay.
//
//   node tests/watch_test.mjs
import { createWatch, describeParts, STAGES } from '../qq-bot/core/watch.mjs'
import { createRelay, loadConfig } from '../qq-bot/qq_relay.mjs'
import http from 'node:http'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

console.log('1) standalone watcher')
let lines = []
const watch = createWatch({ enabled: true, sink: line => lines.push(line) })
watch.inbound({ chat: 'private:1', from: '1', msg: 7, chars: 12, at: 0 })
watch.notWoken({ chat: 'private:1', reason: 'no-mention', buffered: 1 })
check('two lines emitted', lines.length === 2, String(lines.length))
check('lines are ordered and numbered', /^#001 /.test(lines[0]) && /^#002 /.test(lines[1]), lines.join(' | '))
check('stage label is present', lines[1].includes('not-woken'), lines[1])
check('fields render as key=value', lines[0].includes('chat=private:1') && lines[0].includes('chars=12'), lines[0])
check('no ANSI, so it survives a redirect', !lines.some(l => l.includes('[')), lines.join(' | '))

let muted = []
const off = createWatch({ enabled: false, sink: line => muted.push(line) })
off.inbound({ chat: 'x' })
check('disabled watcher writes nothing', muted.length === 0)

let filtered = []
const quietStages = createWatch({ enabled: true, show: ['outbound'], sink: line => filtered.push(line) })
quietStages.inbound({ chat: 'x' })
quietStages.outbound({ chat: 'x', parts: 'text(4)' })
check('stage filter drops what the operator did not ask for', filtered.length === 1 && filtered[0].includes('outbound'), filtered.join(' | '))

const big = createWatch({ enabled: true, sink: () => {} })
for (let i = 0; i < 600; i += 1) big.model({ chat: 'x', ms: i })
check('history is bounded so a long-lived relay cannot grow without limit', big.history(1000).length === 500, String(big.history(1000).length))
check('every documented stage is reachable', STAGES.every(stage => typeof big[stage.replace(/-(\w)/g, (_, c) => c.toUpperCase())] === 'function'), STAGES.filter(stage => typeof big[stage.replace(/-(\w)/g, (_, c) => c.toUpperCase())] !== 'function').join(','))

check('describeParts labels text by length, others by kind', describeParts([{ kind: 'text', text: 'abcd' }, { kind: 'image' }]) === 'text(4)+image', describeParts([{ kind: 'text', text: 'abcd' }, { kind: 'image' }]))
check('describeParts survives an empty list', describeParts([]) === '')

console.log('\n2) wired into the relay, end to end')
const tmp = mkdtempSync(os.tmpdir() + '/watch-')
const sent = []
const gateway = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    if (req.url === '/get_login_info') { res.writeHead(200).end('{"retcode":0,"data":{"user_id":9001}}'); return }
    sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    res.writeHead(200).end('{"status":"ok","retcode":0}')
  })
})
await new Promise(r => gateway.listen(0, '127.0.0.1', r))
const model = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: '好的' } }], usage: { prompt_tokens: 21, completion_tokens: 4 } }))
  })
})
await new Promise(r => model.listen(0, '127.0.0.1', r))

const token = 'watch-test'
const seen = []
const base = loadConfig()
const relay = createRelay({
  config: {
    ...base,
    onebotUrl: `http://127.0.0.1:${gateway.address().port}`,
    allowFrom: ['private:555', 'group:777'],
    historyDir: `${tmp}/sessions`,
    personaDir: `${tmp}/personas`,
    mediaRoots: [`${tmp}/media`],
    stickerDirs: [`${tmp}/stickers`],
    watch: { enabled: true },
    // The fake model server below speaks OpenAI. Pin the protocol so whatever the live
    // config happens to point at (e.g. an Anthropic-style account channel) cannot drift in.
    llm: { ...base.llm, api: 'openai', baseURL: `http://127.0.0.1:${model.address().port}/v1`, model: 'watch-model', apiKey: '', apiKeyEnv: '', retries: 0, timeoutMs: 8000 },
  },
  token,
  watchSink: line => seen.push(line),
  log: { log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, level: () => 'info', levels: [], tail: () => [], setLevel () {} },
})

const post = async (payload) => {
  const body = JSON.stringify(payload)
  return fetch(`http://127.0.0.1:${(await server()).address().port}/onebot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': `sha1=${createHmac('sha1', token).update(body).digest('hex')}` },
    body,
  })
}
const serverPromise = new Promise(resolve => { const s = http.createServer(relay.handle); s.listen(0, '127.0.0.1', () => resolve(s)) })
let cachedServer = null
const server = async () => cachedServer ??= await serverPromise

await post({ post_type: 'message', message_type: 'private', user_id: 555, message_id: 601, message: [{ type: 'text', data: { text: '在吗' } }] })
for (let i = 0; i < 40 && !seen.some(l => l.includes('outbound')); i += 1) await wait(50)

const stages = seen.map(line => line.split(' ')[2])
check('inbound was shown', stages.includes('inbound'), stages.join(','))
check('the model call was shown with timing', seen.some(l => l.includes('model') && /ms=\d+/.test(l)), seen.join('\n'))
check('the outbound message was shown with its parts', seen.some(l => l.includes('outbound') && l.includes('text(2)')), seen.join('\n'))
check('token accounting appears in the model line', seen.some(l => l.includes('in=21') && l.includes('out=4')), seen.join('\n'))
check('one turn produces one inbound and one outbound line', seen.filter(l => l.includes('inbound')).length === 1 && seen.filter(l => l.includes('outbound')).length === 1, stages.join(','))

seen.length = 0
await post({ post_type: 'message', message_type: 'group', group_id: 777, user_id: 555, message_id: 602, message: [{ type: 'text', data: { text: '闲聊不@' } }] })
await wait(400)
check('a group message that is recorded not answered says why', seen.some(l => l.includes('not-woken') && l.includes('reason=no-mention')), seen.join('\n'))
check('it cost no model call', !seen.some(l => l.includes('model') && l.includes('ms=')), seen.join('\n'))

seen.length = 0
await post({ post_type: 'message', message_type: 'private', user_id: 999, message_id: 603, message: [{ type: 'text', data: { text: '陌生人' } }] })
await wait(250)
check('an unlisted sender is reported as ignored', seen.some(l => l.includes('ignored') && l.includes('not-allowlisted')), seen.join('\n'))

const s = await serverPromise
s.close(); gateway.close(); model.close()
rmSync(tmp, { recursive: true, force: true })

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
