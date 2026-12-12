// QQ relay: OneBot 11 webhook in, one OpenAI-compatible chat call, rich message segments back out.
//
// Deliberately independent of any agent framework: the system prompt is exactly what the config says, so
// nothing from a coding assistant's prompt (tool guide, assistant identity) can leak into a chat reply,
// and no inbound chat message can reach a shell on this machine.
//
//   node qq-bot/qq_relay.mjs              # start the listener
//   node qq-bot/qq_relay.mjs --check      # resolved config with secrets masked, no network calls
//
// Works against a local engine (llama.cpp, Ollama, vLLM, LM Studio) or a hosted one (DeepSeek, OpenAI,
// any compatible provider). Only Node built-ins are used.
import http from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chatCompletion, describeEndpoint, resolveApiKey } from './llm.mjs'
import { formatCapabilityNote, loadStickers, parseRichReply, stickerNames } from './outbound.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

const DEFAULTS = {
  listenHost: '127.0.0.1',
  listenPort: 3200,
  inboundPath: '/onebot',
  onebotUrl: 'http://127.0.0.1:3000',
  tokenEnv: 'ONEBOT_TOKEN',
  envFile: path.join(DSH_HOME, '.env'),
  allowFrom: [],
  maxBodyBytes: 65536,
  maxReplyChars: 600,
  historyDir: path.join(HERE, 'sessions'),
  historyMax: 20,
  // Media the model may attach. Local paths are only accepted under these roots; a model steered by a
  // random QQ user must not be able to make the account upload arbitrary files from disk.
  mediaRoots: [path.join(HERE, 'media')],
  stickerDirs: [path.join(HERE, 'stickers')],
  allowImageUrls: true,
  quoteReplies: 'group',
  capabilityNote: true,
  preferPlainText: true,
  replyOnError: false,
  llm: {
    baseURL: 'http://127.0.0.1:8080/v1',
    model: '',
    apiKey: '',
    apiKeyEnv: '',
    reasoningEffort: 'none',
    maxTokens: 400,
    temperature: 0.8,
    timeoutMs: 90000,
    retries: 2,
    retryDelayMs: 800,
  },
  systemPrompt: 'You are chatting with a friend on QQ. Answer briefly in the language they used.',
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
    return { ...DEFAULTS, llm: { ...DEFAULTS.llm } }
  }
}

/** The shared secret: process environment first, then the local Harness .env if present. */
export function readToken (config) {
  const fromEnv = process.env[config.tokenEnv]
  if (fromEnv) return fromEnv
  try {
    for (const line of readFileSync(config.envFile, 'utf8').split(/\r?\n/)) {
      const match = new RegExp(`^${config.tokenEnv}=(.*)$`).exec(line.trim())
      if (match?.[1]) return match[1]
    }
  } catch { /* no .env file: stay fail-closed */ }
  return null
}

