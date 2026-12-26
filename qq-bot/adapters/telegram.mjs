// Telegram adapter: the second platform on the bus contract, which is the reason the contract exists.
//
// core/bus.mjs and qq-bot/qq_relay.mjs were not touched to write this file: an inbound Telegram update
// becomes the same normalized Inbound a QQ event becomes, and the same outgoing parts become platform
// calls. Whatever the abstraction is worth, it is worth here.
//
// Verified vs. not verified, stated plainly: the shapes below follow the published Bot API reference -
// the method names (sendMessage, sendPhoto, sendVideo, sendVoice, sendAudio, sendDocument, editMessageText,
// sendChatAction, getUpdates, setWebhook, deleteWebhook, getMe), the Message fields (message_id, chat.type,
// from, entities, photo/voice/audio/document, reply_to_message) and the X-Telegram-Bot-Api-Secret-Token
// header that setWebhook stamps on every delivery. Every one of them is exercised offline against an
// injected fetch in tests/telegram_test.mjs. Nothing in this repository ever reached api.telegram.org:
// there is no Telegram account here either, so no claim in this file is backed by a live round trip.
import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { makeInbound } from '../core/bus.mjs'

export const TELEGRAM_CAPABILITIES = {
  // Quote maps onto the Bot API reply target: reply_to_message_id on the first outgoing call of a send
  // (Bot API 7.0 renamed it reply_parameters; `quoteMode: 'parameters'` emits the new form instead, and
  // tests/telegram_test.mjs asserts both bodies). Neither form was verified against a live account.
  quote: true,
  mediaLocal: true, // multipart upload through Node's built-in FormData/Blob
  mediaUrl: true, // Telegram fetches http(s) media itself
  editMessage: true, // editMessageText
  typingIndicator: true, // sendChatAction, held for ~5 s by the server
  proactive: true, // send() only needs a chat id; core/schedule.mjs gates proactive sends on this claim
  // Telegram has no equivalent of QQ's built-in face codes: there is no Bot API field that renders one.
  // Claiming it would let the relay promise the model a directive that becomes nothing on the wire.
  builtInFaces: false,
}

const DEFAULT_API_BASE = 'https://api.telegram.org'
const DEFAULT_TOKEN_ENV = 'TELEGRAM_BOT_TOKEN'
const MAX_TEXT = 4096 // sendMessage
const MAX_EDIT_TEXT = 4096
const MAX_UPLOAD = { image: 10 * 1024 * 1024, sticker: 10 * 1024 * 1024, voice: 50 * 1024 * 1024, video: 50 * 1024 * 1024, file: 50 * 1024 * 1024 }
// sendVoice is rendered as a voice note only for these containers (Bot API: ogg/opus, mp3, m4a); anything
// else comes back as a 400, so it goes out as sendAudio instead of failing the whole reply.
const VOICE_CONTAINERS = /\.(ogg|oga|opus|mp3|m4a)$/i
const CHAT_ACTIONS = ['typing', 'upload_photo', 'record_video', 'upload_video', 'record_voice', 'upload_voice', 'upload_document', 'choose_sticker', 'find_location', 'startbot']
// The part kinds this adapter can carry. PART_KINDS also lists text, mention and quote, which are rendered
// into the text stream and the reply target, and nothing else.
const SENDABLE_MEDIA = ['image', 'voice', 'video', 'file', 'sticker']

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/opus', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.txt': 'text/plain', '.json': 'application/json',
}

const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" }

const asString = value => String(value ?? '').trim()
const mimeOf = file => MIME_BY_EXT[path.extname(String(file)).toLowerCase()] ?? 'application/octet-stream'

