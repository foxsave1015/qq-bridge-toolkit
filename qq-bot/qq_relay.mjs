// QQ relay: OneBot 11 webhook -> local OpenAI-compatible model -> send_msg.
//
// Deliberately NOT a DSH plugin and NOT a DSH session: nothing from the coding agent's system prompt
// (assistant identity, tool guide, the profile's systemPromptAppend) can leak into a chat reply, and no
// QQ message can reach a shell. The prompt is exactly what is in relay.config.json, nothing else.
//
//   node qq-bot/qq_relay.mjs                    # start the listener
//   node qq-bot/qq_relay.mjs --check            # print resolved config, no network calls
//
// Inbound auth accepts either `Authorization: Bearer <token>` or `X-Signature: sha1=<HMAC-SHA1 over the
// raw body>` keyed with the same token: LuckyLilliaBot / LLOneBot send the signature header and no
// Authorization header when reporting an HTTP webhook.
import http from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// DSH_HOME wins; otherwise the per-user default. Never bake a Windows profile path into the code.
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DEFAULTS = {
  listenPort: 3200,
  listenHost: '127.0.0.1',
  inboundPath: '/onebot',
  onebotUrl: 'http://127.0.0.1:3000',
  tokenEnv: 'ONEBOT_TOKEN',
  envFile: path.join(DSH_HOME, '.env'),
  allowFrom: [],
  maxBodyBytes: 65536,
  maxReplyChars: 600,
  historyDir: path.join(HERE, 'sessions'),
  historyMax: 20,
  llm: {
    baseURL: 'http://127.0.0.1:8080/v1',
    model: 'qwen3.8-flash-next-custom-iq3-s',
    apiKey: 'local',
    reasoningEffort: 'none',
    maxTokens: 400,
    temperature: 0.8,
    timeoutMs: 90000,
  },
  systemPrompt: '你在 QQ 上和朋友闲聊。用简短的中文口语回答，不要列点，不要客套开场白。',
}

function merge (base, extra) {
  const out = { ...base, ...extra }
  out.llm = { ...base.llm, ...(extra.llm || {}) }
  return out
}

export function loadConfig (dir = HERE) {
  const file = path.join(dir, 'relay.config.json')
  try {
    return merge(DEFAULTS, JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`relay: could not read ${file}: ${error.message}`)
    return { ...DEFAULTS }
  }
}

/** Read the shared token from the process environment, falling back to the Harness .env file. */
export function readToken (config) {
  const fromEnv = process.env[config.tokenEnv]
  if (fromEnv) return fromEnv
  try {
    for (const line of readFileSync(config.envFile, 'utf8').split(/\r?\n/)) {
      const match = new RegExp(`^${config.tokenEnv}=(.*)$`).exec(line.trim())
      if (match?.[1]) return match[1]
    }
  } catch { /* no .env, stay fail-closed */ }
  return null
}