function safeEqual (a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

// LuckyLilliaBot / LLOneBot sign webhook bodies this way and send no Authorization header at all.
function signatureMatches (raw, header, secret) {
  const given = String(header || '')
  if (!given.toLowerCase().startsWith('sha1=')) return false
  return safeEqual(given, `sha1=${createHmac('sha1', secret).update(raw).digest('hex')}`)
}

const senderKey = event => `${event.message_type || 'private'}:${event.message_type === 'group' ? event.group_id : event.user_id}`

export function textOf (message) {
  const parts = Array.isArray(message) ? message : [{ type: 'text', data: { text: String(message ?? '') } }]
  return parts
    .filter(part => part?.type === 'text')
    .map(part => String(part.data?.text ?? part.text ?? ''))
    .join('\n')
    .trim()
}

function nonTextKinds (message) {
  if (!Array.isArray(message)) return []
  return [...new Set(message.filter(part => part?.type && part.type !== 'text').map(part => part.type))]
}

const historyFile = (config, key) => path.join(config.historyDir, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

function loadHistory (config, key) {
  try { return JSON.parse(readFileSync(historyFile(config, key), 'utf8')) } catch { return [] }
}

function saveHistory (config, key, history) {
  mkdirSync(config.historyDir, { recursive: true })
  writeFileSync(historyFile(config, key), JSON.stringify(history.slice(-config.historyMax)), 'utf8')
}

function truncateSegments (segments, limit) {
  let used = 0
  const out = []
  for (const segment of segments) {
    if (segment.type !== 'text') { out.push(segment); continue }
    const remaining = limit - used
    if (remaining <= 0) continue
    const text = segment.data.text.slice(0, remaining)
    if (text.length < segment.data.text.length) text += '…'
    used += text.length
    out.push({ type: 'text', data: { text } })
  }
  return out
}

async function sendSegments (config, token, event, segments) {
  const id = value => (/^\d+$/.test(String(value)) ? Number(value) : value)
  const plain = config.preferPlainText && segments.length === 1 && segments[0]?.type === 'text'
  const body = {
    message_type: event.message_type,
    group_id: event.message_type === 'group' ? id(event.group_id) : undefined,
    user_id: event.message_type === 'group' ? undefined : id(event.user_id),
    message: plain ? segments[0].data.text : segments,
  }
  let response
  try {
    response = await fetch(`${config.onebotUrl.replace(/\/+$/, '')}/send_msg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
  } catch (error) {
    // Naming the failing hop matters: otherwise an unreachable gateway looks identical to a dead model.
    throw new Error(`send_msg ${config.onebotUrl}/send_msg failed (model already answered): ${error.message}`)
  }
  const json = await response.json().catch(() => null)
  if (json && json.retcode !== 0 && json.status !== 'ok') throw new Error(`send_msg: ${JSON.stringify(json).slice(0, 300)}`)
}

/**
 * Build the request handler. Every network-facing default is fail-closed: no token answers 503, an empty
 * allowlist ignores every sender, and media is restricted to the configured roots.
 */
export function createRelay ({ config = loadConfig(), token = readToken(config), log = console } = {}) {
  const allowFrom = new Set((config.allowFrom || []).map(String))
  const library = loadStickers(config.stickerDirs)
  const queue = { chain: Promise.resolve() }
  const busy = new Set()

  if (!token) log.warn('relay: no token (set ' + config.tokenEnv + ' or add it to ' + config.envFile + '); inbound requests will be refused')
  if (!allowFrom.size) log.warn('relay: allowFrom is empty, every inbound message will be ignored')
  if (!config.llm.model) log.warn('relay: llm.model is empty; set it in relay.config.json')

  const prompt = config.capabilityNote && (library.size || config.mediaRoots.length || config.allowImageUrls)
    ? `${config.systemPrompt}\n\n${formatCapabilityNote({ library, allowUrls: config.allowImageUrls, mediaRoots: config.mediaRoots })}`
    : config.systemPrompt

  async function process (event, key) {
    const history = loadHistory(config, key)
    history.push({ role: 'user', content: textOf(event.message) })
    try {
      const raw = await chatCompletion(config.llm, [{ role: 'system', content: prompt }, ...history], { log })
      const parsed = parseRichReply(raw, {
        library,
        mediaRoots: config.mediaRoots,
        allowUrls: config.allowImageUrls,
      })
      if (parsed.rejected.length) log.warn(`relay: refused directives from the model: ${parsed.rejected.join(', ')}`)
      const segments = parsed.segments.length ? parsed.segments : [{ type: 'text', data: { text: raw } }]

      const wantReply = parsed.flags.reply || config.quoteReplies === 'always'
      const messageId = Number(event.message_id)
      if ((wantReply || (config.quoteReplies === 'group' && event.message_type === 'group')) && Number.isFinite(messageId) && messageId > 0) {
        segments.unshift({ type: 'reply', data: { id: String(messageId) } })
      }

      history.push({ role: 'assistant', content: raw })
      saveHistory(config, key, history)
      await sendSegments(config, token, event, truncateSegments(segments, config.maxReplyChars))
    } catch (error) {
      history.pop()
      log.error(`relay: ${error.message}`)
      if (config.replyOnError) await sendSegments(config, token, event, [{ type: 'text', data: { text: 'Could not answer that one.' } }])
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
    if (!token) return reply(503, { error: 'no token: set the tokenEnv variable or add it to the envFile' })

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
      if (!textOf(event.message)) {
        const kinds = nonTextKinds(event.message)
        log.log(`relay: ${key} sent no text${kinds.length ? ` (segments: ${kinds.join(',')}; text-only for now)` : ''}`)
        return
      }
      if (busy.has(key)) log.log(`relay: ${key} still busy, this message waits its turn`)
      busy.add(key)
      queue.chain = queue.chain.then(() => process(event, key)).catch(error => { busy.delete(key); log.error(`relay: ${error.message}`) })
    })
  }

  return {
    handle,
    config,
    ready: Boolean(token),
    stats: () => ({ chats: busy.size, stickers: stickerNames(library).length, endpoint: describeEndpoint(config.llm), hasKey: Boolean(resolveApiKey(config.llm)) }),
  }
}

export function startServer (relay, log = console) {
  const server = http.createServer(relay.handle)
  return new Promise(resolve => server.listen(relay.config.listenPort, relay.config.listenHost, () => {
    const stats = relay.stats()
    log.log(`relay: listening on http://${relay.config.listenHost}:${server.address().port}${relay.config.inboundPath}`)
    log.log(`relay: model ${stats.endpoint}, key ${stats.hasKey ? 'present' : 'none'}, reasoning=${relay.config.llm.reasoningEffort || 'default'}`)
    log.log(`relay: send_msg -> ${relay.config.onebotUrl}, allowFrom=${relay.config.allowFrom.length ? relay.config.allowFrom.join(',') : '(empty, ignoring all)'}`)
    log.log(`relay: stickers=${stats.stickers}, mediaRoots=${relay.config.mediaRoots.join(',') || '(none)'}, quoteReplies=${relay.config.quoteReplies}`)
    resolve(server)
  }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const config = loadConfig()
  if (process.argv.includes('--check')) {
    const token = readToken(config)
    const masked = JSON.parse(JSON.stringify(config))
    masked.token = token ? `<${token.length} chars>` : '<missing>'
    masked.llm.apiKey = resolveApiKey(config) ? `<${resolveApiKey(config).length} chars>` : '<none>'
    masked.llm.apiKeyEnv = config.llm.apiKeyEnv || '<unset>'
    if (token) delete masked.tokenEnv
    console.log(JSON.stringify(masked, null, 2))
    process.exit(0)
  }
  const relay = createRelay({ config })
  if (!relay.ready) console.warn('relay: starting without a token; inbound requests will get 503')
  await startServer(relay)
}