function safeEqual (a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

function headerOf (headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return asString(headers.get(name))
  if (headers[name]) return asString(headers[name])
  const lowered = String(name).toLowerCase()
  for (const key of Object.keys(headers)) if (key.toLowerCase() === lowered) return asString(headers[key])
  return ''
}

/**
 * Telegram signs no body; the only credential on a webhook delivery is the secret you handed to setWebhook,
 * echoed in X-Telegram-Bot-Api-Secret-Token. With no secret configured there is nothing to compare, and an
 * unauthenticated /webhook endpoint lets anyone invent a chat, so the answer is no. `raw` is part of the
 * shared verifyWebhook signature (OneBot 11 HMACs it) and is deliberately unused here.
 */
export function verifyWebhook (raw, headers, secret) {
  if (!secret) return false
  const given = headerOf(headers, 'x-telegram-bot-api-secret-token')
  if (!given) return false
  return safeEqual(given, asString(secret))
}

const MEDIA_FIELDS = ['file_id', 'file_unique_id', 'file_name', 'mime_type', 'duration', 'file_size', 'width', 'height', 'title', 'performer', 'emoji']

/** Platform-native segments: the relay does not download media, but a vision hook needs the file_id. */
function mediaSegmentOf (message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    const largest = message.photo.reduce((best, item) => (((item?.width ?? 0) * (item?.height ?? 0)) >= ((best?.width ?? 0) * (best?.height ?? 0)) ? item : best))
    return { type: 'photo', data: { ...pick(largest), variants: message.photo.length } }
  }
  for (const key of ['voice', 'audio', 'video', 'animation', 'video_note', 'document', 'sticker']) {
    if (message[key]) return { type: key, data: pick(message[key]) }
  }
  if (message.contact) return { type: 'contact', data: { phone_number: asString(message.contact.phone_number), first_name: asString(message.contact.first_name) } }
  if (message.location) return { type: 'location', data: { latitude: message.location.latitude, longitude: message.location.longitude } }
  if (message.poll) return { type: 'poll', data: { question: asString(message.poll.question), options: (message.poll.options ?? []).length } }
  return null
}

const pick = object => Object.fromEntries(MEDIA_FIELDS.filter(field => object?.[field] !== undefined && object?.[field] !== null && object?.[field] !== '').map(field => [field, object[field]]))

/** Media becomes a description, never a dropped turn, in the same words the QQ side uses. */
function describeSegment (segment) {
  const data = segment?.data ?? {}
  switch (segment?.type) {
    case 'photo': return `[user sent a photo${data.width ? ` (${data.width}x${data.height})` : ''}; the relay does not read image content]`
    case 'voice': return `[user sent a voice message${data.duration ? ` (${data.duration}s)` : ''}; the relay does not transcribe it]`
    case 'audio': return `[user sent an audio file${data.file_name || data.title ? `: ${data.file_name || data.title}` : ''}]`
    case 'video': return `[user sent a video${data.duration ? ` (${data.duration}s)` : ''}]`
    case 'animation': return '[user sent an animation (gif)]'
    case 'video_note': return '[user sent a video note]'
    case 'document': return `[user sent a file: ${data.file_name || '(unnamed)'}]`
    case 'sticker': return `[user sent a sticker${data.emoji ? ` ${data.emoji}` : ''}]`
    case 'contact': return '[user shared a contact]'
    case 'location': return '[user sent a location]'
    case 'poll': return `[user sent a poll: ${data.question || '(no question)'}]`
    default: return `[user sent a ${segment?.type || 'message'}]`
  }
}

function normalizedText (message) {
  const pieces = []
  if (message.text) pieces.push(asString(message.text))
  const media = mediaSegmentOf(message)
  if (media) pieces.push(describeSegment(media))
  if (message.caption) pieces.push(asString(message.caption))
  return pieces.filter(Boolean).join('\n')
}

/**
 * Only a mention we can prove belongs to this bot counts as addressing. An unverifiable `@someone` in a
 * group must not wake a model call, so when no username or id is configured atMe stays false; a private
 * chat is addressed by definition, because the Bot API only delivers what the bot is party to.
 */