function safeEqual (a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

function signatureMatches (raw, header, secret) {
  const given = String(header || '')
  if (!given.toLowerCase().startsWith('sha1=')) return false
  return safeEqual(given, `sha1=${createHmac('sha1', secret).update(raw).digest('hex')}`)
}

const senderKey = event => `${event.message_type || 'private'}:${event.message_type === 'group' ? event.group_id : event.user_id}`

function textOf (message) {
  // OneBot 11 puts text in {type:'text', data:{text:'...'}}; tolerate the flat {type:'text', text:'...'}
  // shape too, since that is what hand-written test payloads and some bridges emit.
  const parts = Array.isArray(message) ? message : [{ type: 'text', text: String(message ?? '') }]
  return parts
    .filter(part => part?.type === 'text')
    .map(part => String(part.data?.text ?? part.text ?? ''))
    .join('\n')
    .trim()
}

// ---- per-chat transcript, one JSON file each, so a restart does not erase memory ------------------
// The colon in a chat key must go: on NTFS "private:111.json" is parsed as an alternate data stream,
// so the transcript would be written somewhere the user cannot see or back up.
const historyFile = (config, key) => path.join(config.historyDir, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

function loadHistory (config, key) {
  try { return JSON.parse(readFileSync(historyFile(config, key), 'utf8')) } catch { return [] }
}

function saveHistory (config, key, history) {
  mkdirSync(config.historyDir, { recursive: true })
  writeFileSync(historyFile(config, key), JSON.stringify(history.slice(-config.historyMax), null, 0), 'utf8')
}

// ---- the model call: this is the whole "brain", and the prompt is only what we put here -----------
async function askModel (config, history, log) {
  const { llm } = config
  const body = {
    model: llm.model,
    messages: [{ role: 'system', content: config.systemPrompt }, ...history],
    max_tokens: llm.maxTokens,
    temperature: llm.temperature,
  }
  if (llm.reasoningEffort) body.reasoning_effort = llm.reasoningEffort
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), llm.timeoutMs)
  try {
    const response = await fetch(`${llm.baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(llm.apiKey ? { authorization: `Bearer ${llm.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const json = await response.json().catch(() => null)
    if (!response.ok) throw new Error(`llm http ${response.status}: ${JSON.stringify(json)?.slice(0, 200)}`)
    const message = json?.choices?.[0]?.message
    const text = String(message?.content ?? '').trim()
    if (!text) {
      const reasoning = message?.reasoning_content ? String(message.reasoning_content).length : 0
      throw new Error(`llm ${llm.baseURL}/chat/completions returned no content (finish=${json?.choices?.[0]?.finish_reason}, reasoning_chars=${reasoning}, completion_tokens=${json?.usage?.completion_tokens ?? '?'})`)
    }
    return text
  } finally {
    clearTimeout(timer)
  }
}

async function sendMsg (config, token, event, text) {
  const id = value => (/^\d+$/.test(String(value)) ? Number(value) : value)
  const body = {
    message_type: event.message_type,
    group_id: event.message_type === 'group' ? id(event.group_id) : undefined,
    user_id: event.message_type === 'group' ? undefined : id(event.user_id),
    message: text.length > config.maxReplyChars ? `${text.slice(0, config.maxReplyChars - 1)}…` : text,
  }
  let response
  try {
    response = await fetch(`${config.onebotUrl.replace(/\/+$/, '')}/send_msg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
  } catch (error) {
    // Naming the target here matters: an unreachable gateway looks identical to a dead model otherwise.
    throw new Error(`send_msg ${config.onebotUrl}/send_msg failed (model already answered): ${error.message}`)
  }
  const json = await response.json().catch(() => null)
  if (json && json.retcode !== 0 && json.status !== 'ok') throw new Error(`send_msg: ${JSON.stringify(json).slice(0, 200)}`)
}

/**
 * Build the request handler. Everything network-facing is fail-closed: no token means 503, an empty
 * allowlist means every sender is ignored, and the model reply is truncated to `maxReplyChars`.
 */
export function createRelay ({ config = loadConfig(), token = readToken(config), log = console } = {}) {
  const allowFrom = new Set((config.allowFrom || []).map(String))
  const busy = new Set()
  // One local 125B engine: serialize model calls so a burst of chats cannot pile up.
  let queue = Promise.resolve()

  if (!token) log.warn('relay: token unavailable, inbound route will refuse everything')
  if (!allowFrom.size) log.warn('relay: allowFrom is empty, every inbound message will be ignored')

  async function process (event, key) {
    const history = loadHistory(config, key)
    history.push({ role: 'user', content: textOf(event.message) })
    try {
      const reply = await askModel(config, history, log)
      history.push({ role: 'assistant', content: reply })
      saveHistory(config, key, history)
      await sendMsg(config, token, event, reply)
    } catch (error) {
      history.pop()
      log.error(`relay: ${error.message}`)
      if (config.replyOnError) await sendMsg(config, token, event, '刚才没答上来。')
    } finally {
      busy.delete(key)
    }
  }

  function handle (req, res) {
    const reply = (status, object) => {
      const text = JSON.stringify(object)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    if (req.method !== 'POST') return reply(405, { error: 'POST only' })
    if (!token) return reply(503, { error: 'no token: set the tokenEnv variable or the envFile entry' })

    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > config.maxBodyBytes) { chunks.length = 0; reply(400, { error: 'body over the size cap' }); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (size > config.maxBodyBytes) return
      const raw = Buffer.concat(chunks)
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      if (!safeEqual(bearer, token) && !signatureMatches(raw, req.headers['x-signature'], token)) {
        return reply(401, { error: 'bad token' })
      }
      let event
      try { event = JSON.parse(raw.toString('utf8')) } catch { return reply(400, { error: 'expected a JSON body' }) }
      if (!event || typeof event !== 'object') return reply(400, { error: 'expected a JSON object' })
      reply(200, {})
      if (event.post_type !== 'message') return
      const key = senderKey(event)
      if (!allowFrom.has(key)) { log.log(`relay: ignored message from ${key} (not in allowFrom)`); return }
      if (!textOf(event.message)) return
      if (busy.has(key)) { log.log(`relay: ${key} still busy, this message joins the same queue`); }
      busy.add(key)
      queue = queue.then(() => process(event, key)).catch(error => { busy.delete(key); log.error(`relay: ${error.message}`) })
    })
  }

  return { handle, config, ready: Boolean(token) }
}

export function startServer (relay, log = console) {
  const server = http.createServer(relay.handle)
  return new Promise(resolve => server.listen(relay.config.listenPort, relay.config.listenHost, () => {
    log.log(`relay: listening on http://${relay.config.listenHost}:${server.address().port}${relay.config.inboundPath}`)
    log.log(`relay: model ${relay.config.llm.model} @ ${relay.config.llm.baseURL} (reasoning=${relay.config.llm.reasoningEffort || 'default'})`)
    log.log(`relay: send_msg -> ${relay.config.onebotUrl}, allowFrom=${relay.config.allowFrom.length ? relay.config.allowFrom.join(',') : '(empty, ignoring all)'}`)
    resolve(server)
  }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const config = loadConfig()
  if (process.argv.includes('--check')) {
    const token = readToken(config)
    console.log(JSON.stringify({ ...config, token: token ? '<present>' : '<missing>' }, null, 2))
    process.exit(0)
  }
  const relay = createRelay({ config })
  if (!relay.ready) console.warn('relay: starting without a token; inbound requests will get 503')
  await startServer(relay)
}
