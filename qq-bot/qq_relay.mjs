// QQ relay: platform adapters in, one OpenAI-compatible chat call, rich segments back out.
//
// Deliberately independent of any agent framework: the system prompt is exactly what the persona/config
// says, so nothing from a coding assistant's prompt (tool guide, assistant identity) can leak into a chat
// reply, and no inbound chat message can reach a shell on this machine.
//
//   node qq-bot/qq_relay.mjs              # start the listener
//   node qq-bot/qq_relay.mjs --check      # resolved config with secrets masked, no network calls
//
// Works against a local engine (llama.cpp, Ollama, vLLM, LM Studio) or a hosted one (DeepSeek, OpenAI,
// any compatible provider). Only Node built-ins are used.
import http from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chatCompletion, describeEndpoint, resolveApiKey } from './llm.mjs'
import { formatCapabilityNote, loadStickers, parseRichReply, stickerNames } from './outbound.mjs'
import { splitSegments } from './chunk.mjs'
import { createWakeGate, createDebouncer, createRateLimiter } from './policy.mjs'
import { createCommandRegistry, registerBuiltins } from './core/commands.mjs'
import { createWatch, describeParts } from './core/watch.mjs'
import { createLogger, attempt } from './core/log.mjs'
import { assertAdapter, fitToCapabilities } from './core/bus.mjs'
import { createOneBotAdapter } from './adapters/onebot11.mjs'
import { createSatoriAdapter } from './adapters/satori.mjs'
import { createTelegramAdapter } from './adapters/telegram.mjs'
import { compose, loadPersonas } from './core/personas.mjs'
import { createRouter } from './core/routes.mjs'
import { createMemory } from './core/memory.mjs'
import { createScheduler } from './core/schedule.mjs'
import { describeImage, resolveVisionConfig, visionConfigured } from './core/vision.mjs'
import { createSpeech, resolveSpeechConfig } from './core/speech.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// A .env is a .env: no reason the secret store must live inside one particular tool's home directory.
// Candidates are tried in order; the DSH location stays last so existing setups keep working untouched.
export function envFileCandidates (config = {}) {
  const list = []
  if (process.env.QQ_TOOLKIT_ENV) list.push(process.env.QQ_TOOLKIT_ENV)
  if (config.envFile) list.push(config.envFile)
  list.push(path.join(HERE, '.env'))
  list.push(path.join(os.homedir(), '.env'))
  list.push(path.join(os.homedir(), '.dsh', '.env'))
  return list
}

// readToken only fetches the gateway token; the model key is resolved from process.env, so variables
// that live in an env file (an account grant, say) must be seeded into the environment at start-up.
// The real environment always wins — a file never overrides what the operator exported. First file
// carrying a variable wins, matching readToken's walk. Returns only the keys it actually seeded;
// values are never logged.
export function loadEnvIntoProcess (config = {}) {
  const seen = new Set()
  const seeded = []
  for (const file of envFileCandidates(config)) {
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!match) continue
      const [, name, raw] = match
      if (seen.has(name)) continue
      seen.add(name)
      if (process.env[name] !== undefined) continue
      let value = raw.trim()
      if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1)
      if (!value) continue
      process.env[name] = value
      seeded.push(name)
    }
  }
  return seeded
}

export const DEFAULTS = {
  platform: 'onebot11',
  listenHost: '127.0.0.1',
  listenPort: 3200,
  inboundPath: '/onebot',
  onebotUrl: 'http://127.0.0.1:3000',
  tokenEnv: 'ONEBOT_TOKEN',
  // null means "search the candidates in envFileCandidates". Set a path in relay.config.json to pin one.
  envFile: null,
  allowFrom: [],
  ownerIds: [],
  maxBodyBytes: 65536,
  maxReplyChars: 600,
  historyDir: path.join(HERE, 'sessions'),
  historyMax: 20,
  mediaRoots: [path.join(HERE, 'media')],
  stickerDirs: [path.join(HERE, 'stickers')],
  // Off by default: letting the model name an arbitrary URL makes the *gateway* fetch it, which is an
  // outbound request (and an SSRF surface) that the user on QQ steered. Opt in deliberately.
  allowImageUrls: false,
  quoteReplies: 'group',
  // Long-term memory: off until asked for, because it persists chat text to disk and the privacy surface of
  // that is the operator's call, not the default. dir defaults under qq-bot/memory.
  memory: { enabled: false, recallLimit: 4, promptChars: 900 },
  // Proactive sends. Enabling this means the relay starts a timer that can message a chat with nobody having
  // asked, so it is opt-in and it reuses allowFrom as the destination gate.
  schedule: { enabled: false, tickMs: 60_000, timeZone: 'Asia/Shanghai', limits: { perChatPerHour: 2, globalPerMinute: 1 } },
  // Image understanding and speech recognition are separate providers: a chat model that answers text well
  // often rejects multimodal content arrays outright (measured, see docs/findings.md in model-x-ray), so
  // vision gets its own endpoint and falls back to the chat endpoint only when it is not configured.
  vision: { enabled: false },
  speech: { enabled: false },
  capabilityNote: true,
  preferPlainText: true,
  replyOnError: false,
  // Console watcher: `--watch` or {"watch":{"enabled":true}} prints one line per stage.
  watch: { enabled: false },
  // Ask the endpoint which models it actually serves, and shout if the configured one is not among them.
  // Not hypothetical: probing the local engine with a nonexistent model returned HTTP 200 and a plausible
  // answer (see model-x-ray, docs/findings.md). A typo in `llm.model` therefore does not fail; it quietly
  // changes what answers your chats. Disable with modelProbe:false if the host does not implement /models.
  modelProbe: true,
  logLevel: 'info',
  // Burst merging is off by default: answering each message separately is the predictable behaviour.
  // /debounce 1200 turns it on, which is what a group conversation usually wants.
  debounceMs: 0,
  debounceMaxMs: 6000,
  rateLimit: { perChat: 30, perGlobal: 120, windowMs: 60_000 },
  selfUin: '',
  nicknames: [],
  requireMention: true,
  atOnlyInGroup: false,
  wakeProbability: 0,
  listenDefaultMinutes: 5,
  // Persona files live here when the operator wants per-chat prompts instead of one global systemPrompt.
  personaDir: path.join(HERE, 'personas'),
  // Multi-model routing: null keeps today's single-endpoint behaviour, which must stay the zero-config path.
  routes: null,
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
  out.rateLimit = { ...base.rateLimit, ...(extra.rateLimit || {}) }
  return out
}