function addressedTo (message, { selfId, selfUsername, kind }) {
  const username = asString(selfUsername).replace(/^@/, '').toLowerCase()
  const id = asString(selfId)
  if (kind === 'private') return true
  for (const entity of [...(message.entities ?? []), ...(message.caption_entities ?? [])]) {
    const type = String(entity?.type ?? '')
    if (type === 'text_mention' && id && asString(entity?.user?.id) === id) return true
    if (!username) continue
    const source = (message.entities ?? []).includes(entity) ? message.text : message.caption
    const value = String(source ?? '').slice(entity?.offset ?? 0, (entity?.offset ?? 0) + (entity?.length ?? 0)).replace(/^@/, '').toLowerCase()
    if (type === 'mention' && value === username) return true
    // /start@thisbot is an explicit call to this bot; a bare /start in a group is not.
    if (type === 'bot_command' && value.includes('@') && value.split('@')[1] === username) return true
  }
  return false
}

/**
 * One Telegram Update to one Inbound. Anything that is not an answerable conversation message returns
 * null, so callers never have to encode protocol knowledge: edited_message and channel_post would either
 * duplicate a chat turn or have no sender to answer, and callback_query, my_chat_member, inline_query,
 * poll_answer and every newer type are not features of this relay.
 */
export function parseUpdate (update, { selfId = '', selfUsername = '' } = {}) {
  if (!update || typeof update !== 'object') return null
  const message = update.message
  if (!message || typeof message !== 'object') return null
  if (message.new_chat_members || message.left_chat_member || message.pinned_message || message.delete_chat_photo) return null

  const chatType = asString(message.chat?.type)
  // 'channel' has no `from`: a silent-bot channel post is a broadcast, not a conversation turn.
  if (!chatType || chatType === 'channel') return null
  const kind = chatType === 'private' ? 'private' : 'group'
  const media = mediaSegmentOf(message)

  const segments = []
  if (message.text) segments.push({ type: 'text', data: { text: message.text } })
  if (media) segments.push(media)
  if (message.caption) segments.push({ type: 'text', data: { text: message.caption } })

  const replied = message.reply_to_message
  // An anonymous group admin posts with sender_chat and no `from`; the chat is still allowlisted, so the
  // message is kept, with the channel title as the display name instead of a blank sender.
  const senderName = [asString(message.from?.first_name), asString(message.from?.last_name)].filter(Boolean).join(' ')
    || asString(message.from?.username) || asString(message.from?.id)
    || asString(message.sender_chat?.title) || asString(message.sender_chat?.username)
  return makeInbound({
    // Telegram message ids are only unique inside one chat. The relay's dedupe key already carries the
    // chat, and its quote path sends this value straight back as reply_to_message_id, so it stays raw.
    id: asString(message.message_id),
    platform: 'telegram',
    chat: { kind, id: asString(message.chat?.id) },
    sender: {
      id: asString(message.from?.id),
      name: senderName,
      // The Bot API never reports a chat owner here; ownership is the relay's own allowlist decision.
      isOwner: false,
    },
    text: normalizedText(message),
    segments,
    atMe: addressedTo(message, { selfId, selfUsername, kind }),
    poke: false,
    replyTo: replied ? { id: asString(replied.message_id), text: normalizedText(replied) } : null,
    raw: update,
  })
}

/**
 * Render to plain text. Telegram only interprets markup when parse_mode is set, and a half-matched `<b>`
 * or an unescaped MarkdownV2 character makes the whole send fail; with no parse_mode the text arrives
 * literally, so a model's markdown would just show up as noise. This strips a conservative subset.
 *
 * Underscore emphasis is deliberately left alone: `__proto__` and snake_case identifiers are more common
 * in what a model emits than `_italics_` is, and getting that wrong mangles real text.
 */
