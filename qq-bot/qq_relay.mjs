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
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chatCompletion, describeEndpoint, resolveApiKey } from './llm.mjs'
import { formatCapabilityNote, loadStickers, parseRichReply, stickerNames, summarizeInbound } from './outbound.mjs'
import { createWakeGate, discoverSelfUin } from './policy.mjs'
import { HELP, createCommands } from './commands.mjs'
import { splitSegments } from './chunk.mjs'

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
  ownerIds: [],
  maxBodyBytes: 65536,
  // Per outgoing message. Long answers are split across messages rather than truncated.
  maxReplyChars: 600,
  historyDir: path.join(HERE, 'sessions'),
  historyMax: 20,
  mediaRoots: [path.join(HERE, 'media')],
  stickerDirs: [path.join(HERE, 'stickers')],
  allowImageUrls: true,
  quoteReplies: 'group',
  capabilityNote: true,
  preferPlainText: true,
  replyOnError: false,
  // Wake policy, ported from the surrounding QQ bridges. Private chats always answer; groups need a
  // mention unless a listen window is open or wakeProbability is raised on purpose.
  selfUin: '',
  nicknames: [],
  requireMention: true,
  atOnlyInGroup: false,
  wakeProbability: 0,
  listenDefaultMinutes: 5,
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

const historyFile = (config, key) => path.join(config.historyDir, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

function loadHistory (config, key) {
  try { return JSON.parse(readFileSync(historyFile(config, key), 'utf8')) } catch { return [] }
}

function saveHistory (config, key, history) {
  mkdirSync(config.historyDir, { recursive: true })
  writeFileSync(historyFile(config, key), JSON.stringify(history.slice(-config.historyMax)), 'utf8')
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
 * Build the relay. Every network-facing default is fail-closed: no token answers 503, an empty allowlist
 * ignores every sender, media is restricted to the configured roots, and unmentioned group chatter only
 * gets recorded instead of spending tokens.
 */
export function createRelay ({ config = loadConfig(), token = readToken(config), log = console } = {}) {
  const allowFrom = new Set((config.allowFrom || []).map(String))
  const ownerIds = new Set((config.ownerIds || []).map(String))
  const state = {
    allowFrom,
    ownerIds,
    codes: new Map(),
    startedAt: Date.now(),
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, totalLatencyMs: 0, lastLatencyMs: 0, skipped: 0 },
  }
  const library = loadStickers(config.stickerDirs)
  const busy = new Set()
  const queue = { chain: Promise.resolve() }

  const wakeGate = createWakeGate(
    { selfUin: config.selfUin, nicknames: config.nicknames, requireMention: config.requireMention, atOnlyInGroup: config.atOnlyInGroup, wakeProbability: config.wakeProbability, listenDefaultMinutes: config.listenDefaultMinutes },
    { log },
  )

  const stats = () => ({
    endpoint: describeEndpoint(config.llm),
    hasKey: Boolean(resolveApiKey(config.llm)),
    chats: busy.size,
    stickers: stickerNames(library).length,
    listening: wakeGate.recent().chats,
    deduped: wakeGate.recent().deduped,
    usage: state.usage,
  })

  const commands = createCommands(state, {
    wakeGate,
    config,
    stats,
    clearHistory: key => { try { rmSync(historyFile(config, key)) } catch { /* nothing stored yet */ } },
  })

  if (!token) log.warn('relay: no token (set ' + config.tokenEnv + ' or add it to ' + config.envFile + '); inbound requests will be refused')
  if (!allowFrom.size) log.warn('relay: allowFrom is empty, every inbound message will be ignored (owners can /allow, strangers can /pair <CODE>)')
  if (!config.llm.model) log.warn('relay: llm.model is empty; set it in relay.config.json')

  const prompt = config.capabilityNote && (library.size || config.mediaRoots.length || config.allowImageUrls)
    ? `${config.systemPrompt}\n\n${formatCapabilityNote({ library, allowUrls: config.allowImageUrls, mediaRoots: config.mediaRoots })}`
    : config.systemPrompt

  async function deliver (event, raw, { quote }) {
    const parsed = parseRichReply(raw, { library, mediaRoots: config.mediaRoots, allowUrls: config.allowImageUrls })
    if (parsed.rejected.length) log.warn(`relay: refused directives from the model: ${parsed.rejected.join(', ')}`)
    const segments = parsed.segments.length ? parsed.segments : [{ type: 'text', data: { text: raw } }]
    const wantQuote = quote || parsed.flags.reply || config.quoteReplies === 'always'
      || (config.quoteReplies === 'group' && event.message_type === 'group')
    const messageId = Number(event.message_id)
    if (wantQuote && Number.isFinite(messageId) && messageId > 0) segments.unshift({ type: 'reply', data: { id: String(messageId) } })

    const chunks = splitSegments(segments, config.maxReplyChars)
    for (const [index, chunk] of chunks.entries()) await sendSegments(config, token, event, chunk)
    if (chunks.length > 1) log.log(`relay: reply split into ${chunks.length} messages`)
    return chunks.length
  }

  async function process (event, key, inbound, context) {
    const history = loadHistory(config, key)
    const messages = [{ role: 'system', content: prompt }]
    if (context?.length) {
      messages.push({
        role: 'system',
        content: 'Recent messages in this chat you did not answer, oldest first:\n' + context.slice(-40).map(item => `${item.from}: ${item.text}`).join('\n'),
      })
    }
    messages.push(...history, { role: 'user', content: inbound })

    const started = Date.now()
    try {
      const completion = await chatCompletion(config.llm, messages, { log })
      const latency = Date.now() - started
      state.usage.calls += 1
      state.usage.promptTokens += completion.usage?.prompt_tokens ?? 0
      state.usage.completionTokens += completion.usage?.completion_tokens ?? 0
      state.usage.totalLatencyMs += latency
      state.usage.lastLatencyMs = latency

      history.push({ role: 'user', content: inbound }, { role: 'assistant', content: completion.text })
      saveHistory(config, key, history)
      await deliver(event, completion.text, {})
    } catch (error) {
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
      // A photo or voice note becomes a described turn rather than disappearing.
      const inbound = summarizeInbound(event.message)
      if (!inbound) return

      // Allowlisting still gates everything, except the two commands that let an outsider be admitted
      // by an owner and see how to ask.
      const command = parseLeadingCommand(inbound)
      if (!allowFrom.has(key)) {
        if (command === 'pair' || command === 'help') {
          queue.chain = queue.chain.then(async () => {
            const result = await commands.run(event, key, inbound)
            if (result?.reply) await sendSegments(config, token, event, [{ type: 'text', data: { text: result.reply } }])
          }).catch(error => log.error(`relay: ${error.message}`))
          return
        }
        log.log(`relay: ignored message from ${key} (not in allowFrom)`)
        return
      }

      if (command) {
        queue.chain = queue.chain.then(async () => {
          const result = await commands.run(event, key, inbound)
          if (result?.reply) await sendSegments(config, token, event, [{ type: 'text', data: { text: result.reply } }])
        }).catch(error => log.error(`relay: ${error.message}`))
        return
      }

      const decision = wakeGate.decide(event, { text: textOf(event.message), senderKey: key })
      if (!decision.wake) {
        state.usage.skipped += 1
        if (decision.reason !== 'duplicate' && decision.reason !== 'self') log.log(`relay: ${key} not woken (${decision.reason}), recorded instead`)
        return
      }

      if (busy.has(key)) log.log(`relay: ${key} still busy, this message waits its turn`)
      busy.add(key)
      queue.chain = queue.chain
        .then(() => process(event, key, inbound, decision.context))
        .catch(error => { busy.delete(key); log.error(`relay: ${error.message}`) })
    })
  }

  return {
    handle,
    config,
    ready: Boolean(token),
    stats,
    wakeGate,
    state,
    allowFrom,
    help: HELP,
    /** Call once the gateway is reachable: without selfUin the relay cannot filter its own echoes. */
    async discoverSelf () {
      const uin = await discoverSelfUin(config.onebotUrl, token, { log })
      if (uin) wakeGate.setSelfUin(uin)
      return uin
    },
  }
}