export function loadConfig (dir = HERE) {
  const file = path.join(dir, 'relay.config.json')
  try {
    return merge(DEFAULTS, JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`relay: could not read ${file}: ${error.message}`)
    return { ...DEFAULTS, llm: { ...DEFAULTS.llm }, rateLimit: { ...DEFAULTS.rateLimit } }
  }
}

export function readToken (config) {
  const fromEnv = process.env[config.tokenEnv]
  if (fromEnv) return fromEnv
  // Walk every candidate, first file that carries the variable wins. A missing file is not an error;
  // returning null is, and start-up says so.
  for (const file of envFileCandidates(config)) {
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      const match = new RegExp(`^${config.tokenEnv}=(.*)$`).exec(line.trim())
      if (match?.[1]) return match[1]
    }
  }
  return null
}

const historyFile = (config, key) => path.join(config.historyDir, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

function loadHistory (config, key) {
  try { return JSON.parse(readFileSync(historyFile(config, key), 'utf8')) } catch { return [] }
}

function saveHistory (config, key, history) {
  mkdirSync(config.historyDir, { recursive: true })
  writeFileSync(historyFile(config, key), JSON.stringify(history.slice(-config.historyMax)), 'utf8')
}

/** OneBot-native segments (what outbound.mjs builds) to platform-neutral parts (what adapters consume). */
export function segmentsToParts (segments) {
  return (segments ?? []).map(segment => {
    switch (segment.type) {
      case 'text': return { kind: 'text', text: segment.data?.text ?? '' }
      case 'reply': return { kind: 'quote', id: segment.data?.id }
      case 'at': return { kind: 'mention', id: segment.data?.qq }
      case 'image': return { kind: 'image', file: segment.data?.file, url: segment.data?.url }
      case 'record': return { kind: 'voice', file: segment.data?.file, url: segment.data?.url }
      case 'video': return { kind: 'video', file: segment.data?.file, url: segment.data?.url }
      case 'file': return { kind: 'file', file: segment.data?.file, url: segment.data?.url, name: segment.data?.name }
      case 'face': return { kind: 'face', id: Number(segment.data?.id) }
      default: return { kind: 'text', text: '' }
    }
  }).filter(part => part.kind !== 'text' || part.text)
}

/**
 * Build the relay. Every network-facing default is fail-closed: no token answers 503, an empty allowlist
 * ignores every sender, media is restricted to the configured roots, and unmentioned group chatter is
 * recorded rather than answered.
 */
/**
 * Platform name to adapter factory. Before this existed, `platform` in the config was read by nothing: the
 * relay always built a OneBot 11 adapter unless a caller passed one, so `"platform": "satori"` silently kept
 * talking OneBot. An unknown name is now a start-up error that lists the valid ones.
 */
export const ADAPTER_FACTORIES = {
  onebot11: (config, token, logger) => createOneBotAdapter({
    onebotUrl: config.onebotUrl,
    token,
    selfUin: config.selfUin,
    log: logger,
  }),
  satori: (config, token, logger) => createSatoriAdapter({
    baseUrl: config.satori?.baseUrl ?? 'http://127.0.0.1:5600',
    token: config.satori?.token || token,
    tokenEnv: config.satori?.tokenEnv ?? 'SATORI_TOKEN',
    platform: config.satori?.platform ?? 'qq',
    selfId: config.satori?.selfId ?? config.selfUin ?? '',
    log: logger,
  }),
  telegram: (config, token, logger) => createTelegramAdapter({
    apiBase: config.telegram?.apiBase,
    botToken: config.telegram?.botToken ?? '',
    botTokenEnv: config.telegram?.botTokenEnv ?? 'TELEGRAM_BOT_TOKEN',
    webhookSecret: config.telegram?.webhookSecret ?? token,
    webhookSecretEnv: config.telegram?.webhookSecretEnv ?? 'TELEGRAM_WEBHOOK_SECRET',
    selfId: config.telegram?.selfId ?? '',
    log: logger,
  }),
}

export function createRelay ({ config = loadConfig(), token = readToken(config), log, adapter, watchSink } = {}) {
  const logger = log instanceof Object && typeof log.level === 'function' ? log : createLogger({ level: config.logLevel, sink: log ?? console })

  const platform = String(config.platform || 'onebot11')
  const factory = ADAPTER_FACTORIES[platform]
  if (!adapter && !factory) {
    throw new Error(`relay: unknown platform "${platform}" (choose one of: ${Object.keys(ADAPTER_FACTORIES).join(', ')})`)
  }
  const activeAdapter = assertAdapter(adapter ?? factory(config, token, logger))

  const allowFrom = new Set((config.allowFrom || []).map(String))
  const ownerIds = new Set((config.ownerIds || []).map(String))
  const state = {
    allowFrom,
    ownerIds,
    codes: new Map(),
    model: { verified: 'unprobed', offered: 0 },
    startedAt: Date.now(),
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, totalLatencyMs: 0, lastLatencyMs: 0, skipped: 0, limited: 0, errors: 0 },
  }
  const library = loadStickers(config.stickerDirs)
  const busy = new Set()
  let queue = Promise.resolve()

  // Personas are optional capability, never a start-up precondition: a missing, unreadable or misnamed
  // persona directory has to degrade to the global systemPrompt and say so once.
  let personas
  try {
    personas = loadPersonas(config.personaDir || path.join(HERE, 'personas'), { log: logger })
  } catch (error) {
    logger.warn(`relay: personas disabled (${error.message})`)
    personas = { personaFor: () => null, list: () => [], resolve: () => { throw new Error('personas are disabled') }, setForChat () {}, clearForChat () {}, stats: () => ({ disabled: true }) }
  }
  const router = createRouter(config.routes, { defaultLlm: config.llm, log: logger })
  for (const problem of router.validate()) logger.warn(`relay: route config: ${problem}`)

  // The sink is injected rather than swapped after construction: reassigning relay.watch would leave the
  // closure using the original watcher, and the caller would see nothing (a mistake already made once here).
  const watch = createWatch({ enabled: Boolean(config.watch?.enabled), show: config.watch?.stages, sink: watchSink })
  const wakeGate = createWakeGate(
    { selfUin: config.selfUin, nicknames: config.nicknames, requireMention: config.requireMention, atOnlyInGroup: config.atOnlyInGroup, wakeProbability: config.wakeProbability, listenDefaultMinutes: config.listenDefaultMinutes },
    { log: logger },
  )
  const limiter = createRateLimiter(config.rateLimit)
  let debounceMs = config.debounceMs ?? 0
  const debouncer = createDebouncer({ windowMs: Math.max(1, debounceMs), maxWaitMs: config.debounceMaxMs ?? 6000 })

  const stats = () => ({
    platform: activeAdapter.name,
    endpoint: describeEndpoint(config.llm),
    hasKey: Boolean(resolveApiKey(config.llm)),
    chats: busy.size,
    stickers: stickerNames(library).length,
    listening: wakeGate.recent().chats,
    deduped: wakeGate.recent().deduped,
    debounced: debouncer.chats().length,
    limits: limiter.stats(),
    usage: state.usage,
    capabilities: activeAdapter.capabilities,
    modelVerified: state.model.verified,
    debounceMs,
    personas: personas.stats?.() ?? { loaded: 0 },
    routes: router.stats?.() ?? { profiles: 0 },
    memory: memory ? { enabled: true, ...(memory.stats?.() ?? {}) } : { enabled: false },
    schedule: scheduler ? { enabled: true, ...(scheduler.stats?.() ?? {}) } : { enabled: false },
    vision: visionCfg ? { enabled: true, endpoint: describeEndpoint(visionCfg) } : { enabled: Boolean(config.vision?.enabled), configured: false },
    speech: speech ? { enabled: true, ...(speech.stats?.() ?? {}) } : { enabled: Boolean(config.speech?.enabled) },
  })

  // Memory and the scheduler are optional capabilities with the same degradation rule as personas: a bad
  // directory, an unwritable path or an unavailable module must warn and disable the feature, never stop the
  // relay from starting. Both were fully implemented and tested but had no call site at all until here.
  let memory = null
  if (config.memory?.enabled) {
    try {
      memory = createMemory({ dir: config.memory.dir || path.join(HERE, 'memory'), log: logger, config: config.memory.config ?? {} })
      logger.info(`relay: memory enabled (dir ${config.memory.dir || path.join(HERE, 'memory')}, recall limit ${config.memory.recallLimit})`)
    } catch (error) {
      logger.warn(`relay: memory disabled (${error.message})`)
      memory = null
    }
  }

  let scheduler = null
  if (config.schedule?.enabled) {
    try {
      scheduler = createScheduler({
        store: config.schedule.store || path.join(HERE, 'schedule'),
        // A scheduled send has no inbound message to reply to, so the chat key is拆ed back into the shape the
        // adapter expects. allowFrom is the gate: an unnamed destination is how a bot starts shouting.
        sender: async (chatKey, text) => {
          const split = String(chatKey).lastIndexOf(':')
          const kind = split > 0 ? chatKey.slice(0, split) : 'private'
          const id = split > 0 ? chatKey.slice(split + 1) : chatKey
          const result = await attempt(`schedule:send ${chatKey}`, logger,
            () => activeAdapter.send({ chat: { kind, id }, chatKey, id: null, segments: [] }, [{ kind: 'text', text: String(text) }]),
            { refSeed: `sched|${chatKey}` })
          if (!result.ok) throw result.error
          watch.gateway({ to: chatKey, source: 'schedule', chars: String(text).length })
          state.usage.sent += 1
        },
        isAllowed: chatKey => allowFrom.has(chatKey),
        // Without this the scheduler would happily queue sends on an adapter that cannot start a conversation.
        capabilities: activeAdapter.capabilities,
        timeZone: config.schedule.timeZone,
        limits: config.schedule.limits,
        log: logger,
      })
      logger.info(`relay: scheduler enabled (tick ${config.schedule.tickMs} ms, tz ${config.schedule.timeZone}, limits ${JSON.stringify(config.schedule.limits)})`)
    } catch (error) {
      logger.warn(`relay: scheduler disabled (${error.message})`)
      scheduler = null
    }
  }

  // Vision and ASR were fully implemented and tested but had no call site, exactly like memory and the
  // scheduler before them. They are optional here too: a missing provider, a down endpoint or an oversized
  // file must add nothing to the prompt and must never stop the answer.
  let visionCfg = null
  if (config.vision?.enabled) {
    visionCfg = resolveVisionConfig(config, config.llm)
    if (!visionConfigured(visionCfg)) {
      logger.warn('relay: vision enabled but not configured (set vision.baseURL and vision.model); image captions disabled')
      visionCfg = null
    } else {
      logger.info(`relay: vision enabled via ${describeEndpoint(visionCfg)}`)
    }
  }
  let speech = null
  if (config.speech?.enabled) {
    try {
      const resolved = resolveSpeechConfig({ ...config.speech, mediaRoots: config.mediaRoots })
      speech = createSpeech({ ...resolved, outDir: resolved.speechOutDir, log: logger })
      logger.info(`relay: speech enabled (tts: ${speech.ttsConfigured() ? 'on' : 'off'}, asr: ${speech.asrConfigured() ? 'on' : 'off'})`)
    } catch (error) {
      logger.warn(`relay: speech disabled (${error.message})`)
      speech = null
    }
  }

  const registry = createCommandRegistry({ log: logger })
  registerBuiltins(registry, state, {
    wakeGate,
    config,
    stats,
    logger,
    clearHistory: key => { try { rmSync(historyFile(config, key)) } catch { /* nothing stored yet */ } },
    setDebounceMs: ms => { debounceMs = ms },
    memory: memory ?? undefined,
    scheduler: scheduler ?? undefined,
    rememberText: async ({ text, chatKey, kind = 'fact', pinned = false }) => {
      if (!memory) return { reply: 'memory is off; set memory.enabled in relay.config.json.' }
      const saved = await memory.remember({ text, chatKey, kind, pinned, source: 'command' })
      if (!saved.ok) return { reply: `not stored (${saved.reason}${saved.detail ? `: ${saved.detail}` : ''}).` }
      return { reply: `remembered (${saved.id}).` }
    },
    scheduleTask: spec => {
      if (!scheduler) return { reply: 'the scheduler is off; set schedule.enabled in relay.config.json.' }
      try {
        const task = scheduler.create(spec)
        return { reply: `scheduled ${task.id}: ${task.text ?? task.generatorName ?? ''}`.trim() }
      } catch (error) {
        // The scheduler raises for "no future slot" when quiet hours cover every firing of the rule; that
        // message is the operator-facing answer, not a stack trace.
        return { reply: `could not schedule: ${error.message}` }
      }
    },
  })
  const commands = {
    registry,
    isOwner: key => ownerIds.has(key) || ownerIds.has(key.split(':')[1] ?? ''),
    run: (inbound, chatKey) => registry.run(registry.match(inbound.text), {
      chatKey,
      inbound,
      text: inbound.text,
      isOwner: ownerIds.has(chatKey) || ownerIds.has(String(inbound.sender?.id ?? '')),
      allowlisted: allowFrom.has(chatKey),
    }),
  }

  if (!token) logger.warn('relay: no token (set ' + config.tokenEnv + ' or add it to one of: ' + envFileCandidates(config).join(', ') + '); inbound requests will be refused')
  if (!allowFrom.size) logger.warn('relay: allowFrom is empty, every inbound message will be ignored (owners can /allow, strangers can /pair <CODE>)')
  if (!config.llm.model) logger.warn('relay: llm.model is empty; set it in relay.config.json')
  // Say it out loud once at start-up: a non-loopback endpoint means every chat leaves this machine.
  try {
    const endpointUrl = new URL(config.llm.baseURL)
    if (!/^(127\.|localhost|::1$|\[::1\])/.test(endpointUrl.hostname)) {
      logger.warn(`relay: model endpoint ${endpointUrl.host} is NOT loopback — chat text, images and voice you send will leave this machine`)
    }
  } catch { /* loadConfig already reports a malformed endpoint */ }

  // The vocabulary note must describe the platform actually in use, not the OneBot 11 ideal: a directive
  // the adapter will refuse should never be offered to the model.
  const adapterCaps = activeAdapter.capabilities ?? {}
  const capabilityNote = config.capabilityNote
    && (library.size || config.mediaRoots.length || config.allowImageUrls || adapterCaps.builtInFaces)
    ? formatCapabilityNote({
      library,
      allowUrls: config.allowImageUrls,
      mediaRoots: config.mediaRoots,
      faces: !!adapterCaps.builtInFaces,
      quotes: !!adapterCaps.quote,
    })
    : ''

  async function outbound (inbound, segments) {
    const parts = fitToCapabilities(activeAdapter, segmentsToParts(segments), { onRefused: error => logger.warn(`relay: ${error.message}`) })
    if (!parts.length) return 0
    let sent = 0
    for (const chunk of splitSegments(segments, config.maxReplyChars)) {
      const result = await attempt(`send via ${activeAdapter.name}`, logger, () => activeAdapter.send(inbound, segmentsToParts(chunk)), { refSeed: inbound.chatKey })
      if (!result.ok) throw result.error
      sent += 1
      watch.outbound({ chat: inbound.chatKey, msg: inbound.id, parts: describeParts(segmentsToParts(chunk)) })
    }
    if (sent > 1) logger.info(`relay: reply split into ${sent} messages`)
    return sent
  }

  /**
   * Turn inbound image and voice segments into text the chat model can use.
   * Returns note strings; every failure path yields a log line and no note, so a down provider costs a
   * caption, never an answer.
   */
  async function describeMedia (inbound) {
    const notes = []
    for (const segment of inbound.segments ?? []) {
      const type = segment?.type
      const target = { url: String(segment?.data?.url ?? segment?.url ?? '').trim(), file: String(segment?.data?.file ?? segment?.file ?? '').trim() }
      if (!target.url && !target.file) continue
      if (type === 'image') {
        if (!visionCfg) continue
        const where = target.file ? { file: target.file } : { url: target.url }
        const result = await describeImage(visionCfg, where, { log: logger, roots: config.mediaRoots })
        if (result.available && result.text) notes.push(`[image: ${result.text}]`)
        else logger.warn(`relay: image not described (${result.reason})`)
        watch.model({ chat: inbound.chatKey, media: 'image', ok: result.available === true })
      } else if (type === 'record' || type === 'voice') {
        if (!speech?.asrConfigured()) continue
        const where = target.file ? { file: target.file } : { url: target.url }
        const result = await speech.transcribe(where)
        if (result.available && result.text) notes.push(`[voice transcript: ${result.text}]`)
        else logger.warn(`relay: voice not transcribed (${result.reason})`)
        watch.model({ chat: inbound.chatKey, media: 'asr', ok: result.available === true })
      }
    }
    return notes
  }

  async function answer (inbound, batch, context = []) {
    const texts = (batch ?? [inbound]).map(item => item.text)
    const history = loadHistory(config, inbound.chatKey)
    // Per-chat persona when the operator configured one, otherwise the global systemPrompt. compose()
    // returns the fallback on a missing persona so a bad file never takes the bot down.
    const persona = personas.personaFor?.(inbound.chatKey) ?? null
    const systemContent = compose(persona, { capabilityNote, fallback: config.systemPrompt }) || config.systemPrompt
    const messages = [{ role: 'system', content: systemContent }]
    if (context.length) {
      messages.push({ role: 'system', content: 'Recent messages in this chat you did not answer, oldest first:\n' + context.slice(-40).map(item => `${item.from}: ${item.text}`).join('\n') })
    }
    // Long-term memory: recall for this chat only (the module's GLOBAL_CHAT default would publish a private
    // conversation into every other chat), then tell the store which entries were actually used so they age
    // by their usefulness rather than their age alone.
    let recalled = []
    if (memory) {
      try {
        recalled = await memory.recall(texts.join('\n'), { chatKey: inbound.chatKey, limit: config.memory.recallLimit, isOwner: ownerIds.has(inbound.chatKey) || ownerIds.has(String(inbound.sender?.id ?? '')) })
        if (recalled.length) {
          const block = recalled.map(item => `- ${item.text}`).join('\n')
          messages.splice(1, 0, { role: 'system', content: `Things remembered about this chat from earlier conversations (they may be out of date; do not contradict the user's present statement):\n${block}`.slice(0, config.memory.promptChars) })
          memory.noteHits(recalled.map(item => item.id))
          watch.model({ chat: inbound.chatKey, memory: recalled.length })
        }
      } catch (error) {
        logger.warn(`relay: recall failed for ${inbound.chatKey} (${error.message}); answering without memory`)
      }
    }

    const mediaNotes = await describeMedia(inbound)
    const userContent = [texts.length > 1 ? texts.join('\n') : texts[0], ...mediaNotes].filter(Boolean).join('\n')
    messages.push(...history, { role: 'user', content: userContent })

    // Persona fields layer on top of the routed profile: routing decides the endpoint and key, the
    // persona decides voice and generation shape.
    const shape = base => {
      const merged = { ...base }
      if (persona?.model) merged.model = persona.model
      if (persona?.reasoningEffort != null) merged.reasoningEffort = persona.reasoningEffort
      if (persona?.temperature != null) merged.temperature = persona.temperature
      return merged
    }
    const needs = (inbound.segments ?? []).some(part => part?.type === 'image') ? ['vision'] : []
    const routed = (router.candidates?.(inbound, needs) ?? []).map(shape)
    // Without a routes block this is exactly one attempt on config.llm: the zero-config path is unchanged.
    const attempts = routed.length ? routed : [shape(config.llm)]

    const started = Date.now()
    watch.model({ chat: inbound.chatKey, msg: inbound.id, profile: describeEndpoint(attempts[0]?.llm ?? config.llm), stage: 'start' })
    let completion = null
    for (const [index, llm] of attempts.entries()) {
      const result = await attempt(`model ${llm.model}`, logger, () => chatCompletion(llm, messages, { log: logger }), { refSeed: `${inbound.chatKey}|${index}` })
      if (result.ok) { completion = result.value; break }
      if (index + 1 < attempts.length) logger.warn(`relay: ${describeEndpoint(llm)} failed, falling through to the next profile`)
    }
    if (!completion) {
      const backoff = limiter.noteFailure(inbound.chatKey)
      state.usage.errors += 1
      logger.error(`relay: cooldown ${backoff} ms after failure for ${inbound.chatKey}`)
      if (config.replyOnError) await outbound(inbound, [{ type: 'text', data: { text: 'Could not answer that one.' } }]).catch(() => {})
      return
    }
    const latency = Date.now() - started
    watch.model({ chat: inbound.chatKey, ms: latency, in: completion.usage?.prompt_tokens ?? '?', out: completion.usage?.completion_tokens ?? '?', chars: completion.text.length })
    limiter.noteSuccess(inbound.chatKey)
    state.usage.calls += 1
    state.usage.promptTokens += completion.usage?.prompt_tokens ?? 0
    state.usage.completionTokens += completion.usage?.completion_tokens ?? 0
    state.usage.totalLatencyMs += latency
    state.usage.lastLatencyMs = latency

    const parsed = parseRichReply(completion.text, { library, mediaRoots: config.mediaRoots, allowUrls: config.allowImageUrls })
    if (parsed.rejected.length) logger.warn(`relay: refused directives from the model: ${parsed.rejected.join(', ')}`)
    const segments = parsed.segments.length ? parsed.segments : [{ type: 'text', data: { text: completion.text } }]
    const wantQuote = parsed.flags.reply || config.quoteReplies === 'always' || (config.quoteReplies === 'group' && inbound.chat.kind === 'group')
    if (wantQuote && inbound.id) segments.unshift({ type: 'reply', data: { id: String(inbound.id) } })

    history.push({ role: 'user', content: userContent }, { role: 'assistant', content: completion.text })
    saveHistory(config, inbound.chatKey, history)
    // Store after a successful answer: a failed generation should not leave a half-truth in long-term memory.
    // remember() refuses sensitive text and duplicates on its own, so this is best-effort by design.
    if (memory) {
      for (const text of texts) {
        await memory.remember({ text, chatKey: inbound.chatKey, source: 'qq' }).catch(error => logger.warn(`relay: remember failed (${error.message})`))
      }
    }
    await outbound(inbound, segments)
  }

  // Probe the catalogue rather than trusting the config string. `unknown` is a distinct answer on purpose:
  // a host without /models is not the same situation as a host that lists models and does not list yours.
  async function probeModel () {
    if (!config.modelProbe) { state.model.verified = 'disabled'; return state.model }
    if (config.llm.api === 'anthropic') {
      // Account grants are scoped to /messages — the catalogue refuses them (measured: 401), so a
      // probe here would only ever log noise. The first real reply verifies the model name instead.
      state.model.verified = 'skipped-anthropic'
      logger.info('relay: anthropic account channel exposes no readable catalogue; skipping the model probe')
      return state.model
    }
    const target = String(config.llm.model || '')
    try {
      const key = resolveApiKey(config.llm)
      const url = new URL('models', String(config.llm.baseURL).endsWith('/') ? config.llm.baseURL : `${config.llm.baseURL}/`)
      const response = await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(8000) })
      if (!response.ok) {
        state.model.verified = 'unknown'
        logger.warn(`relay: ${describeEndpoint(config.llm)} /models answered http ${response.status}; cannot confirm model "${target}" exists`)
        return state.model
      }
      const json = await response.json().catch(() => null)
      const ids = Array.isArray(json?.data) ? json.data.map(m => String(m?.id ?? '')).filter(Boolean) : []
      if (!ids.length) { state.model.verified = 'unknown'; logger.warn(`relay: /models returned no ids; cannot confirm model "${target}"`); return state.model }
      if (ids.includes(target)) { state.model.verified = 'listed'; state.model.offered = ids.length; return state.model }
      state.model.verified = 'missing'
      state.model.offered = ids.length
      logger.error(`relay: model "${target}" is not in the endpoint's list (${ids.length} offered: ${ids.slice(0, 6).join(', ')}${ids.length > 6 ? '…' : ''}). Some hosts answer anyway with a different model: fix llm.model before trusting any reply.`)
    } catch (error) {
      state.model.verified = 'unknown'
      logger.warn(`relay: model probe failed (${error.message}); the configured model name is unverified`)
    }
    return state.model
  }

  async function handle (req, res) {
    const reply = (status, object) => {
      const text = JSON.stringify(object)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    if (req.method !== 'POST') return reply(405, { error: 'POST only' })
    if (!token) return reply(503, { error: 'no token: set the tokenEnv variable or add it to the envFile' })

    // Async iteration works for a real IncomingMessage and for the iterator streams the tests and the
    // demo feed it; the event-emitter form only worked for one of the three.
    const chunks = []
    let size = 0
    let overflow = false
    try {
      for await (const chunk of req) {
        size += chunk.length
        if (size > config.maxBodyBytes) { overflow = true; chunks.length = 0; break }
        chunks.push(chunk)
      }
    } catch (error) {
      return reply(400, { error: `request body could not be read: ${error.message}` })
    }
    if (overflow) return reply(400, { error: 'body over the size cap' })
    const raw = Buffer.concat(chunks)
    if (!activeAdapter.verifyWebhook) {
      // 501, not 401: the operator configured a pushing transport, so there is no signed webhook to accept.
      // Reporting "bad token" here sends people hunting for a token mismatch that does not exist.
      return reply(501, { error: `${activeAdapter.name} delivers events over its own stream; this route is not an inbound transport` })
    }
    if (!activeAdapter.verifyWebhook(raw, req.headers)) return reply(401, { error: 'bad token' })

    let event
    try { event = JSON.parse(raw.toString('utf8')) } catch { return reply(400, { error: 'expected a JSON body' }) }
    if (!event || typeof event !== 'object') return reply(400, { error: 'expected a JSON object' })
    reply(200, {})

    // Everything past the HTTP concerns lives in route(), because a WebSocket or long-poll inbound has no
    // req/res at all. Duplicating the pipeline would give each platform its own wake policy, limiter and
    // allowlist - and those would drift apart within a month.
    return route(event)
  }

  /** One platform event in, one decision out. Safe to call from any transport. */
  async function route (event) {
    const inbound = activeAdapter.parse(event, { selfUin: wakeGate.selfUin() })
    if (!inbound) return null
    const chatKey = activeAdapter.name === 'onebot11'
      ? `${inbound.chat.kind}:${inbound.chat.id}`
      : `${inbound.platform}:${inbound.chat.kind}:${inbound.chat.id}`
    // One key everywhere: history files, allowlist, wake buffer and rate buckets must agree, otherwise
    // the same chat silently gets two identities.
    inbound.chatKey = chatKey
    if (!inbound.text) return null
    watch.inbound({ chat: chatKey, from: inbound.sender.id, msg: inbound.id, chars: inbound.text.length, at: inbound.atMe ? 1 : 0, media: (inbound.segments ?? []).filter(s => s?.type && s.type !== 'text').length })

    const matched = registry.match(inbound.text)
    if (!allowFrom.has(chatKey) && !(matched?.entry && matched.entry.permission === 'anyone')) {
      logger.info(`relay: ignored message from ${chatKey} (not in allowFrom)`)
      watch.ignored({ chat: chatKey, reason: 'not-allowlisted' })
      return null
    }
    if (matched) {
      watch.command({ chat: chatKey, command: matched.name ?? '' })
      queue = queue.then(async () => {
        const result = await commands.run(inbound, chatKey)
        if (result?.reply) await outbound(inbound, [{ type: 'text', data: { text: result.reply } }])
      }).catch(error => logger.error(`relay: ${error.message}`))
      return inbound
    }

    const decision = wakeGate.decide(inbound, { text: inbound.text, senderKey: chatKey })
    if (!decision.wake) {
      state.usage.skipped += 1
      if (decision.reason !== 'duplicate' && decision.reason !== 'self') {
        logger.info(`relay: ${chatKey} not woken (${decision.reason}), recorded instead`)
        watch.notWoken({ chat: chatKey, reason: decision.reason, buffered: wakeGate.buffered(chatKey).length })
      }
      return null
    }
    const allowance = limiter.check(chatKey)
    if (!allowance.allowed) {
      state.usage.limited += 1
      logger.warn(`relay: rate limited ${chatKey} (${allowance.reason}, retry in ${Math.round((allowance.retryAfterMs ?? 0) / 1000)}s)`)
      return null
    }

    if (busy.has(chatKey)) logger.info(`relay: ${chatKey} still busy, this message waits its turn`)
    busy.add(chatKey)

    const dispatch = batch => {
      queue = queue.then(() => answer(inbound, batch, decision.context)).catch(error => logger.error(`relay: ${error.message}`))
    }
    if (debounceMs > 0) debouncer.add(chatKey, inbound, batch => { busy.delete(chatKey); dispatch(batch) })
    else { busy.delete(chatKey); dispatch([inbound]) }
    return inbound
  }

  /**
   * Drive an inbound stream from an adapter that pushes or polls (Satori over WebSocket, Telegram over
   * getUpdates). Adapters without such a method return null: an HTTP webhook platform needs no driver.
   */
  function startStream (options = {}) {
    const onEvent = event => { route(event).catch(error => logger.error(`relay: ${error.message}`)) }
    if (activeAdapter.subscribe) {
      // a pushing transport: the adapter owns reconnection and hands back a controller
      const controller = activeAdapter.subscribe(onEvent, options)
      logger.info(`relay: inbound stream opened for platform ${activeAdapter.name}`)
      return controller
    }
    if (activeAdapter.poll) {
      // a pulling transport whose poll() is a single round, not a loop with a stop(): the relay owns the
      // interval. Errors back off instead of spinning, and one bad update must not stop the loop.
      const intervalMs = Math.max(250, Number(options.intervalMs ?? 1000))
      let stopped = false
      let failures = 0
      const timer = setInterval(async () => {
        if (stopped) return
        try {
          await activeAdapter.poll({ onUpdate: onEvent, timeout: options.timeoutSec ?? 0, allowedUpdates: options.allowedUpdates })
          failures = 0
        } catch (error) {
          failures += 1
          const wait = Math.min(30_000, intervalMs * 2 ** failures)
          logger.warn(`relay: ${activeAdapter.name} poll failed (${error.message}); retrying in ${wait} ms`)
          timer.interval = wait
        }
      }, intervalMs)
      timer.unref?.()
      logger.info(`relay: inbound polling started for platform ${activeAdapter.name} (every ${intervalMs} ms)`)
      return {
        stop () {
          stopped = true
          clearInterval(timer)
        },
      }
    }
    return null
  }

  return {
    handle,
    ingest: route,
    startStream,
    config,
    logger,
    adapter: activeAdapter,
    ready: Boolean(token),
    stats,
    probeModel,
    wakeGate,
    limiter,
    debouncer,
    registry,
    watch,
    memory,
    scheduler,
    visionCfg,
    speech,
    allowFrom,
    state,
    debounceWindow: () => debounceMs,
    setDebounceMs (ms) { debounceMs = Math.max(0, Number(ms) || 0) },
    async discoverSelf () {
      if (typeof activeAdapter.call !== 'function') return ''
      try {
        const data = await activeAdapter.call('get_login_info', {})
        const uin = String(data?.user_id ?? data?.uin ?? '')
        if (uin) wakeGate.setSelfUin(uin)
        return uin
      } catch (error) {
        logger.warn(`relay: could not discover the account id (${error.message}); own-message filtering stays off`)
        return ''
      }
    },
  }
}

