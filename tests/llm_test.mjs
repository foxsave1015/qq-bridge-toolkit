// Offline tests for llm.mjs: both wire protocols against a local fake endpoint.
// Nothing here touches the network beyond 127.0.0.1; the account token used in
// header assertions is a fixture, never a real credential.
import http from 'node:http'
import assert from 'node:assert/strict'
import { chatCompletion, resolveApiKey, describeEndpoint } from '../qq-bot/llm.mjs'

let passed = 0
// Same line shape as every other suite: count-checks.mjs counts /^  ok  / lines, and a
// suite that prints a different format is silently measured as zero checks.
const check = (name, fn) => fn().then(() => { passed += 1; console.log(`  ok   ${name}`) },
  error => { console.error(`  FAIL ${name}\n   ${error.message}`); process.exitCode = 1 })

// One fake endpoint that records what it received and answers from a script.
const opened = []
function startFake (handler) {
  const received = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const record = { method: req.method, path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null }
      received.push(record)
      handler(record, res)
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    // closeAllConnections: undici pools keep-alive sockets, and a reused connection can
    // race server.close()'s idle check, leaving the callback waiting forever.
    const fake = { received, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } }
    opened.push(fake)
    resolve(fake)
  }))
}

const json = (res, status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
const messages = [
  { role: 'system', content: 'be brief' },
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'hello' },
  { role: 'user', content: 'again' },
]

await check('openai path keeps the legacy request shape', async () => {
  const fake = await startFake((record, res) => json(res, 200, { choices: [{ message: { content: ' 好 ' }, finish_reason: 'stop' }], usage: { total_tokens: 5 } }))
  const result = await chatCompletion({ baseURL: fake.url + '/v1/', model: 'm', apiKey: 'k', maxTokens: 400, temperature: 0.8 }, messages)
  const record = fake.received[0]
  assert.equal(record.path, '/v1/chat/completions')
  assert.equal(record.headers.authorization, 'Bearer k')
  assert.equal(record.body.messages.length, 4)
  assert.equal(record.body.messages[0].role, 'system')
  assert.equal(record.body.max_tokens, 400)
  assert.equal(result.text, '好')
  assert.equal(result.finishReason, 'stop')
  await fake.close()
})

await check('anthropic path: url, headers, system extraction, role merge', async () => {
  const fake = await startFake((record, res) => json(res, 200, { content: [{ type: 'text', text: '好' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }))
  const llm = { api: 'anthropic', baseURL: fake.url + '/anthropic', model: 'deepseek-flash', apiKey: 'fixture-token', authStyle: 'x-dsh-auth-token', clientVersion: '9.9.9', maxTokens: 500, temperature: 0.8 }
  const result = await chatCompletion(llm, [
    { role: 'system', content: 's1' }, { role: 'system', content: 's2' },
    { role: 'user', content: 'u1' }, { role: 'user', content: 'u2' },
    { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u3' },
  ])
  const record = fake.received[0]
  assert.equal(record.path, '/anthropic/messages')
  assert.equal(record.headers['x-dsh-auth-token'], 'fixture-token')
  assert.equal(record.headers.authorization, undefined)
  assert.equal(record.headers['x-api-key'], undefined)
  assert.equal(record.headers['anthropic-version'], '2023-06-01')
  assert.equal(record.headers['x-client-platform'], 'desktop-win')
  assert.equal(record.headers['x-client-version'], '9.9.9')
  assert.equal(record.body.system, 's1\n\ns2')
  assert.deepEqual(record.body.messages, [
    { role: 'user', content: 'u1\nu2' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u3' },
  ])
  assert.equal(record.body.max_tokens, 500)
  assert.equal(result.text, '好')
  assert.equal(result.finishReason, 'end_turn')
  assert.deepEqual(result.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
  await fake.close()
})

await check('anthropic default auth is x-api-key, reasoningEffort never leaks', async () => {
  const fake = await startFake((record, res) => json(res, 200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }))
  await chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 'sk-fixture', reasoningEffort: 'high' }, [{ role: 'user', content: 'x' }])
  const record = fake.received[0]
  assert.equal(record.headers['x-api-key'], 'sk-fixture')
  assert.equal(record.headers['x-dsh-auth-token'], undefined)
  assert.equal(record.body.reasoning_effort, undefined)
  assert.equal(record.body.system, undefined)
  await fake.close()
})

await check('thinking blocks are excluded from the reply', async () => {
  const fake = await startFake((record, res) => json(res, 200, {
    content: [{ type: 'thinking', thinking: 'secret scratchpad' }, { type: 'text', text: 'visible' }],
    stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 9 },
  }))
  const result = await chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 't', authStyle: 'x-dsh-auth-token' }, [{ role: 'user', content: 'x' }])
  assert.equal(result.text, 'visible')
  assert.ok(!result.text.includes('scratchpad'))
  await fake.close()
})