function parseLeadingCommand (text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('/')) return null
  return (trimmed.slice(1).split(/\s+/)[0] || '').toLowerCase()
}

export function startServer (relay, log = console) {
  const server = http.createServer(relay.handle)
  return new Promise(resolve => server.listen(relay.config.listenPort, relay.config.listenHost, () => {
    const stats = relay.stats()
    log.log(`relay: listening on http://${relay.config.listenHost}:${server.address().port}${relay.config.inboundPath}`)
    log.log(`relay: model ${stats.endpoint}, key ${stats.hasKey ? 'present' : 'none'}, reasoning=${relay.config.llm.reasoningEffort || 'default'}`)
    log.log(`relay: send_msg -> ${relay.config.onebotUrl}, allowFrom=${relay.config.allowFrom.length ? relay.config.allowFrom.join(',') : '(empty, ignoring all)'}`)
    log.log(`relay: stickers=${stats.stickers}, mediaRoots=${relay.config.mediaRoots.join(',') || '(none)'}, chunk limit=${relay.config.maxReplyChars}`)
    log.log(`relay: groups need ${relay.config.atOnlyInGroup ? 'an @ (hard)' : relay.config.requireMention ? '@ or nickname or /listen' : `mention/nickname or ${relay.config.wakeProbability * 100}% sampling`}`)
    relay.discoverSelf().then(uin => { if (uin) log.log(`relay: self QQ = ${uin} (own messages will be ignored)`) }).catch(() => {})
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
    console.log(JSON.stringify(masked, null, 2))
    process.exit(0)
  }
  const relay = createRelay({ config })
  if (!relay.ready) console.warn('relay: starting without a token; inbound requests will get 503')
  await startServer(relay)
}