export function toPlainText (text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    // <br> is a line break, every other tag loses its delimiters and keeps its content.
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][a-z0-9]*(?:\s[^>]*)?>/gi, '')
    .replace(/```[a-z0-9+#-]*\n?/gi, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*\*(?=\S)(.+?[^\s*])\*\*\*/g, '$1')
    .replace(/\*\*(?=\S)(.+?[^\s*])\*\*/g, '$1')
    .replace(/(?<![\w*])\*(?=\S)(.+?[^\s*])\*(?![\w*])/g, '$1')
    .replace(/~~(?=\S)(.+?[^\s~])~~/g, '$1')
    .replace(/&(amp|lt|gt|quot|nbsp|#39);/gi, (_, entity) => HTML_ENTITIES[entity.toLowerCase()] ?? ' ')
    .trim()
}

/** Telegram rejects an over-long message, so the adapter splits at whitespace before the API can. */
function chunkText (text, limit = MAX_TEXT) {
  const chunks = []
  let rest = String(text ?? '')
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    const soft = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf(' '))
    const end = soft > limit * 0.5 ? soft : limit
    chunks.push(rest.slice(0, end).trimEnd())
    rest = rest.slice(end).trimStart()
  }
  if (rest.trim()) chunks.push(rest.trim())
  return chunks.filter(Boolean)
}

/**
 * A send target: an Inbound, a raw update, a scheduler chatKey (`telegram:group:-100...`) or a bare chat
 * id. Proactive sends have no inbound message to read a chat from, so all four have to work.
 */
function chatIdOf (target) {
  if (typeof target === 'string') return target.startsWith('telegram:') ? asString(target.split(':').at(-1)) : asString(target)
  if (!target || typeof target !== 'object') return ''
  const raw = target.raw?.message ?? (target.raw?.update_id ? target.raw?.message : target.raw)
  return asString(target.chat?.id ?? target.chatId ?? target.chat_id ?? raw?.chat?.id)
}

const messageIdOf = target => Number(target?.messageId ?? target?.message_id ?? target?.id)

/**
 * Build the adapter for one bot.
 *
 * Credential discipline: the token is read from `process.env[botTokenEnv]` unless it is handed in, and it
 * is never interpolated into a message, a log line or an error. That matters more here than on QQ because
 * the Bot API puts the token in the request path (and getFile hands out a `file/bot<token>/...` download
 * link): every diagnostic this file emits is origin + method, and every string that could carry an echo
 * from the API goes through redact().
 */
export function createTelegramAdapter ({
  apiBase = DEFAULT_API_BASE,
  botToken,
  botTokenEnv = DEFAULT_TOKEN_ENV,
  webhookSecret,
  webhookSecretEnv = 'TELEGRAM_WEBHOOK_SECRET',
  quoteMode = 'legacy',
  maxUploadBytes = {},
  selfId = '',
  selfUsername = '',
  log = console,
  fetchImpl = globalThis.fetch,
} = {}) {
  const token = asString(botToken ?? process.env[botTokenEnv])
  const secret = asString(webhookSecret ?? (webhookSecretEnv ? process.env[webhookSecretEnv] : ''))
  let botId = asString(selfId)
  let botUsername = asString(selfUsername).replace(/^@/, '')
  let pollOffset = 0

  const note = (level, message) => {
    const fn = log?.[level] ?? log?.info ?? log?.log
    if (typeof fn === 'function') fn.call(log, message)
  }

  // Nothing that leaves this function may contain either credential, including API echoes of our own input.
  const redact = value => {
    let text = String(value ?? '')
    if (token) text = text.split(token).join('[token]')
    if (secret) text = text.split(secret).join('[secret]')
    return text
  }

  const root = () => String(apiBase || DEFAULT_API_BASE).replace(/\/+$/, '')

  // The only URL form this adapter ever prints: scheme + host + port + method.
  const shown = method => {
    try { return `${new URL(root()).origin}/${method}` } catch { return `telegram ${method}` }
  }

  async function call (method, fields = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('telegram: no fetch implementation available')
    if (!token) throw new Error(`telegram: no bot token (set ${botTokenEnv} or pass botToken)`)
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined && value !== null)
    let body
    const headers = {}
    if (entries.some(([, value]) => value?.upload)) {
      const form = new FormData()
      for (const [key, value] of entries) {
        if (value?.upload) form.append(key, new Blob([value.buffer], { type: value.type }), value.name)
        else form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
      }
      // No content-type here: fetch has to set the multipart boundary itself.
      body = form
    } else {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(Object.fromEntries(entries))
    }

    let response
    try {
      response = await fetchImpl(`${root()}/bot${token}/${method}`, { method: 'POST', headers, body })
    } catch (error) {
      // undici writes the request URL, token included, into some of its failure text.
      throw new Error(`${method} ${shown(method)}: ${redact(error?.message ?? error)}`)
    }
    const json = await response?.json?.().catch(() => null)
    if (!response?.ok || json?.ok === false) {
      const detail = json?.description ? `: ${redact(json.description).slice(0, 200)}` : ''
      const error = new Error(`${method} ${shown(method)} -> http ${response?.status ?? 0}${detail}`)
      error.status = response?.status ?? 0
      error.code = json?.error_code ?? response?.status ?? 0
      if (method === 'getUpdates' && error.code === 409) {
        error.message += ' — a webhook is registered; run deleteWebhook() or use the webhook channel, never both'
      }
      throw error
    }
    return json?.result ?? null
  }

  async function uploadOf (part, kind) {
    const file = asString(part.file)
    const buffer = await readFile(file)
    const cap = maxUploadBytes[kind] ?? MAX_UPLOAD[kind] ?? MAX_UPLOAD.file
    if (buffer.length > cap) {
      throw new Error(`telegram: ${path.basename(file)} is ${buffer.length} bytes, over the ${cap} byte limit for ${kind}`)
    }
    return { upload: true, buffer, name: asString(part.name) || path.basename(file), type: mimeOf(file) }
  }

  function quoteFields (id) {
    const numeric = Number(asString(id))
    // A non-numeric id (a chatKey, a QQ message id) cannot become a Telegram reply target, and sending one
    // would fail the whole message rather than just the quote.
    if (!Number.isFinite(numeric) || numeric <= 0) return {}
    return quoteMode === 'parameters' ? { reply_parameters: { message_id: numeric } } : { reply_to_message_id: numeric }
  }

  const capsOf = receiver => (receiver?.capabilities && typeof receiver.capabilities === 'object' ? receiver.capabilities : TELEGRAM_CAPABILITIES)

  async function sendParts (receiver, inbound, parts, opts = {}) {
    const caps = capsOf(receiver)
    const chatId = chatIdOf(inbound ?? opts.target)
    if (!chatId) throw new Error('telegram: send needs a chat id (inbound.chat.id, a chatKey or a bare chat id)')
    const targets = Array.isArray(parts) ? parts : [parts]

    let quote = {}
    const quoted = targets.find(part => part?.kind === 'quote') ?? (opts.replyTo ? { kind: 'quote', id: opts.replyTo } : null)
    if (quoted) {
      if (!caps.quote) note('warn', 'telegram: quote refused (capabilities.quote is false)')
      else quote = quoteFields(quoted.id ?? inbound?.id)
    }

    const sent = []
    let pending = []
    let decorated = false
    const decorate = fields => {
      if (!Object.keys(quote).length || decorated) return fields
      decorated = true
      return { ...fields, ...quote }
    }

    async function flushText () {
      // Adjacent text and mention pieces belong in one bubble: "[at: 1] hello" is one message, not two.
      // A mention attaches to the line before it, or starts one that the next text piece joins.
      const pieces = pending
      pending = []
      const lines = []
      const startedByMention = []
      for (const piece of pieces) {
        const text = asString(piece?.text)
        if (!text) continue
        if (piece.inline && lines.length) { lines[lines.length - 1] = `${lines.at(-1)} ${text}`; continue }
        if (!piece.inline && lines.length && startedByMention.at(-1)) { lines[lines.length - 1] = `${lines.at(-1)} ${text}`; continue }
        lines.push(text)
        startedByMention.push(Boolean(piece.inline))
      }
      const body = lines.filter(Boolean).join('\n')
      if (!body.trim()) return
      for (const chunk of chunkText(toPlainText(body))) {
        const result = await call('sendMessage', decorate({ chat_id: chatId, text: chunk }))
        if (result) sent.push(result)
      }
    }

    for (const part of targets) {
      const kind = String(part?.kind ?? '')
      if (!kind) continue
      if (kind === 'quote') continue // consumed above, it is not a message of its own
      if (kind === 'text') {
        const text = asString(part.text)
        if (text) pending.push({ text })
        continue
      }
      if (kind === 'mention') {
        // A real mention entity needs HTML parse mode, which this adapter refuses to set; a handle in text
        // is the honest degradation, and an unknown id becomes nothing rather than a broken link.
        const handle = asString(part.username).replace(/^@/, '')
        if (!handle) { note('warn', `telegram: mention ${asString(part.id) || '(no id)'} cannot be rendered without HTML parse mode, skipped`); continue }
        pending.push({ text: `@${handle}`, inline: true })
        continue
      }

      if (!SENDABLE_MEDIA.includes(kind)) { note('warn', `telegram: no mapping for part kind "${kind}", skipped`); continue }
      await flushText()
      // Three sources, in the order that costs least: a file_id already on Telegram servers (no upload,
      // and this is why inbound raw segments are kept), then a URL Telegram fetches, then the local file.
      const fileId = asString(part.fileId)
      const url = asString(part.url)
      const file = asString(part.file)
      if (!fileId && !url && !file) { note('warn', `telegram: ${kind} part has no file, url or file_id, skipped`); continue }
      // The capability guards look at the source that would actually be used: a file_id is neither a disk
      // read (mediaLocal) nor a fetch (mediaUrl), it is a reference to something Telegram already holds.
      if (!fileId && url && !caps.mediaUrl) { note('warn', `telegram: ${kind} by url refused (capabilities.mediaUrl is false)`); continue }
      if (!fileId && !url && file && !caps.mediaLocal) { note('warn', `telegram: local ${kind} refused (capabilities.mediaLocal is false)`); continue }
      const value = fileId || url || await uploadOf(part, kind)

      // Telegram renders a photo, a video and a voice note with their own methods; a file_id from an
      // inbound message round-trips without uploading the bytes again.
      let method = 'sendDocument'
      let field = 'document'
      if (kind === 'image') { method = 'sendPhoto'; field = 'photo' }
      else if (kind === 'video') { method = 'sendVideo'; field = 'video' }
      // A QQ sticker is a png/gif, and sendSticker wants webp/tgs: sendPhoto is the surface that renders.
      else if (kind === 'sticker') { method = 'sendPhoto'; field = 'photo' }
      else if (kind === 'voice') {
        // sendVoice only displays ogg/opus, mp3 or m4a as a voice note, and a file_id came from a real
        // voice message. Anything else goes out as an audio file instead of failing the send with a 400.
        const container = file ? VOICE_CONTAINERS.test(file) : Boolean(fileId) || /\.(ogg|oga|opus|mp3|m4a)(\?|$)/i.test(url)
        if (container) { method = 'sendVoice'; field = 'voice' }
        else { method = 'sendAudio'; field = 'audio'; note('warn', 'telegram: voice file is not an ogg/opus/mp3/m4a container, sent as an audio file instead') }
      }

      const fields = { chat_id: chatId }
      // No filename parameter: for an upload the multipart part carries the name, and sendDocument does
      // not document a filename field, so inventing one would be a guess about the API.
      fields[field] = value
      const result = await call(method, decorate(fields))
      if (result) sent.push(result)
    }
    await flushText()
    return sent
  }

  return {
    name: 'telegram',
    capabilities: { ...TELEGRAM_CAPABILITIES },
    verifyWebhook: (raw, headers) => verifyWebhook(raw, headers, secret),
    parse: (update, options = {}) => parseUpdate(update, {
      selfId: asString(options.selfId ?? options.selfUin) || botId,
      selfUsername: asString(options.selfUsername) || botUsername,
    }),
    send (inbound, parts, options = {}) { return sendParts(this, inbound, parts, options) },

    /**
     * Bot API 7.0 renamed the reply target; the relay's quote path only knows the normalized part, so the
     * form is chosen here. Kept as an option because neither form was verified against a live account.
     */
    quoteMode,

    async editMessage (target, text) {
      if (!capsOf(this).editMessage) throw new Error('telegram: editMessage is not declared, refusing to send editMessageText')
      const chatId = chatIdOf(target)
      const messageId = messageIdOf(target)
      if (!chatId || !Number.isFinite(messageId)) throw new Error('telegram: editMessage needs a chat id and a numeric message id')
      const body = toPlainText(text)
      if (body.length > MAX_EDIT_TEXT) throw new Error(`telegram: editMessageText is limited to ${MAX_EDIT_TEXT} characters, got ${body.length}`)
      try {
        return await call('editMessageText', { chat_id: chatId, message_id: messageId, text: body })
      } catch (error) {
        // A stream that re-sends unchanged text is normal; the API calls it a bad request, so it is not one.
        if (/message is not modified/i.test(error.message)) return null
        throw error
      }
    },

    async setTyping (target, action = 'typing') {
      if (!capsOf(this).typingIndicator) throw new Error('telegram: typingIndicator is not declared, refusing to send sendChatAction')
      if (!CHAT_ACTIONS.includes(action)) throw new Error(`telegram: unknown chat action "${redact(action)}"`)
      const chatId = chatIdOf(target)
      if (!chatId) throw new Error('telegram: setTyping needs a chat id')
      return call('sendChatAction', { chat_id: chatId, action })
    },

    /**
     * Long polling, the channel for a relay with no public https port. The offset advances over every
     * update before its handler runs: a poisoned update that throws must not pin the cursor and replay
     * itself forever, which is the failure mode of the naive "advance after success" loop.
     */
    async poll ({ offset, timeout = 25, limit = 100, allowedUpdates, onUpdate, onError } = {}) {
      const from = Number.isFinite(Number(offset)) ? Number(offset) : pollOffset
      const result = await call('getUpdates', {
        offset: from,
        timeout: Math.max(0, Math.min(50, Number(timeout) || 0)),
        limit: Math.max(1, Math.min(100, Number(limit) || 100)),
        allowed_updates: Array.isArray(allowedUpdates) && allowedUpdates.length ? allowedUpdates : undefined,
      })
      const updates = Array.isArray(result) ? result : []
      let handled = 0
      let failed = 0
      for (const update of updates) {
        const id = Number(update?.update_id)
        if (Number.isFinite(id)) pollOffset = Math.max(pollOffset, id + 1)
        if (!onUpdate) continue
        try { await onUpdate(update); handled += 1 } catch (error) {
          failed += 1
          note('error', `telegram: poll handler failed for update ${asString(update?.update_id)}: ${redact(error?.message ?? error)}`)
          if (onError) onError(error, update)
        }
      }
      return { updates, offset: pollOffset, handled, failed }
    },
    pollOffset: () => pollOffset,
    setOffset (next) { if (Number.isFinite(Number(next))) pollOffset = Number(next) },

    /** Register the webhook this relay already serves, including the secret verifyWebhook compares. */
    async setWebhook (url, options = {}) {
      const secretToken = asString(options.secretToken ?? secret)
      const result = await call('setWebhook', {
        url: asString(url),
        secret_token: secretToken || undefined,
        drop_pending_updates: options.dropPendingUpdates ?? undefined,
        max_connections: options.maxConnections ?? undefined,
        allowed_updates: Array.isArray(options.allowedUpdates) && options.allowedUpdates.length ? options.allowedUpdates : undefined,
      })
      if (secretToken) note('info', `telegram: webhook set on ${asString(url)} with a secret token (${secretToken.length} chars, not logged)`)
      else note('warn', 'telegram: webhook set WITHOUT secret_token; inbound updates cannot be authenticated (set ' + webhookSecretEnv + ')')
      return result
    },
    deleteWebhook: (options = {}) => call('deleteWebhook', { drop_pending_updates: options.dropPendingUpdates ?? undefined }),

    /** getMe, and the one place the bot's own identity is learned; parse() needs it for mention matching. */
    async discoverSelf () {
      const me = await call('getMe', {})
      botId = asString(me?.id) || botId
      botUsername = asString(me?.username).replace(/^@/, '') || botUsername
      note('info', `telegram: bot ${botUsername ? `@${botUsername}` : ''}${botId ? ` (id ${botId})` : ''}`)
      return botId
    },
    self: () => ({ id: botId, username: botUsername }),

    // The relay probes `call('get_login_info')` for its account id. Aliasing that one name keeps the
    // existing start-up path working against a second platform without editing the relay.
    call: (method, params = {}) => call(method === 'get_login_info' ? 'getMe' : method, params),
  }
}
