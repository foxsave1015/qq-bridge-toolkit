// OneBot 11 adapter: the QQ platform side of the bus contract.
//
// The segment vocabulary here is not remembered from a spec, it was read out of the installed gateway:
// its outbound switch accepts text, at, reply, face, mface, image, video, record, json, dice, rps,
// contact, shake, music, forward, node, file (scripts/probe-gateway-actions.mjs reproduces that finding).
// Anything the gateway was never verified to do is not claimed here either - `editMessage` and
// `typingIndicator` are false because no such action exists on this surface.
import { createHmac, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { makeInbound } from '../core/bus.mjs'
import { summarizeInbound } from '../outbound.mjs'

export const ONEBOT_CAPABILITIES = {
  quote: true,
  mediaLocal: true,
  mediaUrl: true,
  editMessage: false,
  typingIndicator: false,
  proactive: true,
  // The gateway's outbound switch is documented (line 4 above) to accept `face`, so this is a claim backed
  // by the installed code, not by guesswork. `mface` is also accepted by the gateway but needs a `pid`/`rid`
  // pair nothing here has verified, so it stays unclaimed rather than half-supported.
  builtInFaces: true,
}

const asId = value => String(value ?? '').trim()

function safeEqual (a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * LuckyLilliaBot / LLOneBot report webhooks with `X-Signature: sha1=<HMAC-SHA1 of the raw body>` keyed
 * with the connection token and send no Authorization header. Other implementations send a bearer token.
 * Both forms are accepted; the comparison must happen on the raw bytes, before parsing.
 */
export function verifyWebhook (raw, headers, secret) {
  if (!secret) return false
  const bearer = String(headers?.authorization || '').replace(/^Bearer\s+/i, '')
  if (safeEqual(bearer, secret)) return true
  const given = String(headers?.['x-signature'] || '')
  if (!given.toLowerCase().startsWith('sha1=')) return false
  return safeEqual(given, `sha1=${createHmac('sha1', secret).update(raw).digest('hex')}`)
}

const idOf = value => (/^\d+$/.test(String(value)) ? Number(value) : value)

/**
 * Normalize one OneBot 11 event. Returns null for anything the relay should not act on, so callers never
 * have to encode protocol knowledge.
 */
export function parseEvent (event, { selfUin = '' } = {}) {
  if (!event || typeof event !== 'object') return null
  const isGroup = event.message_type === 'group'
  if (event.post_type === 'message') {
    const segments = Array.isArray(event.message) ? event.message : [{ type: 'text', data: { text: String(event.message ?? '') } }]
    const quoted = segments.find(part => part?.type === 'reply')
    const atMe = Boolean(selfUin) && segments.some(part => part?.type === 'at' && asId(part?.data?.qq) === asId(selfUin))
      || (!selfUin && segments.some(part => part?.type === 'at'))
    return makeInbound({
      id: asId(event.message_id),
      platform: 'onebot11',
      chat: { kind: isGroup ? 'group' : 'private', id: asId(isGroup ? event.group_id : event.user_id) },
      sender: { id: asId(event.user_id), name: asId(event.user_id), isOwner: false },
      text: summarizeInbound(event.message),
      segments,
      atMe,
      poke: false,
      replyTo: quoted ? { id: asId(quoted?.data?.id) } : null,
      raw: event,
    })
  }
  if (event.post_type === 'notice' && (event.sub_type === 'poke' || event.poke_action === 0)) {
    return makeInbound({
      id: `${asId(event.time)}-poke-${asId(event.user_id)}`,
      platform: 'onebot11',
      chat: { kind: isGroup || event.group_id ? 'group' : 'private', id: asId(event.group_id || event.user_id) },
      sender: { id: asId(event.user_id), name: asId(event.user_id), isOwner: false },
      text: '[user poked the bot]',
      segments: [],
      atMe: true,
      poke: true,
      raw: event,
    })
  }
  return null
}

/** Map normalized outgoing parts onto OneBot 11 segments the gateway is known to accept. */
export function toSegments (parts, { onRefused = () => {} } = {}) {
  const out = []
  for (const part of parts ?? []) {
    switch (part.kind) {
      case 'text': if (part.text) out.push({ type: 'text', data: { text: part.text } }); break
      case 'quote': if (part.id) out.push({ type: 'reply', data: { id: String(part.id) } }); break
      case 'mention': out.push({ type: 'at', data: { qq: String(part.id ?? 'all') } }); break
      case 'face':
        // A face id must be a real integer: sending `NaN` is how the segment silently reaches the
        // gateway as nothing. The palette itself is a client asset, so no range beyond "numeric" is
        // claimed here - docs never publish a validated table of ids.
        if (Number.isInteger(part.id) && part.id >= 0) out.push({ type: 'face', data: { id: part.id } })
        else onRefused(new Error(`onebot11: face id ${JSON.stringify(part.id)} is not a non-negative integer`))
        break
      case 'sticker':
      case 'image': out.push({ type: 'image', data: part.url ? { url: part.url } : { file: part.file } }); break
      case 'voice': out.push({ type: 'record', data: part.url ? { url: part.url } : { file: part.file } }); break
      case 'video': out.push({ type: 'video', data: part.url ? { url: part.url } : { file: part.file } }); break
      case 'file': {
        const source = part.url ? { url: part.url } : { file: part.file }
        // The gateway shows the receiver a file label; when the caller did not supply one, the file
        // path's own basename is the honest default (outbound.mjs already derives it at parse time).
        const name = part.name ?? (part.file ? path.basename(part.file) : '')
        out.push({ type: 'file', data: { ...source, ...(name ? { name } : {}) } })
        break
      }
      default: onRefused(new Error(`onebot11: no mapping for part kind ${JSON.stringify(part.kind)}, dropped`)); break
    }
  }
  return out
}

/**
 * Build an adapter bound to one gateway HTTP endpoint. `call` is exposed because the gateway's action
 * surface (get_login_info, get_group_list, delete_msg ...) is namespaced here rather than scattered in
 * the relay.
 */
export function createOneBotAdapter ({ onebotUrl, token, selfUin = '', log = console, fetchImpl = globalThis.fetch } = {}) {
  const base = () => String(onebotUrl || '').replace(/\/+$/, '')

  async function call (action, params = {}) {
    const response = await fetchImpl(`${base()}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(params),
    })
    const json = await response.json().catch(() => null)
    if (!response.ok) throw new Error(`${action} ${base()}/${action} -> http ${response.status}`)
    if (json && json.retcode !== 0 && json.status !== 'ok') throw new Error(`${action}: ${JSON.stringify(json).slice(0, 300)}`)
    return json?.data ?? null
  }

  return {
    name: 'onebot11',
    capabilities: ONEBOT_CAPABILITIES,
    verifyWebhook: (raw, headers) => verifyWebhook(raw, headers, token),
    parse: (event, options = {}) => parseEvent(event, { selfUin: options.selfUin ?? selfUin, ...options }),
    async send (inbound, parts) {
      const segments = toSegments(parts, { onRefused: message => log.warn?.(message?.message ?? message) })
      if (!segments.length) return null
      const preferPlainText = parts.length === 1 && parts[0].kind === 'text'
      const body = {
        message_type: inbound.chat.kind,
        group_id: inbound.chat.kind === 'group' ? idOf(inbound.chat.id) : undefined,
        user_id: inbound.chat.kind === 'group' ? undefined : idOf(inbound.chat.id),
        message: preferPlainText ? parts[0].text : segments,
      }
      return call('send_msg', body)
    },
    call,
  }
}