await check('thinking-only answer fails with a diagnostic, not an empty reply', async () => {
  const fake = await startFake((record, res) => json(res, 200, {
    content: [{ type: 'thinking', thinking: 'only thinking here' }],
    stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 20 },
  }))
  await assert.rejects(
    chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 't', authStyle: 'x-dsh-auth-token', retries: 0 }, [{ role: 'user', content: 'x' }]),
    error => error.message.includes('no content') && error.message.includes('thinking_chars=18') && error.message.includes('finish=max_tokens'))
  assert.equal(fake.received.length, 1)
  await fake.close()
})

await check('401 is not retried and the body never carries the token', async () => {
  const fake = await startFake((record, res) => json(res, 401, { error: { message: 'bad token' } }))
  await assert.rejects(
    chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 'fixture-secret', authStyle: 'x-dsh-auth-token', retries: 2 }, [{ role: 'user', content: 'x' }]),
    error => error.message.includes('401') && !error.message.includes('fixture-secret'))
  assert.equal(fake.received.length, 1)
  await fake.close()
})

await check('429 then success is retried on both protocols', async () => {
  // Each protocol's FIRST request gets a 429; keyed by path so the two legs don't share a counter.
  const seen = new Set()
  const fake = await startFake((record, res) => {
    if (!seen.has(record.path)) { seen.add(record.path); return json(res, 429, {}) }
    if (record.path === '/messages') return json(res, 200, { content: [{ type: 'text', text: 'back' }], stop_reason: 'end_turn' })
    return json(res, 200, { choices: [{ message: { content: 'back' }, finish_reason: 'stop' }] })
  })
  const a = await chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 't', authStyle: 'x-dsh-auth-token', retries: 1, retryDelayMs: 1 }, [{ role: 'user', content: 'x' }])
  const b = await chatCompletion({ baseURL: fake.url, model: 'm', apiKey: 't', retries: 1, retryDelayMs: 1 }, [{ role: 'user', content: 'x' }])
  assert.equal(a.text, 'back')
  assert.equal(b.text, 'back')
  assert.equal(fake.received.length, 4)
  await fake.close()
})

await check('timeout is never retried', async () => {
  const fake = await startFake((record, res) => { setTimeout(() => json(res, 200, { content: [{ type: 'text', text: 'late' }] }), 200).unref() })
  await assert.rejects(
    chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 't', authStyle: 'x-dsh-auth-token', timeoutMs: 30, retries: 3 }, [{ role: 'user', content: 'x' }]),
    error => error.message.includes('timed out'))
  assert.equal(fake.received.length, 1)
  await fake.close()
})

await check('an empty text block fails closed instead of sending nothing', async () => {
  const fake = await startFake((record, res) => json(res, 200, { content: [{ type: 'text', text: '' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 0 } }))
  await assert.rejects(
    chatCompletion({ api: 'anthropic', baseURL: fake.url, model: 'm', apiKey: 't', retries: 0 }, [{ role: 'user', content: 'x' }]),
    error => error.message.includes('no content'))
  await fake.close()
})

await check('key resolution and endpoint label', async () => {
  process.env.LLM_TEST_KEY_FIXTURE = 'from-env'
  assert.equal(resolveApiKey({ apiKeyEnv: 'LLM_TEST_KEY_FIXTURE', apiKey: 'inline' }), 'from-env')
  assert.equal(resolveApiKey({ apiKey: 'inline' }), 'inline')
  assert.equal(resolveApiKey({}), null)
  delete process.env.LLM_TEST_KEY_FIXTURE
  assert.equal(describeEndpoint({ baseURL: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash' }), 'deepseek-flash @ api.deepseek.com')
})

console.log(`\n${passed} checks passed${process.exitCode ? ' (WITH FAILURES)' : ''}`)
// Close every fake before exiting: a kept-alive socket would otherwise hold the loop open.
for (const fake of opened) fake.close()
process.exit(process.exitCode || 0)