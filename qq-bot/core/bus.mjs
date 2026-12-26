// Platform adapter contract. The relay core must never know what a `message_id` or a `group_id` is.
//
// Every platform adapter translates its wire format into one normalized `Inbound` shape and exposes a
// small send surface plus an explicit capability list. Capabilities are declared, not assumed: quoting,
// media upload and editing a sent message differ per platform, and code that guesses produces features
// that fail in someone else's chat client.
//
//   Inbound  {
//     id,                 stable message id for dedupe (string)
//     platform,           'onebot11' | 'telegram' | ...
//     chat: { kind, id }, kind is 'private' or 'group'
//     sender: { id, name, isOwner },
//     text,               normalized plain text (media described, never dropped)
//     segments: [ {type, data} ],   platform-native parts, for download/vision hooks
//     atMe, poke,         addressing signals
//     replyTo: { id, text } | null,
//     raw                 original payload, kept for debugging only
//   }
//
//   Adapter  {
//     name,
//     capabilities: { quote, mediaLocal, mediaUrl, editMessage, typingIndicator, proactive },
//     parse(req) -> Inbound | null        // returns null for events this relay should ignore
//     send(inbound, parts, opts) -> void  // parts: normalized outgoing segments
//     start?(ctx), stop?()
//   }
export const CAPABILITIES = {
  quote: 'can attach a reply/quote referencing an inbound message id',
  mediaLocal: 'can send a local file from disk',
  mediaUrl: 'can send media by URL',
  editMessage: 'can edit an already sent message (streaming/typing approximation)',
  typingIndicator: 'can show a typing/status hint',
  proactive: 'can send a message without an inbound trigger',
  // QQ's built-in face palette is a OneBot-11 concept. Claiming it everywhere is how the relay ends up
  // promising the model a directive the platform will silently drop.
  builtInFaces: 'can send built-in QQ face codes as a face segment',
}

/** The only segment vocabulary the core speaks. Adapters map it to their own form or refuse it. */
export const PART_KINDS = ['text', 'image', 'voice', 'video', 'file', 'sticker', 'mention', 'quote', 'face']

export function makeInbound (fields) {
  const inbound = {
    id: '',
    platform: 'unknown',
    chat: { kind: 'private', id: '' },
    sender: { id: '', name: '', isOwner: false },
    text: '',
    segments: [],
    atMe: false,
    poke: false,
    replyTo: null,
    receivedAt: Date.now(),
    ...fields,
  }
  inbound.chatKey = `${inbound.platform}:${inbound.chat.kind}:${inbound.chat.id}`
  inbound.senderKey = `${inbound.platform}:${inbound.chat.kind === 'group' ? 'user' : 'private'}:${inbound.sender.id}`
  return inbound
}

/**
 * Validate an adapter the way a compiler should: a wrong capability claim is a runtime bug waiting to
 * happen in someone else's chat client.
 */
export function assertAdapter (adapter) {
  if (!adapter || typeof adapter.name !== 'string') throw new Error('adapter needs a name')
  if (typeof adapter.parse !== 'function') throw new Error(`adapter ${adapter.name}: parse() is required`)
  if (typeof adapter.send !== 'function') throw new Error(`adapter ${adapter.name}: send() is required`)
  const caps = adapter.capabilities ?? {}
  for (const key of Object.keys(CAPABILITIES)) {
    if (key in caps && typeof caps[key] !== 'boolean') throw new Error(`adapter ${adapter.name}: capability ${key} must be boolean`)
  }
  for (const key of Object.keys(caps)) {
    if (!(key in CAPABILITIES)) throw new Error(`adapter ${adapter.name}: unknown capability ${key}`)
  }
  return adapter
}

/** Map normalized outgoing parts onto what the adapter says it can carry. */
export function fitToCapabilities (adapter, parts, { onRefused = () => {} } = {}) {
  const caps = adapter.capabilities ?? {}
  const kept = []
  for (const part of parts ?? []) {
    if (part.kind === 'quote' && !caps.quote) { onRefused(new Error(`${adapter.name}: cannot quote`)); continue }
    if (part.kind === 'face' && !caps.builtInFaces) { onRefused(new Error(`${adapter.name}: built-in QQ faces are not available on this platform`)); continue }
    if (part.kind !== 'text' && part.file && !caps.mediaLocal) { onRefused(new Error(`${adapter.name}: cannot send local ${part.kind}`)); continue }
    if (part.kind !== 'text' && part.url && !caps.mediaUrl) { onRefused(new Error(`${adapter.name}: cannot send ${part.kind} by url`)); continue }
    kept.push(part)
  }
  return kept
}