export function startServer (relay, log = console) {
  const server = http.createServer(relay.handle)
  return new Promise(resolve => server.listen(relay.config.listenHost === undefined ? 3200 : relay.config.listenPort, relay.config.listenHost, () => {
    const stats = relay.stats()
    log.log(`relay: listening on http://${relay.config.listenHost}:${server.address().port}${relay.config.inboundPath}`)
    log.log(`relay: platform=${stats.platform} model=${stats.endpoint} key=${stats.hasKey ? 'present' : 'none'} reasoning=${relay.config.llm.reasoningEffort || 'default'}`)
    log.log(`relay: capabilities ${Object.entries(stats.capabilities).filter(([, v]) => v).map(([k]) => k).join(', ') || '(text only)'}`)
    log.log(`relay: allowFrom=${relay.config.allowFrom.length ? relay.config.allowFrom.join(',') : '(empty, ignoring all)'} chunk=${relay.config.maxReplyChars} debounce=${stats.debounceMs}ms`)
    log.log(`relay: wake=${relay.config.requireMention ? 'mention/nickname/listen' : `mention/nickname/listen or ${relay.config.wakeProbability * 100}% sampling`}, rate=${JSON.stringify(relay.config.rateLimit)}`)
    relay.discoverSelf().then(uin => { if (uin) log.log(`relay: account id ${uin} (own messages will be ignored)`) }).catch(() => {})
    // Report the model name before any traffic: a wrong id is the cheapest mistake to make and the hardest
    // to notice, because a fabrication looks exactly like an answer.
    relay.probeModel().then(model => { if (model.verified === 'listed') log.log(`relay: model listed by the endpoint (${model.offered} offered)`) }).catch(() => {})
    // A pushing transport (Satori WebSocket, Telegram long poll) has no webhook to receive: the HTTP route
    // answers 501 in that case rather than 401, so "wrong token" is never shown for "this transport has no
    // HTTP inbound at all".
    if (!relay.adapter.verifyWebhook) {
      log.log(`relay: platform ${relay.stats().platform} has no HTTP inbound; the event stream drives the pipeline`)
    }
    const stream = relay.startStream()
    relay.stream = stream
    resolve(server)
  }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const config = loadConfig()
  // Seed env-file variables before anything resolves a key: the model credential may live in the
  // env file rather than the shell. Only key names are logged, never values.
  const seeded = loadEnvIntoProcess(config)
  if (seeded.length) console.log(`relay: loaded ${seeded.length} variable(s) from env files: ${seeded.join(', ')}`)
  if (process.argv.includes('--check')) {
    const token = readToken(config)
    const masked = JSON.parse(JSON.stringify(config))
    masked.token = token ? `<${token.length} chars>` : '<missing>'
    const key = resolveApiKey(config.llm)
    masked.llm.apiKey = key ? `<${key.length} chars>` : '<none>'
    masked.llm.apiKeyEnv = config.llm.apiKeyEnv || '<unset>'
    console.log(JSON.stringify(masked, null, 2))
    process.exit(0)
  }
  const relay = createRelay({ config })
  if (process.argv.includes('--watch')) relay.watch.setEnabled(true)
  if (!relay.ready) console.warn('relay: starting without a token; inbound requests will get 503')
  const server = await startServer(relay)
  let ticker = null
  if (relay.scheduler) {
    // unref() so a scheduled-send timer never keeps the process alive on its own; the HTTP server owns lifetime.
    ticker = setInterval(() => { relay.scheduler.tick().catch(error => console.warn(`relay: scheduler tick failed: ${error.message}`)) }, config.schedule.tickMs)
    ticker.unref()
    relay.scheduler.tick().catch(() => {})
  }
  const shutdown = () => {
    if (ticker) clearInterval(ticker)
    relay.stream?.stop?.()
    relay.scheduler?.stop?.()
    server.close()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
